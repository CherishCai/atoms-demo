//! 命令执行前审批集成测试：
//! exec_policy 默认 auto 与校验 / 读写、ask 模式 run_command 产生 pending 审批、
//! 批准后执行模拟沙箱命令、拒绝不执行且模型收到拒绝原因、超时 / 取消收束、
//! auto 模式保持原行为、子 Agent 命令同样受审批约束、审批记录按会话隔离。

mod common;

use std::sync::{Arc, Mutex};
use std::time::Duration;

use adk_rust::prelude::{Content, Llm, LlmRequest, LlmResponse};
use axum::http::{Method, StatusCode};
use common::*;
use multiagent_backend::approvals;
use multiagent_backend::build_app;
use multiagent_backend::repo;
use multiagent_backend::sandbox::Runtime;
use multiagent_backend::state::AppState;
use serde_json::{Value, json};

type ScriptFn = Box<dyn Fn(&LlmRequest) -> Vec<LlmResponse> + Send + Sync>;

struct ScriptedLlm {
    script: ScriptFn,
    requests: Mutex<Vec<CapturedRequest>>,
}

#[derive(Debug, Clone)]
struct CapturedRequest {
    system: String,
    function_responses: Vec<Value>,
}

impl ScriptedLlm {
    fn new(script: ScriptFn) -> Self {
        Self {
            script,
            requests: Mutex::new(Vec::new()),
        }
    }

    fn requests(&self) -> Vec<CapturedRequest> {
        self.requests
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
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

fn text_response(text: &str) -> LlmResponse {
    LlmResponse {
        content: Some(Content::new("model").with_text(text)),
        partial: false,
        turn_complete: true,
        ..Default::default()
    }
}

fn tool_call_response(calls: Vec<(impl Into<String>, &str, Value)>) -> LlmResponse {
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
        ..Default::default()
    }
}

#[adk_rust::async_trait]
impl Llm for ScriptedLlm {
    fn name(&self) -> &str {
        "scripted-command-approval-llm"
    }

