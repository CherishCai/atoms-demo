use super::*;
use crate::models::{EngineEvent, FileArtifact, Message, ProcessStep, RunRecord, Task};
use ag_ui::{Event, TextMessageRole, ToolCallStartEvent};
use futures_util::StreamExt;
use futures_util::stream as futures_stream;
use serde_json::json;

fn msg(
    id: &str,
    role: &str,
    agent: Option<&str>,
    kind: Option<&str>,
    content: &str,
    status: &str,
) -> Message {
    Message {
        id: id.to_string(),
        session_id: "ses_t".to_string(),
        seq: 1,
        role: role.to_string(),
        agent_id: agent.map(str::to_string),
        content: content.to_string(),
        status: status.to_string(),
        kind: kind.map(str::to_string),
        task_ref: None,
        run_ref: Some("run_1".to_string()),
        question: None,
        assignment: None,
        tools: None,
        segments: None,
        parent_ref: None,
        attachments: Vec::new(),
        created_at: "2026-01-01T00:00:00.000Z".to_string(),
    }
}

fn step(key: &str, status: &str) -> ProcessStep {
    ProcessStep {
        id: format!("stp_run_1_{key}"),
        session_id: "ses_t".to_string(),
        seq: 1,
        key: key.to_string(),
        title: "主控拆解".to_string(),
        detail: "拆解".to_string(),
        agent_id: "lead".to_string(),
        status: status.to_string(),
        created_at: "2026-01-01T00:00:00.000Z".to_string(),
        updated_at: "2026-01-01T00:00:00.000Z".to_string(),
    }
}

fn file(status: &str) -> FileArtifact {
    FileArtifact {
        id: "fil_1".to_string(),
        session_id: "ses_t".to_string(),
        task_id: Some("tsk_1".to_string()),
        agent_id: Some("research".to_string()),
        name: "调研报告.md".to_string(),
        path: "docs/调研报告.md".to_string(),
        language: "markdown".to_string(),
        size_bytes: 0,
        summary: "报告".to_string(),
        content: String::new(),
        status: status.to_string(),
        created_at: "2026-01-01T00:00:00.000Z".to_string(),
    }
}

fn task(status: &str) -> Task {
    Task {
        id: "tsk_1".to_string(),
        session_id: "ses_t".to_string(),
        seq: 1,
        title: "调研背景与约束".to_string(),
        description: "梳理".to_string(),
        assignee_agent_id: "research".to_string(),
        status: status.to_string(),
        result: None,
        created_at: "2026-01-01T00:00:00.000Z".to_string(),
        updated_at: "2026-01-01T00:00:00.000Z".to_string(),
    }
}

fn run(status: &str) -> RunRecord {
    RunRecord {
        id: "run_a".to_string(),
        session_id: "ses_t".to_string(),
        file_id: Some("fil_1".to_string()),
        command: "ls".to_string(),
        status: status.to_string(),
        output: String::new(),
        exit_code: None,
        container_id: None,
        runtime: "simulated".to_string(),
        created_at: "2026-01-01T00:00:00.000Z".to_string(),
        finished_at: None,
    }
}

/// 以「构造一个同类型事件」的方式取得期望事件类型，避免依赖枚举的 Debug 名称。
fn run_started() -> Event {
    Event::run_started("t".to_string(), "r".to_string())
}
fn run_finished() -> Event {
    Event::run_finished_success("t".to_string(), "r".to_string())
}
fn run_error() -> Event {
    Event::run_error("x".to_string())
}
fn custom() -> Event {
    Event::custom("x", json!({}))
}
fn text_start() -> Event {
    let mut e = ag_ui::TextMessageStartEvent::new("m".to_string(), TextMessageRole::Assistant);
    e.name = None;
    Event::from(e)
}
fn text_content() -> Event {
    Event::text_message_content("m".to_string(), "d".to_string())
}
fn text_end() -> Event {
    Event::text_message_end("m".to_string())
}
fn tool_start() -> Event {
    Event::from(ToolCallStartEvent::new("t".to_string(), "n".to_string()))
}
fn tool_args() -> Event {
    Event::tool_call_args("t".to_string(), "{}".to_string())
}
fn tool_end() -> Event {
    Event::tool_call_end("t".to_string())
}
fn tool_result() -> Event {
    Event::tool_call_result("m".to_string(), "t".to_string(), "o".to_string())
}
fn step_started() -> Event {
    Event::step_started("s".to_string())
}
fn step_finished() -> Event {
    Event::step_finished("s".to_string())
}

