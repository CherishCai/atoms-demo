//! AG-UI 协议适配层：把现有编排器产生的 `EngineEvent` 映射为标准 AG-UI 1.0 事件。
//!
//! 映射规则（详见 docs/API.md 的「AG-UI 事件映射表」）：
//! - 会话开始/结束 → `RUN_STARTED` / `RUN_FINISHED` / `RUN_ERROR`；
//! - 文本消息 → `TEXT_MESSAGE_START` / `TEXT_MESSAGE_CONTENT` / `TEXT_MESSAGE_END`；
//! - 工具调用 → `TOOL_CALL_START` / `TOOL_CALL_ARGS` / `TOOL_CALL_END` / `TOOL_CALL_RESULT`；
//! - 过程步骤 → `STEP_STARTED` / `STEP_FINISHED`；
//! - 全部消息对象（含卡片）、提问/指派卡片更新、任务、文件、步骤详情 → `CUSTOM`（`name` 见 `CUSTOM_*` 常量）。
//!
//! 事件类型与 SSE 编码直接使用 `ag-ui` crate（`ag_ui::Event`、`ag_ui::axum::SseResponse`）。
//!
//! 顺序要点：AG-UI 要求同一 id 的文本消息只能开启一次，且 `TOOL_CALL_START` 之前必须先关闭文本消息。
//! 编排器中「流式消息」的正文总是在工具调用之后才输出，因此此类消息在收到首段正文时才开启
//! `TEXT_MESSAGE_START`；工具调用全部结束后再开启并流式输出正文。

use std::collections::{HashMap, HashSet};

use ag_ui::{Event, JsonObject, TextMessageRole, ToolCallStartEvent};
use async_stream::stream;
use futures_util::{Stream, StreamExt};
use serde_json::{Value, json};

use crate::models::{EngineEvent, Message, ProcessStep};

/// 完整消息对象（含提问 / 指派 / 活动卡片与普通文本消息）。
pub const CUSTOM_MESSAGE: &str = "message";
/// 消息真正结束（与协议层为工具调用关闭文本分段的 `TEXT_MESSAGE_END` 区分）。
pub const CUSTOM_MESSAGE_END: &str = "message_end";
/// 提问卡片状态更新（已回答 / 跳过 / 自动继续）。
pub const CUSTOM_QUESTION_UPDATE: &str = "question_update";
/// 指派卡片状态更新（pending → accepted → done）。
pub const CUSTOM_ASSIGNMENT_UPDATE: &str = "assignment_update";
/// 工具调用完整对象（含 action / target / note / input / output / status）。
pub const CUSTOM_TOOL_UPDATE: &str = "tool_update";
/// 模型思考过程增量（与正文、工具卡片按发生顺序交错下发）。
pub const CUSTOM_THINKING_DELTA: &str = "thinking_delta";
/// 重连流中的历史事件重放结束标记。
pub const CUSTOM_REPLAY_COMPLETE: &str = "replay_complete";
/// 重连流绝对事件游标（index 为该事件之后的绝对序号）。
pub const CUSTOM_STREAM_CURSOR: &str = "stream_cursor";
/// 任务新增或状态更新。
pub const CUSTOM_TASK_UPDATE: &str = "task_update";
/// 产出文件。`file` 携带完整 FileArtifact（`status=streaming` 时内容为空，后续由 `file_delta` 追加）。
pub const CUSTOM_FILE_CREATED: &str = "file_created";
/// 文件内容流式增量（代码面板实时刷新）。
pub const CUSTOM_FILE_DELTA: &str = "file_delta";
/// 文件状态或完整内容更新（流式写入结束）。
pub const CUSTOM_FILE_UPDATE: &str = "file_update";
/// 打开代码面板并聚焦到指定文件。
pub const CUSTOM_EDITOR_OPEN: &str = "editor_open";
/// 过程步骤完整对象（含 title / detail / agent_id / key）。
pub const CUSTOM_STEP_UPDATE: &str = "step_update";
/// 会话状态（running / done）。
pub const CUSTOM_SESSION_STATUS: &str = "session_status";
/// 会话标题（首条用户消息生成，`source` 为 message / llm / fallback）。
pub const CUSTOM_SESSION_TITLE: &str = "session_title";
/// 沙箱运行开始 / 输出 / 结束。
pub const CUSTOM_RUN_STARTED: &str = "run_started";
pub const CUSTOM_RUN_OUTPUT: &str = "run_output";
pub const CUSTOM_RUN_FINISHED: &str = "run_finished";
/// 交互式终端输出 / 命令结束。
pub const CUSTOM_TERMINAL_OUTPUT: &str = "terminal_output";
pub const CUSTOM_TERMINAL_DONE: &str = "terminal_done";
/// 会话结束。
pub const CUSTOM_SESSION_DONE: &str = "session_done";
/// 非终止告警（例如某阶段真实模型失败后回退演示文案）。
pub const CUSTOM_WARNING: &str = "warning";

