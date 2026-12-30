//! 运维平台能力集成测试：并发上限（活跃会话 / 沙箱后台任务）与 `GET /api/metrics`。
//!
//! 所有测试共享进程级全局活跃运行注册表与后台任务计数，因此用文件内互斥锁串行执行，
//! 并在结束时取消 / 释放占用，避免互相干扰。不依赖真实容器与真实 LLM。

mod common;

use std::time::Duration;

use axum::body::Body;
use axum::http::{Method, Request, StatusCode};
use common::*;
use multiagent_backend::orchestrator;
use multiagent_backend::sandbox;
use serde_json::{Value, json};
use tower::ServiceExt;

/// 串行化本测试文件内的用例，避免进程级全局状态互相污染。
static TEST_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

fn agui_request(session_id: &str, prompt: &str) -> Request<Body> {
    Request::builder()
        .method(Method::POST)
        .uri(format!("/api/ag-ui/sessions/{session_id}/stream"))
        .header("content-type", "application/json")
        .header("accept", "text/event-stream")
        .body(Body::from(
            json!({
                "threadId": session_id,
                "runId": "run_platform_1",
                "messages": [{ "id": "m1", "role": "user", "content": prompt }],
                "state": {},
                "tools": [],
                "context": [],
                "forwardedProps": {}
            })
            .to_string(),
        ))
        .expect("build ag-ui request")
}