/// 只比较事件类型枚举的判别值，不依赖 `EventType` 的 `PartialEq` / `Debug` 实现。
fn same_type(a: &Event, b: &Event) -> bool {
    std::mem::discriminant(&a.event_type()) == std::mem::discriminant(&b.event_type())
}

fn same_types(actual: &[Event], expected: &[Event]) -> bool {
    actual.len() == expected.len()
        && actual
            .iter()
            .zip(expected.iter())
            .all(|(a, b)| same_type(a, b))
}

fn custom_name(ev: &Event) -> Option<String> {
    let value = serde_json::to_value(ev).ok()?;
    if value.get("type")?.as_str()? != "CUSTOM" {
        return None;
    }
    value.get("name")?.as_str().map(str::to_string)
}

fn opened_mapper() -> AgUiMapper {
    let mut mapper = AgUiMapper::new("ses_t", "run_1");
    mapper.map(&EngineEvent::SessionStatus {
        session_id: "ses_t".into(),
        status: "running".into(),
    });
    mapper
}

#[test]
fn session_status_running_opens_run_started_then_session_status() {
    let mut mapper = AgUiMapper::new("ses_t", "run_1");
    let out = mapper.map(&EngineEvent::SessionStatus {
        session_id: "ses_t".into(),
        status: "running".into(),
    });
    assert!(same_types(&out, &[run_started(), custom()]));
}

#[test]
fn session_status_done_only_emits_custom() {
    let mut mapper = opened_mapper();
    let out = mapper.map(&EngineEvent::SessionStatus {
        session_id: "ses_t".into(),
        status: "done".into(),
    });
    assert!(same_types(&out, &[custom()]));
}

#[test]
fn first_event_other_than_session_status_is_prefixed_with_run_started() {
    let mut mapper = AgUiMapper::new("ses_t", "run_1");
    let out = mapper.map(&EngineEvent::TaskUpdate {
        task: task("pending"),
    });
    assert!(same_types(&out, &[run_started(), custom()]));
}

#[test]
fn error_as_first_event_does_not_emit_run_started() {
    let mut mapper = AgUiMapper::new("ses_t", "run_1");
    let out = mapper.map(&EngineEvent::Error {
        message: "boom".into(),
        session_id: None,
    });
    assert!(same_types(&out, &[run_error()]));
}

#[test]
fn non_streaming_message_emits_custom_then_full_text_lifecycle() {
    let mut mapper = opened_mapper();
    let out = mapper.map(&EngineEvent::MessageStart {
        message: msg("msg_u", "user", None, None, "你好", "done"),
    });
    assert!(same_types(
        &out,
        &[custom(), text_start(), text_content(), text_end()]
    ));
}

#[test]
fn empty_non_streaming_message_skips_content_event() {
    let mut mapper = opened_mapper();
    let out = mapper.map(&EngineEvent::MessageStart {
        message: msg("msg_u", "user", None, None, "", "done"),
    });
    assert!(same_types(&out, &[custom(), text_start(), text_end()]));
}

#[test]
fn card_messages_only_emit_custom_message() {
    for kind in ["question", "assignment", "activity"] {
        let mut mapper = opened_mapper();
        let out = mapper.map(&EngineEvent::MessageStart {
            message: msg("msg_card", "agent", Some("lead"), Some(kind), "", "done"),
        });
        assert!(same_types(&out, &[custom()]), "kind={kind}");
    }
}

#[test]
fn streaming_message_opens_on_first_delta_and_closes_on_end() {
    let mut mapper = opened_mapper();
    let start = mapper.map(&EngineEvent::MessageStart {
        message: msg("msg_s", "agent", Some("coder"), None, "", "streaming"),
    });
    assert!(same_types(&start, &[custom()]));

    let d1 = mapper.map(&EngineEvent::MessageDelta {
        message_id: "msg_s".into(),
        delta: "核心".into(),
    });
    assert!(same_types(&d1, &[text_start(), text_content()]));

    let d2 = mapper.map(&EngineEvent::MessageDelta {
        message_id: "msg_s".into(),
        delta: "模块".into(),
    });
    assert!(same_types(&d2, &[text_content()]));

    let end = mapper.map(&EngineEvent::MessageEnd {
        message_id: "msg_s".into(),
        kind: Some("normal".into()),
    });
    assert!(same_types(&end, &[text_end(), custom()]));

    // 已关闭的消息不再接受增量，也不会重复关闭。
    let late = mapper.map(&EngineEvent::MessageDelta {
        message_id: "msg_s".into(),
        delta: "迟到".into(),
    });
    assert!(late.is_empty());
    let end_again = mapper.map(&EngineEvent::MessageEnd {
        message_id: "msg_s".into(),
        kind: Some("normal".into()),
    });
    assert!(end_again.is_empty());
}

