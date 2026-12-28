//! 文件版本历史集成测试：创建 / 更新自动记录版本、版本列表与详情、回滚追加新版本、
//! 参数校验与文件删除级联清理。使用内存 SQLite，不依赖容器或外部服务。

mod common;

use axum::http::{Method, StatusCode};
use common::*;
use serde_json::json;

async fn setup_file(t: &TestApp) -> (String, String) {
    let (status, _, body) = send(
        &t.app,
        req_json(
            Method::POST,
            "/api/projects",
            &json!({ "name": "版本项目" }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let pid = str_field(&parse_json(&body), "id");

    let (status, _, body) = send(
        &t.app,
        req_json(
            Method::POST,
            "/api/sessions",
            &json!({ "project_id": pid, "title": "版本会话" }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let sid = str_field(&parse_json(&body), "id");

    let (status, _, body) = send(
        &t.app,
        req_json(
            Method::POST,
            &format!("/api/sessions/{sid}/files"),
            &json!({
                "name": "main.py",
                "path": "scripts/main.py",
                "content": "print('v1')\n"
            }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let fid = str_field(&parse_json(&body), "id");
    (sid, fid)
}

#[tokio::test]
async fn file_versions_are_recorded_listed_diffed_and_rolled_back() {
    let t = new_app().await;
    let (_sid, fid) = setup_file(&t).await;

    // 创建时自动记录 v1。
    let (status, _, body) = send(&t.app, req_get(&format!("/api/files/{fid}/versions"))).await;
    assert_eq!(status, StatusCode::OK);
    let versions = parse_json(&body);
    let list = versions.as_array().expect("versions array");
    assert_eq!(list.len(), 1);
    assert_eq!(list[0]["version"], 1);
    assert_eq!(list[0]["source"], "api");
    assert!(list[0].get("content").is_none(), "列表不应返回正文");

    // 模拟工具写入更新（版本化写入自动记录 v2）。
    multiagent_backend::repo::update_file_content_versioned(
        &t.pool,
        &fid,
        "print('v2')\nprint('changed')\n",
        "print('v2')\nprint('changed')\n".len() as i64,
        "done",
        "tool",
        "工具修改",
    )
    .await
    .expect("versioned update");

    let (status, _, body) = send(&t.app, req_get(&format!("/api/files/{fid}/versions"))).await;
    assert_eq!(status, StatusCode::OK);
    let versions = parse_json(&body);
    let list = versions.as_array().unwrap();
    assert_eq!(list.len(), 2);
    assert_eq!(list[0]["version"], 2);
    assert_eq!(list[0]["source"], "tool");
    assert_eq!(list[1]["version"], 1);

    // 指定版本详情包含正文，可用于前端计算 Diff。
    let (status, _, body) = send(&t.app, req_get(&format!("/api/files/{fid}/versions/1"))).await;
    assert_eq!(status, StatusCode::OK);
    let v1 = parse_json(&body);
    assert_eq!(v1["content"], "print('v1')\n");
    assert_eq!(v1["session_id"], _sid);
    assert_eq!(v1["size_bytes"], 12);

    // 回滚到 v1：文件正文恢复，并追加 v3（source=rollback，非破坏性）。
    let (status, _, body) = send(
        &t.app,
        req_json(
            Method::POST,
            &format!("/api/files/{fid}/rollback"),
            &json!({ "version": 1 }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let rolled = parse_json(&body);
    assert_eq!(rolled["file"]["content"], "print('v1')\n");
    assert_eq!(rolled["file"]["size_bytes"], 12);
    assert_eq!(rolled["version"]["version"], 3);
    assert_eq!(rolled["version"]["source"], "rollback");
    assert_eq!(rolled["version"]["summary"], "回滚到 v1");

    let (_, _, body) = send(&t.app, req_get(&format!("/api/files/{fid}"))).await;
    assert_eq!(parse_json(&body)["content"], "print('v1')\n");

    let (_, _, body) = send(&t.app, req_get(&format!("/api/files/{fid}/versions"))).await;
    let versions = parse_json(&body);
    let list = versions.as_array().unwrap();
    assert_eq!(list.len(), 3);
    assert_eq!(list[0]["version"], 3);
    assert_eq!(list[1]["version"], 2);
    assert_eq!(list[2]["version"], 1);

    // 删除文件后版本记录随之清理。
    let (status, _, _) = send(&t.app, req_delete(&format!("/api/files/{fid}"))).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    let (status, _, _) = send(&t.app, req_get(&format!("/api/files/{fid}/versions"))).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let (count,): (i64,) = sqlx::query_as("SELECT COUNT(*) FROM file_versions WHERE file_id = ?")
        .bind(&fid)
        .fetch_one(&t.pool)
        .await
        .expect("count versions");
    assert_eq!(count, 0);
}

#[tokio::test]
async fn rollback_is_rejected_while_file_is_streaming() {
    let t = new_app().await;
    let (_sid, fid) = setup_file(&t).await;

    // 文件正在流式生成：回滚返回 409，正文、状态与版本历史均保持不变。
    multiagent_backend::repo::update_file_content(&t.pool, &fid, "partial", 7, "streaming")
        .await
        .expect("mark streaming");
    let (status, _, body) = send(
        &t.app,
        req_json(
            Method::POST,
            &format!("/api/files/{fid}/rollback"),
            &json!({ "version": 1 }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT);
    let payload = parse_json(&body);
    assert!(
        payload["error"]["message"]
            .as_str()
            .unwrap_or("")
            .contains("生成"),
        "unexpected error message: {payload}"
    );
    let (_, _, body) = send(&t.app, req_get(&format!("/api/files/{fid}"))).await;
    let file = parse_json(&body);
    assert_eq!(file["status"], "streaming");
    assert_eq!(file["content"], "partial");
    assert_eq!(file["size_bytes"], 7);
    let (_, _, body) = send(&t.app, req_get(&format!("/api/files/{fid}/versions"))).await;
    assert_eq!(parse_json(&body).as_array().unwrap().len(), 1);

    // 生成结束后回滚成功，并追加一条 rollback 版本（不丢历史）。
    multiagent_backend::repo::update_file_content(&t.pool, &fid, "partial", 7, "done")
        .await
        .expect("restore done");
    let (status, _, body) = send(
        &t.app,
        req_json(
            Method::POST,
            &format!("/api/files/{fid}/rollback"),
            &json!({ "version": 1 }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let rolled = parse_json(&body);
    assert_eq!(rolled["file"]["content"], "print('v1')\n");
    assert_eq!(rolled["file"]["status"], "done");
    assert_eq!(rolled["version"]["version"], 2);
    assert_eq!(rolled["version"]["source"], "rollback");
    let (_, _, body) = send(&t.app, req_get(&format!("/api/files/{fid}/versions"))).await;
    assert_eq!(parse_json(&body).as_array().unwrap().len(), 2);
}

#[tokio::test]
async fn rollback_and_version_lookup_validate_inputs() {
    let t = new_app().await;
    let (_sid, fid) = setup_file(&t).await;

    // 不存在的版本号：详情与回滚均返回 404，且不回写文件。
    let (status, _, _) = send(&t.app, req_get(&format!("/api/files/{fid}/versions/99"))).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let (status, _, _) = send(
        &t.app,
        req_json(
            Method::POST,
            &format!("/api/files/{fid}/rollback"),
            &json!({ "version": 99 }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);

    // 非法版本号：400。
    let (status, _, _) = send(&t.app, req_get(&format!("/api/files/{fid}/versions/0"))).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    let (status, _, _) = send(
        &t.app,
        req_json(
            Method::POST,
            &format!("/api/files/{fid}/rollback"),
            &json!({ "version": 0 }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);

    // 不存在的文件：404。
    let (status, _, _) = send(&t.app, req_get("/api/files/fil_missing/versions")).await;
    assert_eq!(status, StatusCode::NOT_FOUND);

    // 失败回滚没有追加额外版本。
    let (_, _, body) = send(&t.app, req_get(&format!("/api/files/{fid}/versions"))).await;
    assert_eq!(parse_json(&body).as_array().unwrap().len(), 1);
}

#[tokio::test]
async fn file_versions_are_pruned_to_latest_50_per_file() {
    let t = new_app().await;
    let (_sid, fid) = setup_file(&t).await;

    for i in 2..=55 {
        let content = format!("print('v{i}')\n");
        multiagent_backend::repo::update_file_content_versioned(
            &t.pool,
            &fid,
            &content,
            content.len() as i64,
            "done",
            "tool",
            "批量更新",
        )
        .await
        .expect("versioned update");
    }

    let (status, _, body) = send(&t.app, req_get(&format!("/api/files/{fid}/versions"))).await;
    assert_eq!(status, StatusCode::OK);
    let versions = parse_json(&body);
    let list = versions.as_array().expect("versions array");
    assert_eq!(list.len(), 50);
    assert_eq!(list[0]["version"], 55);
    assert_eq!(list[49]["version"], 6);
    let (_, _, detail) = send(&t.app, req_get(&format!("/api/files/{fid}/versions/55"))).await;
    assert!(String::from_utf8_lossy(&detail).contains("v55"));
}

#[tokio::test]
async fn patch_file_saves_manual_edit_with_user_version_and_validates_input() {
    let t = new_app().await;
    let (_sid, fid) = setup_file(&t).await;

    // 手动编辑保存：替换正文、更新大小并追加 user 版本（v2）。
    let (status, _, body) = send(
        &t.app,
        req_json(
            Method::PATCH,
            &format!("/api/files/{fid}"),
            &json!({ "content": "print('edited')\n" }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let saved = parse_json(&body);
    assert_eq!(saved["file"]["content"], "print('edited')\n");
    assert_eq!(saved["file"]["size_bytes"], 16);
    assert_eq!(saved["file"]["status"], "done");
    assert_eq!(saved["version"]["version"], 2);
    assert_eq!(saved["version"]["source"], "user");
    assert_eq!(saved["version"]["summary"], "手动编辑保存");

    let (_, _, body) = send(&t.app, req_get(&format!("/api/files/{fid}/versions"))).await;
    let versions = parse_json(&body);
    let list = versions.as_array().unwrap();
    assert_eq!(list.len(), 2);
    assert_eq!(list[0]["version"], 2);
    assert_eq!(list[0]["source"], "user");

    // 与当前内容相同时返回 400，不追加重复版本。
    let (status, _, _) = send(
        &t.app,
        req_json(
            Method::PATCH,
            &format!("/api/files/{fid}"),
            &json!({ "content": "print('edited')\n" }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);

    // 流式生成中的文件拒绝手动覆盖（409），避免与模型写入竞争。
    multiagent_backend::repo::update_file_content(&t.pool, &fid, "partial", 7, "streaming")
        .await
        .expect("mark streaming");
    let (status, _, _) = send(
        &t.app,
        req_json(
            Method::PATCH,
            &format!("/api/files/{fid}"),
            &json!({ "content": "overwrite during streaming\n" }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT);
    let (_, _, body) = send(&t.app, req_get(&format!("/api/files/{fid}"))).await;
    assert_eq!(parse_json(&body)["status"], "streaming");
    assert_eq!(parse_json(&body)["content"], "partial");
    // 恢复 done 状态后继续编辑。
    multiagent_backend::repo::update_file_content(&t.pool, &fid, "print('edited')\n", 16, "done")
        .await
        .expect("restore done");

    // 自定义摘要写入版本记录；回滚后仍可再次编辑保存。
    let (status, _, body) = send(
        &t.app,
        req_json(
            Method::PATCH,
            &format!("/api/files/{fid}"),
            &json!({ "content": "print('v3')\n", "summary": "补充日志输出" }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let saved_v3 = parse_json(&body);
    assert_eq!(saved_v3["version"]["version"], 3);
    assert_eq!(saved_v3["version"]["summary"], "补充日志输出");

    // 不存在的文件返回 404。
    let (status, _, _) = send(
        &t.app,
        req_json(
            Method::PATCH,
            "/api/files/fil_missing",
            &json!({ "content": "x" }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);

    let (_, _, body) = send(&t.app, req_get(&format!("/api/files/{fid}/versions"))).await;
    assert_eq!(parse_json(&body).as_array().unwrap().len(), 3);
}

#[tokio::test]
async fn patch_file_rejects_content_over_editable_limit() {
    let t = new_app().await;
    let (_sid, fid) = setup_file(&t).await;
    let huge = "x".repeat(500_001);
    let (status, _, body) = send(
        &t.app,
        req_json(
            Method::PATCH,
            &format!("/api/files/{fid}"),
            &json!({ "content": huge }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    let payload = parse_json(&body);
    assert!(
        payload["error"]["message"]
            .as_str()
            .unwrap_or("")
            .contains("500000"),
        "unexpected error message: {payload}"
    );
    let (_, _, body) = send(&t.app, req_get(&format!("/api/files/{fid}/versions"))).await;
    assert_eq!(parse_json(&body).as_array().unwrap().len(), 1);
}