/// 一条文本消息的 AG-UI 状态。
struct MessageState {
    role: TextMessageRole,
    name: Option<String>,
    metadata: JsonObject,
    /// 是否已发出 `TEXT_MESSAGE_START`。
    opened: bool,
    /// 是否已发出 `TEXT_MESSAGE_END`（同一 id 不能再次开启）。
    closed: bool,
    /// 是否已处理真正的 `MessageEnd`（避免重复下发 CUSTOM `message_end`）。
    ended: bool,
}

/// 单次 run 的 AG-UI 映射器：维护打开的文本消息 / 工具调用 / 步骤，保证事件顺序合法。
pub struct AgUiMapper {
    thread_id: String,
    run_id: String,
    started: bool,
    open_messages: HashSet<String>,
    messages: HashMap<String, MessageState>,
    open_tool_calls: HashSet<String>,
    open_steps: HashSet<String>,
    /// 是否已发出终止事件（`RUN_FINISHED` / `RUN_ERROR`）；终止后不再映射任何事件。
    terminated: bool,
}

impl AgUiMapper {
    pub fn new(thread_id: impl Into<String>, run_id: impl Into<String>) -> Self {
        Self {
            thread_id: thread_id.into(),
            run_id: run_id.into(),
            started: false,
            open_messages: HashSet::new(),
            messages: HashMap::new(),
            open_tool_calls: HashSet::new(),
            open_steps: HashSet::new(),
            terminated: false,
        }
    }

    fn ensure_open(&mut self, out: &mut Vec<Event>, message_id: &str) {
        let Some(state) = self.messages.get_mut(message_id) else {
            return;
        };
        if state.opened || state.closed {
            return;
        }
        state.opened = true;
        let mut start = ag_ui::TextMessageStartEvent::new(message_id.to_string(), state.role);
        start.name = state.name.clone();
        let event: Event = start.into();
        let event = event.with_metadata(state.metadata.clone());
        out.push(event);
        self.open_messages.insert(message_id.to_string());
    }

    fn close_message(&mut self, out: &mut Vec<Event>, message_id: &str) {
        if self.open_messages.remove(message_id) {
            out.push(Event::text_message_end(message_id));
        }
        if let Some(state) = self.messages.get_mut(message_id)
            && state.opened
        {
            state.closed = true;
        }
    }

    fn close_all_messages(&mut self, out: &mut Vec<Event>) {
        let ids: Vec<String> = self.open_messages.drain().collect();
        for id in ids {
            out.push(Event::text_message_end(id.clone()));
            if let Some(state) = self.messages.get_mut(&id) {
                state.closed = true;
            }
        }
    }

    fn close_all_tools(&mut self, out: &mut Vec<Event>) {
        let ids: Vec<String> = self.open_tool_calls.drain().collect();
        for id in ids {
            out.push(Event::tool_call_end(id));
        }
    }

    fn close_all_steps(&mut self, out: &mut Vec<Event>) {
        let names: Vec<String> = self.open_steps.drain().collect();
        for name in names {
            out.push(Event::step_finished(name));
        }
    }