#[test]
fn delta_for_unknown_message_is_ignored() {
    let mut mapper = opened_mapper();
    let out = mapper.map(&EngineEvent::MessageDelta {
        message_id: "msg_missing".into(),
        delta: "x".into(),
    });
    assert!(out.is_empty());
}

#[test]
fn empty_streaming_message_still_emits_paired_start_and_end() {
    let mut mapper = opened_mapper();
    mapper.map(&EngineEvent::MessageStart {
        message: msg("msg_e", "agent", Some("lead"), Some("activity"), "", "done"),
    });
    // activity 卡片不建立标准文本消息，但会下发 CUSTOM message_end 供前端收尾卡片。
    let end = mapper.map(&EngineEvent::MessageEnd {
        message_id: "msg_e".into(),
        kind: Some("activity".into()),
    });
    assert!(same_types(&end, &[custom()]));

    mapper.map(&EngineEvent::MessageStart {
        message: msg("msg_s2", "agent", Some("lead"), None, "", "streaming"),
    });
    let end2 = mapper.map(&EngineEvent::MessageEnd {
        message_id: "msg_s2".into(),
        kind: Some("normal".into()),
    });
    assert!(same_types(&end2, &[text_start(), text_end(), custom()]));
}

#[test]
fn thinking_delta_maps_to_custom_without_closing_open_text() {
    let mut mapper = opened_mapper();
    mapper.map(&EngineEvent::MessageStart {
        message: msg("msg_s", "agent", Some("lead"), None, "", "streaming"),
    });
    mapper.map(&EngineEvent::MessageDelta {
        message_id: "msg_s".into(),
        delta: "正文".into(),
    });
    let out = mapper.map(&EngineEvent::ThinkingDelta {
        message_id: "msg_s".into(),
        delta: "思考".into(),
    });
    assert!(same_types(&out, &[custom()]));
}

#[test]
fn tool_running_closes_open_text_before_tool_call_events() {
    let mut mapper = opened_mapper();
    mapper.map(&EngineEvent::MessageStart {
        message: msg("msg_s", "agent", Some("research"), None, "", "streaming"),
    });
    mapper.map(&EngineEvent::MessageDelta {
        message_id: "msg_s".into(),
        delta: "先检索".into(),
    });

    let running = EngineEvent::ToolUpdate {
        message_id: "msg_s".into(),
        tool: json!({
            "id": "tool_1",
            "name": "search_notes",
            "action": "检索资料",
            "target": "需求关键词",
            "input": "{\"query\":\"x\"}",
            "status": "running"
        }),
    };
    let out = mapper.map(&running);
    assert!(same_types(
        &out,
        &[custom(), text_end(), tool_start(), tool_args()]
    ));

    // 重复的 running 只下发 CUSTOM，不重复开启工具调用。
    let again = mapper.map(&running);
    assert!(same_types(&again, &[custom()]));

    let done = EngineEvent::ToolUpdate {
        message_id: "msg_s".into(),
        tool: json!({
            "id": "tool_1",
            "name": "search_notes",
            "status": "done",
            "output": "命中 3 条"
        }),
    };
    let out_done = mapper.map(&done);
    assert!(same_types(
        &out_done,
        &[custom(), tool_end(), tool_result()]
    ));

    // 已关闭的工具再次收到 done 只下发 CUSTOM。
    let done_again = mapper.map(&done);
    assert!(same_types(&done_again, &[custom()]));
}

