//! 跨会话搜索集成测试：消息与文件命中、会话标题关联、limit 默认与 clamp、空查询 400、
//! `%` / `_` 字面量不误匹配、已软删除文件忽略以及鉴权保护。

mod common;

use axum::body::Body;
use axum::http::{Method, Request, StatusCode};
use common::*;
use serde_json::json;

async fn setup_project_session(app: &axum::Router, title: &str) -> (String, String) {
    let (status, _, body) = send(
        app,
        req_json(
            Method::POST,
            "/api/projects",
            &json!({ "name": format!("搜索项目-{title}") }),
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
            &json!({ "project_id": pid, "title": title }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    (pid, str_field(&parse_json(&body), "id"))
}

async fn add_message(app: &axum::Router, sid: &str, role: &str, content: &str) -> String {
    let (status, _, body) = send(
        app,
        req_json(
            Method::POST,
            &format!("/api/sessions/{sid}/messages"),
            &json!({ "role": role, "content": content }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "create message failed");
    str_field(&parse_json(&body), "id")
}

async fn add_file(app: &axum::Router, sid: &str, path: &str, content: &str) -> String {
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
    assert_eq!(status, StatusCode::CREATED, "create file failed");
    str_field(&parse_json(&body), "id")
}

async fn get_search(app: &axum::Router, uri: &str) -> (StatusCode, serde_json::Value) {
    let (status, _, body) = send(app, req_get(uri)).await;
    (status, parse_json(&body))
}

#[tokio::test]
async fn search_matches_messages_and_files_across_sessions_with_snippets() {
    let t = new_app().await;
    let (_, s1) = setup_project_session(&t.app, "会话一").await;
    let (_, s2) = setup_project_session(&t.app, "会话二").await;

    let long_prefix = "前".repeat(90);
    let long_suffix = "后".repeat(90);
    let long_content = format!("{long_prefix}needle 命中点{long_suffix}");
    let msg_id = add_message(&t.app, &s1, "user", &long_content).await;
    add_message(&t.app, &s2, "agent", "第二会话里也有 needle 出现").await;
    add_message(&t.app, &s1, "user", "完全无关的消息").await;

    let file_id = add_file(&t.app, &s2, "docs/notes.md", "文件正文 needle 命中").await;
    add_file(&t.app, &s1, "docs/other.md", "没有关键词").await;

    let (status, body) = get_search(&t.app, "/api/search?q=needle").await;
    assert_eq!(status, StatusCode::OK, "body={body}");
    assert_eq!(body["query"], "needle");

    let messages = body["messages"].as_array().expect("messages array");
    assert_eq!(messages.len(), 2, "messages={messages:?}");
    let hit = messages
        .iter()
        .find(|m| m["message_id"] == msg_id)
        .expect("message hit");
    assert_eq!(hit["session_id"], s1);
    assert_eq!(hit["session_title"], "会话一");
    assert_eq!(hit["role"], "user");
    assert!(hit["created_at"].as_str().is_some_and(|s| !s.is_empty()));
    let snippet = hit["snippet"].as_str().unwrap();
    assert!(snippet.contains("needle"), "snippet={snippet}");
    assert!(snippet.contains("命中点"), "snippet={snippet}");
    // 前后约 60 字符上下文 + 省略号，避免返回整段超长正文。
    assert!(snippet.starts_with('…'), "snippet={snippet}");
    assert!(snippet.ends_with('…'), "snippet={snippet}");
    assert!(snippet.chars().count() < long_content.chars().count());

    let other = messages
        .iter()
        .find(|m| m["session_id"] == s2)
        .expect("second session message hit");
    assert_eq!(other["session_title"], "会话二");
    assert_eq!(other["role"], "agent");

    let files = body["files"].as_array().expect("files array");
    assert_eq!(files.len(), 1, "files={files:?}");
    assert_eq!(files[0]["file_id"], file_id);
    assert_eq!(files[0]["session_id"], s2);
    assert_eq!(files[0]["session_title"], "会话二");
    assert_eq!(files[0]["path"], "docs/notes.md");
    assert!(files[0]["snippet"].as_str().unwrap().contains("needle"));

    // 已软删除的文件不再被搜索命中（模拟快照恢复 prune 软删除）。
    sqlx::query("UPDATE file_artifacts SET deleted_at = '2026-01-01T00:00:00Z' WHERE id = ?")
        .bind(&file_id)
        .execute(&t.pool)
        .await
        .expect("soft delete file");
    let (status, body) = get_search(&t.app, "/api/search?q=needle").await;
    assert_eq!(status, StatusCode::OK);
    assert!(body["files"].as_array().unwrap().is_empty());
}

#[tokio::test]
async fn search_applies_limit_default_and_clamps_range() {
    let t = new_app().await;
    let (_, s1) = setup_project_session(&t.app, "限流会话").await;
    for i in 0..12 {
        add_message(&t.app, &s1, "user", &format!("limitword 第 {i} 条")).await;
    }

    // 默认 limit=10。
    let (status, body) = get_search(&t.app, "/api/search?q=limitword").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["messages"].as_array().unwrap().len(), 10);

    // 显式 limit=2。
    let (status, body) = get_search(&t.app, "/api/search?q=limitword&limit=2").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["messages"].as_array().unwrap().len(), 2);

    // limit 低于下限 clamp 到 1；高于上限 clamp 到 50（不会报错）。
    let (status, body) = get_search(&t.app, "/api/search?q=limitword&limit=0").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["messages"].as_array().unwrap().len(), 1);
    let (status, body) = get_search(&t.app, "/api/search?q=limitword&limit=999").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["messages"].as_array().unwrap().len(), 12);
}

#[tokio::test]
async fn search_clamps_limit_above_fifty() {
    let t = new_app().await;
    let (_, sid) = setup_project_session(&t.app, "上限会话").await;
    for i in 0..60 {
        add_message(&t.app, &sid, "user", &format!("clampword 第 {i} 条")).await;
    }

    let (status, body) = get_search(&t.app, "/api/search?q=clampword&limit=999").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["messages"].as_array().unwrap().len(), 50);
}

