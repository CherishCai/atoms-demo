//! REST API 集成测试：健康检查、Agent 角色、Projects / Sessions / Messages / Tasks / Files / Steps 的
//! CRUD、校验错误、级联删除与 404 兜底。使用内存 SQLite，不依赖 Docker 或外部服务。

mod common;

use axum::body::Body;
use axum::http::{Method, Request, StatusCode};
use common::*;
use serde_json::json;

#[tokio::test]
async fn root_and_health_expose_service_metadata() {
    let t = new_app().await;

    let (status, _, body) = send(&t.app, req_get("/")).await;
    assert_eq!(status, StatusCode::OK);
    let root = parse_json(&body);
    assert_eq!(root["service"], "multiagent-backend");
    assert_eq!(root["api_base"], "/api");

    let (status, _, body) = send(&t.app, req_get("/api/health")).await;
    assert_eq!(status, StatusCode::OK);
    let health = parse_json(&body);
    assert_eq!(health["status"], "ok");
    assert_eq!(health["db_ok"], true);
    assert_eq!(health["service"], "multiagent-backend");
    assert_eq!(health["llm_enabled"], false);
    assert_eq!(health["llm_mode"], "mock");
    assert!(health["llm_model"].is_null());
    assert_eq!(health["sandbox_runtime"], "simulated");
    assert_eq!(health["sandbox_enabled"], false);
    assert_eq!(health["sandbox_network_enabled"], false);
    assert_eq!(health["sandbox_image"], "rust:1-bookworm");
}

#[tokio::test]
async fn agents_endpoint_lists_five_roles() {
    let t = new_app().await;
    let (status, _, body) = send(&t.app, req_get("/api/agents")).await;
    assert_eq!(status, StatusCode::OK);
    let agents = parse_json(&body);
    let list = agents.as_array().expect("agents array");
    assert_eq!(list.len(), 5);
    let ids: Vec<&str> = list.iter().map(|a| a["id"].as_str().unwrap()).collect();
    assert_eq!(ids, vec!["lead", "research", "writer", "coder", "reviewer"]);
    assert_eq!(list[0]["personName"], "Mike");
    assert_eq!(list[3]["personName"], "Alex");
    assert!(list[0].get("person_name").is_none());
    assert_eq!(list[1]["status"], "idle");
}

#[tokio::test]
async fn config_endpoint_exposes_runtime_settings_for_the_frontend() {
    let t = new_app().await;
    let (status, _, body) = send(&t.app, req_get("/api/config")).await;
    assert_eq!(status, StatusCode::OK);
    let config = parse_json(&body);
    assert_eq!(config["API_BASE_URL"], "http://127.0.0.1:8080");
    // 默认留空：前端据此使用本地 mock AG-UI 事件流。
    assert_eq!(config["AGUI_ENDPOINT"], "");
}