    /// 把一条 `EngineEvent` 映射为 0..N 个 AG-UI 事件，按 run 内顺序调用。
    pub fn map(&mut self, event: &EngineEvent) -> Vec<Event> {
        // AG-UI 终止语义：RUN_FINISHED / RUN_ERROR 之后不得再发送任何事件。
        if self.terminated {
            return Vec::new();
        }
        let mut out = Vec::new();
        // 兜底：首条事件不是 session_status(running) 时也要以 RUN_STARTED 开场（RUN_ERROR 除外）。
        if !self.started
            && !matches!(
                event,
                EngineEvent::SessionStatus { .. } | EngineEvent::Error { .. }
            )
        {
            self.started = true;
            out.push(Event::run_started(
                self.thread_id.clone(),
                self.run_id.clone(),
            ));
        }
        match event {
            EngineEvent::SessionStatus { session_id, status } => {
                if status == "running" && !self.started {
                    self.started = true;
                    out.push(Event::run_started(
                        self.thread_id.clone(),
                        self.run_id.clone(),
                    ));
                }
                out.push(Event::custom(
                    CUSTOM_SESSION_STATUS,
                    json!({ "sessionId": session_id, "status": status }),
                ));
            }
            EngineEvent::SessionTitle {
                session_id,
                title,
                source,
            } => out.push(Event::custom(
                CUSTOM_SESSION_TITLE,
                json!({ "sessionId": session_id, "title": title, "source": source }),
            )),
            EngineEvent::MessageStart { message } => self.on_message_start(&mut out, message),
            EngineEvent::MessageDelta { message_id, delta } => {
                let closed = match self.messages.get(message_id) {
                    Some(state) => state.closed,
                    None => return out,
                };
                if closed {
                    return out;
                }
                self.ensure_open(&mut out, message_id);
                if self.open_messages.contains(message_id) {
                    out.push(Event::text_message_content(
                        message_id.clone(),
                        delta.clone(),
                    ));
                }
            }
            EngineEvent::ThinkingDelta { message_id, delta } => out.push(Event::custom(
                CUSTOM_THINKING_DELTA,
                json!({ "messageId": message_id, "delta": delta }),
            )),
            EngineEvent::ReplayComplete => {
                out.push(Event::custom(CUSTOM_REPLAY_COMPLETE, json!({})))
            }
            EngineEvent::StreamCursor { index, run_id } => out.push(Event::custom(
                CUSTOM_STREAM_CURSOR,
                json!({ "index": index, "runId": run_id }),
            )),
            EngineEvent::MessageEnd { message_id, kind } => {
                let Some(state) = self.messages.get(message_id) else {
                    return out;
                };
                if state.ended {
                    return out;
                }
                // 空内容的流式消息也要成对出现 START / END。
                let need_open = !state.opened && !state.closed;
                if let Some(state) = self.messages.get_mut(message_id) {
                    state.ended = true;
                }
                if need_open {
                    self.ensure_open(&mut out, message_id);
                }
                self.close_message(&mut out, message_id);
                out.push(Event::custom(
                    CUSTOM_MESSAGE_END,
                    json!({ "messageId": message_id, "kind": kind }),
                ));
            }
            EngineEvent::QuestionUpdate {
                message_id,
                question,
            } => out.push(Event::custom(
                CUSTOM_QUESTION_UPDATE,
                json!({ "messageId": message_id, "question": question }),
            )),
            EngineEvent::AssignmentUpdate {
                message_id,
                assignment,
            } => out.push(Event::custom(
                CUSTOM_ASSIGNMENT_UPDATE,
                json!({ "messageId": message_id, "assignment": assignment }),
            )),
            EngineEvent::ToolUpdate { message_id, tool } => {
                self.on_tool_update(&mut out, message_id, tool)
            }
            EngineEvent::StepUpdate { step } => self.on_step_update(&mut out, step),
            EngineEvent::TaskUpdate { task } => {
                out.push(Event::custom(CUSTOM_TASK_UPDATE, json!({ "task": task })))
            }
            EngineEvent::FileCreated { file } => {
                out.push(Event::custom(CUSTOM_FILE_CREATED, json!({ "file": file })))
            }
            EngineEvent::FileDelta { file_id, delta } => out.push(Event::custom(
                CUSTOM_FILE_DELTA,
                json!({ "fileId": file_id, "delta": delta }),
            )),
            EngineEvent::FileUpdate { file } => {
                out.push(Event::custom(CUSTOM_FILE_UPDATE, json!({ "file": file })))
            }
            EngineEvent::EditorOpen {
                session_id,
                file_id,
            } => out.push(Event::custom(
                CUSTOM_EDITOR_OPEN,
                json!({ "sessionId": session_id, "fileId": file_id }),
            )),
            EngineEvent::RunStarted { run } => {
                out.push(Event::custom(CUSTOM_RUN_STARTED, json!({ "run": run })))
            }
            EngineEvent::RunOutput {
                run_id,
                stream,
                delta,
            } => out.push(Event::custom(
                CUSTOM_RUN_OUTPUT,
                json!({ "runId": run_id, "stream": stream, "delta": delta }),
            )),
            EngineEvent::RunFinished { run } => {
                out.push(Event::custom(CUSTOM_RUN_FINISHED, json!({ "run": run })))
            }
            EngineEvent::TerminalOutput {
                session_id,
                stream,
                delta,
            } => out.push(Event::custom(
                CUSTOM_TERMINAL_OUTPUT,
                json!({ "sessionId": session_id, "stream": stream, "delta": delta }),
            )),
            EngineEvent::TerminalDone {
                session_id,
                command,
                exit_code,
            } => out.push(Event::custom(
                CUSTOM_TERMINAL_DONE,
                json!({ "sessionId": session_id, "command": command, "exitCode": exit_code }),
            )),
            EngineEvent::SessionDone { session_id } => {
                self.close_all_messages(&mut out);
                self.close_all_tools(&mut out);
                self.close_all_steps(&mut out);
                out.push(Event::custom(
                    CUSTOM_SESSION_DONE,
                    json!({ "sessionId": session_id }),
                ));
                if self.started {
                    out.push(Event::run_finished_success(
                        self.thread_id.clone(),
                        self.run_id.clone(),
                    ));
                }
                self.terminated = true;
            }
            EngineEvent::Warning { message } => {
                out.push(Event::custom(CUSTOM_WARNING, json!({ "message": message })))
            }
            EngineEvent::Error { message, .. } => {
                self.close_all_messages(&mut out);
                self.close_all_tools(&mut out);
                self.close_all_steps(&mut out);
                out.push(Event::run_error(message.clone()));
                self.terminated = true;
            }
        }
        out
    }