#[test]
fn text_streaming_continues_after_tool_call_within_same_message() {
    let mut mapper = opened_mapper();
    mapper.map(&EngineEvent::MessageStart {
        message: msg("msg_s", "agent", Some("research"), None, "", "streaming"),
    });
    let before = mapper.map(&EngineEvent::MessageDelta {
        message_id: "msg_s".into(),
        delta: "先检索资料".into(),
    });
    assert!(same_types(&before, &[text_start(), text_content()]));

    let running = mapper.map(&EngineEvent::ToolUpdate {
        message_id: "msg_s".into(),
        tool: json!({
            "id": "tool_1",
            "name": "search_notes",
            "status": "running",
            "input": "{}"
        }),
    });
    assert!(same_types(
        &running,
        &[custom(), text_end(), tool_start(), tool_args()]
    ));

    let done = mapper.map(&EngineEvent::ToolUpdate {
        message_id: "msg_s".into(),
        tool: json!({
            "id": "tool_1",
            "name": "search_notes",
            "status": "done",
            "output": "命中 3 条"
        }),
    });
    assert!(same_types(&done, &[custom(), tool_end(), tool_result()]));

    // 工具关闭了文本分段但消息未结束：后续正文重开分段并继续下发。
    let after = mapper.map(&EngineEvent::MessageDelta {
        message_id: "msg_s".into(),
        delta: "检索完成，共 3 条".into(),
    });
    assert!(same_types(&after, &[text_start(), text_content()]));

    let end = mapper.map(&EngineEvent::MessageEnd {
        message_id: "msg_s".into(),
        kind: Some("normal".into()),
    });
    assert!(same_types(&end, &[text_end(), custom()]));

    // 工具调用前后的正文都在事件流中，且 START / END 始终成对。
    let mut events = Vec::new();
    events.extend(before);
    events.extend(running);
    events.extend(done);
    events.extend(after);
    events.extend(end);
    let texts: Vec<String> = events
        .iter()
        .filter_map(|e| serde_json::to_value(e).ok())
        .filter(|v| v.get("type").and_then(|t| t.as_str()) == Some("TEXT_MESSAGE_CONTENT"))
        .filter_map(|v| v.get("delta").and_then(|d| d.as_str()).map(str::to_string))
        .collect();
    assert_eq!(texts, vec!["先检索资料", "检索完成，共 3 条"]);
    let starts = events
        .iter()
        .filter(|e| same_type(e, &text_start()))
        .count();
    let ends = events.iter().filter(|e| same_type(e, &text_end())).count();
    assert_eq!(starts, 2);
    assert_eq!(ends, 2);
}

#[test]
fn non_streaming_message_delta_is_still_dropped() {
    let mut mapper = opened_mapper();
    mapper.map(&EngineEvent::MessageStart {
        message: msg("msg_u", "user", None, None, "你好", "done"),
    });
    let late = mapper.map(&EngineEvent::MessageDelta {
        message_id: "msg_u".into(),
        delta: "迟到".into(),
    });
    assert!(late.is_empty());
}

#[test]
fn parallel_messages_stay_open_when_another_message_starts_tool() {
    let mut mapper = opened_mapper();
    mapper.map(&EngineEvent::MessageStart {
        message: msg("msg_a", "agent", Some("research"), None, "", "streaming"),
    });
    mapper.map(&EngineEvent::MessageStart {
        message: msg("msg_b", "agent", Some("coder"), None, "", "streaming"),
    });
    let a = mapper.map(&EngineEvent::MessageDelta {
        message_id: "msg_a".into(),
        delta: "调研输出".into(),
    });
    let b = mapper.map(&EngineEvent::MessageDelta {
        message_id: "msg_b".into(),
        delta: "编码输出".into(),
    });
    assert!(same_types(&a, &[text_start(), text_content()]));
    assert!(same_types(&b, &[text_start(), text_content()]));

    // 编码消息启动工具只关闭自己的文本分段，调研消息保持打开。
    let tool = mapper.map(&EngineEvent::ToolUpdate {
        message_id: "msg_b".into(),
        tool: json!({ "id": "tool_b", "name": "write_file", "status": "running", "input": "{}" }),
    });
    assert!(same_types(
        &tool,
        &[custom(), text_end(), tool_start(), tool_args()]
    ));
    let a_more = mapper.map(&EngineEvent::MessageDelta {
        message_id: "msg_a".into(),
        delta: "继续调研".into(),
    });
    assert!(same_types(&a_more, &[text_content()]));
    let a_end = mapper.map(&EngineEvent::MessageEnd {
        message_id: "msg_a".into(),
        kind: Some("normal".into()),
    });
    assert!(same_types(&a_end, &[text_end(), custom()]));
}

