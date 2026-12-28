//! 交互式提问与多轮追问集成测试（演示编排，`demo_delay_ms > 0` 时等待用户作答）。
//!
//! 覆盖：
//! - 提问卡片等待用户作答（POST /api/messages/{id}/answer），用户选择反映到后续编排；
//! - 第二张追问选择「只记录问题」时跳过修复复检轮；
//! - 同一会话再次发送消息走「后续追问」流程，不重跑提问 / 拆解 / 分派 / 产物生成。

mod common;

use std::time::Duration;

use axum::http::{Method, StatusCode};
use common::*;
use multiagent_backend::build_app;
use multiagent_backend::orchestrator;
use multiagent_backend::repo;
use multiagent_backend::sandbox::Runtime;
use multiagent_backend::state::AppState;
use serde_json::{Value, json};

async fn new_delay_app(delay_ms: u64) -> TestApp {
    let pool = test_pool().await;
    let mut config = test_config();
    config.demo_delay_ms = delay_ms;
    let state = AppState::new(pool.clone(), config, None, Runtime::Simulated);
    TestApp {
        app: build_app(state),
        pool,
    }
}

async fn setup_session(app: &axum::Router) -> String {
    let (status, _, body) = send(
        app,
        req_json(
            Method::POST,
            "/api/projects",
            &json!({ "name": "交互测试项目" }),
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
            &json!({ "project_id": pid, "title": "交互测试" }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    str_field(&parse_json(&body), "id")
}

async fn wait_waiting_question(
    pool: &sqlx::SqlitePool,
    sid: &str,
    exclude: Option<&str>,
) -> String {
    for _ in 0..300 {
        if let Ok(messages) = repo::list_messages(pool, sid).await
            && let Some(msg) = messages.iter().rev().find(|m| {
                m.kind.as_deref() == Some("question")
                    && m.question
                        .as_ref()
                        .and_then(|q| q.get("status"))
                        .and_then(Value::as_str)
                        == Some("waiting")
                    && exclude.map(|ex| ex != m.id).unwrap_or(true)
            })
        {
            return msg.id.clone();
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    panic!("timed out waiting for a waiting question in session {sid}");
}

async fn answer(app: &axum::Router, message_id: &str, body: Value) -> StatusCode {
    let (status, _, _) = send(
        app,
        req_json(
            Method::POST,
            &format!("/api/messages/{message_id}/answer"),
            &body,
        ),
    )
    .await;
    status
}

#[tokio::test]
async fn interactive_questions_wait_for_user_choice_and_skip_fix_round() {
    let t = new_delay_app(1).await;
    let sid = setup_session(&t.app).await;

    // 并发发起流式协作，后端应停在第一张提问卡片等待用户作答。
    let app_for_stream = t.app.clone();
    let sid_for_stream = sid.clone();
    let handle = tokio::spawn(async move {
        send(
            &app_for_stream,
            req_json(
                Method::POST,
                &format!("/api/sessions/{sid_for_stream}/stream"),
                &json!({ "prompt": "帮我做一个数据分析看板" }),
            ),
        )
        .await
    });

    let q1 = wait_waiting_question(&t.pool, &sid, None).await;
    assert!(!handle.is_finished(), "run must wait for the user's answer");
    assert_eq!(
        answer(&t.app, &q1, json!({ "option_id": "opt_prototype" })).await,
        StatusCode::OK
    );
    // 重复提交同一提问 → 已不在等待中，返回 404。
    assert_eq!(
        answer(&t.app, &q1, json!({ "option_id": "opt_prototype" })).await,
        StatusCode::NOT_FOUND
    );

    // 第二张追问卡片（评审后是否修复）：选择「只记录问题，暂不修复」。
    let q2 = wait_waiting_question(&t.pool, &sid, Some(&q1)).await;
    assert!(!handle.is_finished(), "run must wait for the second answer");
    assert_eq!(
        answer(&t.app, &q2, json!({ "option_id": "opt_note" })).await,
        StatusCode::OK
    );

    let (status, headers, body) = handle.await.expect("stream task join");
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

    // 两次 question_update 分别带上用户选择的状态与选项。
    let updates: Vec<&SseFrame> = frames
        .iter()
        .filter(|f| f.event.as_deref() == Some("question_update"))
        .collect();
    assert_eq!(updates.len(), 2);
    let u1 = updates
        .iter()
        .find(|f| f.data["message_id"] == q1)
        .expect("q1 update");
    assert_eq!(u1.data["question"]["status"], "answered");
    assert_eq!(u1.data["question"]["selected_option_id"], "opt_prototype");
    let u2 = updates
        .iter()
        .find(|f| f.data["message_id"] == q2)
        .expect("q2 update");
    assert_eq!(u2.data["question"]["status"], "answered");
    assert_eq!(u2.data["question"]["selected_option_id"], "opt_note");

    // 主控拆解文案体现用户选择的方向。
    let (_, _, body) = send(&t.app, req_get(&format!("/api/sessions/{sid}/messages"))).await;
    let messages_text = String::from_utf8_lossy(&body).to_string();
    assert!(
        messages_text.contains("收到需求（已确认：前端原型 + 后端代码）"),
        "lead intro should reflect user choice"
    );
    // 选择暂不修复：不新增第 5 个修复任务，汇总里说明已跳过。
    assert!(!messages_text.contains("修复评审问题并复检"));
    assert!(messages_text.contains("修复复检：已按你的选择跳过"));
    assert!(messages_text.contains("结合当前上下文继续回复"));

    let (_, _, body) = send(&t.app, req_get(&format!("/api/sessions/{sid}/tasks"))).await;
    let tasks = parse_json(&body);
    assert_eq!(tasks.as_array().unwrap().len(), 4);
    let (_, _, body) = send(&t.app, req_get(&format!("/api/sessions/{sid}/files"))).await;
    assert_eq!(parse_json(&body).as_array().unwrap().len(), 4);
    let (_, _, body) = send(&t.app, req_get(&format!("/api/sessions/{sid}/steps"))).await;
    let steps = parse_json(&body);
    assert_eq!(steps.as_array().unwrap().len(), 5);
    assert!(
        steps
            .as_array()
            .unwrap()
            .iter()
            .all(|s| s["status"] == "done")
    );
}

#[tokio::test]
async fn answer_question_validation_errors() {
    let t = new_app().await;
    let sid = setup_session(&t.app).await;

    // 不存在的提问 → 404
    assert_eq!(
        answer(
            &t.app,
            "msg_missing",
            json!({ "option_id": "opt_runnable" })
        )
        .await,
        StatusCode::NOT_FOUND
    );
    // 空回答 → 400
    let (status, _, body) = send(
        &t.app,
        req_json(
            Method::POST,
            &format!("/api/sessions/{sid}/messages"),
            &json!({ "role": "agent", "content": "问题" }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let message_id = str_field(&parse_json(&body), "id");
    assert_eq!(
        answer(&t.app, &message_id, json!({})).await,
        StatusCode::BAD_REQUEST
    );
}

#[tokio::test]
async fn follow_up_turn_replies_without_rerunning_pipeline() {
    let t = new_app().await;
    let sid = setup_session(&t.app).await;

    // 首轮：完整协作流程（demo_delay_ms = 0 全速自动继续）。
    let (status, _, body) = send(
        &t.app,
        req_json(
            Method::POST,
            &format!("/api/sessions/{sid}/stream"),
            &json!({ "prompt": "帮我做一个多智能体协作工作台" }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let first_frames = parse_sse(core::str::from_utf8(&body).unwrap());
    assert_eq!(
        first_frames.last().and_then(|f| f.event.as_deref()),
        Some("session_done")
    );
    let (_, _, body) = send(&t.app, req_get(&format!("/api/sessions/{sid}/messages"))).await;
    let messages_after_first = parse_json(&body).as_array().unwrap().len();
    let (_, _, body) = send(&t.app, req_get(&format!("/api/sessions/{sid}"))).await;
    let title_after_first = str_field(&parse_json(&body), "title");

    // 后续追问：同一会话再发一条消息（不命中演示模式关键词，走主控直接回复）。
    let follow_up = "能再讲讲刚才的整体思路吗？";
    let (status, _, body) = send(
        &t.app,
        req_json(
            Method::POST,
            &format!("/api/sessions/{sid}/stream"),
            &json!({ "prompt": follow_up }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let frames = parse_sse(core::str::from_utf8(&body).unwrap());
    let names: Vec<String> = frames
        .iter()
        .map(|f| f.event.clone().unwrap_or_default())
        .collect();
    assert_eq!(names.first().map(String::as_str), Some("session_status"));
    assert_eq!(names.last().map(String::as_str), Some("session_done"));
    for forbidden in [
        "session_title",
        "question_update",
        "task_update",
        "file_created",
        "assignment_update",
        "step_update",
    ] {
        assert!(
            !contains(&names, forbidden),
            "follow-up turn must not emit `{forbidden}`: {names:?}"
        );
    }

    // 新增用户消息 + 一条主控回复，不新增任务 / 文件 / 步骤，标题不变。
    let (_, _, body) = send(&t.app, req_get(&format!("/api/sessions/{sid}/messages"))).await;
    let messages = parse_json(&body);
    let list = messages.as_array().unwrap();
    assert_eq!(list.len(), messages_after_first + 2);
    let reply = list.last().expect("follow-up reply message");
    assert_eq!(reply["role"], "agent");
    assert_eq!(reply["agent_id"], "lead");
    assert_eq!(reply["kind"], "normal");
    let reply_text = reply["content"].as_str().unwrap();
    assert!(reply_text.contains("已收到你的后续消息"), "{reply_text}");
    assert!(reply_text.contains(follow_up), "{reply_text}");

    let (_, _, body) = send(&t.app, req_get(&format!("/api/sessions/{sid}/tasks"))).await;
    assert_eq!(parse_json(&body).as_array().unwrap().len(), 5);
    let (_, _, body) = send(&t.app, req_get(&format!("/api/sessions/{sid}/files"))).await;
    assert_eq!(parse_json(&body).as_array().unwrap().len(), 4);
    let (_, _, body) = send(&t.app, req_get(&format!("/api/sessions/{sid}/steps"))).await;
    assert_eq!(parse_json(&body).as_array().unwrap().len(), 5);
    let (_, _, body) = send(&t.app, req_get(&format!("/api/sessions/{sid}"))).await;
    let session = parse_json(&body);
    assert_eq!(session["title"], title_after_first);
    assert_eq!(session["status"], "done");
}

#[tokio::test]
async fn follow_up_keyword_routes_to_coder_in_demo_mode() {
    let t = new_app().await;
    let sid = setup_session(&t.app).await;

    // 首轮：完整协作流程（demo_delay_ms = 0 全速自动继续），默认选项会完成修复轮 → 共 5 个任务。
    let (status, _, body) = send(
        &t.app,
        req_json(
            Method::POST,
            &format!("/api/sessions/{sid}/stream"),
            &json!({ "prompt": "帮我做一个多智能体协作工作台" }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let first_frames = parse_sse(core::str::from_utf8(&body).unwrap());
    assert_eq!(
        first_frames.last().and_then(|f| f.event.as_deref()),
        Some("session_done")
    );
    let (_, _, body) = send(&t.app, req_get(&format!("/api/sessions/{sid}/tasks"))).await;
    let tasks_before = parse_json(&body).as_array().unwrap().len();

    // 后续追问命中 coder 关键词：任务 + 指派卡片 + 子 Agent + 主控汇总。
    let (status, _, body) = send(
        &t.app,
        req_json(
            Method::POST,
            &format!("/api/sessions/{sid}/stream"),
            &json!({ "prompt": "请修改代码并运行验证" }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let frames = parse_sse(core::str::from_utf8(&body).unwrap());
    let names: Vec<String> = frames
        .iter()
        .map(|f| f.event.clone().unwrap_or_default())
        .collect();
    assert_eq!(names.last().map(String::as_str), Some("session_done"));

    // 产生指向 coder 的 assignment_update。
    assert!(
        frames.iter().any(|f| {
            f.event.as_deref() == Some("assignment_update") && f.data["assignment"]["to"] == "coder"
        }),
        "follow-up keyword should emit assignment_update to coder: {names:?}"
    );

    // 新任务 assignee=coder。
    let (_, _, body) = send(&t.app, req_get(&format!("/api/sessions/{sid}/tasks"))).await;
    let tasks_json = parse_json(&body);
    let tasks = tasks_json.as_array().unwrap();
    assert_eq!(tasks.len(), tasks_before + 1, "tasks: {tasks_json}");
    let dispatched = tasks
        .iter()
        .find(|task| {
            task["assignee_agent_id"] == "coder"
                && task["title"]
                    .as_str()
                    .unwrap_or("")
                    .starts_with("处理追问：")
        })
        .expect("dispatched coder task created");
    assert_eq!(dispatched["status"], "done");

    // 嵌套 agent_id=coder 消息，以及主控汇总消息。
    let (_, _, body) = send(&t.app, req_get(&format!("/api/sessions/{sid}/messages"))).await;
    let messages = parse_json(&body);
    let list = messages.as_array().unwrap();
    let sub = list
        .iter()
        .find(|m| {
            m["role"] == "agent"
                && m["agent_id"] == "coder"
                && m["kind"] == "normal"
                && m["task_ref"] == dispatched["id"]
        })
        .expect("nested coder message persisted");
    assert_eq!(sub["status"], "done");
    let summary = list
        .iter()
        .find(|m| {
            m["role"] == "agent"
                && m["agent_id"] == "lead"
                && m["kind"] == "normal"
                && m["content"]
                    .as_str()
                    .unwrap_or("")
                    .contains("已完成追问分派的处理")
        })
        .expect("lead summary message persisted");
    assert_eq!(summary["status"], "done");
    assert!(
        summary["seq"].as_i64().unwrap() > sub["seq"].as_i64().unwrap(),
        "summary message must come after sub-agent message"
    );
}

#[tokio::test]
async fn interrupt_endpoint_cancels_waiting_run_and_resets_session() {
    let t = new_delay_app(1).await;
    let sid = setup_session(&t.app).await;

    let app_for_stream = t.app.clone();
    let sid_for_stream = sid.clone();
    let handle = tokio::spawn(async move {
        send(
            &app_for_stream,
            req_json(
                Method::POST,
                &format!("/api/sessions/{sid_for_stream}/stream"),
                &json!({ "prompt": "帮我做一个数据分析看板" }),
            ),
        )
        .await
    });
    let _q = wait_waiting_question(&t.pool, &sid, None).await;
    assert!(!handle.is_finished());

    // 中断接口：立即回收状态并唤醒等待中的编排，流迅速结束而不是等 60 秒倒计时。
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
    let (status, _, _) = tokio::time::timeout(Duration::from_secs(5), handle)
        .await
        .expect("stream should terminate promptly after interrupt")
        .expect("stream task join");
    assert_eq!(status, StatusCode::OK);

    let (_, _, body) = send(&t.app, req_get(&format!("/api/sessions/{sid}"))).await;
    assert_eq!(parse_json(&body)["status"], "idle");
    let (_, _, body) = send(&t.app, req_get(&format!("/api/sessions/{sid}/messages"))).await;
    let messages = parse_json(&body);
    let waiting = messages
        .as_array()
        .unwrap()
        .iter()
        .filter(|m| m["kind"] == "question")
        .filter_map(|m| m["question"]["status"].as_str())
        .filter(|s| *s == "waiting")
        .count();
    assert_eq!(
        waiting, 0,
        "waiting question should be settled after interrupt"
    );

    // 不存在的会话 → 404。
    let (status, _, _) = send(
        &t.app,
        req_json(
            Method::POST,
            "/api/sessions/ses_missing/interrupt",
            &json!({}),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn startup_recovery_resets_sessions_left_running() {
    let t = new_app().await;
    let sid = setup_session(&t.app).await;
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

    let recovered = orchestrator::recover_stale_running_sessions(&t.pool).await;
    assert_eq!(recovered, 1);
    let (_, _, body) = send(&t.app, req_get(&format!("/api/sessions/{sid}"))).await;
    assert_eq!(parse_json(&body)["status"], "idle");
    // 没有残留时不重复回收。
    assert_eq!(
        orchestrator::recover_stale_running_sessions(&t.pool).await,
        0
    );
}

fn agui_request(session_id: &str, prompt: &str) -> axum::http::Request<axum::body::Body> {
    axum::http::Request::builder()
        .method(Method::POST)
        .uri(format!("/api/ag-ui/sessions/{session_id}/stream"))
        .header("content-type", "application/json")
        .header("accept", "text/event-stream")
        .body(axum::body::Body::from(
            json!({
                "threadId": session_id,
                "runId": "run_reconnect",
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

fn agui_attach_request(session_id: &str) -> axum::http::Request<axum::body::Body> {
    agui_attach_request_with(session_id, None)
}

fn agui_attach_request_with(
    session_id: &str,
    after: Option<(u64, &str)>,
) -> axum::http::Request<axum::body::Body> {
    let uri = match after {
        Some((index, run)) => {
            format!("/api/ag-ui/sessions/{session_id}/stream?after={index}&run={run}")
        }
        None => format!("/api/ag-ui/sessions/{session_id}/stream"),
    };
    axum::http::Request::builder()
        .method(Method::GET)
        .uri(uri)
        .header("accept", "text/event-stream")
        .body(axum::body::Body::empty())
        .expect("build ag-ui attach request")
}

async fn open_agui_sse_stream(
    app: &axum::Router,
    req: axum::http::Request<axum::body::Body>,
) -> impl futures_util::Stream<Item = Result<axum::body::Bytes, axum::Error>> + Unpin {
    use tower::ServiceExt;
    let resp = app.clone().oneshot(req).await.expect("router oneshot");
    assert_eq!(resp.status(), StatusCode::OK);
    resp.into_body().into_data_stream()
}

async fn next_sse_frame<S>(stream: &mut S, buf: &mut String) -> SseFrame
where
    S: futures_util::Stream<Item = Result<axum::body::Bytes, axum::Error>> + Unpin,
{
    use futures_util::StreamExt;
    loop {
        if let Some(idx) = buf.find("\n\n") {
            let block: String = buf.drain(..idx + 2).collect();
            if let Some(frame) = parse_sse(&block).into_iter().next() {
                return frame;
            }
            continue;
        }
        let chunk = tokio::time::timeout(Duration::from_secs(5), stream.next())
            .await
            .expect("timed out waiting for AG-UI SSE frame")
            .expect("AG-UI SSE stream ended unexpectedly")
            .expect("read AG-UI SSE chunk");
        buf.push_str(std::str::from_utf8(&chunk).expect("AG-UI SSE chunk is utf8"));
    }
}

#[tokio::test]
async fn refresh_reconnect_replays_history_without_interrupting_running_loop() {
    let t = new_delay_app(1).await;
    let sid = setup_session(&t.app).await;

    let app_for_stream = t.app.clone();
    let sid_for_stream = sid.clone();
    let handle = tokio::spawn(async move {
        send(
            &app_for_stream,
            agui_request(&sid_for_stream, "帮我做一个数据分析看板"),
        )
        .await
    });
    let q1 = wait_waiting_question(&t.pool, &sid, None).await;

    // 模拟浏览器刷新：客户端连接断开（丢弃流），后台运行不应被取消或回收。
    handle.abort();
    let _ = handle.await;
    tokio::time::sleep(Duration::from_millis(30)).await;
    let (_, _, body) = send(&t.app, req_get(&format!("/api/sessions/{sid}"))).await;
    assert_eq!(
        parse_json(&body)["status"],
        "running",
        "disconnect must not cancel the run"
    );

    // 刷新后重新连接：GET AG-UI 流重放历史并继续监听，直到本轮结束。
    let attach_app = t.app.clone();
    let attach_sid = sid.clone();
    let attach_handle =
        tokio::spawn(async move { send(&attach_app, agui_attach_request(&attach_sid)).await });

    assert_eq!(
        answer(&t.app, &q1, json!({ "option_id": "opt_note" })).await,
        StatusCode::OK
    );
    let q2 = wait_waiting_question(&t.pool, &sid, Some(&q1)).await;
    assert!(
        !attach_handle.is_finished(),
        "reattached stream should stay open"
    );
    assert_eq!(
        answer(&t.app, &q2, json!({ "option_id": "opt_note" })).await,
        StatusCode::OK
    );

    let (status, headers, body) = tokio::time::timeout(Duration::from_secs(5), attach_handle)
        .await
        .expect("reattached stream should finish")
        .expect("attach task join");
    assert_eq!(status, StatusCode::OK);
    assert!(
        headers
            .get("content-type")
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .contains("text/event-stream")
    );
    let frames = parse_sse(core::str::from_utf8(&body).unwrap());
    let types = agui_types(&frames);
    assert_eq!(types.first().unwrap(), "RUN_STARTED");
    assert_eq!(types.last().unwrap(), "RUN_FINISHED");
    let custom = agui_custom_names(&frames);
    assert!(
        contains(&custom, "message"),
        "history must be replayed: {custom:?}"
    );
    assert!(
        contains(&custom, "question_update"),
        "history must include updates: {custom:?}"
    );
    assert!(
        contains(&custom, "replay_complete"),
        "replay boundary marker missing: {custom:?}"
    );
    assert!(contains(&custom, "session_done"));
    let marker_idx = custom.iter().position(|c| c == "replay_complete").unwrap();
    let done_idx = custom.iter().position(|c| c == "session_done").unwrap();
    assert!(
        marker_idx < done_idx,
        "replay marker must precede live events"
    );

    let (_, _, body) = send(&t.app, req_get(&format!("/api/sessions/{sid}"))).await;
    assert_eq!(parse_json(&body)["status"], "done");

    // 运行结束后没有活动运行可重连：返回 204。
    let (status, _, _) = send(&t.app, agui_attach_request(&sid)).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
}

#[tokio::test]
async fn agui_attach_with_after_cursor_mid_stream_keeps_remaining_deltas() {
    // 放慢分块节奏，保证首次 attach 能稳定捕到流式消息的开头并构造中间游标。
    let t = new_delay_app(20).await;
    let sid = setup_session(&t.app).await;

    let app_for_stream = t.app.clone();
    let sid_for_stream = sid.clone();
    let handle = tokio::spawn(async move {
        send(
            &app_for_stream,
            agui_request(&sid_for_stream, "帮我做一个数据分析看板"),
        )
        .await
    });
    let q1 = wait_waiting_question(&t.pool, &sid, None).await;
    // 与现有刷新测试一致：断开首条流不影响后台运行。
    handle.abort();
    let _ = handle.await;

    // 首次 attach（after=None）全量重放直到 replay_complete，并保持连接读取后续实时事件。
    let mut replay_stream = open_agui_sse_stream(&t.app, agui_attach_request(&sid)).await;
    let mut replay_buf = String::new();
    let first = next_sse_frame(&mut replay_stream, &mut replay_buf).await;
    assert_eq!(
        first.data["type"], "RUN_STARTED",
        "after=None 全量重放仍以 RUN_STARTED 开场"
    );
    loop {
        let frame = next_sse_frame(&mut replay_stream, &mut replay_buf).await;
        if frame.data["type"] == "CUSTOM" && frame.data["name"] == "replay_complete" {
            break;
        }
    }

    // 回答第一张提问卡片，让运行进入主控流式消息阶段。
    assert_eq!(
        answer(&t.app, &q1, json!({ "option_id": "opt_prototype" })).await,
        StatusCode::OK
    );

    let msg_id = loop {
        let frame = next_sse_frame(&mut replay_stream, &mut replay_buf).await;
        if frame.data["type"] == "TEXT_MESSAGE_START" {
            break frame.data["messageId"]
                .as_str()
                .expect("TEXT_MESSAGE_START messageId")
                .to_string();
        }
    };
    let mut saw_content = false;
    let (cursor, run_token) = loop {
        let frame = next_sse_frame(&mut replay_stream, &mut replay_buf).await;
        if frame.data["type"] == "TEXT_MESSAGE_CONTENT"
            && frame.data["messageId"] == msg_id.as_str()
        {
            saw_content = true;
        }
        if frame.data["type"] == "CUSTOM" && frame.data["name"] == "stream_cursor" {
            let index = frame.data["value"]["index"]
                .as_u64()
                .expect("stream_cursor index");
            let run_id = frame.data["value"]["runId"]
                .as_str()
                .expect("stream_cursor runId")
                .to_string();
            break (index, run_id);
        }
    };
    assert!(saw_content, "cursor must follow the first streamed delta");
    // 模拟浏览器在流式消息中间断开后带游标重连。
    drop(replay_stream);

    let mut resumed = open_agui_sse_stream(
        &t.app,
        agui_attach_request_with(&sid, Some((cursor, &run_token))),
    )
    .await;
    let mut resumed_buf = String::new();
    let mut content = String::new();
    let mut saw_message_end = false;
    let mut saw_duplicate_start = false;
    let mut saw_run_started = false;
    while !saw_message_end {
        let frame = next_sse_frame(&mut resumed, &mut resumed_buf).await;
        match frame.data["type"].as_str().unwrap_or("") {
            "RUN_STARTED" => saw_run_started = true,
            "TEXT_MESSAGE_START" if frame.data["messageId"] == msg_id.as_str() => {
                saw_duplicate_start = true;
            }
            "TEXT_MESSAGE_CONTENT" if frame.data["messageId"] == msg_id.as_str() => {
                content.push_str(frame.data["delta"].as_str().unwrap_or(""));
            }
            "CUSTOM"
                if frame.data["name"] == "message_end"
                    && frame.data["value"]["messageId"] == msg_id.as_str() =>
            {
                saw_message_end = true;
            }
            _ => {}
        }
    }
    assert!(
        !content.is_empty(),
        "reconnect from mid-message cursor must keep remaining TEXT_MESSAGE_CONTENT"
    );
    assert!(
        !saw_duplicate_start,
        "warmed-up mapper must not emit a duplicate TEXT_MESSAGE_START for {msg_id}"
    );
    assert!(
        !saw_run_started,
        "warmed-up reconnect must not emit RUN_STARTED again"
    );

    // 收尾：中断仍在进行的运行，避免后台任务泄漏到其他测试。
    drop(resumed);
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
}