    fn on_message_start(&mut self, out: &mut Vec<Event>, message: &Message) {
        // 所有消息都通过 CUSTOM 下发完整对象（前端据此建立消息与卡片；通用客户端可忽略）。
        out.push(Event::custom(CUSTOM_MESSAGE, json!({ "message": message })));
        let is_card = matches!(
            message.kind.as_deref(),
            Some("question" | "assignment" | "activity")
        );
        if is_card {
            return;
        }
        let role = if message.role == "user" {
            TextMessageRole::User
        } else {
            TextMessageRole::Assistant
        };
        let name = match message.agent_id.as_deref() {
            Some(agent) if agent != "lead" => Some(agent.to_string()),
            _ => None,
        };
        self.messages.insert(
            message.id.clone(),
            MessageState {
                role,
                name,
                metadata: meta_of(message),
                opened: false,
                closed: false,
                ended: false,
            },
        );
        if message.status != "streaming" {
            // 非流式消息（用户输入等）：立即输出 START → CONTENT → END。
            self.ensure_open(out, &message.id);
            if !message.content.is_empty() {
                out.push(Event::text_message_content(
                    message.id.clone(),
                    message.content.clone(),
                ));
            }
            self.close_message(out, &message.id);
        }
    }

    fn on_tool_update(&mut self, out: &mut Vec<Event>, message_id: &str, tool: &Value) {
        let tool_id = tool
            .get("id")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string();
        let name = tool
            .get("name")
            .and_then(Value::as_str)
            .unwrap_or("tool")
            .to_string();
        let status = tool
            .get("status")
            .and_then(Value::as_str)
            .unwrap_or("running");
        if tool_id.is_empty() {
            return;
        }
        if status == "running" && !self.open_tool_calls.contains(&tool_id) {
            // 先下发完整工具对象（CUSTOM），再走标准 TOOL_CALL_* 事件；标准事件前必须先关闭文本消息。
            out.push(Event::custom(
                CUSTOM_TOOL_UPDATE,
                json!({ "messageId": message_id, "tool": tool }),
            ));
            self.close_all_messages(out);
            let start = ToolCallStartEvent::new(tool_id.clone(), name)
                .with_parent_message_id(message_id.to_string());
            out.push(start.into());
            self.open_tool_calls.insert(tool_id.clone());
            let input = tool.get("input").and_then(Value::as_str).unwrap_or("{}");
            out.push(Event::tool_call_args(tool_id.clone(), input.to_string()));
            return;
        }
        out.push(Event::custom(
            CUSTOM_TOOL_UPDATE,
            json!({ "messageId": message_id, "tool": tool }),
        ));
        if status != "running" && self.open_tool_calls.remove(&tool_id) {
            out.push(Event::tool_call_end(tool_id.clone()));
            let output = tool
                .get("output")
                .and_then(Value::as_str)
                .unwrap_or_default();
            out.push(Event::tool_call_result(
                format!("{tool_id}_result"),
                tool_id,
                output.to_string(),
            ));
        }
    }

