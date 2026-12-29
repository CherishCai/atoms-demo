use std::collections::{HashMap, HashSet};

use ag_ui::{Event, JsonObject, TextMessageRole, ToolCallStartEvent};
use serde_json::{Value, json};

use crate::models::{EngineEvent, Message, ProcessStep};

use super::constants::*;

/// 一条文本消息的 AG-UI 状态。
struct MessageState {
    role: TextMessageRole,
    name: Option<String>,
    metadata: JsonObject,
    /// 是否为流式消息（流式消息在工具调用关闭文本分段后仍可重开分段继续输出）。
    streaming: bool,
    /// 当前文本分段是否已发出 `TEXT_MESSAGE_START`。
    opened: bool,
    /// 当前文本分段是否已发出 `TEXT_MESSAGE_END`。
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
    /// 卡片消息（question / assignment / activity）不映射标准文本事件，仅需下发 CUSTOM message_end。
    card_messages: HashSet<String>,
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
            card_messages: HashSet::new(),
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
                let (reopen, blocked) = match self.messages.get(message_id) {
                    Some(state) => {
                        let blocked = state.ended || (state.closed && !state.streaming);
                        let reopen = state.closed && state.streaming && !state.ended;
                        (reopen, blocked)
                    }
                    None => return out,
                };
                if blocked {
                    return out;
                }
                if reopen {
                    // 工具调用会关闭文本分段但消息本身尚未结束（`MessageEnd` 未到）：
                    // 后续正文重新开启同一消息的文本分段，保证工具调用后的内容仍能流式下发。
                    if let Some(state) = self.messages.get_mut(message_id) {
                        state.opened = false;
                        state.closed = false;
                    }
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
                if self.card_messages.remove(message_id) {
                    out.push(Event::custom(
                        CUSTOM_MESSAGE_END,
                        json!({ "messageId": message_id, "kind": kind }),
                    ));
                    return out;
                }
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
            EngineEvent::WriteApprovalUpdate { approval } => out.push(Event::custom(
                CUSTOM_WRITE_APPROVAL_UPDATE,
                json!({ "approval": approval }),
            )),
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
            self.card_messages.insert(message.id.clone());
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
                streaming: message.status == "streaming",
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
            // 首轮子 Agent 并行时多条流式消息可交错：仅关闭该工具所属消息的文本分段，
            // 不打断其他消息正在进行的流式输出（同一消息后续正文会按规则重新开启文本分段）。
            self.close_message(out, message_id);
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
        if status != "running"
            && status != "awaiting_approval"
            && self.open_tool_calls.remove(&tool_id)
        {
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
            "in_progress" if self.started && self.open_steps.insert(name.clone()) => {
                out.push(Event::step_started(name.clone()));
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
