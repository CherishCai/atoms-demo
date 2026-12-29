//! Agent 写文件前变更审批策略集成测试：
//! 默认 auto 行为不变、ask 模式 approve 落库、reject 不写文件且回传模型、超时 / 取消收束、
//! 重复审批 409、重连重放不重复写、策略与审批记录按会话隔离；以及 dispatch_agent 子 Agent 审批路径。

mod common;

use std::sync::{Arc, Mutex};
use std::time::Duration;

use adk_rust::prelude::{Content, Llm, LlmRequest, LlmResponse};
use axum::body::Body;
use axum::http::{Method, Request, StatusCode};
use common::*;
use multiagent_backend::approvals;
use multiagent_backend::build_app;
use multiagent_backend::models::WriteApproval;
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
    tool_names: Vec<String>,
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
        "scripted-approval-llm"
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
                tool_names: req.tools.keys().cloned().collect(),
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
            &json!({ "name": "审批测试项目" }),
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
            &json!({ "project_id": pid, "title": "审批测试" }),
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

async fn set_policy(app: &axum::Router, sid: &str, policy: &str) -> (StatusCode, Value) {
    let (status, _, body) = send(
        app,
        req_json(
            Method::PUT,
            &format!("/api/sessions/{sid}/write-policy"),
            &json!({ "policy": policy }),
        ),
    )
    .await;
    (status, parse_json(&body))
}

async fn get_policy(app: &axum::Router, sid: &str) -> Value {
    let (status, _, body) = send(app, req_get(&format!("/api/sessions/{sid}/write-policy"))).await;
    assert_eq!(status, StatusCode::OK);
    parse_json(&body)
}

