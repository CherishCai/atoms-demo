//! 模型用量统计集成测试：
//! FakeLlm 带 usage_metadata 时在主工具循环 / 标题总结调用后落库，会话与全局用量接口正确汇总；
//! 无 usage_metadata 时不插入记录（接口返回 0 与空明细）；全局用量返回预算状态与超限标志；
//! 运行前预算熔断校验函数在超限时返回 429；新接口受访问令牌鉴权保护。

mod common;

use std::sync::Arc;

use adk_rust::prelude::{Content, LlmResponse};
use axum::body::Body;
use axum::http::{Method, Request, StatusCode};
use common::*;
use multiagent_backend::build_app;
use multiagent_backend::config::Config;
use multiagent_backend::models::LlmUsage;
use multiagent_backend::repo;
use multiagent_backend::sandbox::Runtime;
use multiagent_backend::state::AppState;
use serde_json::{Value, json};

async fn new_scripted_app_with_config(
    script: ScriptFn,
    mut config: Config,
) -> (TestApp, Arc<ScriptedLlm>) {
    config.llm_enabled = true;
    config.llm_model = "scripted-model".to_string();
    let llm = Arc::new(ScriptedLlm::new(script));
    let app = new_app_with_llm(config, llm.clone()).await;
    (app, llm)
}

async fn new_scripted_app(script: ScriptFn) -> (TestApp, Arc<ScriptedLlm>) {
    new_scripted_app_with_config(script, test_config()).await
}

async fn setup_session_with_prior_user(app: &axum::Router) -> String {
    create_session_with_prior_user(app, "用量测试项目", "用量测试会话", "先准备一下工作区").await
}

async fn get_json(app: &axum::Router, uri: &str) -> Value {
    let (status, _, body) = send(app, req_get(uri)).await;
    assert_eq!(status, StatusCode::OK, "{uri}");
    parse_json(&body)
}

fn usage_script() -> ScriptFn {
    Box::new(|req| {
        let system = system_text(req);
        if system.contains("会话标题生成器") {
            return vec![text_response_with_usage("标题", 3, 2, 5, Some(0.001))];
        }
        if has_function_response(req) {
            return vec![
                text_response_with_usage("命令执行完成。", 20, 10, 30, Some(0.05)),
                empty_trailing_chunk(),
            ];
        }
        vec![
            tool_call_response_with_usage(
                vec![(
                    "call_cmd",
                    "run_command",
                    json!({ "command": "python3 scripts/todo.py" }),
                )],
                10,
                5,
                15,
                Some(0.02),
            ),
            empty_trailing_chunk(),
        ]
    })
}

