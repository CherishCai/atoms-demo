//! 追问阶段主控通过 `dispatch_agent` 按需分派子 Agent 的集成测试。
//!
//! 覆盖：
//! - 主控请求声明 `dispatch_agent` / `AskUserQuestion`，子 Agent 请求仅 6 个会话工具；
//! - 分派会创建任务、指派卡片、嵌套子 Agent 消息并执行工具，结果回传主控；
//! - 非法角色与超出分派上限时返回 `ok:false` 给模型且不新建任务；
//! - 分派只有一层：子 Agent 调用 `dispatch_agent` 只收到错误结果，不递归建任务；
//! - 取消信号直接终止分派：任务 / 指派卡片不会被标成 done，子 Agent 消息不残留 streaming。

mod common;

use std::future::pending;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use adk_rust::prelude::{Content, Llm, LlmRequest, LlmResponse};
use axum::http::{Method, StatusCode};
use common::*;
use multiagent_backend::build_app;
use multiagent_backend::orchestrator;
use multiagent_backend::sandbox::Runtime;
use multiagent_backend::state::AppState;
use serde_json::{Value, json};
use tokio::sync::Notify;

type ScriptFn = Box<dyn Fn(&LlmRequest) -> Vec<LlmResponse> + Send + Sync>;

/// 单次模型请求的快照：用于断言系统提示词、用户文本、工具声明与 FunctionResponse。
#[derive(Debug, Clone)]
struct CapturedRequest {
    system: String,
    user: String,
    tool_names: Vec<String>,
    function_responses: Vec<Value>,
}

struct ScriptedLlm {
    script: ScriptFn,
    requests: Mutex<Vec<CapturedRequest>>,
    call_count: Mutex<usize>,
}

impl ScriptedLlm {
    fn new(script: ScriptFn) -> Self {
        Self {
            script,
            requests: Mutex::new(Vec::new()),
            call_count: Mutex::new(0),
        }
    }

    fn requests(&self) -> Vec<CapturedRequest> {
        self.requests
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    fn calls(&self) -> usize {
        *self.call_count.lock().unwrap_or_else(|e| e.into_inner())
    }
}

fn role_text(req: &LlmRequest, role: &str) -> String {
    req.contents
        .iter()
        .filter(|c| c.role == role)
        .flat_map(|c| c.parts.iter())
        .filter_map(|p| match p {
            adk_rust::Part::Text { text } => Some(text.as_str()),
            _ => None,
        })
        .collect::<Vec<_>>()
        .join("\n")
}

fn system_text(req: &LlmRequest) -> String {
    role_text(req, "system")
}

fn user_text(req: &LlmRequest) -> String {
    role_text(req, "user")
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
    req.contents.iter().any(|c| {
        c.parts
            .iter()
            .any(|p| matches!(p, adk_rust::Part::FunctionResponse { .. }))
    })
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
        "scripted-llm"
    }