async fn list_files(app: &axum::Router, sid: &str) -> Vec<Value> {
    let (status, _, body) = send(app, req_get(&format!("/api/sessions/{sid}/files"))).await;
    assert_eq!(status, StatusCode::OK);
    parse_json(&body).as_array().cloned().unwrap_or_default()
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

fn agui_attach_request(sid: &str) -> Request<Body> {
    Request::builder()
        .method(Method::GET)
        .uri(format!("/api/ag-ui/sessions/{sid}/stream"))
        .header("accept", "text/event-stream")
        .body(Body::empty())
        .expect("build agui attach request")
}

fn follow_up_write_script(path: &'static str, content: &'static str) -> ScriptFn {
    Box::new(move |req| {
        if has_function_response(req) {
            let responses = function_responses(req);
            if responses.iter().any(|r| r["ok"].as_bool() == Some(true)) {
                return vec![text_response("写文件操作已完成。")];
            }
            return vec![text_response("写文件操作未完成。")];
        }
        vec![tool_call_response(vec![(
            "call_write",
            "write_file",
            json!({ "path": path, "content": content, "summary": "审批测试文件" }),
        )])]
    })
}

#[tokio::test]
async fn default_policy_is_auto_and_ask_mode_approve_writes_file_without_duplicate_on_replay() {
    let (t, llm) = new_scripted_app(
        follow_up_write_script("scripts/approved.py", "print('approved')\n"),
        5_000,
    )
    .await;
    let sid = setup_session_with_prior_user(&t.app).await;

    // 默认 auto：显式读取策略为 auto；非法策略 400；另一会话保持独立默认 auto。
    assert_eq!(get_policy(&t.app, &sid).await["policy"], "auto");
    let (status, body) = set_policy(&t.app, &sid, "bogus").await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
    let sid_other = setup_session_with_prior_user(&t.app).await;
    assert_eq!(get_policy(&t.app, &sid_other).await["policy"], "auto");

    // 切换为 ask。
    let (status, body) = set_policy(&t.app, &sid, "ask").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["policy"], "ask");
    assert_eq!(get_policy(&t.app, &sid_other).await["policy"], "auto");

    // 发起一轮追问：模型调用 write_file，但必须挂起等待审批。
    let stream_task = spawn_stream(&t.app, &sid, "请创建 scripts/approved.py");
    let pending = wait_pending_approval(&t.app, &sid).await;
    let approval_id = str_field(&pending, "id");
    assert_eq!(pending["status"], "pending");
    assert_eq!(pending["path"], "scripts/approved.py");
    assert_eq!(pending["change_type"], "create");
    assert_eq!(pending["tool_name"], "write_file");
    assert_eq!(pending["agent_id"], "lead");
    assert_eq!(pending["decided_by"], "");
    let diff = pending["diff"].as_str().unwrap_or("");
    assert!(diff.contains("--- a/scripts/approved.py"), "{diff}");
    assert!(diff.contains("+++ b/scripts/approved.py"), "{diff}");
    assert!(diff.contains("+print('approved')"), "{diff}");
    // 审批前尚未落库任何文件，且挂起状态已在注册表中。
    assert!(list_files(&t.app, &sid).await.is_empty());
    assert!(approvals::is_pending(&approval_id));

    // 挂起期间重连（AG-UI attach）重放历史事件：包含写审批 pending 事件与 awaiting_approval 工具卡片，
    // 且重放不得执行写操作。
    let app_attach = t.app.clone();
    let sid_attach = sid.clone();
    let attach_task =
        tokio::spawn(async move { send(&app_attach, agui_attach_request(&sid_attach)).await });
    tokio::time::sleep(Duration::from_millis(40)).await;
    assert!(
        list_files(&t.app, &sid).await.is_empty(),
        "replay must not execute pending write"
    );
    let tool_events = list_approvals(&t.app, &sid, "").await;
    assert_eq!(tool_events.len(), 1);

    // 提交 approve：文件落库并继续 Agent 循环。
    let (status, decided) =
        post_decision(&t.app, &approval_id, json!({ "decision": "approve" })).await;
    assert_eq!(status, StatusCode::OK, "{decided}");
    assert_eq!(decided["status"], "approved");
    assert_eq!(decided["decided_by"], "user");
    assert!(decided["decided_at"].is_string());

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
    let names: Vec<String> = frames
        .iter()
        .map(|f| f.event.clone().unwrap_or_default())
        .collect();
    assert_eq!(names.last().map(String::as_str), Some("session_done"));
    let approval_events: Vec<&SseFrame> = frames
        .iter()
        .filter(|f| f.event.as_deref() == Some("write_approval_update"))
        .collect();
    assert!(approval_events.len() >= 2, "pending + approved events");
    assert_eq!(approval_events[0].data["approval"]["status"], "pending");
    let final_approval = approval_events
        .iter()
        .find(|f| f.data["approval"]["status"] == "approved")
        .expect("approved approval event");
    assert_eq!(final_approval.data["approval"]["id"], approval_id);
    // 工具卡片状态清晰：running → awaiting_approval → done，并带 approval_id。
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

    // 文件落库一次且版本唯一；模型收到 ok=true 的 FunctionResponse 后继续输出最终回复。
    let files = list_files(&t.app, &sid).await;
    assert_eq!(files.len(), 1);
    assert_eq!(files[0]["path"], "scripts/approved.py");
    assert_eq!(files[0]["content"], "print('approved')\n");
    let file_id = str_field(&files[0], "id");
    let (_, _, body) = send(&t.app, req_get(&format!("/api/files/{file_id}/versions"))).await;
    assert_eq!(
        parse_json(&body).as_array().unwrap().len(),
        1,
        "approval must write exactly once"
    );
    let requests = llm.requests();
    assert_eq!(requests.len(), 2, "model loop continues after approval");
    assert!(
        requests[0].tool_names.iter().any(|n| n == "write_file"),
        "tools declared: {:?}",
        requests[0].tool_names
    );
    assert_eq!(requests[1].function_responses[0]["ok"], true);
    assert!(
        requests[1].function_responses[0]["output"]
            .as_str()
            .unwrap_or("")
            .contains("已创建文件 scripts/approved.py")
    );
    let (_, _, body) = send(&t.app, req_get(&format!("/api/sessions/{sid}/messages"))).await;
    let messages = parse_json(&body);
    assert!(
        messages
            .as_array()
            .unwrap()
            .iter()
            .any(|m| m["content"] == "写文件操作已完成。")
    );

    // 重复审批返回 409，且不重复写文件。
    let (status, _) = post_decision(&t.app, &approval_id, json!({ "decision": "approve" })).await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert_eq!(list_files(&t.app, &sid).await.len(), 1);

    // 重连 attach 响应包含 pending / approved 审批事件且文件仍只有一份。
    let (status, _, body) = attach_task.await.expect("attach task");
    assert_eq!(status, StatusCode::OK);
    let attach_frames = parse_sse(core::str::from_utf8(&body).unwrap());
    assert!(
        agui_custom_names(&attach_frames)
            .iter()
            .any(|n| n == "write_approval_update"),
        "attach replay should carry write_approval_update"
    );
    assert_eq!(
        list_files(&t.app, &sid).await[0]["content"],
        "print('approved')\n"
    );
    // 审批记录可查询审计。
    let (status, _, body) = send(&t.app, req_get(&format!("/api/approvals/{approval_id}"))).await;
    assert_eq!(status, StatusCode::OK);
    let record = parse_json(&body);
    assert_eq!(record["status"], "approved");
    assert_eq!(record["decided_by"], "user");
}