async fn setup_project_and_sessions(app: &axum::Router, count: usize) -> Vec<String> {
    let (status, _, body) = send(
        app,
        req_json(
            Method::POST,
            "/api/projects",
            &json!({ "name": "平台测试" }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let pid = str_field(&parse_json(&body), "id");

    let mut sessions = Vec::new();
    for i in 0..count {
        let (status, _, body) = send(
            app,
            req_json(
                Method::POST,
                "/api/sessions",
                &json!({ "project_id": pid, "title": format!("平台会话 {i}") }),
            ),
        )
        .await;
        assert_eq!(status, StatusCode::CREATED);
        sessions.push(str_field(&parse_json(&body), "id"));
    }
    sessions
}

fn assert_error(body: &Value, expected_code: &str, expected_message: Option<&str>) {
    let error = body
        .get("error")
        .unwrap_or_else(|| panic!("missing error object in {body}"));
    assert_eq!(
        error.get("code").and_then(Value::as_str),
        Some(expected_code),
        "unexpected error code in {body}"
    );
    let message = error
        .get("message")
        .and_then(Value::as_str)
        .unwrap_or_else(|| panic!("missing error.message in {body}"));
    assert!(!message.is_empty(), "error.message should not be empty");
    if let Some(expected) = expected_message {
        assert_eq!(message, expected, "unexpected error message in {body}");
    }
}

#[tokio::test]
async fn metrics_reports_service_version_limits_and_live_counts() {
    let _serial = TEST_LOCK.lock().await;
    let mut config = test_config();
    config.max_active_runs = 7;
    config.max_concurrent_sandbox_tasks = 3;
    let t = new_app_with_config(config).await;

    // 基线：无活动运行 / 后台任务。
    assert_eq!(orchestrator::active_run_count(), 0);
    assert_eq!(sandbox::background_task_count(), 0);

    let (status, _, body) = send(&t.app, req_get("/api/metrics")).await;
    assert_eq!(status, StatusCode::OK);
    let metrics = parse_json(&body);
    assert_eq!(metrics["service"], "multiagent-backend");
    assert_eq!(metrics["version"], env!("CARGO_PKG_VERSION"));
    let uptime = metrics["uptime_seconds"]
        .as_u64()
        .unwrap_or_else(|| panic!("uptime_seconds should be a number: {metrics}"));
    assert!(uptime < 3600, "fresh app uptime should be small: {uptime}");
    assert_eq!(metrics["active_runs"], 0);
    assert_eq!(metrics["max_active_runs"], 7);
    assert_eq!(metrics["active_sandbox_tasks"], 0);
    assert_eq!(metrics["max_concurrent_sandbox_tasks"], 3);
    assert_eq!(metrics["llm_mode"], "mock");
    assert_eq!(metrics["sandbox_runtime"], "simulated");
    assert_eq!(metrics["projects_total"], 0);
    assert_eq!(metrics["sessions_total"], 0);
    assert_eq!(metrics["messages_total"], 0);
    assert_eq!(metrics["files_total"], 0);
    assert_eq!(metrics["usage_tokens_total"], 0);
    assert_eq!(metrics["usage_cost_total"], 0.0);
    assert_eq!(metrics["usage_calls_total"], 0);
    assert_eq!(metrics["budget_enabled"], false);
    assert_eq!(metrics["budget_exceeded"], false);
    assert_eq!(metrics["budget_tokens_limit"], 0);
    assert_eq!(metrics["budget_cost_limit"], 0.0);

    // 持有后台任务守卫后计数实时反映在 metrics 中。
    let guard = sandbox::track_background_task_with_limit(0).expect("track background task");
    let (status, _, body) = send(&t.app, req_get("/api/metrics")).await;
    assert_eq!(status, StatusCode::OK);
    let metrics = parse_json(&body);
    assert_eq!(metrics["active_sandbox_tasks"], 1);
    assert_eq!(
        metrics["active_sandbox_tasks"].as_u64(),
        Some(sandbox::background_task_count() as u64)
    );
    drop(guard);
    assert_eq!(sandbox::background_task_count(), 0);
}

#[tokio::test]
async fn metrics_is_protected_by_api_token() {
    let _serial = TEST_LOCK.lock().await;
    let mut config = test_config();
    config.api_token = Some("s3cret-token".to_string());
    let t = new_app_with_config(config).await;

    let (status, _, body) = send(&t.app, req_get("/api/metrics")).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    assert_error(&parse_json(&body), "unauthorized", None);

    let req = Request::builder()
        .method(Method::GET)
        .uri("/api/metrics")
        .header("authorization", "Bearer s3cret-token")
        .body(Body::empty())
        .expect("build authorized request");
    let (status, _, body) = send(&t.app, req).await;
    assert_eq!(status, StatusCode::OK);
    let metrics = parse_json(&body);
    assert_eq!(metrics["service"], "multiagent-backend");
}

#[tokio::test]
async fn active_run_limit_returns_429_for_other_sessions_and_409_for_same_session() {
    let _serial = TEST_LOCK.lock().await;
    let mut config = test_config();
    config.max_active_runs = 1;
    // 较长分块间隔确保首个运行在断言期间保持活动。
    config.demo_delay_ms = 5_000;
    let t = new_app_with_config(config).await;
    let sessions = setup_project_and_sessions(&t.app, 2).await;
    let first_sid = sessions[0].clone();
    let second_sid = sessions[1].clone();

    // 首个会话启动成功：只取响应头即丢弃 SSE 响应体，后台运行保持活动（断开订阅不取消运行）。
    let first_resp = t
        .app
        .clone()
        .oneshot(agui_request(&first_sid, "请做一个待办应用"))
        .await
        .expect("first ag-ui run oneshot");
    assert_eq!(first_resp.status(), StatusCode::OK);
    drop(first_resp);
    assert_eq!(orchestrator::active_run_count(), 1);

    // metrics 反映活跃运行数与上限。
    let (status, _, body) = send(&t.app, req_get("/api/metrics")).await;
    assert_eq!(status, StatusCode::OK);
    let metrics = parse_json(&body);
    assert_eq!(metrics["active_runs"], 1);
    assert_eq!(metrics["max_active_runs"], 1);

    // 第二个不同会话：达到全局上限 → 429 统一 JSON 错误信封。
    let (status, headers, body) = send(&t.app, agui_request(&second_sid, "请写一份方案")).await;
    assert_eq!(status, StatusCode::TOO_MANY_REQUESTS);
    assert!(
        headers
            .get("content-type")
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .contains("application/json"),
        "429 response should be JSON"
    );
    assert_error(
        &parse_json(&body),
        "too_many_requests",
        Some("当前活跃协作会话数已达上限，请稍后重试"),
    );

    // 旧版 SSE 启动接口同样映射为 429。
    let (status, _, body) = send(
        &t.app,
        req_json(
            Method::POST,
            &format!("/api/sessions/{second_sid}/stream"),
            &json!({ "prompt": "请写一份方案" }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::TOO_MANY_REQUESTS);
    assert_error(
        &parse_json(&body),
        "too_many_requests",
        Some("当前活跃协作会话数已达上限，请稍后重试"),
    );

    // 同一会话重复启动仍返回 409（优先于全局上限）。
    let (status, _, body) = send(&t.app, agui_request(&first_sid, "请重复启动")).await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert_error(&parse_json(&body), "conflict", None);

    // 取消首个运行并等待退出，释放全局名额。
    assert!(orchestrator::request_cancel(&first_sid));
    assert!(
        orchestrator::wait_for_run_exit(&first_sid, Duration::from_secs(5)).await,
        "cancelled run should exit promptly"
    );
    assert_eq!(orchestrator::active_run_count(), 0);
}

#[tokio::test]
async fn sandbox_task_limit_returns_429_and_releases_preview_placeholder() {
    let _serial = TEST_LOCK.lock().await;
    let mut config = test_config();
    config.max_concurrent_sandbox_tasks = 1;
    let t = new_app_with_config(config).await;
    let sessions = setup_project_and_sessions(&t.app, 1).await;
    let sid = sessions[0].clone();

    // 会话产物（供 /run 定位可执行文件）。
    let (status, _, body) = send(
        &t.app,
        req_json(
            Method::POST,
            &format!("/api/sessions/{sid}/files"),
            &json!({
                "name": "main.rs",
                "path": "src/main.rs",
                "language": "rust",
                "content": "fn main() {}"
            }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "create file failed: {body:?}");

    // 占用唯一配额后，终端 / 运行 / 预览构建均应返回 429。
    let guard = sandbox::track_background_task_with_limit(1).expect("occupy sandbox task slot");
    assert_eq!(sandbox::background_task_count(), 1);

    let (status, _, body) = send(
        &t.app,
        req_json(
            Method::POST,
            &format!("/api/sessions/{sid}/terminal"),
            &json!({ "command": "ls -la" }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::TOO_MANY_REQUESTS);
    assert_error(
        &parse_json(&body),
        "too_many_requests",
        Some("沙箱后台任务数已达上限，请稍后重试"),
    );

    let (status, _, body) = send(
        &t.app,
        req_json(
            Method::POST,
            &format!("/api/sessions/{sid}/run"),
            &json!({ "file_id": null, "command": "rustc --version" }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::TOO_MANY_REQUESTS);
    assert_error(
        &parse_json(&body),
        "too_many_requests",
        Some("沙箱后台任务数已达上限，请稍后重试"),
    );

    let (status, _, body) = send(
        &t.app,
        req_json(
            Method::POST,
            &format!("/api/sessions/{sid}/preview"),
            &json!({}),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::TOO_MANY_REQUESTS);
    assert_error(
        &parse_json(&body),
        "too_many_requests",
        Some("沙箱后台任务数已达上限，请稍后重试"),
    );

    // 预览构建被拒绝后不应残留 building 占位。
    let (status, _, body) = send(&t.app, req_get(&format!("/api/sessions/{sid}/preview"))).await;
    assert_eq!(status, StatusCode::OK);
    let preview = parse_json(&body);
    assert_ne!(
        preview["status"], "building",
        "rejected preview build must not leave building placeholder: {preview}"
    );

    // 释放配额后计数归零，兼容入口 track_background_task() 仍可用。
    drop(guard);
    assert_eq!(sandbox::background_task_count(), 0);
    let legacy = sandbox::track_background_task().expect("legacy tracking should still work");
    assert_eq!(sandbox::background_task_count(), 1);
    drop(legacy);
    assert_eq!(sandbox::background_task_count(), 0);
}

#[tokio::test]
async fn metrics_reports_usage_totals_and_budget_exceeded() {
    let _serial = TEST_LOCK.lock().await;
    let mut config = test_config();
    config.llm_budget_tokens = 10;
    config.llm_budget_cost_usd = 0.01;
    let t = new_app_with_config(config).await;
    let sessions = setup_project_and_sessions(&t.app, 1).await;
    let sid = sessions[0].clone();

    // 直接落库一条超出两项阈值的用量记录。
    multiagent_backend::repo::insert_llm_usage(
        &t.pool,
        &sid,
        "lead",
        "metrics-model",
        &multiagent_backend::models::LlmUsage {
            prompt_tokens: 12,
            candidates_tokens: 8,
            total_tokens: 20,
            cost: Some(0.02),
        },
    )
    .await
    .expect("insert usage row");

    let (status, _, body) = send(&t.app, req_get("/api/metrics")).await;
    assert_eq!(status, StatusCode::OK);
    let metrics = parse_json(&body);
    assert_eq!(metrics["usage_tokens_total"], 20, "{metrics}");
    assert!(
        (metrics["usage_cost_total"].as_f64().unwrap() - 0.02).abs() < 1e-9,
        "{metrics}"
    );
    assert_eq!(metrics["usage_calls_total"], 1);
    assert_eq!(metrics["budget_enabled"], true);
    assert_eq!(metrics["budget_exceeded"], true);
    assert_eq!(metrics["budget_tokens_exceeded"], true);
    assert_eq!(metrics["budget_cost_exceeded"], true);
    assert_eq!(metrics["budget_tokens_used"], 20);
    assert_eq!(metrics["budget_tokens_limit"], 10);
    assert_eq!(metrics["budget_tokens_remaining"], 0);
    assert!(
        (metrics["budget_cost_used"].as_f64().unwrap() - 0.02).abs() < 1e-9,
        "{metrics}"
    );
    assert!((metrics["budget_cost_limit"].as_f64().unwrap() - 0.01).abs() < 1e-9);
    assert_eq!(metrics["budget_cost_remaining"], 0.0);
}
