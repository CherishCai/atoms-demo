//! 文件列表元数据模式（`GET /api/sessions/{id}/files?meta=1`）集成测试：
//! 默认仍返回完整正文；`meta=1` / `meta=true`（大小写不敏感）只返回元数据且 `content` 为空串；
//! 非法/未知 `meta` 值回退完整模式；不存在的会话保持 404；`GET /api/files/{id}` 仍可取回完整正文。

mod common;

use axum::Router;
use axum::http::{Method, StatusCode};
use common::*;
use serde_json::json;

async fn setup_session_with_files(app: &Router) -> (String, String, &'static str) {
    let (status, _, body) = send(
        app,
        req_json(
            Method::POST,
            "/api/projects",
            &json!({ "name": "懒加载项目" }),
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
            &json!({ "project_id": pid, "title": "懒加载会话" }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let sid = str_field(&parse_json(&body), "id");

    let content = "# 调研报告\n内容";
    let (status, _, body) = send(
        app,
        req_json(
            Method::POST,
            &format!("/api/sessions/{sid}/files"),
            &json!({
                "name": "调研报告.md",
                "path": "docs/调研报告.md",
                "agent_id": "research",
                "summary": "调研结论",
                "content": content
            }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let file = parse_json(&body);
    let fid = str_field(&file, "id");
    assert_eq!(file["content"], content);
    assert_eq!(file["size_bytes"], content.len() as i64);
    (sid, fid, content)
}

#[tokio::test]
async fn default_files_list_returns_full_content() {
    let t = new_app().await;
    let (sid, fid, content) = setup_session_with_files(&t.app).await;

    let (status, _, body) = send(&t.app, req_get(&format!("/api/sessions/{sid}/files"))).await;
    assert_eq!(status, StatusCode::OK);
    let list = parse_json(&body);
    let files = list.as_array().expect("files array");
    assert_eq!(files.len(), 1);
    assert_eq!(files[0]["id"], fid);
    assert_eq!(files[0]["content"], content);
    assert_eq!(files[0]["size_bytes"], content.len() as i64);
}

#[tokio::test]
async fn meta_mode_returns_empty_content_and_preserves_metadata() {
    let t = new_app().await;
    let (sid, fid, content) = setup_session_with_files(&t.app).await;

    // meta=1 / meta=true / 大小写变体均启用元数据模式。
    for query in ["meta=1", "meta=true", "meta=TRUE", "meta=True"] {
        let (status, _, body) = send(
            &t.app,
            req_get(&format!("/api/sessions/{sid}/files?{query}")),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "query={query}");
        let list = parse_json(&body);
        let files = list.as_array().expect("files array");
        assert_eq!(files.len(), 1, "query={query}");
        let file = &files[0];
        assert_eq!(file["id"], fid, "query={query}");
        assert_eq!(file["content"], "", "query={query}");
        assert_eq!(file["size_bytes"], content.len() as i64, "query={query}");
        assert_eq!(file["path"], "docs/调研报告.md", "query={query}");
        assert_eq!(file["name"], "调研报告.md", "query={query}");
        assert_eq!(file["language"], "markdown", "query={query}");
        assert_eq!(file["status"], "done", "query={query}");
        assert_eq!(file["summary"], "调研结论", "query={query}");
        assert_eq!(file["agent_id"], "research", "query={query}");
        assert_eq!(file["session_id"], sid, "query={query}");
    }
}

#[tokio::test]
async fn unknown_meta_value_falls_back_to_full_content() {
    let t = new_app().await;
    let (sid, _, content) = setup_session_with_files(&t.app).await;

    for query in ["meta=0", "meta=false", "meta=yes", "meta=", "meta=2"] {
        let (status, _, body) = send(
            &t.app,
            req_get(&format!("/api/sessions/{sid}/files?{query}")),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "query={query}");
        let list = parse_json(&body);
        let file = &list.as_array().expect("files array")[0];
        assert_eq!(file["content"], content, "query={query}");
    }
}

#[tokio::test]
async fn meta_mode_missing_session_returns_404() {
    let t = new_app().await;

    let (status, _, body) = send(&t.app, req_get("/api/sessions/ses_missing/files?meta=1")).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(parse_json(&body)["error"]["code"], "not_found");

    // 默认模式同样 404。
    let (status, _, _) = send(&t.app, req_get("/api/sessions/ses_missing/files")).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn single_file_endpoint_still_returns_full_content_after_meta_list() {
    let t = new_app().await;
    let (sid, fid, content) = setup_session_with_files(&t.app).await;

    // 前端先用元数据模式渲染列表（正文为空）。
    let (status, _, body) = send(
        &t.app,
        req_get(&format!("/api/sessions/{sid}/files?meta=1")),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let list = parse_json(&body);
    assert_eq!(list[0]["content"], "");

    // 懒加载：按 id 取回完整正文。
    let (status, _, body) = send(&t.app, req_get(&format!("/api/files/{fid}"))).await;
    assert_eq!(status, StatusCode::OK);
    let file = parse_json(&body);
    assert_eq!(file["content"], content);
    assert_eq!(file["size_bytes"], content.len() as i64);
    assert_eq!(file["language"], "markdown");
    assert_eq!(file["path"], "docs/调研报告.md");
}