#[tokio::test]
async fn ask_mode_reject_skips_write_and_returns_failure_with_reason_to_model() {
    let (t, llm) = new_scripted_app(
        Box::new(|req| {
            if has_function_response(req) {
                return vec![text_response("用户拒绝后已调整方案。")];
            }
            vec![tool_call_response(vec![(
                "call_edit",
                "edit_file",
                json!({
                    "path": "scripts/todo.py",
                    "old_string": "print('v1')",
                    "new_string": "print('v2')"
                }),
            )])]
        }),
        5_000,
    )
    .await;
    let sid = setup_session_with_prior_user(&t.app).await;
    // 预置已存在文件（含一条初始版本）。
    let (status, _, body) = send(
        &t.app,
        req_json(
            Method::POST,
            &format!("/api/sessions/{sid}/files"),
            &json!({
                "name": "todo.py",
                "path": "scripts/todo.py",
                "content": "print('v1')\n"
            }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let file_id = str_field(&parse_json(&body), "id");
    let (status, _) = set_policy(&t.app, &sid, "ask").await;
    assert_eq!(status, StatusCode::OK);

    let stream_task = spawn_stream(&t.app, &sid, "请把 todo.py 改成 v2");
    let pending = wait_pending_approval(&t.app, &sid).await;
    let approval_id = str_field(&pending, "id");
    assert_eq!(pending["tool_name"], "edit_file");
    assert_eq!(pending["change_type"], "update");
    assert_eq!(pending["old_content"], "print('v1')\n");
    assert_eq!(pending["new_content"], "print('v2')\n");
    let diff = pending["diff"].as_str().unwrap_or("");
    assert!(diff.contains("-print('v1')"), "{diff}");
    assert!(diff.contains("+print('v2')"), "{diff}");

    let (status, rejected) = post_decision(
        &t.app,
        &approval_id,
        json!({ "decision": "reject", "reason": "先不要修改生产脚本" }),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{rejected}");
    assert_eq!(rejected["status"], "rejected");
    assert_eq!(rejected["reason"], "先不要修改生产脚本");
    assert_eq!(rejected["decided_by"], "user");

    let (status, _, body) = stream_task.await.expect("stream task");
    assert_eq!(status, StatusCode::OK);
    let frames = parse_sse(core::str::from_utf8(&body).unwrap());
    let names: Vec<String> = frames
        .iter()
        .map(|f| f.event.clone().unwrap_or_default())
        .collect();
    assert_eq!(names.last().map(String::as_str), Some("session_done"));
    assert!(frames.iter().any(|f| {
        f.event.as_deref() == Some("write_approval_update")
            && f.data["approval"]["status"] == "rejected"
            && f.data["approval"]["reason"] == "先不要修改生产脚本"
    }));
    // 工具卡片最终为 error，输出包含拒绝原因。
    let final_tool = frames
        .iter()
        .filter(|f| f.event.as_deref() == Some("tool_update"))
        .filter_map(|f| f.data.get("tool"))
        .next_back()
        .expect("tool update");
    assert_eq!(final_tool["status"], "error");
    assert!(
        final_tool["output"]
            .as_str()
            .unwrap_or("")
            .contains("用户拒绝了写文件操作")
    );
    assert!(
        !frames
            .iter()
            .any(|f| f.event.as_deref() == Some("file_update"))
    );

    // 文件内容与版本完全未变。
    let files = list_files(&t.app, &sid).await;
    assert_eq!(files[0]["content"], "print('v1')\n");
    let (_, _, body) = send(&t.app, req_get(&format!("/api/files/{file_id}/versions"))).await;
    assert_eq!(parse_json(&body).as_array().unwrap().len(), 1);

    // 模型收到 ok=false 与拒绝原因后继续完成回复。
    let requests = llm.requests();
    assert_eq!(requests.len(), 2);
    let response = &requests[1].function_responses[0];
    assert_eq!(response["ok"], false);
    let output = response["output"].as_str().unwrap_or("");
    assert!(output.contains("用户拒绝了写文件操作"), "{output}");
    assert!(output.contains("先不要修改生产脚本"), "{output}");
    let (_, _, body) = send(&t.app, req_get(&format!("/api/sessions/{sid}/messages"))).await;
    let messages = parse_json(&body);
    assert!(
        messages
            .as_array()
            .unwrap()
            .iter()
            .any(|m| m["content"] == "用户拒绝后已调整方案。")
    );
    assert!(!approvals::is_pending(&approval_id));
}

#[tokio::test]
async fn ask_mode_timeout_expires_pending_approval_and_continues_agent_loop() {
    let (t, llm) = new_scripted_app(
        follow_up_write_script("scripts/timeout.py", "print('never')\n"),
        60,
    )
    .await;
    let sid = setup_session_with_prior_user(&t.app).await;
    let (status, _) = set_policy(&t.app, &sid, "ask").await;
    assert_eq!(status, StatusCode::OK);

    // 不提交任何决定：等待超时后自动收束为 expired 并回传失败结果给模型继续。
    let (status, _, body) = tokio::time::timeout(
        Duration::from_secs(3),
        send(
            &t.app,
            req_json(
                Method::POST,
                &format!("/api/sessions/{sid}/stream"),
                &json!({ "prompt": "写一个超时测试文件" }),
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
    }));
    assert_eq!(
        frames.last().and_then(|f| f.event.as_deref()),
        Some("session_done")
    );
    assert!(list_files(&t.app, &sid).await.is_empty());
    let records = list_approvals(&t.app, &sid, "").await;
    assert_eq!(records.len(), 1);
    assert_eq!(records[0]["status"], "expired");
    assert_eq!(records[0]["decided_by"], "system");
    let requests = llm.requests();
    assert_eq!(requests.len(), 2);
    assert_eq!(requests[1].function_responses[0]["ok"], false);
    assert!(
        requests[1].function_responses[0]["output"]
            .as_str()
            .unwrap_or("")
            .contains("超时")
    );
    let approval_id = str_field(&records[0], "id");
    assert!(!approvals::is_pending(&approval_id));
    // 超时后提交审批返回 409。
    let (status, _) = post_decision(&t.app, &approval_id, json!({ "decision": "approve" })).await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert!(list_files(&t.app, &sid).await.is_empty());
}

#[tokio::test]
async fn ask_mode_interrupt_cancels_pending_approval_and_cleans_registry() {
    let (t, _llm) = new_scripted_app(
        follow_up_write_script("scripts/cancel.py", "print('cancelled')\n"),
        5_000,
    )
    .await;
    let sid = setup_session_with_prior_user(&t.app).await;
    let (status, _) = set_policy(&t.app, &sid, "ask").await;
    assert_eq!(status, StatusCode::OK);

    let stream_task = spawn_stream(&t.app, &sid, "写一个会被取消的文件");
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
    let stream_res = tokio::time::timeout(Duration::from_secs(3), stream_task)
        .await
        .expect("cancelled stream must finish promptly")
        .expect("stream task");
    assert_eq!(stream_res.0, StatusCode::OK);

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
    assert!(list_files(&t.app, &sid).await.is_empty());
    assert!(!approvals::is_pending(&approval_id));
    let (_, _, body) = send(&t.app, req_get(&format!("/api/sessions/{sid}"))).await;
    assert_ne!(parse_json(&body)["status"], "running");
}

#[tokio::test]
async fn ask_mode_applies_to_dispatched_sub_agent_and_records_are_isolated_per_session() {
    let (t, llm) = new_scripted_app(
        Box::new(|req| {
            let system = system_text(req);
            if system.contains("追问阶段分派处理") {
                if has_function_response(req) {
                    return vec![text_response("子任务已完成。")];
                }
                return vec![tool_call_response(vec![(
                    "call_sub_write",
                    "write_file",
                    json!({ "path": "scripts/dispatched.py", "content": "print('sub')\n" }),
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
                    "title": "补充脚本",
                    "description": "创建 scripts/dispatched.py"
                }),
            )])]
        }),
        5_000,
    )
    .await;
    let sid = setup_session_with_prior_user(&t.app).await;
    let (status, _) = set_policy(&t.app, &sid, "ask").await;
    assert_eq!(status, StatusCode::OK);

    let stream_task = spawn_stream(&t.app, &sid, "请分派编码 Agent 补充脚本");
    let pending = wait_pending_approval(&t.app, &sid).await;
    let approval_id = str_field(&pending, "id");
    // 子 Agent 发起的写文件同样进入审批，记录 agent_id 为 coder 且关联子 Agent 消息。
    assert_eq!(pending["agent_id"], "coder");
    assert_eq!(pending["path"], "scripts/dispatched.py");
    assert!(pending["message_id"].is_string());
    assert!(list_files(&t.app, &sid).await.is_empty());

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
    let files = list_files(&t.app, &sid).await;
    assert_eq!(files.len(), 1);
    assert_eq!(files[0]["path"], "scripts/dispatched.py");
    assert_eq!(files[0]["content"], "print('sub')\n");

    // 子 Agent 的模型循环在批准后收到成功结果并继续完成；主控也收到 dispatch 成功结果。
    let requests = llm.requests();
    assert!(
        requests
            .iter()
            .filter(|r| r.system.contains("追问阶段分派处理"))
            .any(|r| r.function_responses.iter().any(|f| f["ok"] == true)),
        "sub-agent should receive approved tool result: {requests:?}"
    );
    assert!(
        requests
            .iter()
            .filter(|r| !r.system.contains("追问阶段分派处理"))
            .any(|r| r
                .function_responses
                .iter()
                .any(|f| { f["output"].as_str().unwrap_or("").contains("子任务已完成") })),
        "lead should receive dispatch result: {requests:?}"
    );

    // 审批记录按会话隔离：另一会话列表为空，策略默认 auto。
    let sid_other = setup_session_with_prior_user(&t.app).await;
    assert!(list_approvals(&t.app, &sid_other, "").await.is_empty());
    assert_eq!(get_policy(&t.app, &sid_other).await["policy"], "auto");
    assert_eq!(
        list_approvals(&t.app, &sid, "?status=approved").await.len(),
        1
    );
}

#[tokio::test]
async fn failed_decision_does_not_overwrite_another_request_or_settle_pending_to_cancelled() {
    let t = new_app().await;
    let sid = setup_session_with_prior_user(&t.app).await;
    let approval = WriteApproval {
        id: "appr_orphan".to_string(),
        session_id: sid.clone(),
        message_id: None,
        tool_id: None,
        tool_name: "write_file".to_string(),
        agent_id: "lead".to_string(),
        path: "scripts/orphan.py".to_string(),
        change_type: "create".to_string(),
        old_content: String::new(),
        new_content: "print('x')\n".to_string(),
        diff: String::new(),
        status: "pending".to_string(),
        reason: String::new(),
        requested_at: "2026-01-01T00:00:00.000Z".to_string(),
        decided_at: None,
        decided_by: String::new(),
    };
    repo::insert_write_approval(&t.pool, &approval)
        .await
        .expect("insert approval");
    // 没有等待中的编排器：提交决定必须返回 409，且不能把 pending 记录错误写成 cancelled。
    let (status, _) = post_decision(&t.app, &approval.id, json!({ "decision": "reject" })).await;
    assert_eq!(status, StatusCode::CONFLICT);
    let (status, _, body) = send(&t.app, req_get(&format!("/api/approvals/{}", approval.id))).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(parse_json(&body)["status"], "pending");
}

#[tokio::test]
async fn global_approval_audit_lists_filters_and_limits() {
    let t = new_app().await;
    let sid = setup_session_with_prior_user(&t.app).await;
    let make = |id: &str, status: &str, requested_at: &str| WriteApproval {
        id: id.to_string(),
        session_id: sid.clone(),
        message_id: None,
        tool_id: None,
        tool_name: "write_file".to_string(),
        agent_id: "lead".to_string(),
        path: format!("scripts/{id}.py"),
        change_type: "create".to_string(),
        old_content: String::new(),
        new_content: "print('x')\n".to_string(),
        diff: String::new(),
        status: status.to_string(),
        reason: String::new(),
        requested_at: requested_at.to_string(),
        decided_at: None,
        decided_by: String::new(),
    };
    for approval in [
        make("appr_old", "approved", "2026-01-01T00:00:00.000Z"),
        make("appr_pending", "pending", "2026-01-01T00:01:00.000Z"),
        make("appr_rejected", "rejected", "2026-01-01T00:02:00.000Z"),
    ] {
        repo::insert_write_approval(&t.pool, &approval)
            .await
            .expect("insert approval");
    }

    let (status, _, body) = send(&t.app, req_get("/api/approvals")).await;
    assert_eq!(status, StatusCode::OK);
    let all = parse_json(&body);
    let ids: Vec<&str> = all
        .as_array()
        .expect("audit list")
        .iter()
        .filter_map(|item| item["id"].as_str())
        .collect();
    assert_eq!(ids, vec!["appr_rejected", "appr_pending", "appr_old"]);

    let (status, _, body) = send(&t.app, req_get("/api/approvals?status=pending")).await;
    assert_eq!(status, StatusCode::OK);
    let pending = parse_json(&body);
    assert_eq!(pending.as_array().unwrap().len(), 1);
    assert_eq!(pending[0]["id"], "appr_pending");

    let (status, _, body) = send(&t.app, req_get("/api/approvals?limit=1")).await;
    assert_eq!(status, StatusCode::OK);
    let limited = parse_json(&body);
    assert_eq!(limited.as_array().unwrap().len(), 1);
    assert_eq!(limited[0]["id"], "appr_rejected");

    // limit 越界时收敛到合法范围（0 -> 1，999 -> 200），而不是返回错误或全量。
    let (status, _, body) = send(&t.app, req_get("/api/approvals?limit=0")).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(parse_json(&body).as_array().unwrap().len(), 1);
}