#[tokio::test]
async fn projects_crud_and_validation() {
    let t = new_app().await;

    // Create
    let (status, _, body) = send(
        &t.app,
        req_json(
            Method::POST,
            "/api/projects",
            &json!({ "name": " 多智能体协作 ", "description": "端到端测试" }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let project = parse_json(&body);
    let pid = str_field(&project, "id");
    assert!(pid.starts_with("prj_"));
    assert_eq!(project["name"], "多智能体协作");
    assert_eq!(project["description"], "端到端测试");

    // List
    let (status, _, body) = send(&t.app, req_get("/api/projects")).await;
    assert_eq!(status, StatusCode::OK);
    let list = parse_json(&body);
    assert_eq!(list.as_array().unwrap().len(), 1);

    // Get
    let (status, _, body) = send(&t.app, req_get(&format!("/api/projects/{pid}"))).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(parse_json(&body)["id"], pid);

    // Update
    let (status, _, body) = send(
        &t.app,
        req_json(
            Method::PATCH,
            &format!("/api/projects/{pid}"),
            &json!({ "name": "新名称" }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let updated = parse_json(&body);
    assert_eq!(updated["name"], "新名称");
    assert_eq!(updated["description"], "端到端测试");

    // Blank name is rejected
    let (status, _, body) = send(
        &t.app,
        req_json(Method::POST, "/api/projects", &json!({ "name": "   " })),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    let err = parse_json(&body);
    assert_eq!(err["error"]["code"], "bad_request");
    assert_eq!(err["error"]["message"], "project name is required");

    // Delete → 204, then 404
    let (status, _, _) = send(&t.app, req_delete(&format!("/api/projects/{pid}"))).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    let (status, _, body) = send(&t.app, req_get(&format!("/api/projects/{pid}"))).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let err = parse_json(&body);
    assert_eq!(err["error"]["code"], "not_found");
    assert!(err["error"]["message"].as_str().unwrap().contains(&pid));
}

#[tokio::test]
async fn sessions_crud_filtering_and_status_validation() {
    let t = new_app().await;
    let pid = create_project(&t.app, "项目A").await;
    let other_pid = create_project(&t.app, "项目B").await;

    // Create session
    let (status, _, body) = send(
        &t.app,
        req_json(
            Method::POST,
            "/api/sessions",
            &json!({ "project_id": pid, "title": "第一轮协作" }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let session = parse_json(&body);
    let sid = str_field(&session, "id");
    assert!(sid.starts_with("ses_"));
    assert_eq!(session["status"], "idle");
    assert_eq!(session["title"], "第一轮协作");
    assert_eq!(session["project_id"], pid);

    // Default title when omitted/blank
    let (status, _, body) = send(
        &t.app,
        req_json(
            Method::POST,
            "/api/sessions",
            &json!({ "project_id": other_pid }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    assert_eq!(parse_json(&body)["title"], "新的协作会话");

    // Unknown project → 404
    let (status, _, _) = send(
        &t.app,
        req_json(
            Method::POST,
            "/api/sessions",
            &json!({ "project_id": "prj_missing" }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);

    // Filter by project
    let (status, _, body) = send(&t.app, req_get(&format!("/api/sessions?project_id={pid}"))).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(parse_json(&body).as_array().unwrap().len(), 1);
    let (status, _, body) = send(&t.app, req_get(&format!("/api/projects/{pid}/sessions"))).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(parse_json(&body).as_array().unwrap().len(), 1);
    let (status, _, body) = send(&t.app, req_get("/api/sessions")).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(parse_json(&body).as_array().unwrap().len(), 2);

    // Update title only; status is read-only and remains idle.
    let (status, _, body) = send(
        &t.app,
        req_json(
            Method::PATCH,
            &format!("/api/sessions/{sid}"),
            &json!({ "title": "改名" }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let updated = parse_json(&body);
    assert_eq!(updated["title"], "改名");
    assert_eq!(updated["status"], "idle");

    // Non-empty status cannot be written through PATCH (would desync active_runs).
    for requested in ["running", "done", "bogus"] {
        let (status, _, body) = send(
            &t.app,
            req_json(
                Method::PATCH,
                &format!("/api/sessions/{sid}"),
                &json!({ "title": "不应生效", "status": requested }),
            ),
        )
        .await;
        assert_eq!(
            status,
            StatusCode::BAD_REQUEST,
            "status={requested} body={}",
            String::from_utf8_lossy(&body)
        );
        assert_eq!(parse_json(&body)["error"]["code"], "bad_request");
    }
    let (_, _, body) = send(&t.app, req_get(&format!("/api/sessions/{sid}"))).await;
    let session = parse_json(&body);
    assert_eq!(session["status"], "idle");
    assert_eq!(session["title"], "改名");

    // Empty status is treated as absent and title still updates.
    let (status, _, body) = send(
        &t.app,
        req_json(
            Method::PATCH,
            &format!("/api/sessions/{sid}"),
            &json!({ "title": "再次改名", "status": "" }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let updated = parse_json(&body);
    assert_eq!(updated["title"], "再次改名");
    assert_eq!(updated["status"], "idle");

    // Delete → 204, then 404
    let (status, _, _) = send(&t.app, req_delete(&format!("/api/sessions/{sid}"))).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    let (status, _, _) = send(&t.app, req_get(&format!("/api/sessions/{sid}"))).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn session_title_endpoint_generates_direct_and_fallback_titles() {
    let t = new_app().await;
    let pid = create_project(&t.app, "标题项目").await;
    let sid = create_session(&t.app, &pid, "新的协作会话").await;

    // 没有 prompt 且没有用户消息 → 400
    let (status, _, body) = send(
        &t.app,
        req_json(
            Method::POST,
            &format!("/api/sessions/{sid}/title"),
            &json!({}),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(
        parse_json(&body)["error"]["message"],
        "prompt is required (or add a user message first)"
    );

    // 未知会话 → 404
    let (status, _, body) = send(
        &t.app,
        req_json(
            Method::POST,
            "/api/sessions/ses_missing/title",
            &json!({ "prompt": "做一个工作台" }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(parse_json(&body)["error"]["code"], "not_found");

    // ≤ 10 个词：规范化空白后直接取消息，并持久化到会话
    let (status, _, body) = send(
        &t.app,
        req_json(
            Method::POST,
            &format!("/api/sessions/{sid}/title"),
            &json!({ "prompt": "  做一个工作台  " }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let result = parse_json(&body);
    assert_eq!(result["session_id"], sid);
    assert_eq!(result["title"], "做一个工作台");
    assert_eq!(result["source"], "message");
    let (_, _, body) = send(&t.app, req_get(&format!("/api/sessions/{sid}"))).await;
    assert_eq!(parse_json(&body)["title"], "做一个工作台");

    // > 10 个词且未启用模型：回退本地规则（≤ 9 个词、≤ 24 个字符）
    let (status, _, body) = send(
        &t.app,
        req_json(
            Method::POST,
            &format!("/api/sessions/{sid}/title"),
            &json!({ "prompt": "帮我做一个 Rust + React 的多智能体协作工作台" }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let result = parse_json(&body);
    assert_eq!(result["source"], "fallback");
    assert_eq!(result["title"], "Rust React 多智能体协作工");
    let title = result["title"].as_str().unwrap();
    assert!(title.chars().count() <= 24);
    assert!(multiagent_backend::title::count_words(title) <= 9);

    // 未显式传 prompt：取会话第一条 user 消息生成标题
    let (status, _, _) = send(
        &t.app,
        req_json(
            Method::POST,
            &format!("/api/sessions/{sid}/messages"),
            &json!({ "role": "user", "content": "关注 React 性能优化" }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let (status, _, body) = send(
        &t.app,
        req_json(
            Method::POST,
            &format!("/api/sessions/{sid}/title"),
            &json!({}),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let result = parse_json(&body);
    assert_eq!(result["title"], "关注 React 性能优化");
    assert_eq!(result["source"], "message");
    let (_, _, body) = send(&t.app, req_get(&format!("/api/sessions/{sid}"))).await;
    assert_eq!(parse_json(&body)["title"], "关注 React 性能优化");
}

#[tokio::test]
async fn messages_crud_roles_and_status_validation() {
    let t = new_app().await;
    let pid = create_project(&t.app, "项目").await;
    let sid = create_session(&t.app, &pid, "消息测试").await;

    // Create user message
    let (status, _, body) = send(
        &t.app,
        req_json(
            Method::POST,
            &format!("/api/sessions/{sid}/messages"),
            &json!({ "role": "user", "content": "帮我做一个工作台" }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let msg = parse_json(&body);
    let mid = str_field(&msg, "id");
    assert!(mid.starts_with("msg_"));
    assert_eq!(msg["seq"], 1);
    assert_eq!(msg["status"], "done");
    assert_eq!(msg["content"], "帮我做一个工作台");

    // Create agent question card with structured payload
    let (status, _, body) = send(
        &t.app,
        req_json(
            Method::POST,
            &format!("/api/sessions/{sid}/messages"),
            &json!({
                "role": "agent",
                "agent_id": "lead",
                "kind": "question",
                "content": "请确认",
                "run_ref": "run_1",
                "question": { "prompt": "优先交付什么？", "status": "waiting" }
            }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let qmsg = parse_json(&body);
    assert_eq!(qmsg["seq"], 2);
    assert_eq!(qmsg["kind"], "question");
    assert_eq!(qmsg["question"]["status"], "waiting");
    let qid = str_field(&qmsg, "id");

    // Invalid role → 400
    let (status, _, body) = send(
        &t.app,
        req_json(
            Method::POST,
            &format!("/api/sessions/{sid}/messages"),
            &json!({ "role": "robot", "content": "x" }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(
        parse_json(&body)["error"]["message"],
        "role must be user | agent | system"
    );

    // List in seq order
    let (status, _, body) = send(&t.app, req_get(&format!("/api/sessions/{sid}/messages"))).await;
    assert_eq!(status, StatusCode::OK);
    let list = parse_json(&body);
    assert_eq!(list.as_array().unwrap().len(), 2);
    assert_eq!(list[0]["seq"], 1);
    assert_eq!(list[1]["seq"], 2);

    // Update content & status
    let (status, _, body) = send(
        &t.app,
        req_json(
            Method::PATCH,
            &format!("/api/messages/{qid}"),
            &json!({ "content": "已确认", "status": "done" }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let updated = parse_json(&body);
    assert_eq!(updated["content"], "已确认");
    assert_eq!(updated["question"]["prompt"], "优先交付什么？");

    // Invalid status → 400
    let (status, _, _) = send(
        &t.app,
        req_json(
            Method::PATCH,
            &format!("/api/messages/{mid}"),
            &json!({ "status": "weird" }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);

    // Delete → 204, then 404
    let (status, _, _) = send(&t.app, req_delete(&format!("/api/messages/{mid}"))).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    let (status, _, _) = send(&t.app, req_delete(&format!("/api/messages/{mid}"))).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn tasks_crud_defaults_and_status_validation() {
    let t = new_app().await;
    let pid = create_project(&t.app, "项目").await;
    let sid = create_session(&t.app, &pid, "任务测试").await;

    let (status, _, body) = send(
        &t.app,
        req_json(
            Method::POST,
            &format!("/api/sessions/{sid}/tasks"),
            &json!({ "title": "调研背景", "description": "梳理约束", "assignee_agent_id": "research" }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let task = parse_json(&body);
    let tid = str_field(&task, "id");
    assert!(tid.starts_with("tsk_"));
    assert_eq!(task["seq"], 1);
    assert_eq!(task["status"], "pending");
    assert_eq!(task["assignee_agent_id"], "research");

    // Explicit seq is honored; next default seq continues from max
    let (status, _, body) = send(
        &t.app,
        req_json(
            Method::POST,
            &format!("/api/sessions/{sid}/tasks"),
            &json!({ "title": "评审", "assignee_agent_id": "reviewer", "seq": 10 }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    assert_eq!(parse_json(&body)["seq"], 10);

    // Update status & result
    let (status, _, body) = send(
        &t.app,
        req_json(
            Method::PATCH,
            &format!("/api/tasks/{tid}"),
            &json!({ "status": "in_progress" }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(parse_json(&body)["status"], "in_progress");

    let (status, _, body) = send(
        &t.app,
        req_json(
            Method::PATCH,
            &format!("/api/tasks/{tid}"),
            &json!({ "status": "done", "result": "已完成调研" }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let done = parse_json(&body);
    assert_eq!(done["status"], "done");
    assert_eq!(done["result"], "已完成调研");

    // Invalid status → 400
    let (status, _, _) = send(
        &t.app,
        req_json(
            Method::PATCH,
            &format!("/api/tasks/{tid}"),
            &json!({ "status": "finished" }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);

    // List sorted by seq
    let (status, _, body) = send(&t.app, req_get(&format!("/api/sessions/{sid}/tasks"))).await;
    assert_eq!(status, StatusCode::OK);
    let list = parse_json(&body);
    assert_eq!(list.as_array().unwrap().len(), 2);
    assert_eq!(list[0]["seq"], 1);
    assert_eq!(list[1]["seq"], 10);

    // Delete → 204, then 404
    let (status, _, _) = send(&t.app, req_delete(&format!("/api/tasks/{tid}"))).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    let (status, _, _) = send(&t.app, req_delete(&format!("/api/tasks/{tid}"))).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn files_crud_language_inference_and_size() {
    let t = new_app().await;
    let pid = create_project(&t.app, "项目").await;
    let sid = create_session(&t.app, &pid, "文件测试").await;

    let (status, _, body) = send(
        &t.app,
        req_json(
            Method::POST,
            &format!("/api/sessions/{sid}/files"),
            &json!({
                "name": "调研报告.md",
                "path": "docs/调研报告.md",
                "agent_id": "research",
                "summary": "调研结论",
                "content": "# 调研报告\n内容"
            }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let file = parse_json(&body);
    let fid = str_field(&file, "id");
    assert!(fid.starts_with("fil_"));
    assert_eq!(file["language"], "markdown");
    assert_eq!(file["status"], "done");
    assert_eq!(file["size_bytes"], "# 调研报告\n内容".len() as i64);

    // Explicit language and rust file
    let (status, _, body) = send(
        &t.app,
        req_json(
            Method::POST,
            &format!("/api/sessions/{sid}/files"),
            &json!({ "name": "main.rs", "path": "src/main.rs", "content": "fn main() {}" }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    assert_eq!(parse_json(&body)["language"], "rust");

    // Get & list
    let (status, _, body) = send(&t.app, req_get(&format!("/api/files/{fid}"))).await;
    assert_eq!(status, StatusCode::OK);
    let fetched = parse_json(&body);
    assert_eq!(fetched["content"], "# 调研报告\n内容");
    let (status, _, body) = send(&t.app, req_get(&format!("/api/sessions/{sid}/files"))).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(parse_json(&body).as_array().unwrap().len(), 2);

    // File with unknown task_id → 404
    let (status, _, _) = send(
        &t.app,
        req_json(
            Method::POST,
            &format!("/api/sessions/{sid}/files"),
            &json!({ "name": "x.md", "path": "docs/x.md", "task_id": "tsk_missing" }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);

    // Delete → 204, then 404
    let (status, _, _) = send(&t.app, req_delete(&format!("/api/files/{fid}"))).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    let (status, _, _) = send(&t.app, req_get(&format!("/api/files/{fid}"))).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn create_file_validates_content_and_computes_size_server_side() {
    let t = new_app().await;
    let pid = create_project(&t.app, "项目").await;
    let sid = create_session(&t.app, &pid, "文件校验").await;

    // 客户端传入的 size_bytes 被忽略，由服务端按实际正文计算。
    let (status, _, body) = send(
        &t.app,
        req_json(
            Method::POST,
            &format!("/api/sessions/{sid}/files"),
            &json!({
                "name": "note.txt",
                "path": "note.txt",
                "content": "你好world",
                "size_bytes": 999_999
            }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let file = parse_json(&body);
    assert_eq!(file["size_bytes"], "你好world".len() as i64);
    let (_, _, body) = send(
        &t.app,
        req_get(&format!("/api/files/{}", str_field(&file, "id"))),
    )
    .await;
    assert_eq!(parse_json(&body)["size_bytes"], "你好world".len() as i64);

    // 同会话同路径重复创建返回 409 conflict，且不追加文件 / 版本。
    let (status, _, body) = send(
        &t.app,
        req_json(
            Method::POST,
            &format!("/api/sessions/{sid}/files"),
            &json!({ "name": "note.txt", "path": "note.txt", "content": "重复" }),
        ),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::CONFLICT,
        "dup body={}",
        String::from_utf8_lossy(&body)
    );
    let payload = parse_json(&body);
    assert_eq!(payload["error"]["code"], "conflict");
    assert!(
        payload["error"]["message"]
            .as_str()
            .unwrap_or("")
            .contains("文件路径已存在"),
        "unexpected error message: {payload}"
    );

    // 超长正文返回 400，且不落库。
    let huge = "x".repeat(500_001);
    let (status, _, body) = send(
        &t.app,
        req_json(
            Method::POST,
            &format!("/api/sessions/{sid}/files"),
            &json!({ "name": "huge.txt", "path": "huge.txt", "content": huge }),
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
    let (_, _, body) = send(&t.app, req_get(&format!("/api/sessions/{sid}/files"))).await;
    assert_eq!(parse_json(&body).as_array().unwrap().len(), 1);

    // 请求体超过 4MB 时由路由 body limit 拒绝（413）。
    let oversized = "y".repeat(4 * 1024 * 1024 + 1024);
    let (status, _, _) = send(
        &t.app,
        req_json(
            Method::POST,
            &format!("/api/sessions/{sid}/files"),
            &json!({ "name": "big.txt", "path": "big.txt", "content": oversized }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::PAYLOAD_TOO_LARGE);
}

#[tokio::test]
async fn create_file_normalizes_and_rejects_invalid_names_and_paths() {
    let t = new_app().await;
    let pid = create_project(&t.app, "项目").await;
    let sid = create_session(&t.app, &pid, "路径校验").await;

    // 规范化：trim、反斜杠转正斜杠、去除 `.` 与重复空段。
    let (status, _, body) = send(
        &t.app,
        req_json(
            Method::POST,
            &format!("/api/sessions/{sid}/files"),
            &json!({
                "name": "  report.md  ",
                "path": " ./docs//sub\\report.md ",
                "content": "# report"
            }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "body={body:?}");
    let file = parse_json(&body);
    assert_eq!(file["name"], "report.md");
    assert_eq!(file["path"], "docs/sub/report.md");
    assert_eq!(file["language"], "markdown");

    // 规范化后同路径再次创建返回 409。
    let (status, _, _) = send(
        &t.app,
        req_json(
            Method::POST,
            &format!("/api/sessions/{sid}/files"),
            &json!({ "name": "report.md", "path": "docs/sub/report.md", "content": "dup" }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT);

    // 非法 name / path 统一返回 400 且不落库。
    let invalid_cases = [
        json!({ "name": "a.md", "path": "../escape.md" }),
        json!({ "name": "a.md", "path": "docs/../../escape.md" }),
        json!({ "name": "a.md", "path": "/abs/a.md" }),
        json!({ "name": "a.md", "path": "C:\\Windows\\a.md" }),
        json!({ "name": "bad/name.md", "path": "docs/bad.md" }),
        json!({ "name": "..", "path": "docs/ok.md" }),
        json!({ "name": "a\u{0007}.md", "path": "docs/a.md" }),
        json!({ "name": "a.md", "path": "docs/a\u{0000}.md" }),
        json!({ "name": "   ", "path": "docs/a.md" }),
        json!({ "name": "a.md", "path": "   " }),
    ];
    for body in invalid_cases {
        let (status, _, resp) = send(
            &t.app,
            req_json(Method::POST, &format!("/api/sessions/{sid}/files"), &body),
        )
        .await;
        assert_eq!(
            status,
            StatusCode::BAD_REQUEST,
            "body={body} resp={}",
            String::from_utf8_lossy(&resp)
        );
        assert_eq!(parse_json(&resp)["error"]["code"], "bad_request");
    }
    let (_, _, body) = send(&t.app, req_get(&format!("/api/sessions/{sid}/files"))).await;
    assert_eq!(parse_json(&body).as_array().unwrap().len(), 1);
}

#[tokio::test]
async fn steps_list_and_delete_returns_not_found_for_missing_step() {
    let t = new_app().await;
    let pid = create_project(&t.app, "项目").await;
    let sid = create_session(&t.app, &pid, "步骤测试").await;

    let step = multiagent_backend::models::ProcessStep {
        id: "stp_run_t_decompose".to_string(),
        session_id: sid.clone(),
        seq: 1,
        key: "decompose".to_string(),
        title: "主控拆解".to_string(),
        detail: "拆解".to_string(),
        agent_id: "lead".to_string(),
        status: "pending".to_string(),
        created_at: multiagent_backend::repo::now_iso(),
        updated_at: multiagent_backend::repo::now_iso(),
    };
    multiagent_backend::repo::insert_step(&t.pool, &step)
        .await
        .expect("insert step");

    let (status, _, body) = send(&t.app, req_get(&format!("/api/sessions/{sid}/steps"))).await;
    assert_eq!(status, StatusCode::OK);
    let list = parse_json(&body);
    assert_eq!(list.as_array().unwrap().len(), 1);
    assert_eq!(list[0]["key"], "decompose");

    let (status, _, _) = send(&t.app, req_delete("/api/steps/stp_run_t_decompose")).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    let (status, _, body) = send(&t.app, req_delete("/api/steps/stp_run_t_decompose")).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(parse_json(&body)["error"]["code"], "not_found");
}

#[tokio::test]
async fn deleting_project_cascades_sessions_and_children() {
    let t = new_app().await;
    let pid = create_project(&t.app, "级联项目").await;
    let sid = create_session(&t.app, &pid, "级联会话").await;

    let (_, _, body) = send(
        &t.app,
        req_json(
            Method::POST,
            &format!("/api/sessions/{sid}/messages"),
            &json!({ "role": "user", "content": "hi" }),
        ),
    )
    .await;
    assert_eq!(parse_json(&body)["seq"], 1);

    let (_, _, body) = send(
        &t.app,
        req_json(
            Method::POST,
            &format!("/api/sessions/{sid}/tasks"),
            &json!({ "title": "t", "assignee_agent_id": "research" }),
        ),
    )
    .await;
    let tid = str_field(&parse_json(&body), "id");

    let (_, _, body) = send(
        &t.app,
        req_json(
            Method::POST,
            &format!("/api/sessions/{sid}/files"),
            &json!({ "name": "a.md", "path": "docs/a.md", "content": "x" }),
        ),
    )
    .await;
    let fid = str_field(&parse_json(&body), "id");

    let step = multiagent_backend::models::ProcessStep {
        id: "stp_run_c_decompose".to_string(),
        session_id: sid.clone(),
        seq: 1,
        key: "decompose".to_string(),
        title: "主控拆解".to_string(),
        detail: "拆解".to_string(),
        agent_id: "lead".to_string(),
        status: "pending".to_string(),
        created_at: multiagent_backend::repo::now_iso(),
        updated_at: multiagent_backend::repo::now_iso(),
    };
    multiagent_backend::repo::insert_step(&t.pool, &step)
        .await
        .expect("insert step");

    let (status, _, _) = send(&t.app, req_delete(&format!("/api/projects/{pid}"))).await;
    assert_eq!(status, StatusCode::NO_CONTENT);

    // Session and all children are gone.
    let (status, _, _) = send(&t.app, req_get(&format!("/api/sessions/{sid}"))).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let (_, _, body) = send(&t.app, req_get(&format!("/api/sessions/{sid}/messages"))).await;
    assert_eq!(parse_json(&body)["error"]["code"], "not_found");
    let (status, _, _) = send(&t.app, req_delete(&format!("/api/tasks/{tid}"))).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let (status, _, _) = send(&t.app, req_get(&format!("/api/files/{fid}"))).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let (status, _, _) = send(&t.app, req_delete("/api/steps/stp_run_c_decompose")).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn unknown_route_returns_unified_not_found_payload() {
    let t = new_app().await;
    let (status, _, body) = send(&t.app, req_get("/api/does-not-exist")).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let err = parse_json(&body);
    assert_eq!(err["error"]["code"], "not_found");
    assert_eq!(err["error"]["message"], "route not found");
}

// create_project / create_session 复用 common 中的公共准备辅助。

#[tokio::test]
async fn custom_ids_are_validated_and_message_seq_is_unique() {
    let t = new_app().await;

    // 自定义项目 / 会话 id 只允许字母、数字、下划线与连字符。
    let (status, _, _) = send(
        &t.app,
        req_json(
            Method::POST,
            "/api/projects",
            &json!({ "id": "../evil", "name": "非法项目" }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);

    let pid = create_project(&t.app, "ID 校验项目").await;
    let (status, _, _) = send(
        &t.app,
        req_json(
            Method::POST,
            "/api/sessions",
            &json!({ "id": "../evil", "project_id": pid }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    let (status, _, _) = send(
        &t.app,
        req_json(
            Method::POST,
            "/api/sessions",
            &json!({ "id": "a/b", "project_id": pid }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    // 短 id / 低多样性 id 不能作为预览能力凭证。
    for weak in ["demo", "aaaaaaaaaaaa", "ses_1"] {
        let (status, _, _) = send(
            &t.app,
            req_json(
                Method::POST,
                "/api/sessions",
                &json!({ "id": weak, "project_id": pid }),
            ),
        )
        .await;
        assert_eq!(
            status,
            StatusCode::BAD_REQUEST,
            "weak session id {weak} should be rejected"
        );
    }

    let (status, _, body) = send(
        &t.app,
        req_json(
            Method::POST,
            "/api/sessions",
            &json!({ "id": "ses_custom-1", "project_id": pid }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let sid = str_field(&parse_json(&body), "id");
    assert_eq!(sid, "ses_custom-1");

    // 顺序分配 seq：两条消息分别获得 1、2。
    for content in ["第一条", "第二条"] {
        let (status, _, body) = send(
            &t.app,
            req_json(
                Method::POST,
                &format!("/api/sessions/{sid}/messages"),
                &json!({ "role": "user", "content": content }),
            ),
        )
        .await;
        assert_eq!(status, StatusCode::CREATED);
        let _ = body;
    }
    let (_, _, body) = send(&t.app, req_get(&format!("/api/sessions/{sid}/messages"))).await;
    let messages = parse_json(&body);
    let seqs: Vec<i64> = messages
        .as_array()
        .unwrap()
        .iter()
        .map(|m| m["seq"].as_i64().unwrap())
        .collect();
    assert_eq!(seqs, vec![1, 2]);

    // 唯一索引阻止重复 seq。
    let dup = sqlx::query(
        "INSERT INTO messages (id, session_id, seq, role, content, status, created_at) VALUES ('msg_dup', ?, 1, 'user', '重复', 'done', '2026-01-01T00:00:00Z')",
    )
    .bind(&sid)
    .execute(&t.pool)
    .await;
    assert!(dup.is_err(), "同一会话重复 seq 应被唯一索引拒绝");
}

#[tokio::test]
async fn cors_defaults_to_same_origin_only() {
    let t = new_app().await;
    let req = Request::builder()
        .method(Method::GET)
        .uri("/api/health")
        .header("origin", "http://evil.example")
        .body(Body::empty())
        .expect("build request");
    let (status, headers, _) = send(&t.app, req).await;
    assert_eq!(status, StatusCode::OK);
    assert!(
        headers.get("access-control-allow-origin").is_none(),
        "default config must not allow cross-origin requests"
    );
}

#[tokio::test]
async fn health_reports_degraded_when_database_unavailable() {
    let t = new_app().await;
    t.pool.close().await;
    let (status, _, body) = send(&t.app, req_get("/api/health")).await;
    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
    let health = parse_json(&body);
    assert_eq!(health["status"], "degraded");
    assert_eq!(health["db_ok"], false);
}

#[tokio::test]
async fn health_bypasses_fresh_cache_and_returns_degraded_after_pool_closed() {
    let t = new_app().await;
    // 先成功探测一次，写入 30s TTL 的新鲜缓存。
    let (status, _, body) = send(&t.app, req_get("/api/health")).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(parse_json(&body)["db_ok"], true);

    // 连接池关闭后必须立即返回 degraded，不能命中仍新鲜的成功缓存。
    t.pool.close().await;
    let (status, _, body) = send(&t.app, req_get("/api/health")).await;
    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
    let health = parse_json(&body);
    assert_eq!(health["status"], "degraded");
    assert_eq!(health["db_ok"], false);
}

#[tokio::test]
async fn health_live_endpoint_reports_ok_without_database_access() {
    let t = new_app().await;

    // 存活探针：数据库可用时返回 200 {"status":"ok"}。
    let (status, _, body) = send(&t.app, req_get("/api/health/live")).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(parse_json(&body), json!({ "status": "ok" }));

    // 数据库不可用时存活探针仍应返回 ok（不访问数据库）。
    t.pool.close().await;
    let (status, _, body) = send(&t.app, req_get("/api/health/live")).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(parse_json(&body), json!({ "status": "ok" }));

    // 同时深健康检查仍能感知数据库不可用。
    let (status, _, body) = send(&t.app, req_get("/api/health")).await;
    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(parse_json(&body)["status"], "degraded");
}

#[tokio::test]
async fn health_keeps_contract_across_repeated_calls() {
    let t = new_app().await;
    let (status, _, first_body) = send(&t.app, req_get("/api/health")).await;
    assert_eq!(status, StatusCode::OK);
    let first = parse_json(&first_body);
    assert_eq!(first["status"], "ok");
    assert_eq!(first["db_ok"], true);
    assert_eq!(first["service"], "multiagent-backend");

    // 短 TTL 缓存下重复调用保持相同响应契约。
    let (status, _, second_body) = send(&t.app, req_get("/api/health")).await;
    assert_eq!(status, StatusCode::OK);
    let second = parse_json(&second_body);
    assert_eq!(second["status"], "ok");
    assert_eq!(second["db_ok"], true);
    assert_eq!(second["service"], "multiagent-backend");
    assert!(second["llm_model"].is_null());
    assert_eq!(second["sandbox_runtime"], "simulated");
}

#[tokio::test]
async fn delete_session_returns_conflict_while_session_lock_is_held() {
    let t = new_app().await;
    let (_, _, body) = send(
        &t.app,
        req_json(Method::POST, "/api/projects", &json!({ "name": "锁测试" })),
    )
    .await;
    let pid = str_field(&parse_json(&body), "id");
    let (_, _, body) = send(
        &t.app,
        req_json(
            Method::POST,
            "/api/sessions",
            &json!({ "project_id": pid, "title": "锁测试会话" }),
        ),
    )
    .await;
    let sid = str_field(&parse_json(&body), "id");

    let held = multiagent_backend::sandbox::acquire_session_lock(&sid).await;
    let (status, _, _) = send(&t.app, req_delete(&format!("/api/sessions/{sid}"))).await;
    assert_eq!(status, StatusCode::CONFLICT);
    drop(held);
    let (status, _, _) = send(&t.app, req_delete(&format!("/api/sessions/{sid}"))).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
}
