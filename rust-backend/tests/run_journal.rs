//! 运行事件日志（run journal）与启动恢复集成测试：
//! - 运行事件按会话顺序落库，未正常收尾的运行在 attach 时从 run_events 重放；
//! - 启动恢复收束 pending 审批、释放内存 pending 注册表、将 waiting 提问卡片归一化为 skipped + answers: []，
//!   并装载最近一轮未完成运行的事件日志供重连重放。

mod common;

use std::time::Duration;

use axum::http::{Method, StatusCode};
use common::*;
use multiagent_backend::approvals;
use multiagent_backend::models::Message;
use multiagent_backend::orchestrator;
use multiagent_backend::repo;
use serde_json::{Value, json};
use sqlx::SqlitePool;

async fn setup_session(app: &axum::Router) -> String {
    create_project_and_session(app, "运行日志测试项目", "运行日志测试")
        .await
        .1
}

async fn wait_journal_last_event_contains(pool: &SqlitePool, sid: &str, needle: &str) {
    let matched = wait_until(Duration::from_secs(5), || async {
        let rows: Vec<(String,)> = sqlx::query_as(
            "SELECT event_json FROM run_events WHERE session_id = ? ORDER BY seq DESC LIMIT 1",
        )
        .bind(sid)
        .fetch_all(pool)
        .await
        .unwrap_or_default();
        rows.first()
            .map(|(json,)| json.contains(needle))
            .unwrap_or(false)
    })
    .await;
    assert!(
        matched,
        "timed out waiting for last journal event containing `{needle}` in session {sid}"
    );
}

