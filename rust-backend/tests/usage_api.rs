//! 模型用量统计集成测试：
//! FakeLlm 带 usage_metadata 时在主工具循环 / 标题总结调用后落库，会话与全局用量接口正确汇总；
//! 无 usage_metadata 时不插入记录（接口返回 0 与空明细）；新接口受访问令牌鉴权保护。

mod common;

use std::sync::{Arc, Mutex};

use adk_rust::UsageMetadata;
use adk_rust::prelude::{Content, Llm, LlmRequest, LlmResponse};
use axum::body::Body;
use axum::http::{Method, Request, StatusCode};
use common::*;
use multiagent_backend::build_app;
use multiagent_backend::config::Config;
use multiagent_backend::sandbox::Runtime;
use multiagent_backend::state::AppState;
use serde_json::{Value, json};

type ScriptFn = Box<dyn Fn(&LlmRequest) -> Vec<LlmResponse> + Send + Sync>;

struct ScriptedLlm {
    script: ScriptFn,
    requests: Mutex<usize>,
}

impl ScriptedLlm {
    fn new(script: ScriptFn) -> Self {
        Self {
            script,
            requests: Mutex::new(0),
        }
    }

    fn request_count(&self) -> usize {
        *self.requests.lock().unwrap_or_else(|e| e.into_inner())
    }
}

fn system_text(req: &LlmRequest) -> String {
    req.contents
        .iter()
        .filter(|c| c.role == "system")
        .flat_map(|c| c.parts.iter().filter_map(|p| p.text()))
        .collect::<Vec<_>>()
        .join("\n")
}

fn function_responses(req: &LlmRequest) -> Vec<Value> {
    req.contents
        .iter()
        .flat_map(|c| c.parts.iter())
        .filter_map(|p| match p {
            adk_rust::Part::FunctionResponse {
                function_response, ..
            } => Some(function_response.response.clone()),
            _ => None,
        })
        .collect()
}

fn has_function_response(req: &LlmRequest) -> bool {
    !function_responses(req).is_empty()
}

fn usage_metadata(prompt: i32, candidates: i32, total: i32, cost: Option<f64>) -> UsageMetadata {
    UsageMetadata {
        prompt_token_count: prompt,
        candidates_token_count: candidates,
        total_token_count: total,
        cost,
        ..Default::default()
    }
}

fn text_response(text: &str) -> LlmResponse {
    LlmResponse {
        content: Some(Content::new("model").with_text(text)),
        partial: false,
        turn_complete: true,
        ..Default::default()
    }
}

fn text_response_with_usage(
    text: &str,
    prompt: i32,
    candidates: i32,
    total: i32,
    cost: Option<f64>,
) -> LlmResponse {
    LlmResponse {
        usage_metadata: Some(usage_metadata(prompt, candidates, total, cost)),
        ..text_response(text)
    }
}

fn tool_call_response_with_usage(
    calls: Vec<(impl Into<String>, &str, Value)>,
    prompt: i32,
    candidates: i32,
    total: i32,
    cost: Option<f64>,
) -> LlmResponse {
    let parts = calls
        .into_iter()
        .map(|(id, name, args)| adk_rust::Part::FunctionCall {
            name: name.to_string(),
            args,
            id: Some(id.into()),
            thought_signature: None,
        })
        .collect();
    LlmResponse {
        content: Some(Content {
            role: "model".to_string(),
            parts,
        }),
        partial: false,
        turn_complete: false,
        usage_metadata: Some(usage_metadata(prompt, candidates, total, cost)),
        ..Default::default()
    }
}

/// 不携带内容与用量的末尾响应块：验证流式消费取「最后一次非 None」的 usage_metadata。
fn empty_trailing_chunk() -> LlmResponse {
    LlmResponse {
        partial: true,
        turn_complete: true,
        ..Default::default()
    }
}

#[adk_rust::async_trait]
impl Llm for ScriptedLlm {
    fn name(&self) -> &str {
        "scripted-usage-llm"
    }

    async fn generate_content(
        &self,
        req: LlmRequest,
        _stream: bool,
    ) -> adk_rust::Result<adk_rust::LlmResponseStream> {
        *self.requests.lock().unwrap_or_else(|e| e.into_inner()) += 1;
        let responses = (self.script)(&req);
        let stream: adk_rust::LlmResponseStream =
            Box::pin(futures_util::stream::iter(responses.into_iter().map(Ok)));
        Ok(stream)
    }
}

async fn new_scripted_app(script: ScriptFn) -> (TestApp, Arc<ScriptedLlm>) {
    let pool = test_pool().await;
    let mut config = test_config();
    config.llm_enabled = true;
    config.llm_model = "scripted-model".to_string();
    let llm = Arc::new(ScriptedLlm::new(script));
    let trait_llm: Arc<dyn Llm> = llm.clone();
    let state = AppState::new(pool.clone(), config, Some(trait_llm), Runtime::Simulated);
    (
        TestApp {
            app: build_app(state),
            pool,
        },
        llm,
    )
}

async fn setup_session_with_prior_user(app: &axum::Router) -> String {
    let (status, _, body) = send(
        app,
        req_json(
            Method::POST,
            "/api/projects",
            &json!({ "name": "用量测试项目" }),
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
            &json!({ "project_id": pid, "title": "用量测试会话" }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let sid = str_field(&parse_json(&body), "id");
    let (status, _, _) = send(
        app,
        req_json(
            Method::POST,
            &format!("/api/sessions/{sid}/messages"),
            &json!({ "role": "user", "content": "先准备一下工作区" }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    sid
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