#[test]
fn tool_running_without_open_text_skips_text_end() {
    let mut mapper = opened_mapper();
    let out = mapper.map(&EngineEvent::ToolUpdate {
        message_id: "msg_s".into(),
        tool: json!({ "id": "tool_2", "name": "read_file", "status": "running", "input": "{}" }),
    });
    assert!(same_types(&out, &[custom(), tool_start(), tool_args()]));
}

#[test]
fn tool_update_without_id_is_ignored() {
    let mut mapper = opened_mapper();
    let out = mapper.map(&EngineEvent::ToolUpdate {
        message_id: "msg_s".into(),
        tool: json!({ "name": "x", "status": "running" }),
    });
    assert!(out.is_empty());
}

#[test]
fn tool_running_uses_empty_object_input_when_missing() {
    let mut mapper = opened_mapper();
    let out = mapper.map(&EngineEvent::ToolUpdate {
        message_id: "msg_s".into(),
        tool: json!({ "id": "tool_3", "name": "run_lint", "status": "running" }),
    });
    assert!(same_types(&out, &[custom(), tool_start(), tool_args()]));
}

#[test]
fn step_update_emits_step_started_and_finished() {
    let mut mapper = opened_mapper();

    let pending = mapper.map(&EngineEvent::StepUpdate {
        step: step("decompose", "pending"),
    });
    assert!(same_types(&pending, &[custom()]));

    let in_progress = mapper.map(&EngineEvent::StepUpdate {
        step: step("decompose", "in_progress"),
    });
    assert!(same_types(&in_progress, &[step_started(), custom()]));

    let again = mapper.map(&EngineEvent::StepUpdate {
        step: step("decompose", "in_progress"),
    });
    assert!(same_types(&again, &[custom()]));

    let done = mapper.map(&EngineEvent::StepUpdate {
        step: step("decompose", "done"),
    });
    assert!(same_types(&done, &[step_finished(), custom()]));

    let done_again = mapper.map(&EngineEvent::StepUpdate {
        step: step("decompose", "done"),
    });
    assert!(same_types(&done_again, &[custom()]));
}

#[test]
fn step_in_progress_before_run_started_still_opens_step_after_fallback_run_started() {
    let mut mapper = AgUiMapper::new("ses_t", "run_1");
    let out = mapper.map(&EngineEvent::StepUpdate {
        step: step("decompose", "in_progress"),
    });
    // 兜底 RUN_STARTED 先入队，随后 CUSTOM；started 在入队后已为 true，故仍开启步骤。
    assert!(same_types(&out, &[run_started(), step_started(), custom()]));
}

#[test]
fn question_assignment_task_file_editor_updates_map_to_custom_events() {
    let mut mapper = opened_mapper();

    let q = mapper.map(&EngineEvent::QuestionUpdate {
        message_id: "msg_q".into(),
        question: json!({ "prompt": "确认", "status": "answered" }),
    });
    assert!(same_types(&q, &[custom()]));

    let st = mapper.map(&EngineEvent::SessionTitle {
        session_id: "ses_t".into(),
        title: "多智能体协作工作台".into(),
        source: "llm".into(),
    });
    assert!(same_types(&st, &[custom()]));

    let a = mapper.map(&EngineEvent::AssignmentUpdate {
        message_id: "msg_a".into(),
        assignment: json!({ "to": "research", "status": "accepted" }),
    });
    assert!(same_types(&a, &[custom()]));

    let t = mapper.map(&EngineEvent::TaskUpdate {
        task: task("in_progress"),
    });
    assert!(same_types(&t, &[custom()]));

    let fc = mapper.map(&EngineEvent::FileCreated {
        file: file("streaming"),
    });
    assert!(same_types(&fc, &[custom()]));

    let fd = mapper.map(&EngineEvent::FileDelta {
        file_id: "fil_1".into(),
        delta: "# 调研".into(),
    });
    assert!(same_types(&fd, &[custom()]));

    let fu = mapper.map(&EngineEvent::FileUpdate { file: file("done") });
    assert!(same_types(&fu, &[custom()]));

    let eo = mapper.map(&EngineEvent::EditorOpen {
        session_id: "ses_t".into(),
        file_id: "fil_1".into(),
    });
    assert!(same_types(&eo, &[custom()]));

    let rs = mapper.map(&EngineEvent::RunStarted {
        run: run("running"),
    });
    assert!(same_types(&rs, &[custom()]));

    let ro = mapper.map(&EngineEvent::RunOutput {
        run_id: "run_a".into(),
        stream: "stdout".into(),
        delta: "ok\n".into(),
    });
    assert!(same_types(&ro, &[custom()]));

    let rf = mapper.map(&EngineEvent::RunFinished {
        run: run("success"),
    });
    assert!(same_types(&rf, &[custom()]));

    let to = mapper.map(&EngineEvent::TerminalOutput {
        session_id: "ses_t".into(),
        stream: "stdout".into(),
        delta: "ok\n".into(),
    });
    assert!(same_types(&to, &[custom()]));

    let td = mapper.map(&EngineEvent::TerminalDone {
        session_id: "ses_t".into(),
        command: "ls".into(),
        exit_code: 0,
    });
    assert!(same_types(&td, &[custom()]));
}