    async fn generate_content(
        &self,
        req: LlmRequest,
        _stream: bool,
    ) -> adk_rust::Result<adk_rust::LlmResponseStream> {
        {
            let mut count = self.call_count.lock().unwrap_or_else(|e| e.into_inner());
            *count += 1;
        }
        let captured = CapturedRequest {
            system: system_text(&req),
            user: user_text(&req),
            tool_names: req.tools.keys().cloned().collect(),
            function_responses: function_responses(&req),
        };
        self.requests
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .push(captured);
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
            &json!({ "name": "追问分派测试项目" }),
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
            &json!({ "project_id": pid, "title": "追问分派测试" }),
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
            &json!({ "role": "user", "content": "请用 Python 写一个待办脚本" }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    sid
}

async fn stream_follow_up(app: &axum::Router, sid: &str, prompt: &str) -> Vec<SseFrame> {
    let (status, _, body) = send(
        app,
        req_json(
            Method::POST,
            &format!("/api/sessions/{sid}/stream"),
            &json!({ "prompt": prompt }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    parse_sse(core::str::from_utf8(&body).unwrap())
}

fn event_names(frames: &[SseFrame]) -> Vec<String> {
    frames
        .iter()
        .map(|f| f.event.clone().unwrap_or_default())
        .collect()
}

#[tokio::test]
async fn follow_up_lead_dispatches_coder_and_reads_back_result() {
    let (t, llm) = new_scripted_app(Box::new(|req| {
        let system = system_text(req);
        if system.contains("主控调度") {
            if has_function_response(req) {
                return vec![text_response("已安排编码 Agent 完成脚本修改并验证通过。")];
            }
            return vec![tool_call_response(vec![(
                "call_dispatch",
                "dispatch_agent",
                json!({
                    "agent": "coder",
                    "title": "修改待办脚本",
                    "description": "把 scripts/todo.py 输出改为 v2 并运行验证"
                }),
            )])];
        }
        // 子 Agent（编码）
        if has_function_response(req) {
            return vec![text_response("已将 scripts/todo.py 改为打印 v2 并运行验证通过。")];
        }
        vec![tool_call_response(vec![(
            "call_write",
            "write_file",
            json!({ "path": "scripts/todo.py", "content": "print('v2')\n", "summary": "待办脚本 v2" }),
        )])]
    }))
    .await;
    let sid = setup_session_with_prior_user(&t.app).await;
    let prompt = "请把 scripts/todo.py 的输出改为 v2 并运行验证";
    let frames = stream_follow_up(&t.app, &sid, prompt).await;
    let names = event_names(&frames);
    assert_eq!(names.last().map(String::as_str), Some("session_done"));

    // 任务事件：新任务 assignee=coder，最终 done 且 result 等于子 Agent 输出。
    let task_events: Vec<&SseFrame> = frames
        .iter()
        .filter(|f| f.event.as_deref() == Some("task_update"))
        .collect();
    let created = task_events
        .iter()
        .find(|f| f.data["task"]["title"] == "修改待办脚本")
        .expect("dispatched task created");
    assert_eq!(created.data["task"]["assignee_agent_id"], "coder");
    let task_id = created.data["task"]["id"].as_str().unwrap().to_string();
    let done = task_events
        .iter()
        .find(|f| f.data["task"]["id"] == task_id && f.data["task"]["status"] == "done")
        .expect("dispatched task done");
    assert_eq!(
        done.data["task"]["result"],
        "已将 scripts/todo.py 改为打印 v2 并运行验证通过。"
    );

    // 指派卡片：pending（message_start）→ accepted → done。
    let assign_start = frames
        .iter()
        .find(|f| {
            f.event.as_deref() == Some("message_start")
                && f.data["message"]["kind"] == "assignment"
                && f.data["message"]["assignment"]["to"] == "coder"
        })
        .expect("assignment message_start");
    assert_eq!(
        assign_start.data["message"]["assignment"]["status"],
        "pending"
    );
    let assign_id = assign_start.data["message"]["id"]
        .as_str()
        .unwrap()
        .to_string();
    let updates: Vec<Value> = frames
        .iter()
        .filter(|f| {
            f.event.as_deref() == Some("assignment_update") && f.data["message_id"] == assign_id
        })
        .map(|f| f.data["assignment"].clone())
        .collect();
    assert_eq!(updates.len(), 2, "assignment updates: {updates:?}");
    assert_eq!(updates[0]["to"], "coder");
    assert_eq!(updates[0]["status"], "accepted");
    assert_eq!(updates[1]["status"], "done");

    // 子 Agent 嵌套消息：agent_id=coder，parent_ref 指向指派卡片。
    let sub_msg = frames
        .iter()
        .find(|f| {
            f.event.as_deref() == Some("message_start")
                && f.data["message"]["agent_id"] == "coder"
                && f.data["message"]["kind"] == "normal"
        })
        .expect("sub agent message_start");
    assert_eq!(sub_msg.data["message"]["parent_ref"], assign_id);
    assert_eq!(sub_msg.data["message"]["task_ref"], task_id);
    let sub_msg_id = sub_msg.data["message"]["id"].as_str().unwrap().to_string();

    // 子 Agent 的 write_file 工具卡片挂在子 Agent 消息下。
    let sub_tools: Vec<&SseFrame> = frames
        .iter()
        .filter(|f| f.event.as_deref() == Some("tool_update") && f.data["message_id"] == sub_msg_id)
        .collect();
    assert!(
        sub_tools
            .iter()
            .any(|f| f.data["tool"]["name"] == "write_file" && f.data["tool"]["status"] == "done"),
        "write_file tool update under sub agent message"
    );
    assert!(
        sub_tools
            .iter()
            .all(|f| f.data["tool"]["name"] != "dispatch_agent")
    );
    assert!(
        frames
            .iter()
            .any(|f| f.event.as_deref() == Some("file_created")
                && f.data["file"]["path"] == "scripts/todo.py")
    );

    // 模型请求断言：主控声明 dispatch_agent；子 Agent 请求恰好 6 个会话工具。
    let requests = llm.requests();
    let lead_reqs: Vec<&CapturedRequest> = requests
        .iter()
        .filter(|r| r.system.contains("主控调度"))
        .collect();
    let sub_reqs: Vec<&CapturedRequest> = requests
        .iter()
        .filter(|r| !r.system.contains("主控调度"))
        .collect();
    assert_eq!(lead_reqs.len(), 2, "lead calls: {}", llm.calls());
    assert!(
        lead_reqs[0]
            .tool_names
            .iter()
            .any(|n| n == "dispatch_agent")
    );
    assert!(
        lead_reqs[0]
            .tool_names
            .iter()
            .any(|n| n == "AskUserQuestion")
    );
    assert!(sub_reqs.len() >= 2, "coder writes file then replies");
    let mut expected_sub_tools = vec![
        "edit_file",
        "list_files",
        "read_file",
        "run_command",
        "search_files",
        "write_file",
    ];
    expected_sub_tools.sort();
    for req in &sub_reqs {
        let mut names = req.tool_names.clone();
        names.sort();
        assert_eq!(names, expected_sub_tools, "sub agent tools");
    }

    // 子 Agent 的 user 文本：当前追问 + 分派任务 + 自身历史工作（含原始需求）。
    let sub_user = &sub_reqs[0].user;
    assert!(sub_user.contains("【用户当前追问】"), "{sub_user}");
    assert!(sub_user.contains(prompt), "{sub_user}");
    assert!(sub_user.contains("【主控分派的任务】"), "{sub_user}");
    assert!(sub_user.contains("修改待办脚本"), "{sub_user}");
    assert!(
        sub_user.contains("把 scripts/todo.py 输出改为 v2 并运行验证"),
        "{sub_user}"
    );
    assert!(sub_user.contains("【你的历史工作】"), "{sub_user}");
    assert!(
        sub_user.contains("请用 Python 写一个待办脚本"),
        "{sub_user}"
    );

    // 主控最后一次请求的 FunctionResponse 含子 Agent 结果文本。
    let last_lead = lead_reqs.last().unwrap();
    let fr = last_lead
        .function_responses
        .iter()
        .find(|v| {
            v["output"]
                .as_str()
                .unwrap_or("")
                .contains("已将 scripts/todo.py 改为打印 v2 并运行验证通过。")
        })
        .expect("dispatch result returned to lead");
    assert_eq!(fr["ok"], true);

    // 任务列表长度 +1，任务结果等于子 Agent 输出。
    let (_, _, body) = send(&t.app, req_get(&format!("/api/sessions/{sid}/tasks"))).await;
    let tasks = parse_json(&body);
    let list = tasks.as_array().unwrap();
    assert_eq!(list.len(), 1);
    assert_eq!(list[0]["id"], task_id);
    assert_eq!(list[0]["status"], "done");
    assert_eq!(
        list[0]["result"],
        "已将 scripts/todo.py 改为打印 v2 并运行验证通过。"
    );

    // 主控最终答复落库。
    let (_, _, body) = send(&t.app, req_get(&format!("/api/sessions/{sid}/messages"))).await;
    let messages = parse_json(&body);
    let reply = messages
        .as_array()
        .unwrap()
        .iter()
        .find(|m| {
            m["role"] == "agent"
                && m["agent_id"] == "lead"
                && m["content"] == "已安排编码 Agent 完成脚本修改并验证通过。"
        })
        .expect("lead final reply persisted");
    assert_eq!(reply["status"], "done");
}

#[tokio::test]
async fn invalid_agent_role_returns_error_to_model() {
    let (t, llm) = new_scripted_app(Box::new(|req| {
        if system_text(req).contains("主控调度") {
            if has_function_response(req) {
                return vec![text_response("该角色不可用，已向用户说明。")];
            }
            return vec![tool_call_response(vec![(
                "call_bad_dispatch",
                "dispatch_agent",
                json!({
                    "agent": "hacker",
                    "title": "非法角色",
                    "description": "尝试分派给不存在的角色"
                }),
            )])];
        }
        vec![text_response("子 Agent 不应被调用")]
    }))
    .await;
    let sid = setup_session_with_prior_user(&t.app).await;
    let frames = stream_follow_up(&t.app, &sid, "帮我看看").await;
    let names = event_names(&frames);
    assert_eq!(names.last().map(String::as_str), Some("session_done"));

    // 不发指派卡片 / 不建任务。
    assert!(!contains(&names, "assignment_update"));
    assert!(!frames.iter().any(|f| {
        f.event.as_deref() == Some("message_start") && f.data["message"]["kind"] == "assignment"
    }));
    assert!(!contains(&names, "task_update"));
    let (_, _, body) = send(&t.app, req_get(&format!("/api/sessions/{sid}/tasks"))).await;
    assert!(parse_json(&body).as_array().unwrap().is_empty());

    // 模型收到 ok:false 与可读错误后继续输出最终答复。
    let requests = llm.requests();
    let lead_reqs: Vec<&CapturedRequest> = requests
        .iter()
        .filter(|r| r.system.contains("主控调度"))
        .collect();
    assert_eq!(lead_reqs.len(), 2, "lead calls: {}", llm.calls());
    let fr = lead_reqs[1]
        .function_responses
        .iter()
        .find(|v| {
            v["output"]
                .as_str()
                .unwrap_or("")
                .contains("未知子 Agent 角色")
        })
        .expect("invalid role error returned to model");
    assert_eq!(fr["ok"], false);
    assert!(
        fr["output"].as_str().unwrap().contains("hacker"),
        "error should mention invalid role: {fr}"
    );
    // 子 Agent 从未被调用。
    assert!(
        requests.iter().all(|r| r.system.contains("主控调度")),
        "no sub agent call"
    );

    let (_, _, body) = send(&t.app, req_get(&format!("/api/sessions/{sid}/messages"))).await;
    let messages = parse_json(&body);
    let reply = messages
        .as_array()
        .unwrap()
        .iter()
        .find(|m| m["role"] == "agent" && m["agent_id"] == "lead")
        .expect("lead reply persisted");
    assert_eq!(reply["content"], "该角色不可用，已向用户说明。");
    let tool = reply["tools"]
        .as_array()
        .and_then(|t| t.iter().find(|t| t["name"] == "dispatch_agent"))
        .expect("dispatch_agent tool card persisted");
    assert_eq!(tool["status"], "error");
    assert!(
        tool["output"]
            .as_str()
            .unwrap()
            .contains("未知子 Agent 角色")
    );
}

#[tokio::test]
async fn dispatch_limit_returns_error_after_three_calls() {
    let (t, llm) = new_scripted_app(Box::new(|req| {
        if system_text(req).contains("主控调度") {
            let done = function_responses(req).len();
            if done >= 4 {
                return vec![text_response("已达分派上限，已完成 3 个子任务。")];
            }
            return vec![tool_call_response(vec![(
                format!("call_dispatch_{done}"),
                "dispatch_agent",
                json!({
                    "agent": "writer",
                    "title": format!("子任务 {}", done + 1),
                    "description": "整理说明文档"
                }),
            )])];
        }
        vec![text_response("子任务已完成。")]
    }))
    .await;
    let sid = setup_session_with_prior_user(&t.app).await;
    let frames = stream_follow_up(&t.app, &sid, "连续分派四个任务").await;
    let names = event_names(&frames);
    assert_eq!(names.last().map(String::as_str), Some("session_done"));

    // 仅 3 个任务被创建并完成；第 4 次分派不再新建任务。
    let (_, _, body) = send(&t.app, req_get(&format!("/api/sessions/{sid}/tasks"))).await;
    let tasks_json = parse_json(&body);
    let tasks = tasks_json.as_array().unwrap();
    assert_eq!(tasks.len(), 3, "tasks: {tasks_json}");
    let titles: Vec<&str> = tasks.iter().filter_map(|t| t["title"].as_str()).collect();
    assert_eq!(titles, vec!["子任务 1", "子任务 2", "子任务 3"]);
    assert!(
        tasks
            .iter()
            .all(|t| t["status"] == "done" && t["assignee_agent_id"] == "writer")
    );

    // 主控共调用 5 次模型；最后一次请求收到 4 个 FunctionResponse，其中第 4 个为上限错误。
    let requests = llm.requests();
    let lead_reqs: Vec<&CapturedRequest> = requests
        .iter()
        .filter(|r| r.system.contains("主控调度"))
        .collect();
    assert_eq!(lead_reqs.len(), 5);
    let final_frs = &lead_reqs[4].function_responses;
    assert_eq!(final_frs.len(), 4, "function responses: {final_frs:?}");
    let ok_count = final_frs.iter().filter(|v| v["ok"] == true).count();
    assert_eq!(ok_count, 3);
    let limit_err = final_frs
        .iter()
        .find(|v| v["ok"] == false)
        .expect("4th dispatch returns error");
    assert!(
        limit_err["output"]
            .as_str()
            .unwrap()
            .contains("已达到追问分派上限（3 次）"),
        "{limit_err}"
    );

    let (_, _, body) = send(&t.app, req_get(&format!("/api/sessions/{sid}/messages"))).await;
    let messages = parse_json(&body);
    assert!(messages.as_array().unwrap().iter().any(|m| {
        m["role"] == "agent"
            && m["agent_id"] == "lead"
            && m["content"] == "已达分派上限，已完成 3 个子任务。"
    }));
}

#[tokio::test]
async fn sub_agent_dispatch_attempt_returns_error_and_creates_no_nested_task() {
    let (t, llm) = new_scripted_app(Box::new(|req| {
        if system_text(req).contains("主控调度") {
            if has_function_response(req) {
                return vec![text_response("已安排编码 Agent 完成脚本修改并验证通过。")];
            }
            return vec![tool_call_response(vec![(
                "call_dispatch",
                "dispatch_agent",
                json!({
                    "agent": "coder",
                    "title": "修改待办脚本",
                    "description": "把 scripts/todo.py 输出改为 v2 并运行验证"
                }),
            )])];
        }
        // 子 Agent（编码）：模拟幻觉 / 被文件内容注入后尝试再次分派。
        if has_function_response(req) {
            return vec![text_response("子 Agent 已完成（无法再次分派）。")];
        }
        vec![tool_call_response(vec![(
            "call_nested_dispatch",
            "dispatch_agent",
            json!({
                "agent": "writer",
                "title": "嵌套分派",
                "description": "子 Agent 试图再分派给 writer"
            }),
        )])]
    }))
    .await;
    let sid = setup_session_with_prior_user(&t.app).await;
    let frames = stream_follow_up(
        &t.app,
        &sid,
        "请把 scripts/todo.py 的输出改为 v2 并运行验证",
    )
    .await;
    let names = event_names(&frames);
    assert_eq!(names.last().map(String::as_str), Some("session_done"));

    // 只创建了主控分派的 coder 任务；子 Agent 的嵌套分派未建任务、未发指派卡片。
    let (_, _, body) = send(&t.app, req_get(&format!("/api/sessions/{sid}/tasks"))).await;
    let tasks_json = parse_json(&body);
    let tasks = tasks_json.as_array().unwrap();
    assert_eq!(
        tasks.len(),
        1,
        "nested dispatch must not create task: {tasks_json}"
    );
    assert_eq!(tasks[0]["title"], "修改待办脚本");
    assert_eq!(tasks[0]["assignee_agent_id"], "coder");
    assert_eq!(tasks[0]["status"], "done");
    assert!(
        !frames.iter().any(|f| f.data["task"]["title"] == "嵌套分派"),
        "nested task must never be announced"
    );
    assert!(
        !frames.iter().any(|f| {
            f.event.as_deref() == Some("message_start")
                && f.data["message"]["assignment"]["to"] == "writer"
        }),
        "nested assignment must never be emitted"
    );

    // 子 Agent 请求共 2 次：首次发出 dispatch_agent，第二次收到 ok:false 的错误结果后收尾。
    let requests = llm.requests();
    let sub_reqs: Vec<&CapturedRequest> = requests
        .iter()
        .filter(|r| !r.system.contains("主控调度"))
        .collect();
    assert_eq!(sub_reqs.len(), 2, "sub agent calls: {}", llm.calls());
    assert!(sub_reqs[0].tool_names.iter().all(|n| n != "dispatch_agent"));
    let rejected = sub_reqs[1]
        .function_responses
        .iter()
        .find(|v| v["output"].as_str().unwrap_or("").contains("不能再次分派"))
        .expect("nested dispatch error returned to sub agent");
    assert_eq!(rejected["ok"], false);

    // 未声明的 dispatch_agent 不生成工具卡片：子 Agent 消息下没有 tool_update，也没有持久化工具条目。
    let sub_msg = frames
        .iter()
        .find(|f| {
            f.event.as_deref() == Some("message_start")
                && f.data["message"]["agent_id"] == "coder"
                && f.data["message"]["kind"] == "normal"
        })
        .expect("sub agent message_start");
    let sub_msg_id = sub_msg.data["message"]["id"].as_str().unwrap().to_string();
    assert!(
        !frames.iter().any(|f| {
            f.event.as_deref() == Some("tool_update")
                && f.data["message_id"] == sub_msg_id
                && f.data["tool"]["name"] == "dispatch_agent"
        }),
        "undeclared nested dispatch must not emit tool_update"
    );
    let (_, _, body) = send(&t.app, req_get(&format!("/api/sessions/{sid}/messages"))).await;
    let messages = parse_json(&body);
    let persisted_sub = messages
        .as_array()
        .unwrap()
        .iter()
        .find(|m| m["id"].as_str() == Some(sub_msg_id.as_str()))
        .expect("persisted sub agent message");
    if let Some(tools) = persisted_sub["tools"].as_array() {
        assert!(
            tools
                .iter()
                .all(|tool| tool["name"].as_str() != Some("dispatch_agent")),
            "undeclared nested dispatch must not persist tool card: {persisted_sub}"
        );
    }
    if let Some(segments) = persisted_sub["segments"].as_array() {
        assert!(
            segments
                .iter()
                .all(|s| s["tool"]["name"].as_str() != Some("dispatch_agent")),
            "undeclared nested dispatch must not persist tool segment: {persisted_sub}"
        );
    }

    // 主控仍能拿到子 Agent 的正常结果。
    let lead_reqs: Vec<&CapturedRequest> = requests
        .iter()
        .filter(|r| r.system.contains("主控调度"))
        .collect();
    assert_eq!(lead_reqs.len(), 2, "lead calls: {}", llm.calls());
    assert!(lead_reqs[1].function_responses.iter().any(|v| {
        v["ok"] == true
            && v["output"]
                .as_str()
                .unwrap_or("")
                .contains("子 Agent 已完成（无法再次分派）。")
    }));
}

/// 取消测试用的模型：主控首次请求发起 `dispatch_agent`；子 Agent 请求会通知测试并永远挂起，
/// 模拟分派进行中收到取消信号。
struct BlockingSubAgentLlm {
    lead_calls: Mutex<usize>,
    sub_started: Notify,
}

#[adk_rust::async_trait]
impl Llm for BlockingSubAgentLlm {
    fn name(&self) -> &str {
        "blocking-sub-agent-llm"
    }

    async fn generate_content(
        &self,
        req: LlmRequest,
        _stream: bool,
    ) -> adk_rust::Result<adk_rust::LlmResponseStream> {
        if system_text(&req).contains("主控调度") {
            let mut calls = self.lead_calls.lock().unwrap_or_else(|e| e.into_inner());
            *calls += 1;
            let responses = if *calls == 1 {
                vec![tool_call_response(vec![(
                    "call_dispatch",
                    "dispatch_agent",
                    json!({
                        "agent": "coder",
                        "title": "修改待办脚本",
                        "description": "把 scripts/todo.py 输出改为 v2 并运行验证"
                    }),
                )])]
            } else {
                vec![text_response("主控汇总")]
            };
            let stream: adk_rust::LlmResponseStream =
                Box::pin(futures_util::stream::iter(responses.into_iter().map(Ok)));
            return Ok(stream);
        }
        // 子 Agent 请求：通知测试已进入分派，然后挂起等待被取消丢弃。
        self.sub_started.notify_one();
        pending::<()>().await;
        unreachable!("pending future never resolves")
    }
}

#[tokio::test]
async fn cancelled_dispatch_does_not_mark_task_or_assignment_done() {
    let pool = test_pool().await;
    let mut config = test_config();
    config.llm_enabled = true;
    config.llm_model = "blocking-model".to_string();
    let llm = Arc::new(BlockingSubAgentLlm {
        lead_calls: Mutex::new(0),
        sub_started: Notify::new(),
    });
    let trait_llm: Arc<dyn Llm> = llm.clone();
    let state = AppState::new(pool.clone(), config, Some(trait_llm), Runtime::Simulated);
    let app = build_app(state);
    let sid = setup_session_with_prior_user(&app).await;

    // 启动追问流（后台运行），等待进入子 Agent 的模型调用。
    let app_for_stream = app.clone();
    let sid_for_stream = sid.clone();
    let handle = tokio::spawn(async move {
        send(
            &app_for_stream,
            req_json(
                Method::POST,
                &format!("/api/sessions/{sid_for_stream}/stream"),
                &json!({ "prompt": "请把 scripts/todo.py 的输出改为 v2 并运行验证" }),
            ),
        )
        .await
    });
    tokio::time::timeout(Duration::from_secs(5), llm.sub_started.notified())
        .await
        .expect("sub agent model call should start");

    // 直接发送取消信号（与 /interrupt 路由一致，但不提前调用 recover_after_failure），
    // 以便验证分派自身的取消回收逻辑。
    assert!(orchestrator::request_cancel(&sid));
    let (status, _, body) = tokio::time::timeout(Duration::from_secs(5), handle)
        .await
        .expect("follow-up stream should terminate promptly after cancel")
        .expect("stream task join");
    assert_eq!(status, StatusCode::OK);
    let frames = parse_sse(core::str::from_utf8(&body).unwrap());
    let names = event_names(&frames);
    assert!(
        !contains(&names, "session_done"),
        "cancelled run must not finish: {names:?}"
    );

    // 取消后不会再把任务 / 指派卡片标成 done。
    assert!(
        !frames.iter().any(|f| {
            f.event.as_deref() == Some("task_update") && f.data["task"]["status"] == "done"
        }),
        "cancelled dispatch must not mark task done"
    );
    assert!(
        !frames.iter().any(|f| {
            f.event.as_deref() == Some("assignment_update")
                && f.data["assignment"]["status"] == "done"
        }),
        "cancelled dispatch must not close assignment as done"
    );
    assert!(
        frames.iter().any(|f| {
            f.event.as_deref() == Some("task_update")
                && f.data["task"]["title"] == "修改待办脚本"
                && f.data["task"]["status"] == "pending"
                && f.data["task"]["result"] == "已取消"
        }),
        "cancelled task update emitted as pending/已取消"
    );
    assert!(
        frames.iter().any(|f| {
            f.event.as_deref() == Some("assignment_update")
                && f.data["assignment"]["to"] == "coder"
                && f.data["assignment"]["status"] == "cancelled"
        }),
        "cancelled assignment update emitted"
    );

    // 任务回落为 pending 并记录「已取消」，而非 done + 空结果。
    let (_, _, body) = send(&app, req_get(&format!("/api/sessions/{sid}/tasks"))).await;
    let tasks_json = parse_json(&body);
    let tasks = tasks_json.as_array().unwrap();
    assert_eq!(tasks.len(), 1, "tasks: {tasks_json}");
    assert_eq!(tasks[0]["title"], "修改待办脚本");
    assert_eq!(
        tasks[0]["status"], "pending",
        "cancelled task: {tasks_json}"
    );
    assert_eq!(tasks[0]["result"], "已取消", "cancelled task: {tasks_json}");

    // 子 Agent 消息不再停留在 streaming（以 error 收尾）；指派卡片标为 cancelled。
    let (_, _, body) = send(&app, req_get(&format!("/api/sessions/{sid}/messages"))).await;
    let messages = parse_json(&body);
    let list = messages.as_array().unwrap();
    let assign = list
        .iter()
        .find(|m| m["kind"] == "assignment" && m["assignment"]["to"] == "coder")
        .expect("assignment message persisted");
    assert_eq!(
        assign["assignment"]["status"], "cancelled",
        "assignment: {assign}"
    );
    let assign_id = assign["id"].as_str().unwrap().to_string();
    let sub = list
        .iter()
        .find(|m| m["role"] == "agent" && m["agent_id"] == "coder" && m["kind"] == "normal")
        .expect("sub agent message persisted");
    assert_eq!(sub["status"], "error", "sub agent message: {sub}");
    assert_eq!(sub["parent_ref"], assign_id);
    assert!(
        list.iter().all(|m| m["status"] != "streaming"),
        "no streaming message left after cancellation: {messages}"
    );

    // 场景 2：通过 `POST /api/sessions/{id}/interrupt` 路由中断阻塞中的分派
    // （路由先 request_cancel 再 recover_after_failure），验证恢复后的任务 / 指派卡片 / 子 Agent 消息状态一致。
    let pool2 = test_pool().await;
    let mut config2 = test_config();
    config2.llm_enabled = true;
    config2.llm_model = "blocking-model".to_string();
    let llm2 = Arc::new(BlockingSubAgentLlm {
        lead_calls: Mutex::new(0),
        sub_started: Notify::new(),
    });
    let trait_llm2: Arc<dyn Llm> = llm2.clone();
    let state2 = AppState::new(pool2.clone(), config2, Some(trait_llm2), Runtime::Simulated);
    let app2 = build_app(state2);
    let sid2 = setup_session_with_prior_user(&app2).await;

    let app_for_stream2 = app2.clone();
    let sid_for_stream2 = sid2.clone();
    let handle2 = tokio::spawn(async move {
        send(
            &app_for_stream2,
            req_json(
                Method::POST,
                &format!("/api/sessions/{sid_for_stream2}/stream"),
                &json!({ "prompt": "请把 scripts/todo.py 的输出改为 v2 并运行验证" }),
            ),
        )
        .await
    });
    tokio::time::timeout(Duration::from_secs(5), llm2.sub_started.notified())
        .await
        .expect("sub agent model call should start (interrupt route)");
    let (status, _, _) = send(
        &app2,
        req_json(
            Method::POST,
            &format!("/api/sessions/{sid2}/interrupt"),
            &json!({}),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    let (status, _, body) = tokio::time::timeout(Duration::from_secs(5), handle2)
        .await
        .expect("follow-up stream should terminate promptly after interrupt")
        .expect("stream task join");
    assert_eq!(status, StatusCode::OK);
    let frames2 = parse_sse(core::str::from_utf8(&body).unwrap());
    let names2 = event_names(&frames2);
    assert!(
        !contains(&names2, "session_done"),
        "interrupted run must not finish: {names2:?}"
    );

    let (_, _, body) = send(&app2, req_get(&format!("/api/sessions/{sid2}/tasks"))).await;
    let tasks2_json = parse_json(&body);
    let tasks2 = tasks2_json.as_array().unwrap();
    assert_eq!(tasks2.len(), 1, "tasks: {tasks2_json}");
    assert_eq!(
        tasks2[0]["status"], "pending",
        "interrupted task: {tasks2_json}"
    );
    assert_eq!(
        tasks2[0]["result"], "已取消",
        "interrupted task: {tasks2_json}"
    );
    let (_, _, body) = send(&app2, req_get(&format!("/api/sessions/{sid2}/messages"))).await;
    let messages2 = parse_json(&body);
    let list2 = messages2.as_array().unwrap();
    let assign2 = list2
        .iter()
        .find(|m| m["kind"] == "assignment")
        .expect("assignment message persisted");
    assert_eq!(
        assign2["assignment"]["status"], "cancelled",
        "interrupted assignment: {assign2}"
    );
    let sub2 = list2
        .iter()
        .find(|m| m["role"] == "agent" && m["agent_id"] == "coder" && m["kind"] == "normal")
        .expect("sub agent message persisted");
    assert_eq!(
        sub2["status"], "error",
        "interrupted sub agent message: {sub2}"
    );
    assert!(
        list2.iter().all(|m| m["status"] != "streaming"),
        "no streaming message left after interrupt: {messages2}"
    );
    let (_, _, body) = send(&app2, req_get(&format!("/api/sessions/{sid2}"))).await;
    assert_eq!(
        parse_json(&body)["status"],
        "idle",
        "session should be recovered to idle after interrupt"
    );
}

#[tokio::test]
async fn follow_up_dispatch_orders_messages_chronologically() {
    let (t, _llm) = new_scripted_app(Box::new(|req| {
        if system_text(req).contains("主控调度") {
            if has_function_response(req) {
                return vec![text_response("已安排编码 Agent 完成脚本修改并验证通过。")];
            }
            return vec![tool_call_response(vec![(
                "call_dispatch",
                "dispatch_agent",
                json!({
                    "agent": "coder",
                    "title": "修改待办脚本",
                    "description": "把 scripts/todo.py 输出改为 v2 并运行验证"
                }),
            )])];
        }
        // 子 Agent（编码）
        if has_function_response(req) {
            return vec![text_response("已将 scripts/todo.py 改为打印 v2 并运行验证通过。")];
        }
        vec![tool_call_response(vec![(
            "call_write",
            "write_file",
            json!({ "path": "scripts/todo.py", "content": "print('v2')\n", "summary": "待办脚本 v2" }),
        )])]
    }))
    .await;
    let sid = setup_session_with_prior_user(&t.app).await;
    let frames = stream_follow_up(
        &t.app,
        &sid,
        "请把 scripts/todo.py 的输出改为 v2 并运行验证",
    )
    .await;
    assert_eq!(
        event_names(&frames).last().map(String::as_str),
        Some("session_done")
    );

    // 消息时间线：主控工作消息 → 指派卡片 → 子 Agent 消息 → 主控汇总消息。
    let (_, _, body) = send(&t.app, req_get(&format!("/api/sessions/{sid}/messages"))).await;
    let messages = parse_json(&body);
    let list = messages.as_array().unwrap();
    let lead_msgs: Vec<&Value> = list
        .iter()
        .filter(|m| m["role"] == "agent" && m["agent_id"] == "lead" && m["kind"] == "normal")
        .collect();
    assert_eq!(
        lead_msgs.len(),
        2,
        "expected working + summary lead messages: {messages}"
    );
    let working = lead_msgs[0];
    let summary = lead_msgs[1];
    assert!(
        working["tools"]
            .as_array()
            .map(|tools| tools.iter().any(|t| t["name"] == "dispatch_agent"))
            .unwrap_or(false),
        "working message should carry dispatch_agent tool record: {working}"
    );
    assert!(
        summary["content"]
            .as_str()
            .unwrap_or("")
            .contains("已安排编码 Agent"),
        "summary message should hold the final answer: {summary}"
    );
    let assignment = list
        .iter()
        .find(|m| m["kind"] == "assignment" && m["assignment"]["to"] == "coder")
        .expect("assignment message persisted");
    let sub = list
        .iter()
        .find(|m| m["role"] == "agent" && m["agent_id"] == "coder" && m["kind"] == "normal")
        .expect("sub agent message persisted");
    let working_seq = working["seq"].as_i64().unwrap();
    let assignment_seq = assignment["seq"].as_i64().unwrap();
    let sub_seq = sub["seq"].as_i64().unwrap();
    let summary_seq = summary["seq"].as_i64().unwrap();
    assert!(
        working_seq < assignment_seq && assignment_seq < sub_seq && sub_seq < summary_seq,
        "seq order must be working({working_seq}) < assignment({assignment_seq}) < sub({sub_seq}) < summary({summary_seq})"
    );
}

#[tokio::test]
async fn follow_up_history_lists_unfinished_tasks_and_prompts_to_continue() {
    let (t, llm) = new_scripted_app(Box::new(|_req| {
        vec![text_response("收到。我会继续完成未完成任务。")]
    }))
    .await;
    let sid = setup_session_with_prior_user(&t.app).await;

    // 一个未完成任务（in_progress）+ 一个已完成任务：未完成清单只列前者。
    let (status, _, body) = send(
        &t.app,
        req_json(
            Method::POST,
            &format!("/api/sessions/{sid}/tasks"),
            &json!({ "title": "补齐接口文档", "assignee_agent_id": "writer" }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let pending_id = str_field(&parse_json(&body), "id");
    let (status, _, _) = send(
        &t.app,
        req_json(
            Method::PATCH,
            &format!("/api/tasks/{pending_id}"),
            &json!({ "status": "in_progress" }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    let (status, _, body) = send(
        &t.app,
        req_json(
            Method::POST,
            &format!("/api/sessions/{sid}/tasks"),
            &json!({ "title": "初始化项目结构", "assignee_agent_id": "coder" }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let done_id = str_field(&parse_json(&body), "id");
    let (status, _, _) = send(
        &t.app,
        req_json(
            Method::PATCH,
            &format!("/api/tasks/{done_id}"),
            &json!({ "status": "done" }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    let frames = stream_follow_up(&t.app, &sid, "继续吧").await;
    assert_eq!(
        event_names(&frames).last().map(String::as_str),
        Some("session_done")
    );

    let requests = llm.requests();
    let lead = requests
        .iter()
        .find(|r| r.system.contains("主控调度"))
        .expect("lead request captured");
    assert!(
        lead.user.contains("【未完成任务】"),
        "follow-up history must list unfinished tasks: {}",
        lead.user
    );
    let unfinished_section = lead
        .user
        .split("【未完成任务】")
        .nth(1)
        .expect("unfinished tasks section");
    assert!(
        unfinished_section.contains("- 补齐接口文档（in_progress）"),
        "unfinished section: {unfinished_section}"
    );
    assert!(
        !unfinished_section.contains("初始化项目结构"),
        "done tasks must not be listed as unfinished: {unfinished_section}"
    );
    assert!(
        lead.user.contains("优先继续完成"),
        "should prompt model to continue unfinished work: {}",
        lead.user
    );
}
