//! 跨会话搜索集成测试：消息与文件命中、FTS5 trigram 中文 / 英文子串匹配、短查询回退 LIKE、
//! 特殊字符 / 引号与 FTS 语法注入防护、内容更新 / 删除后的索引同步、FTS 不可用回退、
//! 会话标题关联、limit 默认与 clamp、空查询 400、`%` / `_` 字面量不误匹配、已软删除文件忽略以及鉴权保护。

mod common;

use axum::body::Body;
use axum::http::{Method, Request, StatusCode};
use common::*;
use serde_json::{Value, json};

async fn setup_project_session(app: &axum::Router, title: &str) -> (String, String) {
    create_project_and_session(app, &format!("搜索项目-{title}"), title).await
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

/// 对查询参数做最小百分号编码（保留 ASCII 字母数字与 `-_.~`），便于在 URI 中传递中文与特殊字符。
fn encode_query(value: &str) -> String {
    let mut out = String::new();
    for byte in value.as_bytes() {
        let ch = *byte as char;
        if ch.is_ascii_alphanumeric() || matches!(ch, '-' | '_' | '.' | '~') {
            out.push(ch);
        } else {
            out.push_str(&format!("%{:02X}", byte));
        }
    }
    out
}

async fn search_for(app: &axum::Router, query: &str) -> (StatusCode, Value) {
    get_search(app, &format!("/api/search?q={}", encode_query(query))).await
}

fn message_snippets(body: &Value) -> Vec<String> {
    body["messages"]
        .as_array()
        .expect("messages array")
        .iter()
        .map(|m| m["snippet"].as_str().unwrap_or("").to_string())
        .collect()
}

fn file_snippets(body: &Value) -> Vec<String> {
    body["files"]
        .as_array()
        .expect("files array")
        .iter()
        .map(|f| f["snippet"].as_str().unwrap_or("").to_string())
        .collect()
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

#[tokio::test]
async fn search_supports_chinese_and_english_substrings_and_short_query_fallback() {
    let t = new_app().await;
    let (_, s1) = setup_project_session(&t.app, "全文检索会话").await;

    let msg_cn = add_message(&t.app, &s1, "user", "这是中文全文搜索测试内容").await;
    let msg_en = add_message(&t.app, &s1, "user", "english substring Searchable content").await;
    add_message(&t.app, &s1, "user", "完全无关的句子").await;
    let file_cn = add_file(&t.app, &s1, "docs/notes.md", "工作区文件正文的中文检索内容").await;
    let file_en = add_file(
        &t.app,
        &s1,
        "docs/en.md",
        "file content with searchable token",
    )
    .await;

    // 中文 3 字符以上子串经 FTS trigram 命中消息与文件。
    let (status, body) = search_for(&t.app, "全文搜").await;
    assert_eq!(status, StatusCode::OK, "body={body}");
    let ids: Vec<&str> = body["messages"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|m| m["message_id"].as_str())
        .collect();
    assert_eq!(ids, vec![msg_cn.as_str()], "body={body}");
    assert!(message_snippets(&body)[0].contains("全文搜"));

    let (status, body) = search_for(&t.app, "检索内容").await;
    assert_eq!(status, StatusCode::OK, "body={body}");
    assert_eq!(file_snippets(&body).len(), 1, "body={body}");
    let file_ids: Vec<&str> = body["files"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|f| f["file_id"].as_str())
        .collect();
    assert_eq!(file_ids, vec![file_cn.as_str()], "body={body}");

    // 英文子串（非前缀，string 命中 substring）与 ASCII 大小写不敏感均经 FTS 命中。
    let (status, body) = search_for(&t.app, "string").await;
    assert_eq!(status, StatusCode::OK, "body={body}");
    let ids: Vec<&str> = body["messages"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|m| m["message_id"].as_str())
        .collect();
    assert_eq!(ids, vec![msg_en.as_str()], "body={body}");

    let (status, body) = search_for(&t.app, "SEARCHABLE").await;
    assert_eq!(status, StatusCode::OK, "body={body}");
    assert_eq!(body["messages"].as_array().unwrap().len(), 1, "body={body}");
    assert_eq!(body["files"].as_array().unwrap().len(), 1, "body={body}");
    assert_eq!(body["files"][0]["file_id"], file_en, "body={body}");

    // 短于 3 个字符（trigram 限制）回退 LIKE 路径，中文 2 字与英文 2 字均能命中。
    let (status, body) = search_for(&t.app, "中文").await;
    assert_eq!(status, StatusCode::OK, "body={body}");
    let ids: Vec<&str> = body["messages"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|m| m["message_id"].as_str())
        .collect();
    assert_eq!(ids, vec![msg_cn.as_str()], "body={body}");
    assert_eq!(file_snippets(&body).len(), 1, "body={body}");
    assert!(file_snippets(&body)[0].contains("中文"));

    let (status, body) = search_for(&t.app, "EN").await;
    assert_eq!(status, StatusCode::OK, "body={body}");
    let ids: Vec<&str> = body["messages"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|m| m["message_id"].as_str())
        .collect();
    assert_eq!(ids, vec![msg_en.as_str()], "body={body}");
}

#[tokio::test]
async fn search_handles_quotes_special_chars_and_fts_syntax_injection() {
    let t = new_app().await;
    let (_, s1) = setup_project_session(&t.app, "特殊字符会话").await;
    add_message(&t.app, &s1, "user", "他说 \"hello\" 世界").await;
    add_message(&t.app, &s1, "user", "x a\"b y").await;
    add_message(&t.app, &s1, "user", "wild 50% off").await;
    add_message(&t.app, &s1, "user", "under_score value").await;
    add_message(&t.app, &s1, "user", "lab ab test").await;

    // 双引号按字面量匹配，不被当作 FTS 短语边界。
    let (status, body) = search_for(&t.app, "\"hello\"").await;
    assert_eq!(status, StatusCode::OK, "body={body}");
    assert_eq!(body["messages"].as_array().unwrap().len(), 1, "body={body}");
    assert!(message_snippets(&body)[0].contains("\"hello\""));

    // 含引号的 3 字符短语（内部引号双写转义）正常匹配。
    let (status, body) = search_for(&t.app, "a\"b").await;
    assert_eq!(status, StatusCode::OK, "body={body}");
    assert_eq!(body["messages"].as_array().unwrap().len(), 1, "body={body}");
    assert!(message_snippets(&body)[0].contains("a\"b"));

    // `%` 与 `_` 在 FTS 路径下仍按字面量匹配。
    let (status, body) = search_for(&t.app, "50%").await;
    assert_eq!(status, StatusCode::OK, "body={body}");
    assert_eq!(body["messages"].as_array().unwrap().len(), 1, "body={body}");
    assert!(message_snippets(&body)[0].contains("50%"));

    let (status, body) = search_for(&t.app, "der_s").await;
    assert_eq!(status, StatusCode::OK, "body={body}");
    assert_eq!(body["messages"].as_array().unwrap().len(), 1, "body={body}");
    assert!(message_snippets(&body)[0].contains("under_score"));

    // 短查询回退 LIKE 时 `ab` 按字面量命中。
    let (status, body) = search_for(&t.app, "ab").await;
    assert_eq!(status, StatusCode::OK, "body={body}");
    assert!(
        message_snippets(&body)
            .iter()
            .any(|s| s.contains("lab ab test")),
        "body={body}"
    );

    // FTS 语法注入尝试只作为字面短语查询，不报错也不误命中。
    for injection in [
        "hello\" OR \"*",
        "\" OR 1=1 --",
        "needle* AND (\"hello\")",
        "NEAR(a b)",
        "^hello",
    ] {
        let (status, body) = search_for(&t.app, injection).await;
        assert_eq!(status, StatusCode::OK, "injection={injection} body={body}");
        assert!(
            body["messages"].as_array().unwrap().is_empty(),
            "injection={injection} should match literally: {body}"
        );
    }
}

#[tokio::test]
async fn search_index_syncs_message_and_file_content_updates_and_deletes() {
    let t = new_app().await;
    let (_, s1) = setup_project_session(&t.app, "索引同步会话").await;

    let msg_id = add_message(&t.app, &s1, "user", "message oldtoken here").await;
    let file_id = add_file(&t.app, &s1, "docs/sync.md", "file oldtoken body").await;

    let (status, body) = search_for(&t.app, "oldtoken").await;
    assert_eq!(status, StatusCode::OK, "body={body}");
    assert_eq!(body["messages"].as_array().unwrap().len(), 1, "body={body}");
    assert_eq!(body["files"].as_array().unwrap().len(), 1, "body={body}");

    // 更新消息正文：触发器同步更新 FTS 索引。
    let (status, _, _) = send(
        &t.app,
        req_json(
            Method::PATCH,
            &format!("/api/messages/{msg_id}"),
            &json!({ "content": "message newtoken here" }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    // 更新文件正文。
    let (status, _, _) = send(
        &t.app,
        req_json(
            Method::PATCH,
            &format!("/api/files/{file_id}"),
            &json!({ "content": "file newtoken body" }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    let (status, body) = search_for(&t.app, "oldtoken").await;
    assert_eq!(status, StatusCode::OK, "body={body}");
    assert!(
        body["messages"].as_array().unwrap().is_empty(),
        "body={body}"
    );
    assert!(body["files"].as_array().unwrap().is_empty(), "body={body}");

    let (status, body) = search_for(&t.app, "newtoken").await;
    assert_eq!(status, StatusCode::OK, "body={body}");
    assert_eq!(body["messages"].as_array().unwrap().len(), 1, "body={body}");
    assert_eq!(body["files"].as_array().unwrap().len(), 1, "body={body}");

    // 物理删除（消息与文件）后触发器移除 FTS 条目，不再命中。
    let (status, _, _) = send(&t.app, req_delete(&format!("/api/messages/{msg_id}"))).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    let (status, _, _) = send(&t.app, req_delete(&format!("/api/files/{file_id}"))).await;
    assert_eq!(status, StatusCode::NO_CONTENT);

    let (status, body) = search_for(&t.app, "newtoken").await;
    assert_eq!(status, StatusCode::OK, "body={body}");
    assert!(
        body["messages"].as_array().unwrap().is_empty(),
        "body={body}"
    );
    assert!(body["files"].as_array().unwrap().is_empty(), "body={body}");
}

#[tokio::test]
async fn search_falls_back_to_like_when_fts_tables_are_unavailable() {
    let t = new_app().await;
    let (_, s1) = setup_project_session(&t.app, "回退会话").await;
    let msg_id = add_message(&t.app, &s1, "user", "fallback needle message").await;
    let file_id = add_file(&t.app, &s1, "docs/fallback.md", "fallback needle file").await;
    let pct_id = add_message(&t.app, &s1, "user", "progress 100% done").await;
    add_message(&t.app, &s1, "user", "progress 100 done").await;

    // 删表前：FTS 虚表存在，长查询经 FTS 正常命中消息与文件。
    let fts_tables: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' \
         AND name IN ('messages_fts', 'file_artifacts_fts')",
    )
    .fetch_one(&t.pool)
    .await
    .expect("query fts tables");
    assert_eq!(fts_tables, 2, "migration should create both FTS tables");
    let (status, body) = search_for(&t.app, "needle").await;
    assert_eq!(status, StatusCode::OK, "body={body}");
    assert_eq!(body["messages"].as_array().unwrap().len(), 1, "body={body}");
    assert_eq!(body["files"].as_array().unwrap().len(), 1, "body={body}");

    // 模拟 FTS 索引不可用：移除触发器与虚表，保留业务表。
    for stmt in [
        "DROP TRIGGER IF EXISTS messages_fts_ai",
        "DROP TRIGGER IF EXISTS messages_fts_ad",
        "DROP TRIGGER IF EXISTS messages_fts_au",
        "DROP TRIGGER IF EXISTS file_artifacts_fts_ai",
        "DROP TRIGGER IF EXISTS file_artifacts_fts_ad",
        "DROP TRIGGER IF EXISTS file_artifacts_fts_au",
        "DROP TABLE IF EXISTS messages_fts",
        "DROP TABLE IF EXISTS file_artifacts_fts",
    ] {
        sqlx::query(stmt)
            .execute(&t.pool)
            .await
            .unwrap_or_else(|e| panic!("{stmt}: {e}"));
    }

    let fts_tables: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' \
         AND name IN ('messages_fts', 'file_artifacts_fts')",
    )
    .fetch_one(&t.pool)
    .await
    .expect("query fts tables");
    assert_eq!(fts_tables, 0, "FTS tables should be dropped");
    let (status, body) = search_for(&t.app, "needle").await;
    assert_eq!(status, StatusCode::OK, "body={body}");
    let ids: Vec<&str> = body["messages"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|m| m["message_id"].as_str())
        .collect();
    assert_eq!(ids, vec![msg_id.as_str()], "body={body}");
    let file_ids: Vec<&str> = body["files"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|f| f["file_id"].as_str())
        .collect();
    assert_eq!(file_ids, vec![file_id.as_str()], "body={body}");
    assert!(message_snippets(&body)[0].contains("needle"));
    assert!(file_snippets(&body)[0].contains("needle"));

    // 索引表缺失时每次查询都实时判断并回退 LIKE（无进程级负缓存，不影响其它数据库连接池）；
    // 后续长查询与短查询、`%` / `_` 字面量转义语义保持一致。
    let (status, body) = search_for(&t.app, "needle").await;
    assert_eq!(status, StatusCode::OK, "body={body}");
    assert_eq!(body["messages"].as_array().unwrap().len(), 1, "body={body}");
    assert_eq!(body["files"].as_array().unwrap().len(), 1, "body={body}");

    let (status, body) = search_for(&t.app, "fa").await;
    assert_eq!(status, StatusCode::OK, "body={body}");
    let ids: Vec<&str> = body["messages"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|m| m["message_id"].as_str())
        .collect();
    assert_eq!(ids, vec![msg_id.as_str()], "body={body}");

    let (status, body) = search_for(&t.app, "100%").await;
    assert_eq!(status, StatusCode::OK, "body={body}");
    let ids: Vec<&str> = body["messages"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|m| m["message_id"].as_str())
        .collect();
    assert_eq!(ids, vec![pct_id.as_str()], "body={body}");
}

#[tokio::test]
async fn search_skips_streaming_rows_until_final_status() {
    let t = new_app().await;
    let (_, sid) = setup_project_session(&t.app, "流式索引").await;
    sqlx::query(
        "INSERT INTO messages (id, session_id, seq, role, content, status, created_at) \
         VALUES ('msg_stream_idx', ?, 1, 'agent', 'streamneedle partial', 'streaming', '2026-01-01T00:00:00Z')",
    )
    .bind(&sid)
    .execute(&t.pool)
    .await
    .expect("insert streaming message");
    sqlx::query(
        "INSERT INTO file_artifacts (id, session_id, name, path, language, size_bytes, summary, content, status, created_at) \
         VALUES ('fil_stream_idx', ?, 'a.md', 'docs/a.md', 'markdown', 24, '', 'filestreamneedle partial', 'streaming', '2026-01-01T00:00:00Z')",
    )
    .bind(&sid)
    .execute(&t.pool)
    .await
    .expect("insert streaming file");

    // 流式中的消息 / 文件不进入 FTS 索引，也不被搜索返回（FTS 与 LIKE 两条路径口径一致）。
    for query in ["streamneedle", "filestreamneedle", "st"] {
        let (status, body) = search_for(&t.app, query).await;
        assert_eq!(status, StatusCode::OK, "query={query} body={body}");
        assert!(
            body["messages"].as_array().unwrap().is_empty(),
            "query={query} body={body}"
        );
        assert!(
            body["files"].as_array().unwrap().is_empty(),
            "query={query} body={body}"
        );
    }

    // 进度更新仍保持 streaming 状态：不写索引，仍不可检索。
    sqlx::query(
        "UPDATE messages SET content = 'streamneedle progress' WHERE id = 'msg_stream_idx'",
    )
    .execute(&t.pool)
    .await
    .expect("update streaming progress");
    let (status, body) = search_for(&t.app, "streamneedle").await;
    assert_eq!(status, StatusCode::OK);
    assert!(
        body["messages"].as_array().unwrap().is_empty(),
        "body={body}"
    );

    // 转为终态后写入索引；之后终态内容更新同步重新索引。
    sqlx::query(
        "UPDATE messages SET content = 'streamneedle final', status = 'done' WHERE id = 'msg_stream_idx'",
    )
    .execute(&t.pool)
    .await
    .expect("finalize message");
    sqlx::query(
        "UPDATE file_artifacts SET content = 'filestreamneedle final', status = 'done' WHERE id = 'fil_stream_idx'",
    )
    .execute(&t.pool)
    .await
    .expect("finalize file");

    let (status, body) = search_for(&t.app, "streamneedle").await;
    assert_eq!(status, StatusCode::OK, "body={body}");
    assert_eq!(body["messages"].as_array().unwrap().len(), 1, "body={body}");
    let (status, body) = search_for(&t.app, "filestreamneedle").await;
    assert_eq!(status, StatusCode::OK, "body={body}");
    assert_eq!(body["files"].as_array().unwrap().len(), 1, "body={body}");

    sqlx::query("UPDATE messages SET content = 'streamneedle changed' WHERE id = 'msg_stream_idx'")
        .execute(&t.pool)
        .await
        .expect("update final message");
    let (_, body) = search_for(&t.app, "changed").await;
    assert_eq!(body["messages"].as_array().unwrap().len(), 1, "body={body}");
    let (_, body) = search_for(&t.app, "final").await;
    assert!(
        body["messages"].as_array().unwrap().is_empty(),
        "stale index entry: {body}"
    );
}