#[tokio::test]
async fn search_rejects_blank_query_and_escapes_like_wildcards() {
    let t = new_app().await;
    let (_, s1) = setup_project_session(&t.app, "转义会话").await;
    add_message(&t.app, &s1, "user", "进度 100% 完成").await;
    add_message(&t.app, &s1, "user", "进度 100 完成").await;
    add_message(&t.app, &s1, "user", "变量 a_b 命名").await;
    add_message(&t.app, &s1, "user", "变量 axb 命名").await;

    // 空查询 / 仅空白 / 缺失 q 均 400。
    for uri in ["/api/search?q=", "/api/search?q=%20%20", "/api/search"] {
        let (status, body) = get_search(&t.app, uri).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "uri={uri} body={body}");
        assert_eq!(body["error"]["code"], "bad_request", "uri={uri}");
    }

    // `%` 按字面量匹配：100% 只命中「100% 完成」，不把 % 当通配符匹配「100 完成」。
    let (status, body) = get_search(&t.app, "/api/search?q=100%25").await;
    assert_eq!(status, StatusCode::OK);
    let messages = body["messages"].as_array().unwrap();
    assert_eq!(messages.len(), 1, "messages={messages:?}");
    assert!(
        messages[0]["snippet"]
            .as_str()
            .unwrap()
            .contains("100% 完成")
    );

    // `_` 按字面量匹配：a_b 只命中「a_b」，不匹配「axb」。
    let (status, body) = get_search(&t.app, "/api/search?q=a_b").await;
    assert_eq!(status, StatusCode::OK);
    let messages = body["messages"].as_array().unwrap();
    assert_eq!(messages.len(), 1, "messages={messages:?}");
    assert!(messages[0]["snippet"].as_str().unwrap().contains("a_b"));
}

#[tokio::test]
async fn search_requires_authentication_when_token_enabled() {
    let mut config = test_config();
    config.api_token = Some("search-secret".to_string());
    let t = new_app_with_config(config).await;
    let (status, _, _) = send(&t.app, req_get("/api/search?q=any")).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);

    let req = Request::builder()
        .method(Method::GET)
        .uri("/api/search?q=any")
        .header("authorization", "Bearer search-secret")
        .body(Body::empty())
        .expect("auth request");
    let (status, _, body) = send(&t.app, req).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(parse_json(&body)["query"], "any");
}
