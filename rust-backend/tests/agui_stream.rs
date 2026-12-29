//! AG-UI 事件流与旧版 SSE 协作接口的集成测试。
//!
//! 使用内存 SQLite 与全速演示编排（`demo_delay_ms = 0`，`llm = None`），
//! 覆盖 `POST /api/ag-ui/sessions/{id}/stream`、`POST/GET /api/sessions/{id}/stream` 的
//! 事件顺序、CUSTOM 扩展事件、落库结果与错误分支。

mod common;

use axum::body::Body;
use axum::http::{Method, Request, StatusCode};
use common::*;
use serde_json::{Value, json};

fn agui_request(session_id: &str, prompt: &str) -> Request<Body> {
    Request::builder()
        .method(Method::POST)
        .uri(format!("/api/ag-ui/sessions/{session_id}/stream"))
        .header("content-type", "application/json")
        .header("accept", "text/event-stream")
        .body(Body::from(
            json!({
                "threadId": session_id,
                "runId": "run_test_1",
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

async fn setup_session(app: &axum::Router) -> String {
    let (status, _, body) = send(
        app,
        req_json(
            Method::POST,
            "/api/projects",
            &json!({ "name": "AG-UI 项目" }),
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
            &json!({ "project_id": pid, "title": "AG-UI 测试" }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    str_field(&parse_json(&body), "id")
}

#[tokio::test]
async fn agui_stream_emits_ordered_events_and_persists_run_results() {
    let t = new_app().await;
    let sid = setup_session(&t.app).await;

    let (status, headers, body) = send(
        &t.app,
        agui_request(&sid, "帮我做一个 Rust + React 的多智能体协作工作台"),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert!(
        headers
            .get("content-type")
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .contains("text/event-stream"),
        "content-type should be text/event-stream"
    );

    let text = String::from_utf8(body.to_vec()).expect("utf8 sse");
    let frames = parse_sse(&text);
    assert!(
        frames.len() > 30,
        "expected a rich event stream, got {} frames",
        frames.len()
    );

    // 1) 首帧 RUN_STARTED，末帧 RUN_FINISHED；每个 data 帧都是合法 JSON。
    let types = agui_types(&frames);
    assert_eq!(types.first().unwrap(), "RUN_STARTED");
    assert_eq!(types.last().unwrap(), "RUN_FINISHED");
    assert_eq!(frames[0].data["threadId"], sid);
    assert_eq!(frames[0].data["runId"], "run_test_1");

    // 2) CUSTOM 扩展事件齐全（消息、卡片更新、工具、步骤、任务、文件、会话）。
    let custom = agui_custom_names(&frames);
    for name in [
        "session_status",
        "session_title",
        "message",
        "question_update",
        "assignment_update",
        "tool_update",
        "step_update",
        "task_update",
        "file_created",
        "editor_open",
        "file_delta",
        "file_update",
        "session_done",
    ] {
        assert!(
            contains(&custom, name),
            "missing CUSTOM event `{name}`; got {custom:?}"
        );
    }
    // 第一个 CUSTOM 应为 session_status(running)
    let first_custom = frames
        .iter()
        .find(|f| f.data["type"] == "CUSTOM")
        .expect("has custom frame");
    assert_eq!(first_custom.data["name"], "session_status");
    assert_eq!(first_custom.data["value"]["status"], "running");
    assert_eq!(first_custom.data["value"]["sessionId"], sid);

    // 首条用户消息超过 10 个词：演示模式（未启用模型）回退本地规则并落库。
    let title_frame = frames
        .iter()
        .find(|f| f.data["type"] == "CUSTOM" && f.data["name"] == "session_title")
        .expect("session_title frame");
    assert_eq!(title_frame.data["value"]["sessionId"], sid);
    assert_eq!(title_frame.data["value"]["source"], "fallback");
    let fallback_title = title_frame.data["value"]["title"]
        .as_str()
        .expect("title string")
        .to_string();
    assert_eq!(fallback_title, "Rust React 多智能体协作工");
    let (_, _, body) = send(&t.app, req_get(&format!("/api/sessions/{sid}"))).await;
    assert_eq!(parse_json(&body)["title"], fallback_title.as_str());
    // session_done 出现在 RUN_FINISHED 之前
    let done_idx = frames
        .iter()
        .position(|f| f.data["type"] == "CUSTOM" && f.data["name"] == "session_done")
        .expect("session_done frame");
    let finished_idx = frames
        .iter()
        .position(|f| f.data["type"] == "RUN_FINISHED")
        .expect("RUN_FINISHED frame");
    assert!(done_idx < finished_idx);

    // 3) 文本消息顺序：同一 messageId 的 START 早于 CONTENT，CONTENT 早于 END；START 只出现一次。
    let mut starts: Vec<String> = Vec::new();
    let mut contents: Vec<String> = Vec::new();
    let mut ends: Vec<String> = Vec::new();
    for f in &frames {
        match f.data["type"].as_str().unwrap_or("") {
            "TEXT_MESSAGE_START" => {
                starts.push(f.data["messageId"].as_str().unwrap_or("").to_string())
            }
            "TEXT_MESSAGE_CONTENT" => {
                contents.push(f.data["messageId"].as_str().unwrap_or("").to_string())
            }
            "TEXT_MESSAGE_END" => ends.push(f.data["messageId"].as_str().unwrap_or("").to_string()),
            _ => {}
        }
    }
    assert!(!starts.is_empty(), "expected TEXT_MESSAGE_START frames");
    assert!(!contents.is_empty(), "expected TEXT_MESSAGE_CONTENT frames");
    assert_eq!(
        starts.len(),
        ends.len(),
        "every started message must be ended"
    );
    let mut unique = starts.clone();
    unique.sort();
    unique.dedup();
    assert_eq!(
        unique.len(),
        starts.len(),
        "a message must not be opened twice"
    );
    for id in &ends {
        assert!(starts.contains(id), "ended message {id} was never started");
    }
    for id in &contents {
        assert!(starts.contains(id), "content for unopened message {id}");
    }
    // 所有消息在 RUN_FINISHED 前均已关闭。
    let last_end = frames
        .iter()
        .rposition(|f| f.data["type"] == "TEXT_MESSAGE_END")
        .expect("has end");
    assert!(last_end < finished_idx);

    // 4) 工具调用顺序：START → ARGS → END → RESULT，且 START 之前同一 run 内没有未关闭的文本消息。
    let mut tool_start_order: Vec<String> = Vec::new();
    let mut tool_args_seen: Vec<String> = Vec::new();
    let mut tool_end_order: Vec<String> = Vec::new();
    let mut tool_result_seen: Vec<String> = Vec::new();
    for f in &frames {
        match f.data["type"].as_str().unwrap_or("") {
            "TOOL_CALL_START" => {
                tool_start_order.push(f.data["toolCallId"].as_str().unwrap_or("").to_string())
            }
            "TOOL_CALL_ARGS" => {
                tool_args_seen.push(f.data["toolCallId"].as_str().unwrap_or("").to_string());
                assert!(f.data["delta"].as_str().is_some());
            }
            "TOOL_CALL_END" => {
                tool_end_order.push(f.data["toolCallId"].as_str().unwrap_or("").to_string())
            }
            "TOOL_CALL_RESULT" => {
                tool_result_seen.push(f.data["toolCallId"].as_str().unwrap_or("").to_string());
                assert!(
                    f.data["messageId"]
                        .as_str()
                        .unwrap_or("")
                        .ends_with("_result")
                );
            }
            _ => {}
        }
    }
    assert!(!tool_start_order.is_empty(), "expected tool call frames");
    for id in &tool_start_order {
        assert!(tool_args_seen.contains(id), "tool {id} missing ARGS");
        assert!(tool_end_order.contains(id), "tool {id} missing END");
        assert!(tool_result_seen.contains(id), "tool {id} missing RESULT");
    }
    // 对每个 toolCallId 校验四类帧的先后顺序。
    for id in &tool_start_order {
        let pos = |kind: &str| {
            frames
                .iter()
                .position(|f| f.data["type"] == kind && f.data["toolCallId"] == id.as_str())
                .unwrap()
        };
        assert!(pos("TOOL_CALL_START") < pos("TOOL_CALL_ARGS"));
        assert!(pos("TOOL_CALL_ARGS") < pos("TOOL_CALL_END"));
        assert!(pos("TOOL_CALL_END") < pos("TOOL_CALL_RESULT"));
    }

    // 5) 步骤事件：5 个步骤都经历了 STEP_STARTED → STEP_FINISHED。
    let step_starts: Vec<&Value> = frames
        .iter()
        .filter(|f| f.data["type"] == "STEP_STARTED")
        .map(|f| &f.data)
        .collect();
    let step_finished: Vec<&Value> = frames
        .iter()
        .filter(|f| f.data["type"] == "STEP_FINISHED")
        .map(|f| &f.data)
        .collect();
    assert_eq!(step_starts.len(), 5, "expected 5 step starts");
    assert_eq!(step_finished.len(), 5, "expected 5 step finishes");
    let names: Vec<&str> = step_starts
        .iter()
        .map(|d| d["stepName"].as_str().unwrap_or(""))
        .collect();
    assert!(names.iter().any(|n| n.starts_with("decompose:")));
    assert!(names.iter().any(|n| n.starts_with("summarize:")));

    // 6) 数据库落库：会话 done、消息 / 任务 / 文件 / 步骤齐全。
    let (status, _, body) = send(&t.app, req_get(&format!("/api/sessions/{sid}"))).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(parse_json(&body)["status"], "done");

    let (_, _, body) = send(&t.app, req_get(&format!("/api/sessions/{sid}/messages"))).await;
    let messages = parse_json(&body);
    let msgs = messages.as_array().unwrap();
    assert!(
        msgs.len() > 10,
        "expected persisted messages, got {}",
        msgs.len()
    );
    assert!(msgs.iter().any(|m| m["role"] == "user"));
    assert!(
        msgs.iter()
            .any(|m| m["kind"] == "question" && m["question"]["status"] == "answered")
    );
    assert!(msgs.iter().any(|m| m["kind"] == "assignment"));
    assert!(msgs.iter().any(|m| m["kind"] == "summary"));
    assert!(msgs.iter().all(|m| m["status"] != "streaming"));

    let (_, _, body) = send(&t.app, req_get(&format!("/api/sessions/{sid}/tasks"))).await;
    let tasks = parse_json(&body);
    let task_list = tasks.as_array().unwrap();
    assert_eq!(task_list.len(), 5, "4 planned tasks + 1 fix task");
    assert!(task_list.iter().all(|t| t["status"] == "done"));
    assert!(
        task_list
            .iter()
            .all(|t| t["result"].as_str().map(|r| !r.is_empty()).unwrap_or(false))
    );

    let (_, _, body) = send(&t.app, req_get(&format!("/api/sessions/{sid}/files"))).await;
    let files = parse_json(&body);
    let file_list = files.as_array().unwrap();
    assert_eq!(file_list.len(), 4);
    assert!(file_list.iter().all(|f| f["status"] == "done"));
    let paths: Vec<&str> = file_list
        .iter()
        .map(|f| f["path"].as_str().unwrap())
        .collect();
    assert!(paths.contains(&"docs/调研报告.md"));
    assert!(paths.contains(&"rust-backend/src/models.rs"));

    let (_, _, body) = send(&t.app, req_get(&format!("/api/sessions/{sid}/steps"))).await;
    let steps = parse_json(&body);
    let step_list = steps.as_array().unwrap();
    assert_eq!(step_list.len(), 5);
    assert!(step_list.iter().all(|s| s["status"] == "done"));

    // 工具调用写入消息的 tools 字段，同时按发生顺序持久化过程分段（工具在前、正文在后）
    assert!(
        msgs.iter().any(|m| m["tools"]
            .as_array()
            .map(|a| !a.is_empty())
            .unwrap_or(false)),
        "expected persisted tool calls on some agent message"
    );
    let segmented = msgs.iter().find(|m| {
        m["segments"]
            .as_array()
            .map(|segs| {
                segs.iter().any(|s| s["type"] == "tool")
                    && segs.iter().any(|s| s["type"] == "message")
            })
            .unwrap_or(false)
    });
    let segments = segmented
        .and_then(|m| m["segments"].as_array())
        .expect("expected persisted message segments");
    let first_tool = segments.iter().position(|s| s["type"] == "tool").unwrap();
    let last_message = segments
        .iter()
        .rposition(|s| s["type"] == "message")
        .unwrap();
    assert!(
        first_tool < last_message,
        "tool segments should precede the reply: {segments:?}"
    );
}

#[tokio::test]
async fn agui_stream_rejects_missing_session_empty_prompt_and_running_session() {
    let t = new_app().await;
    let sid = setup_session(&t.app).await;

    // Unknown session → 404
    let (status, _, body) = send(&t.app, agui_request("ses_missing", "你好")).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(parse_json(&body)["error"]["code"], "not_found");

    // Empty prompt → 400
    let (status, _, body) = send(&t.app, agui_request(&sid, "   ")).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(parse_json(&body)["error"]["message"], "prompt is required");

    // Running session → 409
    let (status, _, _) = send(
        &t.app,
        req_json(
            Method::PATCH,
            &format!("/api/sessions/{sid}"),
            &json!({ "status": "running" }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let (status, _, body) = send(&t.app, agui_request(&sid, "你好")).await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert_eq!(parse_json(&body)["error"]["code"], "conflict");
}

#[tokio::test]
async fn session_title_is_generated_only_for_the_first_user_message() {
    let t = new_app().await;
    let sid = setup_session(&t.app).await;

    // 首条消息 ≤ 10 个词：规范化后直接作为标题，来源 message。
    let (status, _, body) = send(&t.app, agui_request(&sid, "  做一个\n工作台  ")).await;
    assert_eq!(status, StatusCode::OK);
    let frames = parse_sse(core::str::from_utf8(&body).unwrap());
    let title_frame = frames
        .iter()
        .find(|f| f.data["type"] == "CUSTOM" && f.data["name"] == "session_title")
        .expect("session_title frame");
    assert_eq!(title_frame.data["value"]["sessionId"], sid);
    assert_eq!(title_frame.data["value"]["title"], "做一个 工作台");
    assert_eq!(title_frame.data["value"]["source"], "message");
    let (_, _, body) = send(&t.app, req_get(&format!("/api/sessions/{sid}"))).await;
    assert_eq!(parse_json(&body)["title"], "做一个 工作台");

    // 第二轮已有用户消息：不再生成标题，也不覆盖首条消息得来的标题。
    let (status, _, body) = send(
        &t.app,
        agui_request(&sid, "帮我做一个 Rust + React 的多智能体协作工作台"),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let frames = parse_sse(core::str::from_utf8(&body).unwrap());
    let custom = agui_custom_names(&frames);
    assert!(
        !contains(&custom, "session_title"),
        "title must not be regenerated on later runs: {custom:?}"
    );
    let (_, _, body) = send(&t.app, req_get(&format!("/api/sessions/{sid}"))).await;
    assert_eq!(parse_json(&body)["title"], "做一个 工作台");
}

#[tokio::test]
async fn agui_stream_supports_forwarded_props_prompt_and_defaults_ids() {
    let t = new_app().await;
    let sid = setup_session(&t.app).await;

    let req = Request::builder()
        .method(Method::POST)
        .uri(format!("/api/ag-ui/sessions/{sid}/stream"))
        .header("content-type", "application/json")
        .header("accept", "text/event-stream")
        .body(Body::from(
            json!({
                // AG-UI 1.0 要求 threadId / runId 字段存在；传空串表示缺省，由服务端回退补全。
                "threadId": "",
                "runId": "",
                "messages": [],
                "state": {},
                "tools": [],
                "context": [],
                "forwardedProps": { "prompt": "用 Rust 写一个服务端接口" }
            })
            .to_string(),
        ))
        .expect("build request");
    let (status, _, body) = send(&t.app, req).await;
    assert_eq!(status, StatusCode::OK);
    let frames = parse_sse(core::str::from_utf8(&body).unwrap());
    let types = agui_types(&frames);
    assert_eq!(types.first().unwrap(), "RUN_STARTED");
    assert_eq!(types.last().unwrap(), "RUN_FINISHED");
    // threadId 缺省时回退为路径中的会话 id，runId 缺省时由服务端生成。
    assert_eq!(frames[0].data["threadId"], sid);
    assert!(
        frames[0].data["runId"]
            .as_str()
            .map(|s| s.starts_with("run_"))
            .unwrap_or(false)
    );

    let (_, _, body) = send(&t.app, req_get(&format!("/api/sessions/{sid}/messages"))).await;
    let messages = parse_json(&body);
    let first_user = messages
        .as_array()
        .unwrap()
        .iter()
        .find(|m| m["role"] == "user")
        .expect("user message persisted");
    assert_eq!(first_user["content"], "用 Rust 写一个服务端接口");
}

#[tokio::test]
async fn legacy_stream_post_emits_event_frames_and_persists() {
    let t = new_app().await;
    let sid = setup_session(&t.app).await;

    let (status, headers, body) = send(
        &t.app,
        req_json(
            Method::POST,
            &format!("/api/sessions/{sid}/stream"),
            &json!({ "prompt": "帮我搭建一个数据分析看板" }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert!(
        headers
            .get("content-type")
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .contains("text/event-stream")
    );

    let frames = parse_sse(core::str::from_utf8(&body).unwrap());
    assert!(!frames.is_empty());
    let event_names: Vec<String> = frames
        .iter()
        .map(|f| f.event.clone().unwrap_or_default())
        .collect();
    assert_eq!(event_names.first().unwrap(), "session_status");
    assert_eq!(event_names.last().unwrap(), "session_done");
    for expected in [
        "message_start",
        "message_delta",
        "message_end",
        "step_update",
        "task_update",
        "file_created",
        "question_update",
    ] {
        assert!(
            contains(&event_names, expected),
            "missing event `{expected}` in {event_names:?}"
        );
    }
    // event 名与 data.type 一致
    for f in &frames {
        assert_eq!(f.event.as_deref(), f.data["type"].as_str());
    }

    let (_, _, body) = send(&t.app, req_get(&format!("/api/sessions/{sid}"))).await;
    assert_eq!(parse_json(&body)["status"], "done");
    let (_, _, body) = send(&t.app, req_get(&format!("/api/sessions/{sid}/tasks"))).await;
    assert_eq!(parse_json(&body).as_array().unwrap().len(), 5);
    let (_, _, body) = send(&t.app, req_get(&format!("/api/sessions/{sid}/files"))).await;
    assert_eq!(parse_json(&body).as_array().unwrap().len(), 4);
}

#[tokio::test]
async fn legacy_stream_get_and_error_branches() {
    let t = new_app().await;
    let sid = setup_session(&t.app).await;

    // GET with ?prompt=
    let (status, _, body) = send(
        &t.app,
        req_get(&format!(
            "/api/sessions/{sid}/stream?prompt=React%20%E5%89%8D%E7%AB%AF%E9%A1%B5%E9%9D%A2"
        )),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let frames = parse_sse(core::str::from_utf8(&body).unwrap());
    assert_eq!(
        frames.last().unwrap().event.as_deref(),
        Some("session_done")
    );

    // GET with blank prompt → 400
    let (status, _, body) = send(
        &t.app,
        req_get(&format!("/api/sessions/{sid}/stream?prompt=%20%20")),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(parse_json(&body)["error"]["message"], "prompt is required");

    // POST blank prompt → 400
    let (status, _, _) = send(
        &t.app,
        req_json(
            Method::POST,
            &format!("/api/sessions/{sid}/stream"),
            &json!({ "prompt": "  " }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);

    // Unknown session → 404
    let (status, _, _) = send(
        &t.app,
        req_json(
            Method::POST,
            "/api/sessions/ses_missing/stream",
            &json!({ "prompt": "x" }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);

    // Running session → 409
    let (_, _, _) = send(
        &t.app,
        req_json(
            Method::PATCH,
            &format!("/api/sessions/{sid}"),
            &json!({ "status": "running" }),
        ),
    )
    .await;
    let (status, _, body) = send(
        &t.app,
        req_json(
            Method::POST,
            &format!("/api/sessions/{sid}/stream"),
            &json!({ "prompt": "再来一轮" }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert_eq!(
        parse_json(&body)["error"]["message"],
        "session is already running"
    );
}

#[tokio::test]
async fn recover_after_failure_resets_running_session_and_children() {
    use multiagent_backend::models::{
        CreateProject, CreateSession, CreateTask, ProcessStep, UpdateTask,
    };
    use multiagent_backend::orchestrator::recover_after_failure;
    use multiagent_backend::repo;

    let t = new_app().await;
    let project = repo::create_project(
        &t.pool,
        CreateProject {
            id: None,
            name: "恢复测试".into(),
            description: String::new(),
            instructions: None,
        },
    )
    .await
    .expect("create project");
    let session = repo::create_session(
        &t.pool,
        CreateSession {
            id: None,
            project_id: project.id,
            title: Some("恢复测试".into()),
        },
    )
    .await
    .expect("create session");
    repo::set_session_status(&t.pool, &session.id, "running")
        .await
        .expect("set session running");

    let task = repo::create_task(
        &t.pool,
        &session.id,
        CreateTask {
            title: "实现核心模块".into(),
            description: "d".into(),
            assignee_agent_id: "coder".into(),
            seq: None,
        },
    )
    .await
    .expect("create task");
    repo::update_task(
        &t.pool,
        &task.id,
        UpdateTask {
            title: None,
            description: None,
            assignee_agent_id: None,
            status: Some("in_progress".into()),
            result: None,
        },
    )
    .await
    .expect("set task in_progress");

    let now = repo::now_iso();
    let step = ProcessStep {
        id: "stp_run_recover_decompose".to_string(),
        session_id: session.id.clone(),
        seq: 1,
        key: "decompose".to_string(),
        title: "主控拆解".to_string(),
        detail: "拆解".to_string(),
        agent_id: "lead".to_string(),
        status: "in_progress".to_string(),
        created_at: now.clone(),
        updated_at: now.clone(),
    };
    repo::insert_step(&t.pool, &step)
        .await
        .expect("insert step");

    let message = multiagent_backend::models::Message {
        id: "msg_recover_1".to_string(),
        session_id: session.id.clone(),
        seq: 1,
        role: "agent".to_string(),
        agent_id: Some("lead".to_string()),
        content: "进行中".to_string(),
        status: "streaming".to_string(),
        kind: Some("normal".to_string()),
        task_ref: None,
        run_ref: Some("run_recover".to_string()),
        question: None,
        assignment: None,
        tools: None,
        segments: None,
        parent_ref: None,
        attachments: Vec::new(),
        created_at: now.clone(),
    };
    repo::insert_message(&t.pool, &message)
        .await
        .expect("insert message");

    // 流式产出中的文件：致命错误回收后应归位为 done，避免刷新后一直显示「正在生成…」。
    let streaming_file = multiagent_backend::models::FileArtifact {
        id: "fil_recover_1".to_string(),
        session_id: session.id.clone(),
        task_id: None,
        agent_id: Some("writer".to_string()),
        name: "调研报告.md".to_string(),
        path: "docs/调研报告.md".to_string(),
        language: "markdown".to_string(),
        size_bytes: 12,
        summary: "半成品".to_string(),
        content: "# 调研报告\n".to_string(),
        status: "streaming".to_string(),
        created_at: now.clone(),
    };
    repo::insert_file(&t.pool, &streaming_file)
        .await
        .expect("insert file");
    let done_file = multiagent_backend::models::FileArtifact {
        id: "fil_recover_2".to_string(),
        session_id: session.id.clone(),
        task_id: None,
        agent_id: Some("writer".to_string()),
        name: "协作方案说明.md".to_string(),
        path: "docs/协作方案说明.md".to_string(),
        language: "markdown".to_string(),
        size_bytes: 5,
        summary: "已完成".to_string(),
        content: "# 方案\n".to_string(),
        status: "done".to_string(),
        created_at: now.clone(),
    };
    repo::insert_file(&t.pool, &done_file)
        .await
        .expect("insert done file");

    // 追问分派任务（id 含 _fu）进行中：回收后回落 pending 且 result = 已取消；首轮任务保持 result = None。
    let fu_task = multiagent_backend::models::Task {
        id: "tsk_run_recover_fu1".to_string(),
        session_id: session.id.clone(),
        seq: 2,
        title: "修改待办脚本".to_string(),
        description: "把输出改为 v2".to_string(),
        assignee_agent_id: "coder".to_string(),
        status: "in_progress".to_string(),
        result: None,
        created_at: now.clone(),
        updated_at: now.clone(),
    };
    repo::insert_task(&t.pool, &fu_task)
        .await
        .expect("insert fu task");
    let done_task = multiagent_backend::models::Task {
        id: "tsk_run_recover_done".to_string(),
        session_id: session.id.clone(),
        seq: 3,
        title: "已完成任务".to_string(),
        description: "d".to_string(),
        assignee_agent_id: "writer".to_string(),
        status: "done".to_string(),
        result: Some("完成".to_string()),
        created_at: now.clone(),
        updated_at: now.clone(),
    };
    repo::insert_task(&t.pool, &done_task)
        .await
        .expect("insert done task");

    let assignment_message =
        |id: &str, seq: i64, task_ref: &str, status: &str| multiagent_backend::models::Message {
            id: id.to_string(),
            session_id: session.id.clone(),
            seq,
            role: "agent".to_string(),
            agent_id: Some("lead".to_string()),
            content: String::new(),
            status: "done".to_string(),
            kind: Some("assignment".to_string()),
            task_ref: Some(task_ref.to_string()),
            run_ref: Some("run_recover".to_string()),
            question: None,
            assignment: Some(json!({
                "from": "lead",
                "to": "coder",
                "title": "子任务",
                "detail": "d",
                "task_ref": task_ref,
                "status": status
            })),
            tools: None,
            segments: None,
            parent_ref: None,
            attachments: Vec::new(),
            created_at: now.clone(),
        };
    let accepted_assign =
        assignment_message("msg_recover_assign_accepted", 2, &fu_task.id, "accepted");
    repo::insert_message(&t.pool, &accepted_assign)
        .await
        .expect("insert accepted assignment");
    let missing_task_assign =
        assignment_message("msg_recover_assign_missing", 3, "tsk_missing", "pending");
    repo::insert_message(&t.pool, &missing_task_assign)
        .await
        .expect("insert pending assignment");
    let done_task_assign =
        assignment_message("msg_recover_assign_done", 4, &done_task.id, "accepted");
    repo::insert_message(&t.pool, &done_task_assign)
        .await
        .expect("insert done-task assignment");

    // 等待中的多问题卡片：回收后 skipped 且 answers = []；旧单问题卡片保持旧字段并被标记 skipped。
    let multi_question = multiagent_backend::models::Message {
        id: "msg_recover_q_multi".to_string(),
        session_id: session.id.clone(),
        seq: 5,
        role: "agent".to_string(),
        agent_id: Some("lead".to_string()),
        content: String::new(),
        status: "done".to_string(),
        kind: Some("question".to_string()),
        task_ref: None,
        run_ref: Some("run_recover".to_string()),
        question: Some(json!({
            "questions": [{
                "id": "q1",
                "prompt": "初版希望优先交付什么？",
                "header": "交付重点",
                "multi_select": false,
                "options": [
                    { "id": "opt_1", "label": "可运行版本", "description": "含代码与文档" },
                    { "id": "opt_2", "label": "仅原型", "description": "只做界面" }
                ]
            }],
            "allow_custom": true,
            "status": "waiting",
            "auto_continue_at": now.clone()
        })),
        assignment: None,
        tools: None,
        segments: None,
        parent_ref: None,
        attachments: Vec::new(),
        created_at: now.clone(),
    };
    repo::insert_message(&t.pool, &multi_question)
        .await
        .expect("insert multi question");
    let legacy_question = multiagent_backend::models::Message {
        id: "msg_recover_q_legacy".to_string(),
        session_id: session.id.clone(),
        seq: 6,
        role: "agent".to_string(),
        agent_id: Some("lead".to_string()),
        content: String::new(),
        status: "done".to_string(),
        kind: Some("question".to_string()),
        task_ref: None,
        run_ref: Some("run_recover".to_string()),
        question: Some(json!({
            "prompt": "旧模板问题",
            "options": [
                { "id": "opt_a", "label": "A" },
                { "id": "opt_b", "label": "B" }
            ],
            "allow_custom": true,
            "status": "waiting",
            "auto_continue_at": now.clone()
        })),
        assignment: None,
        tools: None,
        segments: None,
        parent_ref: None,
        attachments: Vec::new(),
        created_at: now.clone(),
    };
    repo::insert_message(&t.pool, &legacy_question)
        .await
        .expect("insert legacy question");

    recover_after_failure(&t.pool, &session.id).await;

    let session_after = repo::get_session(&t.pool, &session.id)
        .await
        .expect("get session");
    assert_eq!(session_after.status, "idle");
    let tasks = repo::list_tasks(&t.pool, &session.id)
        .await
        .expect("list tasks");
    assert_eq!(tasks[0].status, "pending");
    assert_eq!(tasks[0].id, task.id);
    assert_eq!(
        tasks[0].result, None,
        "首轮进行中任务回落 pending 且不写取消结果"
    );
    let fu_after = tasks.iter().find(|t| t.id == fu_task.id).expect("fu task");
    assert_eq!(fu_after.status, "pending");
    assert_eq!(fu_after.result.as_deref(), Some("已取消"));
    let done_after = tasks
        .iter()
        .find(|t| t.id == done_task.id)
        .expect("done task");
    assert_eq!(done_after.status, "done");
    let steps = repo::list_steps(&t.pool, &session.id)
        .await
        .expect("list steps");
    assert_eq!(steps[0].status, "pending");
    let messages = repo::list_messages(&t.pool, &session.id)
        .await
        .expect("list messages");
    let by_id = |id: &str| messages.iter().find(|m| m.id == id).expect("message by id");
    let streaming_msg = by_id("msg_recover_1");
    assert_eq!(streaming_msg.status, "error");
    assert_eq!(streaming_msg.content, "进行中");
    let accepted = by_id("msg_recover_assign_accepted");
    assert_eq!(
        accepted.assignment.as_ref().unwrap()["status"],
        "cancelled",
        "未完成任务的 accepted 指派卡片应回收为 cancelled"
    );
    let missing = by_id("msg_recover_assign_missing");
    assert_eq!(
        missing.assignment.as_ref().unwrap()["status"],
        "cancelled",
        "关联任务缺失的 pending 指派卡片应回收为 cancelled"
    );
    let backed_by_done = by_id("msg_recover_assign_done");
    assert_eq!(
        backed_by_done.assignment.as_ref().unwrap()["status"],
        "accepted",
        "关联任务已 done 的指派卡片不应被误取消"
    );
    let multi = by_id("msg_recover_q_multi");
    assert_eq!(multi.question.as_ref().unwrap()["status"], "skipped");
    assert_eq!(multi.question.as_ref().unwrap()["answers"], json!([]));
    let legacy = by_id("msg_recover_q_legacy");
    assert_eq!(legacy.question.as_ref().unwrap()["status"], "skipped");
    assert_eq!(legacy.question.as_ref().unwrap()["prompt"], "旧模板问题");
    assert!(legacy.question.as_ref().unwrap().get("answers").is_none());
    let files = repo::list_files(&t.pool, &session.id)
        .await
        .expect("list files");
    let recovered = files
        .iter()
        .find(|f| f.id == "fil_recover_1")
        .expect("streaming file");
    assert_eq!(recovered.status, "done");
    assert_eq!(recovered.content, "# 调研报告\n");
    let untouched = files
        .iter()
        .find(|f| f.id == "fil_recover_2")
        .expect("done file");
    assert_eq!(untouched.status, "done");
}

#[tokio::test]
async fn rejecting_concurrent_start_until_cancelled_or_finished() {
    use multiagent_backend::orchestrator;
    use multiagent_backend::sandbox::Runtime;

    let t = new_app().await;
    let sid = setup_session(&t.app).await;
    let config = test_config();
    // 用较长分块间隔确保首个运行在断言期间保持活动。
    let first = orchestrator::run_session_events(
        t.pool.clone(),
        sid.clone(),
        "请做一个待办应用".to_string(),
        5_000,
        None,
        String::new(),
        config.clone(),
        Runtime::Simulated,
    )
    .await;
    assert!(first.is_ok(), "首次启动应当成功");

    let second = orchestrator::run_session_events(
        t.pool.clone(),
        sid.clone(),
        "请重复启动".to_string(),
        5_000,
        None,
        String::new(),
        config.clone(),
        Runtime::Simulated,
    )
    .await;
    assert!(
        matches!(second, Err(orchestrator::RunStartError::AlreadyActive)),
        "活动运行未取消时重复启动必须被拒绝"
    );

    assert!(orchestrator::request_cancel(&sid), "应能取消活动运行");
    let third = orchestrator::run_session_events(
        t.pool.clone(),
        sid.clone(),
        "取消后重新开始".to_string(),
        5_000,
        None,
        String::new(),
        config,
        Runtime::Simulated,
    )
    .await;
    assert!(third.is_ok(), "取消后应允许立即启动新运行");
    orchestrator::request_cancel(&sid);
}