    async fn generate_content(
        &self,
        req: LlmRequest,
        _stream: bool,
    ) -> adk_rust::Result<adk_rust::LlmResponseStream> {
        self.requests
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .push(CapturedRequest {
                system: system_text(&req),
                function_responses: function_responses(&req),
            });
        let responses = (self.script)(&req);
        let stream: adk_rust::LlmResponseStream =
            Box::pin(futures_util::stream::iter(responses.into_iter().map(Ok)));
        Ok(stream)
    }
}

async fn new_scripted_app(
    script: ScriptFn,
    approval_timeout_ms: u64,
) -> (TestApp, Arc<ScriptedLlm>) {
    let pool = test_pool().await;
    let mut config = test_config();
    config.llm_enabled = true;
    config.llm_model = "scripted-model".to_string();
    config.write_approval_timeout_ms = approval_timeout_ms;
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
            &json!({ "name": "命令审批测试项目" }),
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
            &json!({ "project_id": pid, "title": "命令审批测试" }),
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

async fn set_exec_policy(app: &axum::Router, sid: &str, policy: &str) -> (StatusCode, Value) {
    let (status, _, body) = send(
        app,
        req_json(
            Method::PUT,
            &format!("/api/sessions/{sid}/exec-policy"),
            &json!({ "policy": policy }),
        ),
    )
    .await;
    (status, parse_json(&body))
}

async fn get_exec_policy(app: &axum::Router, sid: &str) -> (StatusCode, Value) {
    let (status, _, body) = send(app, req_get(&format!("/api/sessions/{sid}/exec-policy"))).await;
    (status, parse_json(&body))
}

async fn list_approvals(app: &axum::Router, sid: &str, query: &str) -> Vec<Value> {
    let (status, _, body) = send(
        app,
        req_get(&format!("/api/sessions/{sid}/approvals{query}")),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    parse_json(&body).as_array().cloned().unwrap_or_default()
}

async fn wait_pending_approval(app: &axum::Router, sid: &str) -> Value {
    for _ in 0..300 {
        let pending = list_approvals(app, sid, "?status=pending").await;
        if let Some(first) = pending.first() {
            return first.clone();
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    panic!("no pending approval appeared within timeout");
}

async fn post_decision(app: &axum::Router, approval_id: &str, body: Value) -> (StatusCode, Value) {
    let (status, _, resp) = send(
        app,
        req_json(
            Method::POST,
            &format!("/api/approvals/{approval_id}"),
            &body,
        ),
    )
    .await;
    (status, parse_json(&resp))
}

type StreamTask = tokio::task::JoinHandle<(StatusCode, axum::http::HeaderMap, axum::body::Bytes)>;

fn spawn_stream(app: &axum::Router, sid: &str, prompt: &str) -> StreamTask {
    let app = app.clone();
    let uri = format!("/api/sessions/{sid}/stream");
    let req = req_json(Method::POST, &uri, &json!({ "prompt": prompt }));
    tokio::spawn(async move { send(&app, req).await })
}

fn follow_up_command_script(command: &'static str) -> ScriptFn {
    Box::new(move |req| {
        if has_function_response(req) {
            let responses = function_responses(req);
            if responses.iter().any(|r| r["ok"].as_bool() == Some(true)) {
                return vec![text_response("命令执行完成。")];
            }
            return vec![text_response("命令未执行。")];
        }
        vec![tool_call_response(vec![(
            "call_cmd",
            "run_command",
            json!({ "command": command }),
        )])]
    })
}

#[tokio::test]
async fn exec_policy_defaults_to_auto_validates_and_persists_per_session() {
    let t = new_app().await;
    let sid = setup_session_with_prior_user(&t.app).await;
    let sid_other = setup_session_with_prior_user(&t.app).await;

    // 默认 auto；非法策略 400；会话不存在 404。
    let (status, body) = get_exec_policy(&t.app, &sid).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["session_id"], sid);
    assert_eq!(body["policy"], "auto");

    let (status, body) = set_exec_policy(&t.app, &sid, "bogus").await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
    assert!(
        body["error"]["message"]
            .as_str()
            .unwrap_or("")
            .contains("auto | ask"),
        "{body}"
    );

    let (status, body) = set_exec_policy(&t.app, &sid, "ask").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["session_id"], sid);
    assert_eq!(body["policy"], "ask");
    let (_, body) = get_exec_policy(&t.app, &sid).await;
    assert_eq!(body["policy"], "ask");
    assert_eq!(repo::get_exec_policy(&t.pool, &sid).await.unwrap(), "ask");

    // 按会话隔离，且与写文件审批策略互不影响。
    let (_, body) = get_exec_policy(&t.app, &sid_other).await;
    assert_eq!(body["policy"], "auto");
    repo::set_write_policy(&t.pool, &sid, "ask").await.unwrap();
    repo::set_write_policy(&t.pool, &sid_other, "ask")
        .await
        .unwrap();
    let (_, body) = get_exec_policy(&t.app, &sid_other).await;
    assert_eq!(
        body["policy"], "auto",
        "write policy must not affect exec policy"
    );

    let (status, _) = get_exec_policy(&t.app, "ses_missing_exec").await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let (status, _) = set_exec_policy(&t.app, "ses_missing_exec", "ask").await;
    assert_eq!(status, StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn ask_mode_run_command_waits_for_approval_and_executes_after_approve() {
    let command = "python3 scripts/todo.py";
    let (t, llm) = new_scripted_app(follow_up_command_script(command), 5_000).await;
    let sid = setup_session_with_prior_user(&t.app).await;
    let (status, body) = set_exec_policy(&t.app, &sid, "ask").await;
    assert_eq!(status, StatusCode::OK, "{body}");

    let stream_task = spawn_stream(&t.app, &sid, "运行验证脚本");
    let pending = wait_pending_approval(&t.app, &sid).await;
    let approval_id = str_field(&pending, "id");
    assert_eq!(pending["status"], "pending");
    assert_eq!(pending["tool_name"], "run_command");
    assert_eq!(pending["change_type"], "command");
    assert_eq!(pending["path"], "command");
    assert_eq!(pending["old_content"], "");
    assert_eq!(pending["new_content"], command);
    assert_eq!(pending["agent_id"], "lead");
    assert_eq!(pending["decided_by"], "");
    assert!(pending["tool_id"].is_string());
    let diff = pending["diff"].as_str().unwrap_or("");
    assert!(
        diff.contains(command),
        "diff should summarize command: {diff}"
    );
    assert!(approvals::is_pending(&approval_id));

    let (status, decided) =
        post_decision(&t.app, &approval_id, json!({ "decision": "approve" })).await;
    assert_eq!(status, StatusCode::OK, "{decided}");
    assert_eq!(decided["status"], "approved");
    assert_eq!(decided["decided_by"], "user");
    assert_eq!(decided["change_type"], "command");

    let (status, headers, body) = stream_task.await.expect("stream task");
    assert_eq!(status, StatusCode::OK);
    assert!(
        headers
            .get("content-type")
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .contains("text/event-stream")
    );
    let frames = parse_sse(core::str::from_utf8(&body).unwrap());
    assert_eq!(
        frames.last().and_then(|f| f.event.as_deref()),
        Some("session_done")
    );
    let approval_events: Vec<&SseFrame> = frames
        .iter()
        .filter(|f| f.event.as_deref() == Some("write_approval_update"))
        .collect();
    assert!(approval_events.len() >= 2, "pending + approved events");
    assert_eq!(approval_events[0].data["approval"]["status"], "pending");
    assert_eq!(
        approval_events[0].data["approval"]["change_type"],
        "command"
    );
    assert!(frames.iter().any(|f| {
        f.event.as_deref() == Some("write_approval_update")
            && f.data["approval"]["status"] == "approved"
            && f.data["approval"]["id"] == approval_id
    }));

    // 工具卡片状态：running → awaiting_approval（带 approval_id）→ done，且目标为命令文本。
    let tool_statuses: Vec<String> = frames
        .iter()
        .filter(|f| f.event.as_deref() == Some("tool_update"))
        .filter_map(|f| f.data["tool"]["status"].as_str().map(str::to_string))
        .collect();
    assert!(
        tool_statuses.contains(&"awaiting_approval".to_string()),
        "{tool_statuses:?}"
    );
    assert_eq!(tool_statuses.first().map(String::as_str), Some("running"));
    assert_eq!(tool_statuses.last().map(String::as_str), Some("done"));
    let awaiting_tool = frames
        .iter()
        .find(|f| {
            f.event.as_deref() == Some("tool_update")
                && f.data["tool"]["status"] == "awaiting_approval"
        })
        .expect("awaiting tool_update");
    assert_eq!(awaiting_tool.data["tool"]["approval_id"], approval_id);
    assert_eq!(awaiting_tool.data["tool"]["name"], "run_command");
    assert_eq!(awaiting_tool.data["tool"]["target"], command);
    assert!(
        awaiting_tool.data["tool"]["input"]
            .as_str()
            .unwrap_or("")
            .contains(command)
    );
    let final_tool = frames
        .iter()
        .filter(|f| f.event.as_deref() == Some("tool_update"))
        .filter_map(|f| f.data.get("tool"))
        .next_back()
        .expect("final tool update");
    assert_eq!(final_tool["status"], "done");
    let final_output = final_tool["output"].as_str().unwrap_or("");
    assert!(
        final_output.contains("$ python3 scripts/todo.py")
            && final_output.contains("[exit code: 0]"),
        "{final_output}"
    );

    // 模型收到批准后的真实命令输出并继续完成回复。
    let requests = llm.requests();
    assert_eq!(requests.len(), 2, "model loop continues after approval");
    let response = &requests[1].function_responses[0];
    assert_eq!(response["ok"], true);
    let output = response["output"].as_str().unwrap_or("");
    assert!(output.contains("$ python3 scripts/todo.py"), "{output}");
    assert!(output.contains("[exit code: 0]"), "{output}");
    let (_, _, body) = send(&t.app, req_get(&format!("/api/sessions/{sid}/messages"))).await;
    let messages = parse_json(&body);
    assert!(
        messages
            .as_array()
            .unwrap()
            .iter()
            .any(|m| m["content"] == "命令执行完成。")
    );

    // 审批记录可查询审计，重复审批返回 409。
    let (status, _, body) = send(&t.app, req_get(&format!("/api/approvals/{approval_id}"))).await;
    assert_eq!(status, StatusCode::OK);
    let record = parse_json(&body);
    assert_eq!(record["status"], "approved");
    assert_eq!(record["change_type"], "command");
    assert_eq!(record["tool_name"], "run_command");
    let (status, _) = post_decision(&t.app, &approval_id, json!({ "decision": "approve" })).await;
    assert_eq!(status, StatusCode::CONFLICT);
}

#[tokio::test]
async fn ask_mode_reject_skips_command_and_returns_rejection_to_model() {
    let command = "python3 scripts/todo.py";
    let (t, llm) = new_scripted_app(follow_up_command_script(command), 5_000).await;
    let sid = setup_session_with_prior_user(&t.app).await;
    let (status, _) = set_exec_policy(&t.app, &sid, "ask").await;
    assert_eq!(status, StatusCode::OK);

    let stream_task = spawn_stream(&t.app, &sid, "运行验证脚本");
    let pending = wait_pending_approval(&t.app, &sid).await;
    let approval_id = str_field(&pending, "id");

    let (status, rejected) = post_decision(
        &t.app,
        &approval_id,
        json!({ "decision": "reject", "reason": "先不要执行命令" }),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{rejected}");
    assert_eq!(rejected["status"], "rejected");
    assert_eq!(rejected["reason"], "先不要执行命令");
    assert_eq!(rejected["decided_by"], "user");

    let (status, _, body) = stream_task.await.expect("stream task");
    assert_eq!(status, StatusCode::OK);
    let frames = parse_sse(core::str::from_utf8(&body).unwrap());
    assert_eq!(
        frames.last().and_then(|f| f.event.as_deref()),
        Some("session_done")
    );
    assert!(frames.iter().any(|f| {
        f.event.as_deref() == Some("write_approval_update")
            && f.data["approval"]["status"] == "rejected"
            && f.data["approval"]["reason"] == "先不要执行命令"
            && f.data["approval"]["change_type"] == "command"
    }));
    let final_tool = frames
        .iter()
        .filter(|f| f.event.as_deref() == Some("tool_update"))
        .filter_map(|f| f.data.get("tool"))
        .next_back()
        .expect("tool update");
    assert_eq!(final_tool["status"], "error");
    let tool_output = final_tool["output"].as_str().unwrap_or("");
    assert!(
        tool_output.contains("用户拒绝执行命令：先不要执行命令"),
        "{tool_output}"
    );

    // 模型收到拒绝结果（不含命令执行输出），继续完成回复。
    let requests = llm.requests();
    assert_eq!(requests.len(), 2);
    let response = &requests[1].function_responses[0];
    assert_eq!(response["ok"], false);
    let output = response["output"].as_str().unwrap_or("");
    assert!(
        output.contains("用户拒绝执行命令：先不要执行命令"),
        "{output}"
    );
    assert!(
        !output.contains("[exit code"),
        "rejected command must not run: {output}"
    );
    let (_, _, body) = send(&t.app, req_get(&format!("/api/sessions/{sid}/messages"))).await;
    let messages = parse_json(&body);
    assert!(
        messages
            .as_array()
            .unwrap()
            .iter()
            .any(|m| m["content"] == "命令未执行。")
    );
    let (_, _, body) = send(&t.app, req_get(&format!("/api/approvals/{approval_id}"))).await;
    let record = parse_json(&body);
    assert_eq!(record["status"], "rejected");
    assert!(!approvals::is_pending(&approval_id));
}

#[tokio::test]
async fn ask_mode_timeout_expires_command_approval_and_continues_agent_loop() {
    let command = "python3 scripts/todo.py";
    let (t, llm) = new_scripted_app(follow_up_command_script(command), 60).await;
    let sid = setup_session_with_prior_user(&t.app).await;
    let (status, _) = set_exec_policy(&t.app, &sid, "ask").await;
    assert_eq!(status, StatusCode::OK);

    let (status, _, body) = tokio::time::timeout(
        Duration::from_secs(3),
        send(
            &t.app,
            req_json(
                Method::POST,
                &format!("/api/sessions/{sid}/stream"),
                &json!({ "prompt": "运行验证脚本" }),
            ),
        ),
    )
    .await
    .expect("timeout approval must not hang");
    assert_eq!(status, StatusCode::OK);
    let frames = parse_sse(core::str::from_utf8(&body).unwrap());
    assert!(frames.iter().any(|f| {
        f.event.as_deref() == Some("write_approval_update")
            && f.data["approval"]["status"] == "expired"
            && f.data["approval"]["change_type"] == "command"
    }));
    assert_eq!(
        frames.last().and_then(|f| f.event.as_deref()),
        Some("session_done")
    );
    let records = list_approvals(&t.app, &sid, "").await;
    assert_eq!(records.len(), 1);
    assert_eq!(records[0]["status"], "expired");
    assert_eq!(records[0]["decided_by"], "system");
    let approval_id = str_field(&records[0], "id");
    assert!(!approvals::is_pending(&approval_id));
    let requests = llm.requests();
    assert_eq!(requests.len(), 2);
    assert_eq!(requests[1].function_responses[0]["ok"], false);
    let output = requests[1].function_responses[0]["output"]
        .as_str()
        .unwrap_or("");
    assert!(output.contains("超时"), "{output}");
    assert!(!output.contains("[exit code"), "{output}");
    // 超时后提交审批返回 409。
    let (status, _) = post_decision(&t.app, &approval_id, json!({ "decision": "approve" })).await;
    assert_eq!(status, StatusCode::CONFLICT);
}

#[tokio::test]
async fn ask_mode_interrupt_cancels_pending_command_approval_and_cleans_registry() {
    let command = "python3 scripts/todo.py";
    let (t, _llm) = new_scripted_app(follow_up_command_script(command), 5_000).await;
    let sid = setup_session_with_prior_user(&t.app).await;
    let (status, _) = set_exec_policy(&t.app, &sid, "ask").await;
    assert_eq!(status, StatusCode::OK);

    let stream_task = spawn_stream(&t.app, &sid, "运行会被取消的命令");
    let pending = wait_pending_approval(&t.app, &sid).await;
    let approval_id = str_field(&pending, "id");
    assert!(approvals::is_pending(&approval_id));

    let (status, _, _) = send(
        &t.app,
        req_json(
            Method::POST,
            &format!("/api/sessions/{sid}/interrupt"),
            &json!({}),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    let (status, _, body) = tokio::time::timeout(Duration::from_secs(3), stream_task)
        .await
        .expect("cancelled stream must finish promptly")
        .expect("stream task");
    assert_eq!(status, StatusCode::OK);
    let frames = parse_sse(core::str::from_utf8(&body).unwrap());
    assert!(frames.iter().any(|f| {
        f.event.as_deref() == Some("write_approval_update")
            && f.data["approval"]["status"] == "cancelled"
            && f.data["approval"]["change_type"] == "command"
    }));
    assert!(frames.iter().any(|f| {
        f.event.as_deref() == Some("tool_update")
            && f.data["tool"]["status"] == "error"
            && f.data["tool"]["output"] == "已取消"
    }));

    let (status, _, body) = send(&t.app, req_get(&format!("/api/approvals/{approval_id}"))).await;
    assert_eq!(status, StatusCode::OK);
    let record = parse_json(&body);
    assert_eq!(record["status"], "cancelled");
    assert_eq!(record["decided_by"], "system");
    assert!(
        list_approvals(&t.app, &sid, "?status=pending")
            .await
            .is_empty()
    );
    assert!(!approvals::is_pending(&approval_id));
    let (_, _, body) = send(&t.app, req_get(&format!("/api/sessions/{sid}"))).await;
    assert_ne!(parse_json(&body)["status"], "running");
}

#[tokio::test]
async fn auto_mode_run_command_executes_without_creating_approval() {
    let command = "python3 scripts/todo.py";
    let (t, llm) = new_scripted_app(follow_up_command_script(command), 5_000).await;
    let sid = setup_session_with_prior_user(&t.app).await;
    // 默认策略 auto：无需切换策略，且写文件策略保持 auto 也不影响命令执行。
    let (_, body) = get_exec_policy(&t.app, &sid).await;
    assert_eq!(body["policy"], "auto");

    let stream_task = spawn_stream(&t.app, &sid, "运行验证脚本");
    let (status, _, body) = stream_task.await.expect("stream task");
    assert_eq!(status, StatusCode::OK);
    let frames = parse_sse(core::str::from_utf8(&body).unwrap());
    assert!(!frames.iter().any(|f| {
        f.event.as_deref() == Some("write_approval_update")
            || (f.event.as_deref() == Some("tool_update")
                && f.data["tool"]["status"] == "awaiting_approval")
    }));
    assert!(list_approvals(&t.app, &sid, "").await.is_empty());
    let final_tool = frames
        .iter()
        .filter(|f| f.event.as_deref() == Some("tool_update"))
        .filter_map(|f| f.data.get("tool"))
        .next_back()
        .expect("tool update");
    assert_eq!(final_tool["status"], "done");
    let output = final_tool["output"].as_str().unwrap_or("");
    assert!(output.contains("[exit code: 0]"), "{output}");
    let requests = llm.requests();
    assert_eq!(requests.len(), 2);
    assert_eq!(requests[1].function_responses[0]["ok"], true);
    let (_, _, body) = send(&t.app, req_get(&format!("/api/sessions/{sid}/messages"))).await;
    let messages = parse_json(&body);
    assert!(
        messages
            .as_array()
            .unwrap()
            .iter()
            .any(|m| m["content"] == "命令执行完成。")
    );
}

#[tokio::test]
async fn ask_mode_applies_to_dispatched_sub_agent_command_and_records_agent_id() {
    let (t, llm) = new_scripted_app(
        Box::new(|req| {
            let system = system_text(req);
            if system.contains("追问阶段分派处理") {
                if has_function_response(req) {
                    return vec![text_response("子任务命令已完成。")];
                }
                return vec![tool_call_response(vec![(
                    "call_sub_cmd",
                    "run_command",
                    json!({ "command": "ls -la" }),
                )])];
            }
            if has_function_response(req) {
                return vec![text_response("已分派并完成。")];
            }
            vec![tool_call_response(vec![(
                "call_dispatch",
                "dispatch_agent",
                json!({
                    "agent": "coder",
                    "title": "列目录",
                    "description": "运行 ls -la 检查工作区"
                }),
            )])]
        }),
        5_000,
    )
    .await;
    let sid = setup_session_with_prior_user(&t.app).await;
    let (status, _) = set_exec_policy(&t.app, &sid, "ask").await;
    assert_eq!(status, StatusCode::OK);

    let stream_task = spawn_stream(&t.app, &sid, "请分派编码 Agent 检查目录");
    let pending = wait_pending_approval(&t.app, &sid).await;
    let approval_id = str_field(&pending, "id");
    // 子 Agent 发起的 run_command 同样进入审批，agent_id 为发起角色且关联子 Agent 消息。
    assert_eq!(pending["agent_id"], "coder");
    assert_eq!(pending["tool_name"], "run_command");
    assert_eq!(pending["change_type"], "command");
    assert_eq!(pending["new_content"], "ls -la");
    assert_eq!(pending["path"], "command");
    assert!(pending["message_id"].is_string());

    let (status, decided) =
        post_decision(&t.app, &approval_id, json!({ "decision": "approve" })).await;
    assert_eq!(status, StatusCode::OK, "{decided}");
    assert_eq!(decided["status"], "approved");

    let (status, _, body) = stream_task.await.expect("stream task");
    assert_eq!(status, StatusCode::OK);
    let frames = parse_sse(core::str::from_utf8(&body).unwrap());
    assert_eq!(
        frames.last().and_then(|f| f.event.as_deref()),
        Some("session_done")
    );
    let requests = llm.requests();
    assert!(
        requests
            .iter()
            .filter(|r| r.system.contains("追问阶段分派处理"))
            .any(|r| r.function_responses.iter().any(|f| f["ok"] == true
                && f["output"]
                    .as_str()
                    .unwrap_or("")
                    .contains("[exit code: 0]"))),
        "sub-agent should receive approved command result: {requests:?}"
    );
    assert!(
        requests
            .iter()
            .filter(|r| !r.system.contains("追问阶段分派处理"))
            .any(|r| r.function_responses.iter().any(|f| f["output"]
                .as_str()
                .unwrap_or("")
                .contains("子任务命令已完成"))),
        "lead should receive dispatch result: {requests:?}"
    );

    // 审批记录按会话隔离。
    let sid_other = setup_session_with_prior_user(&t.app).await;
    assert!(list_approvals(&t.app, &sid_other, "").await.is_empty());
    assert_eq!(
        list_approvals(&t.app, &sid, "?status=approved").await.len(),
        1
    );
}