#[test]
fn session_done_closes_open_messages_and_steps_then_finishes_run() {
    let mut mapper = opened_mapper();
    mapper.map(&EngineEvent::MessageStart {
        message: msg("msg_s", "agent", Some("lead"), None, "", "streaming"),
    });
    mapper.map(&EngineEvent::MessageDelta {
        message_id: "msg_s".into(),
        delta: "进行中".into(),
    });
    mapper.map(&EngineEvent::StepUpdate {
        step: step("decompose", "in_progress"),
    });

    let out = mapper.map(&EngineEvent::SessionDone {
        session_id: "ses_t".into(),
    });
    assert!(same_types(
        &out,
        &[text_end(), step_finished(), custom(), run_finished()]
    ));
}

#[test]
fn session_done_closes_open_tool_calls() {
    let mut mapper = opened_mapper();
    mapper.map(&EngineEvent::ToolUpdate {
        message_id: "msg_s".into(),
        tool: json!({ "id": "tool_1", "name": "read_file", "status": "running", "input": "{}" }),
    });
    let out = mapper.map(&EngineEvent::SessionDone {
        session_id: "ses_t".into(),
    });
    assert!(same_types(&out, &[tool_end(), custom(), run_finished()]));
}

#[test]
fn session_done_as_first_event_opens_and_finishes_run() {
    let mut mapper = AgUiMapper::new("ses_t", "run_1");
    let out = mapper.map(&EngineEvent::SessionDone {
        session_id: "ses_t".into(),
    });
    assert!(same_types(&out, &[run_started(), custom(), run_finished()]));
}

#[test]
fn error_closes_open_items_and_ends_with_run_error() {
    let mut mapper = opened_mapper();
    mapper.map(&EngineEvent::MessageStart {
        message: msg("msg_s", "agent", Some("lead"), None, "", "streaming"),
    });
    mapper.map(&EngineEvent::MessageDelta {
        message_id: "msg_s".into(),
        delta: "进行中".into(),
    });
    mapper.map(&EngineEvent::StepUpdate {
        step: step("decompose", "in_progress"),
    });
    let out = mapper.map(&EngineEvent::Error {
        message: "boom".into(),
        session_id: None,
    });
    assert!(same_types(
        &out,
        &[text_end(), step_finished(), run_error()]
    ));
}

#[tokio::test]
async fn map_stream_appends_run_error_when_source_ends_without_terminal() {
    let events = vec![
        EngineEvent::SessionStatus {
            session_id: "ses_t".into(),
            status: "running".into(),
        },
        EngineEvent::TaskUpdate {
            task: task("pending"),
        },
    ];
    let out: Vec<Event> = map_stream(futures_stream::iter(events), "ses_t".into(), "run_1".into())
        .collect()
        .await;
    assert!(same_types(
        &out,
        &[run_started(), custom(), custom(), run_error()]
    ));
}

#[tokio::test]
async fn map_stream_emits_run_started_and_run_error_for_empty_source() {
    let empty: Vec<EngineEvent> = Vec::new();
    let out: Vec<Event> = map_stream(futures_stream::iter(empty), "ses_t".into(), "run_1".into())
        .collect()
        .await;
    assert!(same_types(&out, &[run_started(), run_error()]));
}