    fn on_step_update(&mut self, out: &mut Vec<Event>, step: &ProcessStep) {
        let name = format!("{}:{}", step.key, step.title);
        match step.status.as_str() {
            "in_progress" => {
                if self.started && self.open_steps.insert(name.clone()) {
                    out.push(Event::step_started(name.clone()));
                }
            }
            "done" if self.open_steps.remove(&name) => {
                out.push(Event::step_finished(name.clone()));
            }
            _ => {}
        }
        out.push(Event::custom(CUSTOM_STEP_UPDATE, json!({ "step": step })));
    }
}

fn meta_of(message: &Message) -> JsonObject {
    let mut meta = JsonObject::new();
    meta.insert("sessionId".into(), json!(message.session_id));
    meta.insert("seq".into(), json!(message.seq));
    meta.insert("role".into(), json!(message.role));
    if let Some(agent) = &message.agent_id {
        meta.insert("agentId".into(), json!(agent));
    }
    if let Some(kind) = &message.kind {
        meta.insert("kind".into(), json!(kind));
    }
    if let Some(task_ref) = &message.task_ref {
        meta.insert("taskRef".into(), json!(task_ref));
    }
    if let Some(run_ref) = &message.run_ref {
        meta.insert("runRef".into(), json!(run_ref));
    }
    if let Some(parent_ref) = &message.parent_ref {
        meta.insert("parentRef".into(), json!(parent_ref));
    }
    meta.insert("content".into(), json!(message.content));
    meta.insert("messageStatus".into(), json!(message.status));
    meta
}

/// 把内部事件流转换为 AG-UI `Event` 流：首帧 `RUN_STARTED`，末帧 `RUN_FINISHED` / `RUN_ERROR`。
///
/// 若上游事件流未发出终止帧就结束，这里补发 `RUN_ERROR`，保证客户端看到的流始终合法。
pub fn map_stream(
    events: impl Stream<Item = EngineEvent> + Send + 'static,
    thread_id: String,
    run_id: String,
) -> impl Stream<Item = Event> + Send + 'static {
    stream! {
        let mut mapper = AgUiMapper::new(thread_id.clone(), run_id.clone());
        futures_util::pin_mut!(events);
        let mut saw_started = false;
        let mut saw_terminal = false;
        while let Some(event) = events.next().await {
            for ev in mapper.map(&event) {
                match ev.event_type() {
                    ag_ui::EventType::RunStarted => saw_started = true,
                    ag_ui::EventType::RunFinished | ag_ui::EventType::RunError => saw_terminal = true,
                    _ => {}
                }
                yield ev;
            }
        }
        if !saw_terminal {
            if !saw_started {
                yield Event::run_started(thread_id, run_id);
            }
            yield Event::run_error("event stream ended before the run finished");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::{FileArtifact, ProcessStep, RunRecord, Task};
    use futures_util::StreamExt;
    use futures_util::stream as futures_stream;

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
        // activity 卡片不建立文本消息，MessageEnd 对其为空操作。
        let end = mapper.map(&EngineEvent::MessageEnd {
            message_id: "msg_e".into(),
            kind: Some("activity".into()),
        });
        assert!(end.is_empty());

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
        let out: Vec<Event> =
            map_stream(futures_stream::iter(events), "ses_t".into(), "run_1".into())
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
        let out: Vec<Event> =
            map_stream(futures_stream::iter(empty), "ses_t".into(), "run_1".into())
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
        let out: Vec<Event> =
            map_stream(futures_stream::iter(events), "ses_t".into(), "run_1".into())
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
}