#[tokio::test]
async fn journaled_run_events_replay_through_attach_after_interruption() {
    let t = new_app_with_delay(20).await;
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

    let _question_id = wait_waiting_question(&t.pool, &sid, None).await;
    assert!(!handle.is_finished());

    // 运行中事件按顺序异步落库：轮询等待队列写入完成，避免异步 writer 尚未落盘导致偶发失败。
    let rows: Vec<(i64, String)> = wait_for(Duration::from_secs(5), || async {
        let rows: Vec<(i64, String)> = sqlx::query_as(
            "SELECT seq, event_json FROM run_events WHERE session_id = ? ORDER BY seq ASC",
        )
        .bind(&sid)
        .fetch_all(&t.pool)
        .await
        .expect("query run_events");
        let contiguous = rows
            .iter()
            .enumerate()
            .all(|(idx, (seq, _))| *seq == (idx + 1) as i64);
        let first_is_running_status = rows
            .first()
            .map(|(_, json)| {
                json.contains("\"type\":\"session_status\"")
                    && json.contains("\"status\":\"running\"")
            })
            .unwrap_or(false);
        let has_message_start = rows
            .iter()
            .any(|(_, json)| json.contains("\"type\":\"message_start\""));
        (!rows.is_empty() && contiguous && first_is_running_status && has_message_start)
            .then_some(rows)
    })
    .await
    .expect("run events were not persisted in time");
    // 运行中事件已按顺序落库：seq 从 1 起连续递增，首条为 session_status。
    for (idx, (seq, event_json)) in rows.iter().enumerate() {
        assert_eq!(
            *seq,
            (idx + 1) as i64,
            "journal seq must be contiguous from 1"
        );
        assert!(
            !event_json.contains("\"type\":\"session_done\""),
            "running run must not have terminal event: {event_json}"
        );
    }
    assert!(
        rows[0].1.contains("\"type\":\"session_status\"")
            && rows[0].1.contains("\"status\":\"running\""),
        "first journaled event should be session_status(running): {}",
        rows[0].1
    );
    assert!(
        rows.iter()
            .any(|(_, json)| json.contains("\"type\":\"message_start\"")),
        "message_start should be journaled"
    );

    // 模拟运行被中断（不产生终止事件），worker 收尾后内存中不再有活动运行。
    assert!(orchestrator::request_cancel(&sid));
    let (status, _, _) = tokio::time::timeout(Duration::from_secs(5), handle)
        .await
        .expect("cancelled stream should finish promptly")
        .expect("stream task join");
    assert_eq!(status, StatusCode::OK);
    assert!(orchestrator::wait_for_run_exit(&sid, Duration::from_secs(5)).await);
    wait_journal_last_event_contains(&t.pool, &sid, "question_update").await;

    // 断线重连（无活动运行）：attach 从 run_events 重放最近一轮事件。
    let (status, _, body) = send(
        &t.app,
        req_get(&format!("/api/ag-ui/sessions/{sid}/stream")),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let frames = parse_sse(core::str::from_utf8(&body).unwrap());
    let types = agui_types(&frames);
    assert_eq!(types.first().unwrap(), "RUN_STARTED");
    let custom = agui_custom_names(&frames);
    assert!(
        contains(&custom, "replay_complete"),
        "journal replay must end with replay_complete marker: {custom:?}"
    );
    assert!(
        contains(&custom, "question_update"),
        "journal replay must include cancelled question update: {custom:?}"
    );
    assert!(
        contains(&custom, "message"),
        "journal replay must include replayed message events: {custom:?}"
    );
    assert!(
        !types.iter().any(|t| t == "RUN_ERROR"),
        "journal replay must not emit RUN_ERROR: {types:?}"
    );
    let last = frames.last().expect("replay frames");
    assert_eq!(last.data["type"], "CUSTOM");
    assert_eq!(last.data["name"], "replay_complete");

    // 重放完成后清理该会话重放目标：无活动运行再次 attach 返回 204，但 run_events 仍保留供排查。
    let (status, _, body) = send(
        &t.app,
        req_get(&format!("/api/ag-ui/sessions/{sid}/stream")),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::NO_CONTENT,
        "second attach after completed journal replay should return 204: {}",
        String::from_utf8_lossy(&body)
    );
    let retained: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM run_events WHERE session_id = ?")
        .bind(&sid)
        .fetch_one(&t.pool)
        .await
        .expect("count retained run events");
    assert!(retained > 0, "run_events must be retained after replay");
}

#[tokio::test]
async fn journal_replay_after_cursor_warms_up_open_message_and_filters_stale_run() {
    let t = new_app_with_delay(20).await;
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
    let qid = wait_waiting_question(&t.pool, &sid, None).await;
    let (status, _, _) = send(
        &t.app,
        req_json(
            Method::POST,
            &format!("/api/messages/{qid}/answer"),
            &json!({ "skip": true }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    // 等待流式消息落库：定位 message_start 以及至少两条 message_delta，构造中间游标。
    let (run_id, msg_id, start_seq) = wait_for(Duration::from_secs(10), || async {
        let rows: Vec<(i64, String, String)> = sqlx::query_as(
            "SELECT seq, run_id, event_json FROM run_events WHERE session_id = ? ORDER BY seq ASC",
        )
        .bind(&sid)
        .fetch_all(&t.pool)
        .await
        .unwrap_or_default();
        rows.into_iter().find_map(|(seq, run_id, raw)| {
            let value = serde_json::from_str::<Value>(&raw).ok()?;
            if value["type"] == "message_start" && value["message"]["status"] == "streaming" {
                let msg_id = value["message"]["id"].as_str()?.to_string();
                Some((run_id, msg_id, seq))
            } else {
                None
            }
        })
    })
    .await
    .expect("no streaming message_start");
    let (after_seq, max_seq) = wait_for(Duration::from_secs(10), || async {
        let rows: Vec<(i64, String, String)> = sqlx::query_as(
            "SELECT seq, run_id, event_json FROM run_events WHERE session_id = ? ORDER BY seq ASC",
        )
        .bind(&sid)
        .fetch_all(&t.pool)
        .await
        .unwrap_or_default();
        let parsed: Vec<(i64, &str, Value)> = rows
            .iter()
            .filter_map(|(seq, run_id, raw)| {
                serde_json::from_str::<Value>(raw)
                    .ok()
                    .map(|value| (*seq, run_id.as_str(), value))
            })
            .collect();
        let delta_seqs: Vec<i64> = parsed
            .iter()
            .filter(|(seq, _, value)| {
                *seq > start_seq
                    && value["type"] == "message_delta"
                    && value["message_id"] == msg_id.as_str()
            })
            .map(|(seq, _, _)| *seq)
            .collect();
        if delta_seqs.len() >= 2 {
            let max_seq = parsed.iter().map(|(seq, _, _)| *seq).max().unwrap_or(0);
            Some((delta_seqs[0], max_seq))
        } else {
            None
        }
    })
    .await
    .expect("timed out waiting for streaming message deltas");

    // 模拟运行被中断（无终止事件），保留可重放日志。
    assert!(orchestrator::request_cancel(&sid));
    let (status, _, _) = tokio::time::timeout(Duration::from_secs(5), handle)
        .await
        .expect("cancelled stream should finish promptly")
        .expect("stream task join");
    assert_eq!(status, StatusCode::OK);
    assert!(orchestrator::wait_for_run_exit(&sid, Duration::from_secs(5)).await);

    // 注入旧 run 残留事件：重放按 run_id 过滤，不得混入。
    let stale_marker = "stale-old-run-event-marker";
    sqlx::query(
        "INSERT INTO run_events (session_id, seq, run_id, event_json, created_at) VALUES (?, ?, 'run_stale_old', ?, ?)",
    )
    .bind(&sid)
    .bind(max_seq + 1000)
    .bind(json!({ "type": "warning", "message": stale_marker }).to_string())
    .bind(repo::now_iso())
    .execute(&t.pool)
    .await
    .expect("insert stale run event");

    // 带 after 游标（位于 message_start 之后的第一个 delta）：warmup 包含已打开的消息，
    // 后续 delta 应继续输出内容；旧 run 事件被过滤；重放以 replay_complete 收尾且无 RUN_ERROR。
    let uri = format!("/api/ag-ui/sessions/{sid}/stream?after={after_seq}&run={run_id}");
    let (status, _, body) = send(&t.app, req_get(&uri)).await;
    assert_eq!(status, StatusCode::OK);
    let frames = parse_sse(core::str::from_utf8(&body).unwrap());
    let types = agui_types(&frames);
    assert!(
        !types.iter().any(|t| t == "RUN_ERROR"),
        "journal replay must not emit RUN_ERROR: {types:?}"
    );
    let last = frames.last().expect("replay frames");
    assert_eq!(last.data["type"], "CUSTOM");
    assert_eq!(last.data["name"], "replay_complete");
    assert!(
        frames.iter().any(|frame| {
            frame.data["type"] == "TEXT_MESSAGE_CONTENT"
                && frame.data["messageId"] == msg_id.as_str()
        }),
        "warmup must restore open message so remaining deltas are delivered: {frames:?}"
    );
    assert!(
        !frames.iter().any(|frame| {
            frame.data["type"] == "TEXT_MESSAGE_START" && frame.data["messageId"] == msg_id.as_str()
        }),
        "warmup already opened the message; TEXT_MESSAGE_START must not repeat"
    );
    assert!(
        !frames.iter().any(|frame| frame.data["type"] == "CUSTOM"
            && frame.data["name"] == "warning"
            && frame.data["value"]["message"] == stale_marker),
        "events from stale runs must not be replayed: {frames:?}"
    );
}

#[tokio::test]
async fn startup_recovery_isolates_latest_run_and_drops_stale_run_events() {
    let t = new_app().await;
    let sid = setup_session(&t.app).await;
    let now = repo::now_iso();

    // 旧 run 残留行 seq 更大且含终止事件；新 run 行最后写入（rowid 更新）且未终止。
    for (seq, run_id, event) in [
        (
            10i64,
            "run_old",
            json!({ "type": "warning", "message": "old-run-event-marker" }),
        ),
        (
            11i64,
            "run_old",
            json!({ "type": "session_done", "session_id": sid }),
        ),
        (
            1i64,
            "run_new",
            json!({ "type": "session_status", "session_id": sid, "status": "running" }),
        ),
        (
            2i64,
            "run_new",
            json!({ "type": "warning", "message": "new-run-event" }),
        ),
    ] {
        sqlx::query(
            "INSERT INTO run_events (session_id, seq, run_id, event_json, created_at) VALUES (?, ?, ?, ?, ?)",
        )
        .bind(&sid)
        .bind(seq)
        .bind(run_id)
        .bind(event.to_string())
        .bind(&now)
        .execute(&t.pool)
        .await
        .expect("insert run event");
    }

    orchestrator::recover_stale_running_sessions(&t.pool).await;

    // 旧 run 残留事件被清理，仅保留最新 run 的事件。
    let run_ids: Vec<(String,)> =
        sqlx::query_as("SELECT DISTINCT run_id FROM run_events WHERE session_id = ?")
            .bind(&sid)
            .fetch_all(&t.pool)
            .await
            .expect("query run ids");
    assert_eq!(run_ids, vec![("run_new".to_string(),)]);

    let (status, _, body) = send(
        &t.app,
        req_get(&format!("/api/ag-ui/sessions/{sid}/stream")),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let frames = parse_sse(core::str::from_utf8(&body).unwrap());
    let types = agui_types(&frames);
    assert_eq!(types.first().map(String::as_str), Some("RUN_STARTED"));
    assert!(!types.iter().any(|t| t == "RUN_ERROR"), "{types:?}");
    let last = frames.last().expect("replay frames");
    assert_eq!(last.data["type"], "CUSTOM");
    assert_eq!(last.data["name"], "replay_complete");
    let custom = agui_custom_names(&frames);
    assert!(
        frames.iter().any(|frame| frame.data["type"] == "CUSTOM"
            && frame.data["name"] == "warning"
            && frame.data["value"]["message"] == "new-run-event"),
        "latest run events must be replayed: {custom:?}"
    );
    assert!(
        !frames.iter().any(|frame| frame.data["type"] == "CUSTOM"
            && frame.data["name"] == "warning"
            && frame.data["value"]["message"] == "old-run-event-marker"),
        "stale run events must not be replayed: {custom:?}"
    );
}

fn sample_message(
    id: &str,
    sid: &str,
    seq: i64,
    kind: Option<&str>,
    question: Option<Value>,
) -> Message {
    Message {
        id: id.to_string(),
        session_id: sid.to_string(),
        seq,
        role: "agent".to_string(),
        agent_id: Some("lead".to_string()),
        content: String::new(),
        status: "done".to_string(),
        kind: kind.map(str::to_string),
        task_ref: None,
        run_ref: Some("run_restart".to_string()),
        question,
        assignment: None,
        tools: None,
        segments: None,
        parent_ref: None,
        attachments: Vec::new(),
        created_at: repo::now_iso(),
    }
}

#[tokio::test]
async fn startup_recovery_reclaims_approval_question_and_replays_unfinished_journal() {
    let t = new_app().await;
    let sid = setup_session(&t.app).await;

    // 残留 running 会话 + 未完成运行事件（最后一条非终止事件，模拟进程崩溃/重启）。
    repo::set_session_status(&t.pool, &sid, "running")
        .await
        .expect("set session running");
    let now = repo::now_iso();
    let journal_events = [
        (
            1i64,
            json!({ "type": "session_status", "session_id": sid, "status": "running" }),
        ),
        (
            2i64,
            json!({ "type": "message_delta", "message_id": "msg_restart", "delta": "部分输出" }),
        ),
        (
            3i64,
            json!({ "type": "warning", "message": "重启前已保留部分内容" }),
        ),
    ];
    for (seq, event) in journal_events {
        sqlx::query(
            "INSERT INTO run_events (session_id, seq, run_id, event_json, created_at) VALUES (?, ?, 'run_restart', ?, ?)",
        )
        .bind(&sid)
        .bind(seq)
        .bind(event.to_string())
        .bind(&now)
        .execute(&t.pool)
        .await
        .expect("insert run event");
    }

    // 残留 pending 审批 + 内存 pending 注册项。
    let approval_id = "appr_restart_pending";
    sqlx::query(
        "INSERT INTO write_approvals (id, session_id, message_id, tool_id, tool_name, agent_id, path, change_type, old_content, new_content, diff, status, reason, requested_at, decided_at, decided_by) \
         VALUES (?, ?, NULL, NULL, 'write_file', 'coder', 'docs/a.md', 'create', '', 'x', '+x', 'pending', '', ?, NULL, '')",
    )
    .bind(approval_id)
    .bind(&sid)
    .bind(&now)
    .execute(&t.pool)
    .await
    .expect("insert pending approval");
    let _pending_rx = approvals::register(approval_id);
    assert!(approvals::is_pending(approval_id));

    // 等待中的提问卡片：多问题卡片与旧单问题卡片都应归一化为 skipped + answers: []。
    let multi_question = sample_message(
        "msg_restart_q_multi",
        &sid,
        1,
        Some("question"),
        Some(json!({
            "questions": [{
                "id": "q1",
                "prompt": "优先交付什么？",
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
    );
    repo::insert_message(&t.pool, &multi_question)
        .await
        .expect("insert multi question");
    let legacy_question = sample_message(
        "msg_restart_q_legacy",
        &sid,
        2,
        Some("question"),
        Some(json!({
            "prompt": "旧模板问题",
            "options": [{ "id": "opt_a", "label": "A" }],
            "allow_custom": true,
            "status": "waiting",
            "auto_continue_at": now.clone()
        })),
    );
    repo::insert_message(&t.pool, &legacy_question)
        .await
        .expect("insert legacy question");

    let recovered = orchestrator::recover_stale_running_sessions(&t.pool).await;
    assert_eq!(
        recovered, 1,
        "one stale running session should be recovered"
    );

    // 会话恢复 idle。
    let (_, _, body) = send(&t.app, req_get(&format!("/api/sessions/{sid}"))).await;
    assert_eq!(parse_json(&body)["status"], "idle");

    // 审批收束为终态并释放内存注册表。
    assert!(
        !approvals::is_pending(approval_id),
        "pending registry must be released on startup recovery"
    );
    let (approval_status, decided_by, decided_at): (String, String, Option<String>) =
        sqlx::query_as("SELECT status, decided_by, decided_at FROM write_approvals WHERE id = ?")
            .bind(approval_id)
            .fetch_one(&t.pool)
            .await
            .expect("query approval");
    assert!(
        approval_status == "cancelled" || approval_status == "rejected",
        "pending approval should be settled, got {approval_status}"
    );
    assert_eq!(decided_by, "system");
    assert!(decided_at.is_some());

    // 等待中的提问卡片归一化为 skipped + answers: []。
    let messages = repo::list_messages(&t.pool, &sid)
        .await
        .expect("list messages");
    let multi = messages
        .iter()
        .find(|m| m.id == "msg_restart_q_multi")
        .expect("multi question");
    assert_eq!(multi.question.as_ref().unwrap()["status"], "skipped");
    assert_eq!(multi.question.as_ref().unwrap()["answers"], json!([]));
    let legacy = messages
        .iter()
        .find(|m| m.id == "msg_restart_q_legacy")
        .expect("legacy question");
    assert_eq!(legacy.question.as_ref().unwrap()["status"], "skipped");
    assert_eq!(legacy.question.as_ref().unwrap()["answers"], json!([]));

    // 重启后的 attach 从 run_events 重放最近一轮未完成运行的事件。
    let (status, _, body) = send(
        &t.app,
        req_get(&format!("/api/ag-ui/sessions/{sid}/stream")),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let frames = parse_sse(core::str::from_utf8(&body).unwrap());
    let types = agui_types(&frames);
    assert_eq!(types.first().unwrap(), "RUN_STARTED");
    let custom = agui_custom_names(&frames);
    assert!(
        contains(&custom, "replay_complete"),
        "replayed journal must emit replay_complete: {custom:?}"
    );
    assert!(
        frames
            .iter()
            .any(|frame| frame.data["type"] == "CUSTOM" && frame.data["name"] == "warning"),
        "journal replay should include persisted warning event: {custom:?}"
    );
    assert!(
        !types.iter().any(|t| t == "RUN_ERROR"),
        "journal replay must not emit RUN_ERROR: {types:?}"
    );
    let last = frames.last().expect("replay frames");
    assert_eq!(last.data["type"], "CUSTOM");
    assert_eq!(last.data["name"], "replay_complete");
}

#[tokio::test]
async fn attach_returns_204_when_journal_target_has_no_valid_events() {
    let t = new_app().await;
    let sid = setup_session(&t.app).await;
    let now = repo::now_iso();
    // 目标存在（最新事件非终止，启动恢复会登记为重放目标）但全部行无法解码。
    for (seq, raw) in [(1i64, "{not-json"), (2i64, "also-invalid")] {
        sqlx::query(
            "INSERT INTO run_events (session_id, seq, run_id, event_json, created_at) VALUES (?, ?, 'run_bad', ?, ?)",
        )
        .bind(&sid)
        .bind(seq)
        .bind(raw)
        .bind(&now)
        .execute(&t.pool)
        .await
        .expect("insert invalid run event");
    }
    orchestrator::recover_stale_running_sessions(&t.pool).await;

    let (status, _, body) = send(
        &t.app,
        req_get(&format!("/api/ag-ui/sessions/{sid}/stream")),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::NO_CONTENT,
        "no replayable events should fall back to 204 instead of an empty stream: {}",
        String::from_utf8_lossy(&body)
    );
}

#[tokio::test]
async fn startup_recovery_skips_malformed_question_json_and_normalizes_valid_cards() {
    let t = new_app().await;
    let sid = setup_session(&t.app).await;
    let now = repo::now_iso();
    sqlx::query(
        "INSERT INTO messages (id, session_id, seq, role, agent_id, content, status, kind, question, created_at) \
         VALUES ('msg_bad_question', ?, 1, 'agent', 'lead', '', 'done', 'question', '{broken', ?)",
    )
    .bind(&sid)
    .bind(&now)
    .execute(&t.pool)
    .await
    .expect("insert malformed question");
    let valid = sample_message(
        "msg_valid_question",
        &sid,
        2,
        Some("question"),
        Some(json!({
            "prompt": "旧模板问题",
            "options": [{ "id": "opt_a", "label": "A" }],
            "allow_custom": true,
            "status": "waiting",
            "auto_continue_at": now.clone()
        })),
    );
    repo::insert_message(&t.pool, &valid)
        .await
        .expect("insert valid waiting question");

    orchestrator::recover_stale_running_sessions(&t.pool).await;

    let bad_raw: String =
        sqlx::query_scalar("SELECT question FROM messages WHERE id = 'msg_bad_question'")
            .fetch_one(&t.pool)
            .await
            .expect("query malformed question");
    assert_eq!(
        bad_raw, "{broken",
        "malformed question row must be left untouched"
    );
    let valid_raw: String =
        sqlx::query_scalar("SELECT question FROM messages WHERE id = 'msg_valid_question'")
            .fetch_one(&t.pool)
            .await
            .expect("query normalized question");
    let question: Value = serde_json::from_str(&valid_raw).expect("valid question json");
    assert_eq!(question["status"], "skipped");
    assert_eq!(question["answers"], json!([]));
}
