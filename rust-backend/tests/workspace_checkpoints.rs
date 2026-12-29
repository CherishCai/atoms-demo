//! 会话级工作区快照（checkpoint）集成测试：
//! 创建 / 列表 / 详情 / 恢复（新增、修改、删除文件且保留版本历史）/ 删除 / 隔离 / 自动快照与上限清理。
//! 使用内存 SQLite 与模拟沙箱，不依赖容器或外部服务。

mod common;

use std::time::Duration;

use axum::http::{Method, StatusCode};
use common::*;
use multiagent_backend::repo;
use serde_json::{Value, json};

async fn setup_session(app: &axum::Router) -> String {
    let (status, _, body) = send(
        app,
        req_json(
            Method::POST,
            "/api/projects",
            &json!({ "name": "快照项目" }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let pid = str_field(&parse_json(&body), "id");
    let (status, _, body) = send(
        app,
        req_json(
            Method::POST,
            "/api/sessions",
            &json!({ "project_id": pid, "title": "快照会话" }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    str_field(&parse_json(&body), "id")
}

async fn create_file(app: &axum::Router, sid: &str, path: &str, content: &str) -> String {
    let name = path.rsplit('/').next().unwrap_or(path);
    let (status, _, body) = send(
        app,
        req_json(
            Method::POST,
            &format!("/api/sessions/{sid}/files"),
            &json!({ "name": name, "path": path, "content": content }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "create file failed: {body:?}");
    str_field(&parse_json(&body), "id")
}

async fn list_files(app: &axum::Router, sid: &str) -> Vec<Value> {
    let (status, _, body) = send(app, req_get(&format!("/api/sessions/{sid}/files"))).await;
    assert_eq!(status, StatusCode::OK);
    parse_json(&body).as_array().cloned().unwrap_or_default()
}

async fn create_checkpoint(app: &axum::Router, sid: &str, reason: &str) -> Value {
    let (status, _, body) = send(
        app,
        req_json(
            Method::POST,
            &format!("/api/sessions/{sid}/checkpoints"),
            &json!({ "reason": reason }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "create checkpoint: {body:?}");
    parse_json(&body)
}

#[tokio::test]
async fn checkpoint_restores_created_updated_deleted_files_and_keeps_versions() {
    let t = new_app().await;
    let sid = setup_session(&t.app).await;
    let a_id = create_file(&t.app, &sid, "scripts/a.py", "print('v1')\n").await;
    let c_id = create_file(&t.app, &sid, "docs/c.md", "# C v1\n").await;

    // 创建手动快照：包含 a.py 与 c.md。
    let cp = create_checkpoint(&t.app, &sid, "发布前").await;
    let cp_id = str_field(&cp, "id");
    assert_eq!(cp["kind"], "manual");
    assert_eq!(cp["reason"], "发布前");
    assert_eq!(cp["file_count"], 2);

    // 快照之后：修改 a.py、硬删除 c.md、新增 b.md。
    let (status, _, _) = send(
        &t.app,
        req_json(
            Method::PATCH,
            &format!("/api/files/{a_id}"),
            &json!({ "content": "print('v2')\n" }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let b_id = create_file(&t.app, &sid, "scripts/b.py", "print('extra')\n").await;
    let (status, _, _) = send(&t.app, req_delete(&format!("/api/files/{c_id}"))).await;
    assert_eq!(status, StatusCode::NO_CONTENT);

    // 列表按最新在前，包含刚创建的快照。
    let (status, _, body) =
        send(&t.app, req_get(&format!("/api/sessions/{sid}/checkpoints"))).await;
    assert_eq!(status, StatusCode::OK);
    let list = parse_json(&body);
    let items = list.as_array().unwrap();
    assert_eq!(items.len(), 1);
    assert_eq!(items[0]["id"], cp_id);

    // 详情返回文件清单与正文。
    let (status, _, body) = send(
        &t.app,
        req_get(&format!("/api/sessions/{sid}/checkpoints/{cp_id}")),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let detail = parse_json(&body);
    let files = detail["files"].as_array().unwrap();
    assert_eq!(files.len(), 2);
    let detail_paths: Vec<&str> = files.iter().filter_map(|f| f["path"].as_str()).collect();
    assert_eq!(detail_paths, vec!["docs/c.md", "scripts/a.py"]);
    let snap_a = files.iter().find(|f| f["path"] == "scripts/a.py").unwrap();
    assert_eq!(snap_a["content"], "print('v1')\n");

    // 恢复（默认 prune_extra=true）：a.py 还原并追加 restore 版本，c.md 重新创建，b.md 移出工作区。
    let (status, _, body) = send(
        &t.app,
        req_json(
            Method::POST,
            &format!("/api/sessions/{sid}/checkpoints/{cp_id}/restore"),
            &json!({}),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "restore failed: {body:?}");
    let restored = parse_json(&body);
    assert_eq!(restored["prune_extra"], true);
    let created: Vec<&str> = restored["created"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(Value::as_str)
        .collect();
    let updated: Vec<&str> = restored["updated"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(Value::as_str)
        .collect();
    let deleted: Vec<&str> = restored["deleted"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(Value::as_str)
        .collect();
    assert_eq!(created, vec!["docs/c.md"]);
    assert_eq!(updated, vec!["scripts/a.py"]);
    assert_eq!(deleted, vec!["scripts/b.py"]);
    let actions: Vec<(&str, &str)> = restored["affected"]
        .as_array()
        .unwrap()
        .iter()
        .map(|a| {
            (
                a["path"].as_str().unwrap_or(""),
                a["action"].as_str().unwrap_or(""),
            )
        })
        .collect();
    assert!(actions.contains(&("docs/c.md", "created")));
    assert!(actions.contains(&("scripts/a.py", "updated")));
    assert!(actions.contains(&("scripts/b.py", "deleted")));

    // 工作区恢复为快照内容：只有 a.py 与 c.md，b.md 不再列出。
    let files = list_files(&t.app, &sid).await;
    let paths: Vec<&str> = files.iter().filter_map(|f| f["path"].as_str()).collect();
    assert_eq!(paths, vec!["scripts/a.py", "docs/c.md"]);
    let a = files.iter().find(|f| f["path"] == "scripts/a.py").unwrap();
    assert_eq!(a["content"], "print('v1')\n");
    let c = files.iter().find(|f| f["path"] == "docs/c.md").unwrap();
    assert_eq!(c["content"], "# C v1\n");
    assert_ne!(
        c["id"].as_str().unwrap(),
        c_id.as_str(),
        "recreated file gets a new id"
    );

    // 版本保留：a.py 保留历史版本并追加 restore 版本；c.md 重建带 restore 初始版本；
    // 被移出工作区的 b.md 版本历史仍可查（软删除，不物理删除历史）。
    let (_, _, body) = send(&t.app, req_get(&format!("/api/files/{a_id}/versions"))).await;
    let a_versions = parse_json(&body);
    let a_list = a_versions.as_array().unwrap();
    assert!(a_list.len() >= 3, "a.py versions: {a_versions}");
    assert_eq!(a_list.last().unwrap()["source"], "api");
    assert_eq!(a_list[0]["source"], "restore");
    let new_c_id = str_field(c, "id");
    let (_, _, body) = send(&t.app, req_get(&format!("/api/files/{new_c_id}/versions"))).await;
    let c_versions = parse_json(&body);
    assert_eq!(c_versions.as_array().unwrap().len(), 1);
    assert_eq!(c_versions[0]["source"], "restore");
    let (status, _, body) = send(&t.app, req_get(&format!("/api/files/{b_id}/versions"))).await;
    assert_eq!(
        status,
        StatusCode::OK,
        "soft-deleted file versions: {body:?}"
    );
    let b_versions = parse_json(&body);
    let b_list = b_versions.as_array().unwrap();
    assert_eq!(
        b_list.len(),
        2,
        "original + restore removal version: {b_versions}"
    );
    assert_eq!(b_list[0]["source"], "restore");
    // 软删除文件本身不再作为当前文件可读（但历史版本仍可查）。
    let (status, _, _) = send(&t.app, req_get(&format!("/api/files/{b_id}"))).await;
    assert_eq!(status, StatusCode::NOT_FOUND);

    // prune_extra=false：保留快照之后新增的文件，同时仍还原快照内文件。
    let extra_id = create_file(&t.app, &sid, "docs/extra.md", "extra\n").await;
    let (status, _, body) = send(
        &t.app,
        req_json(
            Method::POST,
            &format!("/api/sessions/{sid}/checkpoints/{cp_id}/restore"),
            &json!({ "prune_extra": false }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let restored = parse_json(&body);
    assert_eq!(restored["prune_extra"], false);
    assert!(restored["deleted"].as_array().unwrap().is_empty());
    let files = list_files(&t.app, &sid).await;
    let paths: Vec<&str> = files.iter().filter_map(|f| f["path"].as_str()).collect();
    assert!(paths.contains(&"docs/extra.md"));
    assert!(files.iter().any(|f| f["id"] == extra_id));

    // 删除快照：204 后列表为空，详情 404。
    let (status, _, _) = send(
        &t.app,
        req_delete(&format!("/api/sessions/{sid}/checkpoints/{cp_id}")),
    )
    .await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    let (_, _, body) = send(&t.app, req_get(&format!("/api/sessions/{sid}/checkpoints"))).await;
    assert!(parse_json(&body).as_array().unwrap().is_empty());
    let (status, _, _) = send(
        &t.app,
        req_get(&format!("/api/sessions/{sid}/checkpoints/{cp_id}")),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn checkpoints_are_isolated_per_session_and_validate_ownership() {
    let t = new_app().await;
    let sid_a = setup_session(&t.app).await;
    let sid_b = setup_session(&t.app).await;
    create_file(&t.app, &sid_a, "a.txt", "A\n").await;
    let cp = create_checkpoint(&t.app, &sid_a, "A 的快照").await;
    let cp_id = str_field(&cp, "id");

    // B 的列表为空，不能查看 / 恢复 / 删除 A 的快照。
    let (_, _, body) = send(
        &t.app,
        req_get(&format!("/api/sessions/{sid_b}/checkpoints")),
    )
    .await;
    assert!(parse_json(&body).as_array().unwrap().is_empty());
    let (status, _, _) = send(
        &t.app,
        req_get(&format!("/api/sessions/{sid_b}/checkpoints/{cp_id}")),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let (status, _, _) = send(
        &t.app,
        req_json(
            Method::POST,
            &format!("/api/sessions/{sid_b}/checkpoints/{cp_id}/restore"),
            &json!({}),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let (status, _, _) = send(
        &t.app,
        req_delete(&format!("/api/sessions/{sid_b}/checkpoints/{cp_id}")),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);

    // 未知会话 404。
    let (status, _, _) = send(&t.app, req_get("/api/sessions/ses_missing/checkpoints")).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn auto_checkpoint_is_created_before_a_run_and_pruned_to_limit() {
    let t = new_app().await;
    let sid = setup_session(&t.app).await;
    create_file(&t.app, &sid, "before.txt", "snapshot me\n").await;

    // 发起一次演示协作：开始前自动创建快照（应包含协作前已有的 before.txt）。
    let (status, _, body) = send(
        &t.app,
        req_json(
            Method::POST,
            &format!("/api/sessions/{sid}/stream"),
            &json!({ "prompt": "请用 Python 写一个待办事项管理器" }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert!(
        core::str::from_utf8(&body)
            .unwrap()
            .contains("session_done")
    );

    let (_, _, body) = send(&t.app, req_get(&format!("/api/sessions/{sid}/checkpoints"))).await;
    let list = parse_json(&body);
    let items = list.as_array().unwrap();
    assert!(!items.is_empty(), "auto checkpoint must be created");
    let auto = items
        .iter()
        .find(|c| c["kind"] == "auto")
        .expect("auto checkpoint");
    assert_eq!(auto["reason"], "协作开始前自动快照");
    assert_eq!(auto["file_count"], 1);
    let auto_id = str_field(auto, "id");
    let (_, _, body) = send(
        &t.app,
        req_get(&format!("/api/sessions/{sid}/checkpoints/{auto_id}")),
    )
    .await;
    let detail = parse_json(&body);
    assert_eq!(detail["files"][0]["path"], "before.txt");
    assert_eq!(detail["files"][0]["content"], "snapshot me\n");

    // 自动快照上限清理：连续创建 25 个自动快照后仅保留最新的 20 个。
    for i in 0..repo::MAX_AUTO_CHECKPOINTS_PER_SESSION + 5 {
        repo::create_checkpoint(&t.pool, &sid, "auto", &format!("自动 {i}"))
            .await
            .expect("create auto checkpoint");
    }
    let (_, _, body) = send(&t.app, req_get(&format!("/api/sessions/{sid}/checkpoints"))).await;
    let list = parse_json(&body);
    let autos: Vec<&Value> = list
        .as_array()
        .unwrap()
        .iter()
        .filter(|c| c["kind"] == "auto")
        .collect();
    assert_eq!(autos.len(), repo::MAX_AUTO_CHECKPOINTS_PER_SESSION);
    assert!(
        autos.iter().all(|c| c["reason"] != "协作开始前自动快照"),
        "oldest auto checkpoint should be pruned"
    );

    // 总量上限清理：再创建超过总上限的手动快照，总数不超过 MAX_CHECKPOINTS_PER_SESSION。
    for i in 0..repo::MAX_CHECKPOINTS_PER_SESSION {
        repo::create_checkpoint(&t.pool, &sid, "manual", &format!("手动 {i}"))
            .await
            .expect("create manual checkpoint");
    }
    let (_, _, body) = send(&t.app, req_get(&format!("/api/sessions/{sid}/checkpoints"))).await;
    let total = parse_json(&body).as_array().unwrap().len();
    assert_eq!(total, repo::MAX_CHECKPOINTS_PER_SESSION);
}

#[tokio::test]
async fn checkpoint_handles_duplicate_file_paths_without_primary_key_failure() {
    let t = new_app().await;
    let sid = setup_session(&t.app).await;
    // 仓储层 / 历史数据中可能存在同路径多行（API 新建已拒绝重复路径）；
    // 快照按路径保留最新一条并成功创建。
    let first_id = repo::new_id("fil");
    let second_id = repo::new_id("fil");
    for (id, content, created_at) in [
        (&first_id, "old\n", "2026-01-01T00:00:00.000Z"),
        (&second_id, "new\n", "2026-01-02T00:00:00.000Z"),
    ] {
        repo::insert_file(
            &t.pool,
            &multiagent_backend::models::FileArtifact {
                id: id.clone(),
                session_id: sid.clone(),
                task_id: None,
                agent_id: None,
                name: "dup.md".into(),
                path: "docs/dup.md".into(),
                language: "markdown".into(),
                size_bytes: content.len() as i64,
                summary: String::new(),
                content: content.into(),
                status: "done".into(),
                created_at: created_at.into(),
            },
        )
        .await
        .expect("insert duplicate path file");
    }
    let second = second_id;
    let cp = create_checkpoint(&t.app, &sid, "重复路径").await;
    assert_eq!(cp["file_count"], 1);
    let cp_id = str_field(&cp, "id");
    let (status, _, body) = send(
        &t.app,
        req_get(&format!("/api/sessions/{sid}/checkpoints/{cp_id}")),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let detail = parse_json(&body);
    let files = detail["files"].as_array().unwrap();
    assert_eq!(files.len(), 1);
    assert_eq!(files[0]["content"], "new\n");
    assert_eq!(files[0]["file_id"], second);
}

#[tokio::test]
async fn restore_checkpoint_waits_for_session_op_lock_before_restoring() {
    let t = new_app().await;
    let sid = setup_session(&t.app).await;
    create_file(&t.app, &sid, "scripts/a.py", "print('v1')\n").await;
    let cp = create_checkpoint(&t.app, &sid, "持锁恢复测试").await;
    let cp_id = str_field(&cp, "id");

    // 持有会话操作锁（模拟运行启动登记期间）：恢复请求必须等待锁释放后才能执行。
    let guard = multiagent_backend::orchestrator::acquire_session_op_lock(&sid).await;
    let app = t.app.clone();
    let sid2 = sid.clone();
    let cp2 = cp_id.clone();
    let restore_task = tokio::spawn(async move {
        send(
            &app,
            req_json(
                Method::POST,
                &format!("/api/sessions/{sid2}/checkpoints/{cp2}/restore"),
                &json!({}),
            ),
        )
        .await
    });
    tokio::time::sleep(Duration::from_millis(80)).await;
    assert!(
        !restore_task.is_finished(),
        "restore must wait while the session op lock is held"
    );
    drop(guard);
    let (status, _, body) = restore_task.await.expect("restore task");
    assert_eq!(status, StatusCode::OK, "restore failed: {body:?}");
    let restored = parse_json(&body);
    assert_eq!(restored["unchanged"], json!(["scripts/a.py"]));
}