#[tokio::test]
async fn usage_metadata_is_recorded_and_summarized_for_session_and_global() {
    let (t, llm) = new_scripted_app(usage_script()).await;
    let sid = setup_session_with_prior_user(&t.app).await;

    // 追问工具循环：两轮模型调用（工具调用 + 最终回复），各自带 usage_metadata。
    let (status, _, body) = send(
        &t.app,
        req_json(
            Method::POST,
            &format!("/api/sessions/{sid}/stream"),
            &json!({ "prompt": "运行验证脚本" }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let frames = parse_sse(core::str::from_utf8(&body).unwrap());
    assert_eq!(
        frames.last().and_then(|f| f.event.as_deref()),
        Some("session_done")
    );
    assert_eq!(llm.request_count(), 2);

    let usage = get_json(&t.app, &format!("/api/sessions/{sid}/usage")).await;
    assert_eq!(usage["session_id"], sid);
    assert_eq!(usage["prompt_tokens"], 30);
    assert_eq!(usage["completion_tokens"], 15);
    assert_eq!(usage["total_tokens"], 45);
    assert!(
        (usage["cost"].as_f64().unwrap() - 0.07).abs() < 1e-9,
        "{usage}"
    );
    assert_eq!(usage["calls"], 2);
    let by_role = usage["by_role"].as_array().expect("by_role array");
    assert_eq!(by_role.len(), 1, "{usage}");
    assert_eq!(by_role[0]["role"], "lead");
    assert_eq!(by_role[0]["model"], "scripted-model");
    assert_eq!(by_role[0]["prompt_tokens"], 30);
    assert_eq!(by_role[0]["completion_tokens"], 15);
    assert_eq!(by_role[0]["total_tokens"], 45);
    assert_eq!(by_role[0]["calls"], 2);
    assert!((by_role[0]["cost"].as_f64().unwrap() - 0.07).abs() < 1e-9);

    // 全局汇总：总计、按角色明细与会话 Top 列表。
    let global = get_json(&t.app, "/api/usage").await;
    assert_eq!(global["prompt_tokens"], 30);
    assert_eq!(global["completion_tokens"], 15);
    assert_eq!(global["total_tokens"], 45);
    assert_eq!(global["calls"], 2);
    assert!((global["cost"].as_f64().unwrap() - 0.07).abs() < 1e-9);
    assert_eq!(global["by_role"].as_array().unwrap().len(), 1);
    assert_eq!(global["by_role"][0]["role"], "lead");
    let sessions = global["sessions"].as_array().expect("sessions top list");
    assert_eq!(sessions.len(), 1, "{global}");
    assert_eq!(sessions[0]["session_id"], sid);
    assert_eq!(sessions[0]["title"], "用量测试会话");
    assert_eq!(sessions[0]["prompt_tokens"], 30);
    assert_eq!(sessions[0]["completion_tokens"], 15);
    assert_eq!(sessions[0]["total_tokens"], 45);
    assert_eq!(sessions[0]["calls"], 2);

    // 标题总结（collect_text 路径）：>10 词触发模型总结并记录 role=title 的用量。
    let prompt = "帮我做一个支持多轮追问与命令审批的多智能体协作工作台示例";
    let (status, _, body) = send(
        &t.app,
        req_json(
            Method::POST,
            &format!("/api/sessions/{sid}/title"),
            &json!({ "prompt": prompt }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body:?}");
    let title = parse_json(&body);
    assert_eq!(title["source"], "llm");
    assert_eq!(title["title"], "标题");

    let usage = get_json(&t.app, &format!("/api/sessions/{sid}/usage")).await;
    assert_eq!(usage["calls"], 3, "{usage}");
    assert_eq!(usage["prompt_tokens"], 33);
    assert_eq!(usage["completion_tokens"], 17);
    assert_eq!(usage["total_tokens"], 50);
    let by_role = usage["by_role"].as_array().unwrap();
    let title_row = by_role
        .iter()
        .find(|row| row["role"] == "title")
        .unwrap_or_else(|| panic!("missing title role row: {usage}"));
    assert_eq!(title_row["model"], "scripted-model");
    assert_eq!(title_row["prompt_tokens"], 3);
    assert_eq!(title_row["completion_tokens"], 2);
    assert_eq!(title_row["total_tokens"], 5);
    assert_eq!(title_row["calls"], 1);
    assert!((title_row["cost"].as_f64().unwrap() - 0.001).abs() < 1e-9);
    let lead_row = by_role.iter().find(|row| row["role"] == "lead").unwrap();
    assert_eq!(lead_row["calls"], 2);
    assert_eq!(lead_row["total_tokens"], 45);

    let global = get_json(&t.app, "/api/usage").await;
    assert_eq!(global["calls"], 3);
    assert_eq!(global["total_tokens"], 50);
    assert_eq!(global["by_role"].as_array().unwrap().len(), 2);
    assert_eq!(global["sessions"][0]["calls"], 3);
}

#[tokio::test]
async fn responses_without_usage_metadata_insert_no_rows_and_summaries_are_zero() {
    let (t, _llm) = new_scripted_app(Box::new(|req| {
        if has_function_response(req) {
            return vec![text_response("命令执行完成。")];
        }
        vec![LlmResponse {
            content: Some(Content {
                role: "model".to_string(),
                parts: vec![adk_rust::Part::FunctionCall {
                    name: "run_command".to_string(),
                    args: json!({ "command": "ls" }),
                    id: Some("call_cmd".to_string()),
                    thought_signature: None,
                }],
            }),
            partial: false,
            turn_complete: false,
            ..Default::default()
        }]
    }))
    .await;
    let sid = setup_session_with_prior_user(&t.app).await;

    let (status, _, _) = send(
        &t.app,
        req_json(
            Method::POST,
            &format!("/api/sessions/{sid}/stream"),
            &json!({ "prompt": "列目录" }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    let rows: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM llm_usage")
        .fetch_one(&t.pool)
        .await
        .expect("count usage rows");
    assert_eq!(rows, 0, "no usage_metadata must not insert rows");

    let usage = get_json(&t.app, &format!("/api/sessions/{sid}/usage")).await;
    assert_eq!(usage["session_id"], sid);
    assert_eq!(usage["prompt_tokens"], 0);
    assert_eq!(usage["completion_tokens"], 0);
    assert_eq!(usage["total_tokens"], 0);
    assert_eq!(usage["cost"], 0.0);
    assert_eq!(usage["calls"], 0);
    assert!(usage["by_role"].as_array().unwrap().is_empty());

    let global = get_json(&t.app, "/api/usage").await;
    assert_eq!(global["calls"], 0);
    assert_eq!(global["total_tokens"], 0);
    assert!(global["by_role"].as_array().unwrap().is_empty());
    assert!(global["sessions"].as_array().unwrap().is_empty());

    // 不存在的会话返回 404。
    let (status, _, _) = send(&t.app, req_get("/api/sessions/ses_missing_usage/usage")).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
}

const TOKEN: &str = "s3cret-token";

fn config_with_token() -> Config {
    let mut config = test_config();
    config.api_token = Some(TOKEN.to_string());
    // 避免测试请求被限流拦截。
    config.rate_limit_per_minute = 0;
    config
}

fn req_with_bearer(method: Method, uri: &str, body: Option<&Value>) -> Request<Body> {
    let builder = Request::builder()
        .method(method)
        .uri(uri)
        .header("authorization", format!("Bearer {TOKEN}"));
    match body {
        Some(body) => builder
            .header("content-type", "application/json")
            .body(Body::from(body.to_string()))
            .expect("build request"),
        None => builder.body(Body::empty()).expect("build request"),
    }
}

#[tokio::test]
async fn usage_and_exec_policy_endpoints_require_authentication_when_token_enabled() {
    let pool = test_pool().await;
    let state = AppState::new(pool.clone(), config_with_token(), None, Runtime::Simulated);
    let app = build_app(state);

    // 未携带令牌：所有新接口均返回 401（不在公开白名单内）。
    for (method, uri, body) in [
        (Method::GET, "/api/usage", None),
        (Method::GET, "/api/sessions/ses_any/usage", None),
        (Method::GET, "/api/sessions/ses_any/exec-policy", None),
        (
            Method::PUT,
            "/api/sessions/ses_any/exec-policy",
            Some(json!({ "policy": "ask" })),
        ),
    ] {
        let req = match body {
            Some(body) => req_json(method.clone(), uri, &body),
            None => req_get(uri),
        };
        let (status, _, resp) = send(&app, req).await;
        assert_eq!(status, StatusCode::UNAUTHORIZED, "{method} {uri}: {resp:?}");
    }

    // 携带有效 Bearer：接口正常进入处理器（/api/usage 200，不存在的会话 404）。
    let (status, _, _) = send(&app, req_with_bearer(Method::GET, "/api/usage", None)).await;
    assert_eq!(status, StatusCode::OK);
    let (status, _, _) = send(
        &app,
        req_with_bearer(Method::GET, "/api/sessions/ses_missing_auth/usage", None),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let (status, _, _) = send(
        &app,
        req_with_bearer(
            Method::GET,
            "/api/sessions/ses_missing_auth/exec-policy",
            None,
        ),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let (status, _, _) = send(
        &app,
        req_with_bearer(
            Method::PUT,
            "/api/sessions/ses_missing_auth/exec-policy",
            Some(&json!({ "policy": "ask" })),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn global_usage_reports_budget_status_and_exceeded_flags() {
    // 默认配置（阈值为 0）：预算未启用，新增字段保持向后兼容。
    let (t, _llm) = new_scripted_app(usage_script()).await;
    let sid = setup_session_with_prior_user(&t.app).await;
    let (status, _, _) = send(
        &t.app,
        req_json(
            Method::POST,
            &format!("/api/sessions/{sid}/stream"),
            &json!({ "prompt": "运行验证脚本" }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    let global = get_json(&t.app, "/api/usage").await;
    let budget = &global["budget"];
    assert_eq!(budget["enabled"], false, "{global}");
    assert_eq!(budget["exceeded"], false, "{global}");
    assert_eq!(budget["tokens_exceeded"], false, "{global}");
    assert_eq!(budget["cost_exceeded"], false, "{global}");
    assert_eq!(budget["tokens_limit"], 0);
    assert_eq!(budget["cost_limit"], 0.0);
    assert_eq!(budget["tokens_used"], 45);
    assert!((budget["cost_used"].as_f64().unwrap() - 0.07).abs() < 1e-9);
    assert!(budget["tokens_remaining"].is_null(), "{global}");
    assert!(budget["cost_remaining"].is_null(), "{global}");

    // 启用预算且未超限：剩余额度按已用计算。
    let mut within_config = test_config();
    within_config.llm_budget_tokens = 100;
    within_config.llm_budget_cost_usd = 1.0;
    let (within_app, _llm) =
        new_scripted_app_with_config(usage_script(), within_config.clone()).await;
    let sid_within = setup_session_with_prior_user(&within_app.app).await;
    let (status, _, _) = send(
        &within_app.app,
        req_json(
            Method::POST,
            &format!("/api/sessions/{sid_within}/stream"),
            &json!({ "prompt": "运行验证脚本" }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let global = get_json(&within_app.app, "/api/usage").await;
    let budget = &global["budget"];
    assert_eq!(budget["enabled"], true, "{global}");
    assert_eq!(budget["exceeded"], false, "{global}");
    assert_eq!(budget["tokens_limit"], 100);
    assert_eq!(budget["tokens_used"], 45);
    assert_eq!(budget["tokens_remaining"], 55);
    assert!((budget["cost_limit"].as_f64().unwrap() - 1.0).abs() < 1e-9);
    assert!((budget["cost_remaining"].as_f64().unwrap() - 0.93).abs() < 1e-9);
    // 未超限时运行前预算校验放行。
    multiagent_backend::repo::ensure_usage_budget_available(&within_app.pool, &within_config)
        .await
        .expect("budget within limit should pass");

    // token 预算达到阈值即超限（>=）：剩余夹紧到 0，熔断返回 429。
    let mut token_config = test_config();
    token_config.llm_budget_tokens = 45;
    let (token_app, _llm) =
        new_scripted_app_with_config(usage_script(), token_config.clone()).await;
    let sid_token = setup_session_with_prior_user(&token_app.app).await;
    let (status, _, _) = send(
        &token_app.app,
        req_json(
            Method::POST,
            &format!("/api/sessions/{sid_token}/stream"),
            &json!({ "prompt": "运行验证脚本" }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let global = get_json(&token_app.app, "/api/usage").await;
    let budget = &global["budget"];
    assert_eq!(budget["enabled"], true, "{global}");
    assert_eq!(budget["exceeded"], true, "{global}");
    assert_eq!(budget["tokens_exceeded"], true, "{global}");
    assert_eq!(budget["cost_exceeded"], false, "{global}");
    assert_eq!(budget["tokens_remaining"], 0, "{global}");
    assert!(budget["cost_remaining"].is_null(), "{global}");
    let err =
        multiagent_backend::repo::ensure_usage_budget_available(&token_app.pool, &token_config)
            .await
            .expect_err("exceeded token budget must be rejected");
    assert!(
        matches!(err, multiagent_backend::error::AppError::TooManyRequests(_)),
        "expected 429 error, got {err:?}"
    );
    assert!(
        err.to_string().contains("预算已超限"),
        "error should explain budget exceeded: {err}"
    );

    // cost 预算超限：仅 cost_exceeded 为 true。
    let mut cost_config = test_config();
    cost_config.llm_budget_cost_usd = 0.05;
    let (cost_app, _llm) = new_scripted_app_with_config(usage_script(), cost_config.clone()).await;
    let sid_cost = setup_session_with_prior_user(&cost_app.app).await;
    let (status, _, _) = send(
        &cost_app.app,
        req_json(
            Method::POST,
            &format!("/api/sessions/{sid_cost}/stream"),
            &json!({ "prompt": "运行验证脚本" }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let global = get_json(&cost_app.app, "/api/usage").await;
    let budget = &global["budget"];
    assert_eq!(budget["enabled"], true, "{global}");
    assert_eq!(budget["exceeded"], true, "{global}");
    assert_eq!(budget["tokens_exceeded"], false, "{global}");
    assert_eq!(budget["cost_exceeded"], true, "{global}");
    assert_eq!(budget["cost_remaining"], 0.0, "{global}");
    assert!(budget["tokens_remaining"].is_null(), "{global}");
    let err = multiagent_backend::repo::ensure_usage_budget_available(&cost_app.pool, &cost_config)
        .await
        .expect_err("exceeded cost budget must be rejected");
    assert!(matches!(
        err,
        multiagent_backend::error::AppError::TooManyRequests(_)
    ));
}

#[tokio::test]
async fn global_usage_budget_with_no_records_reports_zero_used() {
    let pool = test_pool().await;
    let mut config = test_config();
    config.llm_budget_tokens = 500;
    config.llm_budget_cost_usd = 2.0;
    let state = AppState::new(pool.clone(), config, None, Runtime::Simulated);
    let app = build_app(state);

    let global = get_json(&app, "/api/usage").await;
    assert_eq!(global["total_tokens"], 0);
    assert_eq!(global["cost"], 0.0);
    let budget = &global["budget"];
    assert_eq!(budget["enabled"], true, "{global}");
    assert_eq!(budget["exceeded"], false, "{global}");
    assert_eq!(budget["tokens_used"], 0);
    assert_eq!(budget["tokens_limit"], 500);
    assert_eq!(budget["tokens_remaining"], 500);
    assert_eq!(budget["cost_used"], 0.0);
    assert_eq!(budget["cost_limit"], 2.0);
    assert_eq!(budget["cost_remaining"], 2.0);
}

#[tokio::test]
async fn llm_mode_exceeded_budget_returns_429_on_stream_routes() {
    let mut config = test_config();
    config.llm_budget_tokens = 45;
    config.llm_budget_cost_usd = 0.0;
    let (t, llm) = new_scripted_app_with_config(usage_script(), config).await;
    let sid = setup_session_with_prior_user(&t.app).await;

    // 第一次真实模型运行消耗 45 tokens，达到预算阈值（>= 即超限）。
    let (status, _, _) = send(
        &t.app,
        req_json(
            Method::POST,
            &format!("/api/sessions/{sid}/stream"),
            &json!({ "prompt": "运行验证脚本" }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(llm.request_count(), 2);

    // 旧版 SSE 路由：超限返回 429，且不再调用模型。
    let (status, _, body) = send(
        &t.app,
        req_json(
            Method::POST,
            &format!("/api/sessions/{sid}/stream"),
            &json!({ "prompt": "再次运行验证脚本" }),
        ),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::TOO_MANY_REQUESTS,
        "budget exceeded must return 429: {}",
        String::from_utf8_lossy(&body)
    );
    let error = parse_json(&body);
    assert_eq!(
        error["error"]["code"], "too_many_requests",
        "budget rejection must keep too_many_requests error code: {error}"
    );
    assert!(
        error["error"]["message"]
            .as_str()
            .unwrap_or("")
            .contains("模型用量预算已超限"),
        "budget rejection must keep original message: {error}"
    );
    assert_eq!(
        llm.request_count(),
        2,
        "rejected request must not call the model"
    );

    // AG-UI 路由同样在预算超限时返回 429。
    let agui_req = Request::builder()
        .method(Method::POST)
        .uri(format!("/api/ag-ui/sessions/{sid}/stream"))
        .header("content-type", "application/json")
        .header("accept", "text/event-stream")
        .body(Body::from(
            json!({
                "threadId": sid,
                "runId": "run_budget_exceeded",
                "messages": [{ "id": "m1", "role": "user", "content": "预算超限 AG-UI 请求" }],
                "state": {},
                "tools": [],
                "context": [],
                "forwardedProps": {}
            })
            .to_string(),
        ))
        .expect("build ag-ui request");
    let (status, _, body) = send(&t.app, agui_req).await;
    assert_eq!(
        status,
        StatusCode::TOO_MANY_REQUESTS,
        "ag-ui budget exceeded must return 429: {}",
        String::from_utf8_lossy(&body)
    );
    assert_eq!(
        llm.request_count(),
        2,
        "rejected ag-ui request must not call the model"
    );
}

#[tokio::test]
async fn mock_mode_bypasses_exceeded_usage_budget_on_stream_routes() {
    let pool = test_pool().await;
    let mut config = test_config();
    config.llm_budget_tokens = 10;
    config.llm_budget_cost_usd = 0.0;
    let state = AppState::new(pool.clone(), config.clone(), None, Runtime::Simulated);
    let app = build_app(state);

    let sid = setup_session_with_prior_user(&app).await;
    repo::insert_llm_usage(
        &pool,
        &sid,
        "lead",
        "budgeted-model",
        &LlmUsage {
            prompt_tokens: 5,
            candidates_tokens: 5,
            total_tokens: 10,
            cost: None,
        },
    )
    .await
    .expect("insert usage record");

    // 真实模型路径的预算校验确实已超限（429）。
    let err = repo::ensure_usage_budget_available(&pool, &config)
        .await
        .expect_err("exceeded budget must be rejected");
    assert!(
        matches!(err, multiagent_backend::error::AppError::TooManyRequests(_)),
        "expected 429 error, got {err:?}"
    );

    // 演示模式（llm = None）：旧版 SSE 路由不应被预算熔断，正常返回 200 并结束。
    let (status, _, body) = send(
        &app,
        req_json(
            Method::POST,
            &format!("/api/sessions/{sid}/stream"),
            &json!({ "prompt": "演示模式不受预算限制" }),
        ),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::OK,
        "mock stream must not be rejected by budget: {}",
        String::from_utf8_lossy(&body)
    );
    let frames = parse_sse(core::str::from_utf8(&body).unwrap());
    assert_eq!(
        frames.last().and_then(|f| f.event.as_deref()),
        Some("session_done")
    );

    // AG-UI 路由同样不受演示模式预算熔断影响。
    let sid_agui = setup_session_with_prior_user(&app).await;
    let agui_req = Request::builder()
        .method(Method::POST)
        .uri(format!("/api/ag-ui/sessions/{sid_agui}/stream"))
        .header("content-type", "application/json")
        .header("accept", "text/event-stream")
        .body(Body::from(
            json!({
                "threadId": sid_agui,
                "runId": "run_mock_budget",
                "messages": [{ "id": "m1", "role": "user", "content": "演示模式 AG-UI 不受预算限制" }],
                "state": {},
                "tools": [],
                "context": [],
                "forwardedProps": {}
            })
            .to_string(),
        ))
        .expect("build ag-ui request");
    let (status, _, body) = send(&app, agui_req).await;
    assert_eq!(
        status,
        StatusCode::OK,
        "mock ag-ui stream must not be rejected by budget: {}",
        String::from_utf8_lossy(&body)
    );
    let frames = parse_sse(core::str::from_utf8(&body).unwrap());
    let types = agui_types(&frames);
    assert_eq!(types.first().map(String::as_str), Some("RUN_STARTED"));
    assert_eq!(types.last().map(String::as_str), Some("RUN_FINISHED"));
}