#[tokio::test]
async fn map_stream_does_not_append_extra_terminal_after_session_done() {
    let events = vec![
        EngineEvent::SessionStatus {
            session_id: "ses_t".into(),
            status: "running".into(),
        },
        EngineEvent::SessionDone {
            session_id: "ses_t".into(),
        },
    ];
    let out: Vec<Event> = map_stream(futures_stream::iter(events), "ses_t".into(), "run_1".into())
        .collect()
        .await;
    assert!(same_types(
        &out,
        &[run_started(), custom(), custom(), run_finished()]
    ));
}

#[test]
fn warning_maps_to_custom_warning_without_terminating_the_run() {
    let mut mapper = opened_mapper();
    let warn = mapper.map(&EngineEvent::Warning {
        message: "模型调用失败，已回退到演示文案".into(),
    });
    assert!(same_types(&warn, &[custom()]));
    // 非终止：后续事件仍会正常映射，运行可继续直到 SessionDone。
    let next = mapper.map(&EngineEvent::TaskUpdate {
        task: task("pending"),
    });
    assert!(same_types(&next, &[custom()]));
    let done = mapper.map(&EngineEvent::SessionDone {
        session_id: "ses_t".into(),
    });
    assert!(same_types(&done, &[custom(), run_finished()]));
}

#[test]
fn events_after_run_error_are_dropped() {
    let mut mapper = opened_mapper();
    let err = mapper.map(&EngineEvent::Error {
        message: "boom".into(),
        session_id: None,
    });
    assert!(same_types(&err, &[run_error()]));
    // 终止后任何后续事件都不再下发（避免 RUN_ERROR 之后出现额外事件）。
    let late = mapper.map(&EngineEvent::MessageDelta {
        message_id: "msg_s".into(),
        delta: "迟到".into(),
    });
    assert!(late.is_empty());
    let late_done = mapper.map(&EngineEvent::SessionDone {
        session_id: "ses_t".into(),
    });
    assert!(late_done.is_empty());
}

#[test]
fn events_after_run_finished_are_dropped() {
    let mut mapper = opened_mapper();
    let done = mapper.map(&EngineEvent::SessionDone {
        session_id: "ses_t".into(),
    });
    assert!(same_types(&done, &[custom(), run_finished()]));
    let late = mapper.map(&EngineEvent::Error {
        message: "迟到错误".into(),
        session_id: None,
    });
    assert!(late.is_empty());
}

#[tokio::test]
async fn map_stream_with_warmup_resumes_mid_message_without_duplicate_start() {
    let warmup = vec![
        EngineEvent::SessionStatus {
            session_id: "ses_t".into(),
            status: "running".into(),
        },
        EngineEvent::MessageStart {
            message: msg("msg_s", "agent", Some("coder"), None, "", "streaming"),
        },
        EngineEvent::MessageDelta {
            message_id: "msg_s".into(),
            delta: "前半".into(),
        },
    ];
    let live = vec![
        EngineEvent::MessageDelta {
            message_id: "msg_s".into(),
            delta: "后半".into(),
        },
        EngineEvent::MessageEnd {
            message_id: "msg_s".into(),
            kind: Some("normal".into()),
        },
        EngineEvent::SessionDone {
            session_id: "ses_t".into(),
        },
    ];
    let out: Vec<Event> = map_stream_with_warmup(
        futures_stream::iter(live),
        warmup,
        "ses_t".into(),
        "run_1".into(),
    )
    .collect()
    .await;
    assert!(same_types(
        &out,
        &[
            text_content(),
            text_end(),
            custom(),
            custom(),
            run_finished()
        ]
    ));
    assert_eq!(custom_name(&out[2]).as_deref(), Some(CUSTOM_MESSAGE_END));
    assert!(
        out.iter()
            .all(|ev| ev.event_type() != ag_ui::EventType::TextMessageStart),
        "warmup 已开启消息，不应重复 TEXT_MESSAGE_START: {out:?}"
    );
}

#[tokio::test]
async fn map_stream_with_warmup_preserves_open_tool_and_step_state() {
    let warmup = vec![
        EngineEvent::SessionStatus {
            session_id: "ses_t".into(),
            status: "running".into(),
        },
        EngineEvent::StepUpdate {
            step: step("decompose", "in_progress"),
        },
        EngineEvent::ToolUpdate {
            message_id: "msg_s".into(),
            tool: json!({ "id": "tool_1", "name": "read_file", "status": "running", "input": "{}" }),
        },
    ];
    let live = vec![
        EngineEvent::StepUpdate {
            step: step("decompose", "done"),
        },
        EngineEvent::ToolUpdate {
            message_id: "msg_s".into(),
            tool: json!({ "id": "tool_1", "name": "read_file", "status": "done", "output": "ok" }),
        },
        EngineEvent::SessionDone {
            session_id: "ses_t".into(),
        },
    ];
    let out: Vec<Event> = map_stream_with_warmup(
        futures_stream::iter(live),
        warmup,
        "ses_t".into(),
        "run_1".into(),
    )
    .collect()
    .await;
    assert!(same_types(
        &out,
        &[
            step_finished(),
            custom(),
            custom(),
            tool_end(),
            tool_result(),
            custom(),
            run_finished(),
        ]
    ));
    assert!(
        out.iter().all(|ev| !matches!(
            ev.event_type(),
            ag_ui::EventType::StepStarted
                | ag_ui::EventType::ToolCallStart
                | ag_ui::EventType::ToolCallArgs
        )),
        "warmup 已打开步骤与工具调用，不应重复开启: {out:?}"
    );
}

#[tokio::test]
async fn map_stream_with_warmup_records_saw_started_without_backfilling_run_started() {
    let warmup = vec![EngineEvent::SessionStatus {
        session_id: "ses_t".into(),
        status: "running".into(),
    }];
    let live = vec![EngineEvent::Warning {
        message: "warn".into(),
    }];
    let out: Vec<Event> = map_stream_with_warmup(
        futures_stream::iter(live),
        warmup,
        "ses_t".into(),
        "run_1".into(),
    )
    .collect()
    .await;
    // 预热已记录 saw_started：实时流无终止事件时只补 RUN_ERROR，不再误补 RUN_STARTED。
    assert!(same_types(&out, &[custom(), run_error()]));
}

#[tokio::test]
async fn map_stream_with_warmup_does_not_append_run_error_after_replay_complete() {
    let warmup = vec![EngineEvent::SessionStatus {
        session_id: "ses_t".into(),
        status: "running".into(),
    }];
    let live = vec![
        EngineEvent::Warning {
            message: "warn".into(),
        },
        EngineEvent::ReplayComplete,
    ];
    let out: Vec<Event> = map_stream_with_warmup(
        futures_stream::iter(live),
        warmup,
        "ses_t".into(),
        "run_1".into(),
    )
    .collect()
    .await;
    // 重放流以 ReplayComplete 正常收尾：不得补发 RUN_ERROR，也不得在其后追加 RUN_STARTED。
    assert!(
        out.iter()
            .all(|ev| ev.event_type() != ag_ui::EventType::RunError),
        "replay stream must not emit RUN_ERROR: {out:?}"
    );
    assert_eq!(out.len(), 2, "{out:?}");
    assert_eq!(
        custom_name(&out[1]).as_deref(),
        Some(CUSTOM_REPLAY_COMPLETE),
        "last event must be replay_complete: {out:?}"
    );
}

#[tokio::test]
async fn map_stream_with_warmup_without_history_matches_full_replay() {
    let events = || {
        vec![
            EngineEvent::SessionStatus {
                session_id: "ses_t".into(),
                status: "running".into(),
            },
            EngineEvent::MessageStart {
                message: msg("msg_s", "agent", Some("lead"), None, "", "streaming"),
            },
            EngineEvent::MessageDelta {
                message_id: "msg_s".into(),
                delta: "正文".into(),
            },
            EngineEvent::MessageEnd {
                message_id: "msg_s".into(),
                kind: Some("normal".into()),
            },
            EngineEvent::SessionDone {
                session_id: "ses_t".into(),
            },
        ]
    };
    let expected: Vec<Event> = map_stream(
        futures_stream::iter(events()),
        "ses_t".into(),
        "run_1".into(),
    )
    .collect()
    .await;
    let actual: Vec<Event> = map_stream_with_warmup(
        futures_stream::iter(events()),
        Vec::new(),
        "ses_t".into(),
        "run_1".into(),
    )
    .collect()
    .await;
    assert!(same_types(&actual, &expected));
    assert!(same_types(
        &actual,
        &[
            run_started(),
            custom(),
            custom(),
            text_start(),
            text_content(),
            text_end(),
            custom(),
            custom(),
            run_finished(),
        ]
    ));
}
