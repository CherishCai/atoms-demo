//! 多智能体编排：主控拆解 → 分派子 Agent → 子 Agent 执行 → 评审 → 汇总回复。
//!
//! 演示编排与真实模型（adk-rust OpenAI 兼容客户端）共用同一套编排流程、事件协议与落库逻辑：
//! - `LLM_ENABLED=false`（默认）：文案由 `mock.rs` 根据用户输入动态生成，不发起任何外部请求；
//! - `LLM_ENABLED=true`：每个阶段通过 `adk_rust::prelude::Llm::generate_content` 流式调用模型，
//!   收到的增量再按小块节奏推给 SSE，失败时自动回退到演示文案。

use std::collections::{HashMap, VecDeque};
use std::convert::Infallible;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use adk_rust::prelude::{Content, Llm, LlmRequest, Part};
use adk_rust::{FunctionResponseData, ToolDeclarations};
use async_stream::stream;
use axum::response::sse::Event;
use futures_util::{FutureExt, Stream, StreamExt};
use sqlx::SqlitePool;
use tokio::sync::watch;

use crate::agent_tools;
use crate::agents;
use crate::config::Config;
use crate::error::AppError;
use crate::mock;
use crate::models::{EngineEvent, FileArtifact, Message, ProcessStep, Task, UpdateTask};
use crate::planner;
use crate::questions::{self, Answer, AnswerKind};
use crate::repo::{self, byte_len, new_id, now_iso};
use crate::sandbox::Runtime;

/// 将内部事件转为 SSE 帧：`event: <type>` + JSON data。
pub fn to_sse(event: &EngineEvent) -> Event {
    let name = event.event_name();
    let data = serde_json::to_string(event)
        .unwrap_or_else(|_| "{\"type\":\"error\",\"message\":\"serialize failed\"}".to_string());
    Event::default().event(name).data(data)
}

/// 把文本按字符切分为大小不等的分块，让流式输出更接近真实打字节奏。
fn split_chunks(text: &str, base: usize) -> Vec<String> {
    const PATTERN: [usize; 5] = [3, 5, 2, 6, 4];
    let base = base.max(1);
    let chars: Vec<char> = text.chars().collect();
    let mut chunks = Vec::new();
    let mut idx = 0;
    let mut step = 0;
    while idx < chars.len() {
        let size = (PATTERN[step % PATTERN.len()] * base / 4).max(1);
        let end = (idx + size).min(chars.len());
        chunks.push(chars[idx..end].iter().collect());
        idx = end;
        step += 1;
    }
    chunks
}

/// 单个分块之间的抖动间隔：基准值上下浮动，避免机械式的等间隔输出。
fn chunk_delay(delay_ms: u64, step: usize) -> u64 {
    let jitter = [100u64, 60, 130, 80, 50][step % 5];
    delay_ms * jitter / 100
}

fn agent_label(id: &str) -> &'static str {
    match id {
        "lead" => "主控调度",
        "research" => "调研 Agent",
        "writer" => "写作 Agent",
        "coder" => "编码 Agent",
        "reviewer" => "评审 Agent",
        _ => "Agent",
    }
}

fn stage_label(stage: &str) -> &'static str {
    match stage {
        "decompose" => "拆解任务",
        "dispatch" => "分派任务",
        "research" => "调研背景与约束",
        "writer" => "撰写说明文档",
        "coder" => "实现核心模块",
        "review" => "评审产出",
        "fix" => "修复评审问题",
        "recheck" => "复检修复结果",
        "summary" => "汇总回复",
        _ => "处理任务",
    }
}

fn step_defs(run_id: &str, session_id: &str) -> Vec<ProcessStep> {
    let now = now_iso();
    let defs: [(&str, &str, &str, &str); 5] = [
        (
            "decompose",
            "主控拆解",
            "理解需求并拆解为可执行任务",
            "lead",
        ),
        (
            "dispatch",
            "分派子 Agent",
            "按任务类型分派给调研、写作、编码与评审",
            "lead",
        ),
        (
            "execute",
            "子 Agent 执行",
            "各子 Agent 并行产出并流式回传",
            "coder",
        ),
        (
            "review",
            "评审",
            "核对一致性、完整性与风险，并复检修复结果",
            "reviewer",
        ),
        (
            "summarize",
            "汇总回复",
            "主控整合各子 Agent 结果并交付",
            "lead",
        ),
    ];
    defs.iter()
        .enumerate()
        .map(|(i, (key, title, detail, agent))| ProcessStep {
            id: format!("stp_{run_id}_{key}"),
            session_id: session_id.to_string(),
            seq: (i + 1) as i64,
            key: (*key).to_string(),
            title: (*title).to_string(),
            detail: (*detail).to_string(),
            agent_id: (*agent).to_string(),
            status: "pending".to_string(),
            created_at: now.clone(),
            updated_at: now.clone(),
        })
        .collect()
}

/// 事件重放历史上限：超出后丢弃最旧事件（订阅者自动跳到窗口起点），避免超长运行无限占用内存。
const MAX_HUB_EVENTS: usize = 20_000;

/// 单次运行的事件历史与订阅通知：客户端断开不再取消运行，刷新后可从历史起点重放并继续监听。
struct HubState {
    events: VecDeque<EngineEvent>,
    /// 下一条事件将分配到的绝对序号（含已被丢弃的旧事件），供订阅者计算游标。
    next_index: u64,
    finished: bool,
    generation: u64,
}

struct EventHub {
    state: Mutex<HubState>,
    version: watch::Sender<u64>,
}

impl EventHub {
    fn new() -> Arc<Self> {
        let (version, _) = watch::channel(0u64);
        Arc::new(Self {
            state: Mutex::new(HubState {
                events: VecDeque::new(),
                next_index: 0,
                finished: false,
                generation: 0,
            }),
            version,
        })
    }

    fn publish(&self, event: EngineEvent) {
        let terminal = matches!(
            event,
            EngineEvent::SessionDone { .. } | EngineEvent::Error { .. }
        );
        let generation = {
            let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
            if state.finished {
                return;
            }
            if state.events.len() >= MAX_HUB_EVENTS {
                state.events.pop_front();
            }
            state.events.push_back(event);
            state.next_index = state.next_index.wrapping_add(1);
            if terminal {
                state.finished = true;
            }
            state.generation = state.generation.wrapping_add(1);
            state.generation
        };
        self.version.send_replace(generation);
    }

    /// 结束本次运行事件流（取消或异常退出且没有终止事件时使用）。
    fn finish(&self) {
        let generation = {
            let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
            if state.finished {
                return;
            }
            state.finished = true;
            state.generation = state.generation.wrapping_add(1);
            state.generation
        };
        self.version.send_replace(generation);
    }

    fn snapshot(&self) -> (Vec<EngineEvent>, u64, bool, watch::Receiver<u64>) {
        let state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        let rx = self.version.subscribe();
        (
            state.events.iter().cloned().collect(),
            state.next_index,
            state.finished,
            rx,
        )
    }
}

/// 正在运行的会话注册表：支持按 session_id 取消（仅显式中断接口）与重连订阅。
struct ActiveRun {
    run_id: String,
    cancel: watch::Sender<bool>,
    cancelled: Arc<AtomicBool>,
    /// 运行收尾后由 worker 置为 true，供中断 / 接管流程等待旧 worker 真正退出。
    done: watch::Receiver<bool>,
    hub: Arc<EventHub>,
}

/// 同一会话已有活动运行时再次启动返回的错误（映射为 HTTP 409）。
#[derive(Debug, Clone, Copy)]
pub struct RunAlreadyActive;

fn active_runs() -> &'static Mutex<HashMap<String, ActiveRun>> {
    static ACTIVE: OnceLock<Mutex<HashMap<String, ActiveRun>>> = OnceLock::new();
    ACTIVE.get_or_init(|| Mutex::new(HashMap::new()))
}

/// 返回指定会话当前活动运行的事件流与运行令牌（不存在则返回 None）。
pub fn attach_session_events(
    session_id: &str,
) -> Option<(impl Stream<Item = EngineEvent> + Send + 'static, String)> {
    let (hub, run_id) = {
        let runs = active_runs().lock().unwrap_or_else(|e| e.into_inner());
        let run = runs.get(session_id)?;
        (run.hub.clone(), run.run_id.clone())
    };
    Some((subscribe_hub(hub, true), run_id))
}

fn subscribe_hub(
    hub: Arc<EventHub>,
    replay_marker: bool,
) -> impl Stream<Item = EngineEvent> + Send + 'static {
    stream! {
        let (replay, mut cursor, finished, mut version) = hub.snapshot();
        for event in replay {
            yield event;
        }
        if replay_marker {
            yield EngineEvent::ReplayComplete;
        }
        if finished {
            return;
        }
        loop {
            if version.changed().await.is_err() {
                break;
            }
            loop {
                let batch = {
                    let state = hub.state.lock().unwrap_or_else(|e| e.into_inner());
                    let base = state
                        .next_index
                        .saturating_sub(state.events.len() as u64);
                    // 历史窗口溢出时跳过已被丢弃的旧事件，从当前窗口起点继续。
                    if cursor < base {
                        cursor = base;
                    }
                    if cursor < state.next_index {
                        let skip = (cursor - base) as usize;
                        let events: Vec<EngineEvent> =
                            state.events.iter().skip(skip).cloned().collect();
                        cursor = state.next_index;
                        Some(events)
                    } else {
                        None
                    }
                };
                let Some(batch) = batch else { break; };
                for event in batch {
                    yield event;
                }
            }
            let (done, next_index) = {
                let state = hub.state.lock().unwrap_or_else(|e| e.into_inner());
                (state.finished, state.next_index)
            };
            if done && cursor >= next_index {
                break;
            }
        }
    }
}

/// 请求取消指定会话当前正在进行的运行（若存在）；返回是否找到活动运行。
/// 标记为已取消后，新运行可立即接管同一会话；旧运行退出时若已被接管则不再覆盖状态。
pub fn request_cancel(session_id: &str) -> bool {
    let mut runs = active_runs().lock().unwrap_or_else(|e| e.into_inner());
    let Some(run) = runs.get_mut(session_id) else {
        return false;
    };
    run.cancelled.store(true, Ordering::SeqCst);
    let _ = run.cancel.send(true);
    true
}

/// 等待指定会话当前运行结束（最多等待 `timeout`）；没有活动运行或已结束时返回 true。
pub async fn wait_for_run_exit(session_id: &str, timeout: Duration) -> bool {
    let done = {
        let runs = active_runs().lock().unwrap_or_else(|e| e.into_inner());
        runs.get(session_id).map(|run| run.done.clone())
    };
    let Some(mut done) = done else {
        return true;
    };
    tokio::time::timeout(timeout, done.wait_for(|finished| *finished))
        .await
        .is_ok()
}

fn unregister_active_run(session_id: &str, run_id: &str) {
    let mut runs = active_runs().lock().unwrap_or_else(|e| e.into_inner());
    if runs
        .get(session_id)
        .map(|run| run.run_id == run_id)
        .unwrap_or(false)
    {
        runs.remove(session_id);
    }
}

fn is_active_run(session_id: &str, run_id: &str) -> bool {
    let runs = active_runs().lock().unwrap_or_else(|e| e.into_inner());
    runs.get(session_id)
        .map(|run| run.run_id == run_id)
        .unwrap_or(false)
}

async fn wait_cancel(rx: &mut tokio::sync::watch::Receiver<bool>) {
    if *rx.borrow() {
        return;
    }
    let _ = rx.changed().await;
}

/// 多问题卡片的默认应答：每题取第一个选项。
fn first_option_answers(question: &serde_json::Value) -> Vec<crate::ask_user::AnswerItem> {
    question
        .get("questions")
        .and_then(serde_json::Value::as_array)
        .map(|questions| {
            questions
                .iter()
                .filter_map(|q| {
                    let question_id = q.get("id").and_then(serde_json::Value::as_str)?.to_string();
                    let first_option_id = q
                        .get("options")
                        .and_then(serde_json::Value::as_array)?
                        .first()?
                        .get("id")
                        .and_then(serde_json::Value::as_str)?
                        .to_string();
                    Some(crate::ask_user::AnswerItem {
                        question_id,
                        selected_option_ids: vec![first_option_id],
                        custom_text: None,
                    })
                })
                .collect()
        })
        .unwrap_or_default()
}

/// 文本来源：内置演示文案，或 adk-rust OpenAI 兼容客户端。
#[derive(Clone)]
pub enum TextBackend {
    Mock,
    Llm { client: Arc<dyn Llm>, model: String },
}

/// 编排器的执行上下文：持有连接池、事件中心、分块间隔与文本来源。
struct RunContext {
    pool: SqlitePool,
    hub: Arc<EventHub>,
    delay_ms: u64,
    session_id: String,
    prompt: String,
    steps: Vec<ProcessStep>,
    tasks: Vec<Task>,
    backend: TextBackend,
    config: Config,
    runtime: Runtime,
    cancel: watch::Receiver<bool>,
    /// 每条消息已记录的有序过程分段（thinking / message / tool），用于持久化。
    segments: Mutex<HashMap<String, Vec<serde_json::Value>>>,
    /// 本次运行 id，用于生成追问分派任务 id。
    run_id: String,
    /// 本次追问中主控已发起的 `dispatch_agent` 分派次数。
    dispatches: AtomicUsize,
    /// 本次追问中主控已发起的 `AskUserQuestion` 提问次数。
    asks: AtomicUsize,
    /// 当前工具循环允许的 `AskUserQuestion` 次数（默认 `MAX_ASK_USER`，评审后循环收紧为 1）。
    ask_limit: AtomicUsize,
    /// 澄清阶段主控通过 `AskUserQuestion` 收集到的格式化答案（用于生成确认方向）。
    asked_outputs: Mutex<Vec<String>>,
}

/// 提问卡片的最终结果（用于编排上下文与展示）。
#[derive(Debug, Clone)]
struct QuestionOutcome {
    /// answered | skipped | expired
    status: String,
    option_id: Option<String>,
    /// 选项标签 / 自定义内容 / 默认选项标签
    label: String,
    /// 多问题卡片的逐题答案（旧单问题卡片 / 跳过 / 超时为空）。
    pub answers: Vec<crate::ask_user::AnswerItem>,
}

impl RunContext {
    async fn emit(&self, event: EngineEvent) {
        self.hub.publish(event);
    }

    /// 追加一段思考 / 正文文本分段并持久化；同类型连续增量合并到最后一个分段。
    async fn record_text_segment(&self, message_id: &str, kind: &str, delta: &str) {
        if delta.is_empty() {
            return;
        }
        let segments = {
            let mut map = self.segments.lock().unwrap_or_else(|e| e.into_inner());
            let list = map.entry(message_id.to_string()).or_default();
            let appended = list.last_mut().and_then(|last| {
                if last.get("type").and_then(serde_json::Value::as_str) == Some(kind) {
                    let current = last
                        .get("content")
                        .and_then(serde_json::Value::as_str)
                        .unwrap_or_default()
                        .to_string();
                    last["content"] = serde_json::json!(format!("{current}{delta}"));
                    Some(())
                } else {
                    None
                }
            });
            if appended.is_none() {
                let id = format!("{message_id}:{kind}:{}", list.len());
                list.push(serde_json::json!({
                    "id": id,
                    "type": kind,
                    "content": delta,
                    "created_at": now_iso(),
                }));
            }
            list.clone()
        };
        let _ = repo::save_message_segments(
            &self.pool,
            message_id,
            &serde_json::Value::Array(segments),
        )
        .await;
    }

    /// 追加中断提示等模型文本到消息正文，并同步写入事件流与分段（保证重放可还原）。
    async fn append_message_note(&self, msg_id: &str, acc: &mut String, note: &str) {
        acc.push_str(note);
        let _ = repo::save_message_progress(&self.pool, msg_id, acc).await;
        self.record_text_segment(msg_id, "message", note).await;
        self.emit(EngineEvent::MessageDelta {
            message_id: msg_id.to_string(),
            delta: note.to_string(),
        })
        .await;
    }

    /// 写入或更新工具调用分段（保持首次出现的位置，不移动到末尾）。
    async fn record_tool_segment(&self, message_id: &str, tool: &serde_json::Value) {
        let tool_id = tool
            .get("id")
            .and_then(serde_json::Value::as_str)
            .unwrap_or_default();
        let segments = {
            let mut map = self.segments.lock().unwrap_or_else(|e| e.into_inner());
            let list = map.entry(message_id.to_string()).or_default();
            let mut updated = false;
            for seg in list.iter_mut() {
                if seg.get("type").and_then(serde_json::Value::as_str) == Some("tool")
                    && seg
                        .get("tool")
                        .and_then(|t| t.get("id"))
                        .and_then(serde_json::Value::as_str)
                        == Some(tool_id)
                {
                    seg["tool"] = tool.clone();
                    updated = true;
                    break;
                }
            }
            if !updated {
                let id = format!("{message_id}:tool:{tool_id}");
                list.push(serde_json::json!({
                    "id": id,
                    "type": "tool",
                    "tool": tool.clone(),
                    "created_at": now_iso(),
                }));
            }
            list.clone()
        };
        let _ = repo::save_message_segments(
            &self.pool,
            message_id,
            &serde_json::Value::Array(segments),
        )
        .await;
    }

    fn is_cancelled(&self) -> bool {
        *self.cancel.borrow()
    }

    async fn pause(&self, multiplier: u64) {
        if self.delay_ms == 0 || self.is_cancelled() {
            return;
        }
        let duration = Duration::from_millis(self.delay_ms * multiplier.min(30));
        let mut cancel = self.cancel.clone();
        tokio::select! {
            _ = tokio::time::sleep(duration) => {}
            _ = wait_cancel(&mut cancel) => {}
        }
    }

    /// 分块间隔休眠，取消时可立即唤醒（用于流式输出节奏控制）。
    async fn sleep_or_cancel(&self, duration: Duration) {
        if self.is_cancelled() {
            return;
        }
        let mut cancel = self.cancel.clone();
        tokio::select! {
            _ = tokio::time::sleep(duration) => {}
            _ = wait_cancel(&mut cancel) => {}
        }
    }

    async fn set_step(&mut self, idx: usize, status: &str) -> Result<(), AppError> {
        let updated = repo::update_step_status(&self.pool, &self.steps[idx].id, status).await?;
        self.steps[idx] = updated.clone();
        self.emit(EngineEvent::StepUpdate { step: updated }).await;
        Ok(())
    }

    /// 写入并广播一条消息（不携带 assignment / parent_ref 的简化入口）。
    #[allow(clippy::too_many_arguments)]
    async fn start_message(
        &self,
        role: &str,
        agent_id: Option<&str>,
        kind: Option<&str>,
        task_ref: Option<&str>,
        run_ref: Option<&str>,
        question: Option<serde_json::Value>,
        initial_content: &str,
        status: &str,
    ) -> Result<Message, AppError> {
        self.start_message_full(
            role,
            agent_id,
            kind,
            task_ref,
            run_ref,
            question,
            None,
            None,
            initial_content,
            status,
        )
        .await
    }

    /// 写入并广播一条完整消息（含指派卡片 `assignment` 与嵌套回复 `parent_ref`）。
    #[allow(clippy::too_many_arguments)]
    async fn start_message_full(
        &self,
        role: &str,
        agent_id: Option<&str>,
        kind: Option<&str>,
        task_ref: Option<&str>,
        run_ref: Option<&str>,
        question: Option<serde_json::Value>,
        assignment: Option<serde_json::Value>,
        parent_ref: Option<&str>,
        initial_content: &str,
        status: &str,
    ) -> Result<Message, AppError> {
        let mut message = Message {
            id: new_id("msg"),
            session_id: self.session_id.clone(),
            seq: 0,
            role: role.to_string(),
            agent_id: agent_id.map(str::to_string),
            content: initial_content.to_string(),
            status: status.to_string(),
            kind: kind.map(str::to_string),
            task_ref: task_ref.map(str::to_string),
            run_ref: run_ref.map(str::to_string),
            question,
            assignment,
            tools: None,
            segments: None,
            parent_ref: parent_ref.map(str::to_string),
            created_at: now_iso(),
        };
        repo::insert_message_next_seq(&self.pool, &mut message).await?;
        self.emit(EngineEvent::MessageStart {
            message: message.clone(),
        })
        .await;
        Ok(message)
    }

    /// 广播一条非流式消息的结束事件（内容已在 `start_message_full` 中落库）。
    async fn end_message(&self, msg: &Message, kind: &str) {
        self.emit(EngineEvent::MessageEnd {
            message_id: msg.id.clone(),
            kind: Some(kind.to_string()),
        })
        .await;
    }

    /// 确保主控当前活跃消息存在：`AskUserQuestion` 之后的输出需要新建消息（排在提问卡片之后）。
    async fn ensure_active_message(
        &self,
        active: &mut Option<Message>,
        template: &Message,
        kind: Option<&str>,
    ) -> Result<Message, String> {
        if let Some(m) = active.as_ref() {
            return Ok(m.clone());
        }
        let created = self
            .start_message_full(
                &template.role,
                template.agent_id.as_deref(),
                kind.or(template.kind.as_deref()),
                template.task_ref.as_deref(),
                template.run_ref.as_deref(),
                None,
                None,
                template.parent_ref.as_deref(),
                "",
                "streaming",
            )
            .await
            .map_err(|e| e.to_string())?;
        *active = Some(created.clone());
        Ok(created)
    }

    /// 结束当前活跃消息并把累积正文返回，供后续在提问卡片之后新建消息。
    async fn finish_active_message(
        &self,
        active: &mut Option<Message>,
        acc: &mut String,
        kind: Option<&str>,
    ) -> String {
        let old_acc = std::mem::take(acc);
        if let Some(m) = active.take() {
            let _ = repo::finish_message(&self.pool, &m.id, &old_acc, "done", kind).await;
            self.emit(EngineEvent::MessageEnd {
                message_id: m.id.clone(),
                kind: kind.map(str::to_string),
            })
            .await;
        }
        old_acc
    }

    /// 逐块写出一个产出文件：`file_created(streaming)` → `editor_open` → `file_delta` → `file_update(done)`。
    ///
    /// 与前端 `demoEngine.streamFile` 一致：代码面板随 `file_delta` 实时刷新正在生成的报告 / 代码。
    async fn stream_file(
        &self,
        task_id: &str,
        agent: &str,
        d: &mock::Deliverable,
    ) -> Result<(), AppError> {
        let language = repo::language_from_name(&d.path);
        let file = FileArtifact {
            id: new_id("fil"),
            session_id: self.session_id.clone(),
            task_id: Some(task_id.to_string()),
            agent_id: Some(agent.to_string()),
            name: d.name.clone(),
            path: d.path.clone(),
            language,
            size_bytes: 0,
            summary: d.summary.clone(),
            content: String::new(),
            status: "streaming".to_string(),
            created_at: now_iso(),
        };
        repo::insert_file(&self.pool, &file).await?;
        self.emit(EngineEvent::FileCreated { file: file.clone() })
            .await;
        self.emit(EngineEvent::EditorOpen {
            session_id: self.session_id.clone(),
            file_id: file.id.clone(),
        })
        .await;
        let mut acc = String::new();
        // 模型生成的文件通常远长于演示文案：按长度放大分块，避免逐字推送拖慢整轮协作。
        let chunk_base = (d.content.chars().count() / 160).clamp(4, 48);
        for (i, chunk) in split_chunks(&d.content, chunk_base).into_iter().enumerate() {
            acc.push_str(&chunk);
            let _ =
                repo::update_file_content(&self.pool, &file.id, &acc, byte_len(&acc), "streaming")
                    .await;
            self.emit(EngineEvent::FileDelta {
                file_id: file.id.clone(),
                delta: chunk,
            })
            .await;
            let dly = chunk_delay(self.delay_ms, i);
            if dly > 0 {
                self.sleep_or_cancel(Duration::from_millis(dly)).await;
            }
        }
        let size = byte_len(&acc);
        let _ = repo::update_file_content_versioned(
            &self.pool,
            &file.id,
            &acc,
            size,
            "done",
            "model",
            "模型生成文件",
        )
        .await;
        let done = FileArtifact {
            content: acc,
            size_bytes: size,
            status: "done".to_string(),
            ..file
        };
        self.emit(EngineEvent::FileUpdate { file: done }).await;
        self.pause(6).await;
        Ok(())
    }

    /// 生成一个交付文件的最终内容：真实模型模式调用模型按角色产出，失败时回退占位内容并发出 warning；
    /// 演示模式直接使用内置演示内容。
    async fn resolve_deliverable(
        &self,
        role_id: &str,
        plan: &mock::TaskPlan,
        deliverable: &mock::Deliverable,
        context: &str,
    ) -> mock::Deliverable {
        match &self.backend {
            TextBackend::Mock => deliverable.clone(),
            TextBackend::Llm { client, model } => {
                // 注入该交付物所属角色的历史工作轨迹。
                let history = crate::agent_history::build_agent_history(
                    &self.pool,
                    &self.session_id,
                    role_id,
                )
                .await;
                let mut cancel = self.cancel.clone();
                let generation = tokio::select! {
                    res = planner::generate_deliverable_content(
                        client,
                        model,
                        role_id,
                        &self.prompt,
                        plan,
                        deliverable,
                        context,
                        &history,
                    ) => res,
                    _ = wait_cancel(&mut cancel) => Err("cancelled".to_string()),
                };
                match generation {
                    Ok(content) => {
                        tracing::info!(
                            "模型已生成产物文件：{}（{} 字符）",
                            deliverable.path,
                            content.chars().count()
                        );
                        mock::Deliverable {
                            content,
                            ..deliverable.clone()
                        }
                    }
                    Err(err) => {
                        if self.is_cancelled() {
                            return mock::Deliverable {
                                content: String::new(),
                                ..deliverable.clone()
                            };
                        }
                        tracing::warn!(
                            "真实模型生成文件内容失败（{}），已回退占位内容：{err}",
                            deliverable.path
                        );
                        let _ = self
                            .emit(EngineEvent::Warning {
                                message: format!(
                                    "模型生成文件 {} 失败，已回退占位内容：{err}",
                                    deliverable.path
                                ),
                            })
                            .await;
                        mock::Deliverable {
                            content: planner::placeholder_content(&deliverable.path, &err),
                            ..deliverable.clone()
                        }
                    }
                }
            }
        }
    }

    /// 主控 → 子 Agent 指派卡片：先以 pending 广播，短暂停顿后更新为 accepted。
    async fn open_assignment(
        &self,
        to: &str,
        title: &str,
        detail: &str,
        task_ref: Option<&str>,
        run_ref: &str,
    ) -> Result<Message, AppError> {
        let assignment = serde_json::json!({
            "from": "lead",
            "to": to,
            "title": title,
            "detail": detail,
            "task_ref": task_ref,
            "status": "pending"
        });
        let mut accepted = self
            .start_message_full(
                "agent",
                Some("lead"),
                Some("assignment"),
                task_ref,
                Some(run_ref),
                None,
                Some(assignment),
                None,
                "",
                "done",
            )
            .await?;
        self.end_message(&accepted, "assignment").await;
        self.pause(12).await;
        if let Some(a) = accepted.assignment.as_mut() {
            a["status"] = serde_json::json!("accepted");
        }
        if let Some(a) = accepted.assignment.clone() {
            let _ = repo::save_message_assignment(&self.pool, &accepted.id, &a).await;
            self.emit(EngineEvent::AssignmentUpdate {
                message_id: accepted.id.clone(),
                assignment: a,
            })
            .await;
        }
        self.pause(4).await;
        Ok(accepted)
    }

    /// 子 Agent 完成（或被复检覆盖）后，把指派卡片标记为 done 并广播。
    async fn close_assignment(&self, msg: &Message) {
        let Some(mut assignment) = msg.assignment.clone() else {
            return;
        };
        assignment["status"] = serde_json::json!("done");
        let _ = repo::save_message_assignment(&self.pool, &msg.id, &assignment).await;
        self.emit(EngineEvent::AssignmentUpdate {
            message_id: msg.id.clone(),
            assignment,
        })
        .await;
    }

    /// 模拟工具调用：每条先广播 running，等待片刻后再广播 done，并同步写入消息的 tools 字段。
    /// 工具目标会按模型生成的任务计划替换为实际的交付文件路径。
    async fn run_tools(&self, message_id: &str, stage: &str, plans: &[mock::TaskPlan]) {
        let mut specs = mock::tools_for_stage(stage, &self.prompt);
        adapt_tool_specs(&mut specs, plans);
        let mut calls: Vec<serde_json::Value> = Vec::new();
        for spec in specs {
            let slot = calls.len();
            let mut tool = serde_json::json!({
                "id": new_id("tool"),
                "name": spec.name,
                "action": spec.action,
                "target": spec.target,
                "note": spec.note,
                "input": serde_json::to_string_pretty(&spec.input).unwrap_or_default(),
                "status": "running",
                "started_at": now_iso()
            });
            calls.push(tool.clone());
            let _ = repo::save_message_tools(
                &self.pool,
                message_id,
                &serde_json::Value::Array(calls.clone()),
            )
            .await;
            self.record_tool_segment(message_id, &tool).await;
            self.emit(EngineEvent::ToolUpdate {
                message_id: message_id.to_string(),
                tool: tool.clone(),
            })
            .await;
            self.pause(14).await;
            tool["status"] = serde_json::json!("done");
            tool["output"] = serde_json::json!(spec.output);
            tool["finished_at"] = serde_json::json!(now_iso());
            calls[slot] = tool.clone();
            let _ = repo::save_message_tools(
                &self.pool,
                message_id,
                &serde_json::Value::Array(calls.clone()),
            )
            .await;
            self.record_tool_segment(message_id, &tool).await;
            self.emit(EngineEvent::ToolUpdate {
                message_id: message_id.to_string(),
                tool,
            })
            .await;
            self.pause(4).await;
        }
    }

    /// 发布一张提问卡片并等待用户作答（最长等待 60 秒，超时按默认选项继续）。
    /// `delay_ms == 0` 的全速演示 / 测试模式不等待交互，立即按默认选项继续。
    async fn ask_question_wait(
        &self,
        question: serde_json::Value,
        default_option_id: &str,
        intro: &str,
        run_ref: &str,
    ) -> Result<(Message, QuestionOutcome), AppError> {
        let msg = self
            .start_message_full(
                "agent",
                Some("lead"),
                Some("question"),
                None,
                Some(run_ref),
                Some(question.clone()),
                None,
                None,
                intro,
                "done",
            )
            .await?;
        self.end_message(&msg, "question").await;
        let outcome = self
            .wait_for_question_answer(&msg, &question, default_option_id)
            .await;
        Ok((msg, outcome))
    }

    async fn wait_for_question_answer(
        &self,
        msg: &Message,
        question: &serde_json::Value,
        default_option_id: &str,
    ) -> QuestionOutcome {
        // 多问题卡片以 `questions` 数组为准，旧单问题卡片使用顶层 `options`。
        let is_multi = question.get("questions").is_some();
        let label_for = |option_id: &str| -> Option<String> {
            question
                .get("options")
                .and_then(|o| o.as_array())
                .and_then(|options| {
                    options
                        .iter()
                        .find(|opt| opt.get("id").and_then(|v| v.as_str()) == Some(option_id))
                })
                .and_then(|opt| opt.get("label").and_then(|v| v.as_str()))
                .map(str::to_string)
        };
        let default_label =
            label_for(default_option_id).unwrap_or_else(|| mock::DEFAULT_OPTION_LABEL.to_string());

        let mut updated = question.clone();
        let outcome = if self.delay_ms == 0 {
            // 全速演示 / 测试模式：立即按默认选项继续。
            updated["status"] = serde_json::json!("answered");
            if is_multi {
                // 多问题卡片：每题取第一个选项自动回答。
                let items = first_option_answers(question);
                updated["answers"] =
                    serde_json::to_value(&items).unwrap_or(serde_json::Value::Null);
                QuestionOutcome {
                    status: "answered".to_string(),
                    option_id: None,
                    label: default_label,
                    answers: items,
                }
            } else {
                // 旧单问题卡片保持原有行为。
                updated["selected_option_id"] = serde_json::json!(default_option_id);
                QuestionOutcome {
                    status: "answered".to_string(),
                    option_id: Some(default_option_id.to_string()),
                    label: default_label,
                    answers: Vec::new(),
                }
            }
        } else {
            let rx = questions::register(&msg.id);
            let mut cancel = self.cancel.clone();
            let answer = tokio::select! {
                res = tokio::time::timeout(Duration::from_secs(60), rx) => match res {
                    Ok(Ok(answer)) => answer,
                    _ => Answer { kind: AnswerKind::Expired },
                },
                _ = wait_cancel(&mut cancel) => Answer { kind: AnswerKind::Skip },
            };
            questions::cancel(&msg.id);
            match answer.kind {
                AnswerKind::Option(_) if is_multi => {
                    // 旧应答类型对多问题卡片非法：路由已按结构校验，这里兜底按跳过处理。
                    tracing::warn!("多问题卡片收到旧单问题选项应答，按跳过处理");
                    updated["status"] = serde_json::json!("skipped");
                    updated["answers"] = serde_json::json!([]);
                    QuestionOutcome {
                        status: "skipped".to_string(),
                        option_id: None,
                        label: default_label,
                        answers: Vec::new(),
                    }
                }
                AnswerKind::Custom(_) if is_multi => {
                    tracing::warn!("多问题卡片收到旧单问题自定义文本应答，按跳过处理");
                    updated["status"] = serde_json::json!("skipped");
                    updated["answers"] = serde_json::json!([]);
                    QuestionOutcome {
                        status: "skipped".to_string(),
                        option_id: None,
                        label: default_label,
                        answers: Vec::new(),
                    }
                }
                AnswerKind::Option(option_id) => {
                    let label = label_for(&option_id).unwrap_or_else(|| option_id.clone());
                    updated["status"] = serde_json::json!("answered");
                    updated["selected_option_id"] = serde_json::json!(option_id);
                    QuestionOutcome {
                        status: "answered".to_string(),
                        option_id: Some(option_id),
                        label,
                        answers: Vec::new(),
                    }
                }
                AnswerKind::Custom(text) => {
                    updated["status"] = serde_json::json!("answered");
                    updated["custom_text"] = serde_json::json!(text);
                    QuestionOutcome {
                        status: "answered".to_string(),
                        option_id: None,
                        label: text,
                        answers: Vec::new(),
                    }
                }
                AnswerKind::Answers(items) => {
                    if !is_multi {
                        // 旧单问题卡片收到多问题 answers 载荷：兜底按跳过处理并记录告警。
                        tracing::warn!("旧单问题卡片收到多问题 answers 载荷，按跳过处理");
                        updated["status"] = serde_json::json!("skipped");
                        QuestionOutcome {
                            status: "skipped".to_string(),
                            option_id: None,
                            label: default_label,
                            answers: Vec::new(),
                        }
                    } else {
                        // 多问题卡片逐题答案：再做一次兜底校验，防止绕过路由提交非法答案。
                        match crate::ask_user::validate_answers(question, &items) {
                            Ok(()) => {
                                updated["status"] = serde_json::json!("answered");
                                updated["answers"] =
                                    serde_json::to_value(&items).unwrap_or(serde_json::Value::Null);
                                QuestionOutcome {
                                    status: "answered".to_string(),
                                    option_id: None,
                                    label: default_label,
                                    answers: items,
                                }
                            }
                            Err(err) => {
                                tracing::warn!("多问题卡片应答校验失败，按跳过处理：{err}");
                                updated["status"] = serde_json::json!("skipped");
                                updated["answers"] = serde_json::json!([]);
                                QuestionOutcome {
                                    status: "skipped".to_string(),
                                    option_id: None,
                                    label: default_label,
                                    answers: Vec::new(),
                                }
                            }
                        }
                    }
                }
                AnswerKind::Skip => {
                    updated["status"] = serde_json::json!("skipped");
                    if is_multi {
                        updated["answers"] = serde_json::json!([]);
                    }
                    QuestionOutcome {
                        status: "skipped".to_string(),
                        option_id: None,
                        label: default_label,
                        answers: Vec::new(),
                    }
                }
                AnswerKind::Expired => {
                    updated["status"] = serde_json::json!("expired");
                    if is_multi {
                        updated["answers"] = serde_json::json!([]);
                    }
                    QuestionOutcome {
                        status: "expired".to_string(),
                        option_id: None,
                        label: default_label,
                        answers: Vec::new(),
                    }
                }
            }
        };
        let _ = repo::save_message_question(&self.pool, &msg.id, &updated).await;
        self.emit(EngineEvent::QuestionUpdate {
            message_id: msg.id.clone(),
            question: updated,
        })
        .await;
        outcome
    }

    /// 执行主控发起的 `AskUserQuestion`：发布多问题卡片、等待应答并把逐题答案格式化为回填模型的文本。
    async fn ask_user_question(
        &self,
        args: &serde_json::Value,
        run_ref: &str,
    ) -> agent_tools::ToolResult {
        let questions = match crate::ask_user::parse_questions(args) {
            Ok(q) => q,
            Err(err) => {
                return agent_tools::ToolResult {
                    ok: false,
                    events: vec![],
                    output: err,
                };
            }
        };
        let limit = self.ask_limit.load(Ordering::SeqCst);
        let n = self.asks.fetch_add(1, Ordering::SeqCst) + 1;
        if n > limit {
            return agent_tools::ToolResult {
                ok: false,
                events: vec![],
                output: format!("本次工具循环最多调用 AskUserQuestion {limit} 次"),
            };
        }
        let auto_continue_at = (chrono::Utc::now() + chrono::Duration::seconds(60))
            .to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
        let payload = crate::ask_user::build_question_payload(&questions, &auto_continue_at);
        let msg = match self
            .start_message_full(
                "agent",
                Some("lead"),
                Some("question"),
                None,
                Some(run_ref),
                Some(payload.clone()),
                None,
                None,
                "",
                "done",
            )
            .await
        {
            Ok(m) => m,
            Err(err) => {
                return agent_tools::ToolResult {
                    ok: false,
                    events: vec![],
                    output: format!("创建提问卡片失败：{err}"),
                };
            }
        };
        self.end_message(&msg, "question").await;
        let outcome = self.wait_for_question_answer(&msg, &payload, "").await;
        let output =
            crate::ask_user::format_answers_for_model(&payload, &outcome.answers, &outcome.status);
        // 成功提问的格式化答案汇总到 asked_outputs，供首轮澄清生成确认方向。
        self.asked_outputs
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .push(output.clone());
        agent_tools::ToolResult {
            ok: true,
            events: vec![],
            output,
        }
    }

    /// 逐块广播已有文本，同时保存进度；结束后落库完整内容与状态。
    async fn stream_text(&self, msg: &Message, text: &str, kind: Option<&str>) -> String {
        let mut acc = String::new();
        for (i, chunk) in split_chunks(text, 4).into_iter().enumerate() {
            if self.is_cancelled() {
                return acc;
            }
            acc.push_str(&chunk);
            let _ = repo::save_message_progress(&self.pool, &msg.id, &acc).await;
            self.record_text_segment(&msg.id, "message", &chunk).await;
            self.emit(EngineEvent::MessageDelta {
                message_id: msg.id.clone(),
                delta: chunk,
            })
            .await;
            let d = chunk_delay(self.delay_ms, i);
            if d > 0 {
                self.sleep_or_cancel(Duration::from_millis(d)).await;
            }
        }
        let _ = repo::finish_message(&self.pool, &msg.id, &acc, "done", kind).await;
        self.emit(EngineEvent::MessageEnd {
            message_id: msg.id.clone(),
            kind: kind.map(str::to_string),
        })
        .await;
        acc
    }

    /// 把一段文本按现有分块节奏写入指定消息的累积内容并广播增量；返回是否因取消而中断。
    async fn stream_text_chunks(
        &self,
        msg_id: &str,
        acc: &mut String,
        text: &str,
        chunk_step: &mut usize,
    ) -> bool {
        for chunk in split_chunks(text, 4) {
            if self.is_cancelled() {
                return true;
            }
            acc.push_str(&chunk);
            let _ = repo::save_message_progress(&self.pool, msg_id, acc).await;
            self.record_text_segment(msg_id, "message", &chunk).await;
            self.emit(EngineEvent::MessageDelta {
                message_id: msg_id.to_string(),
                delta: chunk,
            })
            .await;
            let d = chunk_delay(self.delay_ms, *chunk_step);
            *chunk_step += 1;
            if d > 0 {
                self.sleep_or_cancel(Duration::from_millis(d)).await;
            }
        }
        false
    }

    /// 把一轮缓冲文本写入工作消息（必要时补轮次分隔空行）；返回是否因取消而中断。
    async fn flush_round_text(
        &self,
        msg_id: &str,
        acc: &mut String,
        text: &str,
        need_separator: &mut bool,
        chunk_step: &mut usize,
    ) -> bool {
        if text.is_empty() {
            return false;
        }
        if *need_separator && !acc.is_empty() {
            acc.push_str("\n\n");
            let _ = repo::save_message_progress(&self.pool, msg_id, acc).await;
            self.record_text_segment(msg_id, "message", "\n\n").await;
            self.emit(EngineEvent::MessageDelta {
                message_id: msg_id.to_string(),
                delta: "\n\n".to_string(),
            })
            .await;
            *need_separator = false;
        }
        self.stream_text_chunks(msg_id, acc, text, chunk_step).await
    }

    /// 调用真实模型并按其输出增量流式推送；出错时返回错误信息，由调用方决定回退。
    #[allow(clippy::too_many_arguments)]
    async fn stream_from_llm(
        &self,
        client: &Arc<dyn Llm>,
        model: &str,
        msg: &Message,
        role_id: &str,
        stage: &str,
        kind: Option<&str>,
        extra_context: &str,
    ) -> Result<String, String> {
        let system = agents::instruction_for(role_id);
        // 注入该角色自身的历史工作轨迹（历史为空时保持原提示词不变）。
        let history =
            crate::agent_history::build_agent_history(&self.pool, &self.session_id, role_id).await;
        let history_block = if history.trim().is_empty() {
            String::new()
        } else {
            format!("\n\n【你的历史工作】\n{history}")
        };
        let user_prompt = if extra_context.trim().is_empty() {
            format!(
                "用户需求：{}\n\n请以「{}」角色完成「{}」阶段，直接用简洁的中文输出结果（不超过 260 字），不要复述指令。{}",
                self.prompt,
                agent_label(role_id),
                stage_label(stage),
                history_block
            )
        } else {
            format!(
                "用户需求：{}\n\n前序产出摘要：\n{}\n\n请以「{}」角色完成「{}」阶段，直接用简洁的中文输出结果（不超过 260 字），不要复述指令。{}",
                self.prompt,
                extra_context,
                agent_label(role_id),
                stage_label(stage),
                history_block
            )
        };
        self.stream_llm_request(client, model, msg, system, &user_prompt, kind)
            .await
    }

    /// 把一条系统提示词 + 用户提示词发给模型，流式推送增量并落库。
    async fn stream_llm_request(
        &self,
        client: &Arc<dyn Llm>,
        model: &str,
        msg: &Message,
        system: &str,
        user_prompt: &str,
        kind: Option<&str>,
    ) -> Result<String, String> {
        let request = LlmRequest::new(
            model.to_string(),
            vec![
                Content::new("system").with_text(system),
                Content::new("user").with_text(user_prompt),
            ],
        );
        let deadline = tokio::time::Instant::now() + agents::LLM_REQUEST_TIMEOUT;
        let mut cancel = self.cancel.clone();
        let mut stream = {
            let mut last_err = String::new();
            let mut opened = None;
            for attempt in 0..2 {
                let generated = tokio::select! {
                    res = tokio::time::timeout_at(deadline, client.generate_content(request.clone(), true)) => match res {
                        Ok(Ok(stream)) => Ok(stream),
                        Ok(Err(err)) => Err(err.to_string()),
                        Err(_) => return Err(agents::llm_timeout_message()),
                    },
                    _ = wait_cancel(&mut cancel) => return Err("cancelled".to_string()),
                };
                match generated {
                    Ok(stream) => {
                        opened = Some(stream);
                        break;
                    }
                    Err(err) => {
                        last_err = err;
                        if attempt == 0 {
                            tracing::warn!("模型调用失败，重试一次：{last_err}");
                        }
                    }
                }
            }
            match opened {
                Some(stream) => stream,
                None => return Err(last_err),
            }
        };

        let mut acc = String::new();
        let mut chunk_step = 0usize;
        loop {
            let item = match tokio::time::timeout_at(deadline, stream.next()).await {
                Ok(Some(item)) => item,
                Ok(None) => break,
                Err(_) => {
                    let timeout_msg = agents::llm_timeout_message();
                    if acc.is_empty() {
                        return Err(timeout_msg);
                    }
                    self.append_message_note(
                        &msg.id,
                        &mut acc,
                        &format!("\n\n（{timeout_msg}，已保留已生成内容）"),
                    )
                    .await;
                    break;
                }
            };
            if self.is_cancelled() {
                return Err("cancelled".to_string());
            }
            let response = match item {
                Ok(r) => r,
                Err(err) => {
                    if acc.is_empty() {
                        return Err(err.to_string());
                    }
                    self.append_message_note(
                        &msg.id,
                        &mut acc,
                        "\n\n（模型输出中断，已保留已生成内容）",
                    )
                    .await;
                    break;
                }
            };
            let Some(content) = response.content else {
                continue;
            };
            for part in content.parts {
                match &part {
                    Part::Thinking { thinking, .. } => {
                        if thinking.is_empty() {
                            continue;
                        }
                        self.record_text_segment(&msg.id, "thinking", thinking)
                            .await;
                        self.emit(EngineEvent::ThinkingDelta {
                            message_id: msg.id.clone(),
                            delta: thinking.clone(),
                        })
                        .await;
                    }
                    Part::Text { text } => {
                        if text.is_empty() {
                            continue;
                        }
                        // 模型分片通常较长，这里再切成小块推送，保持与演示模式一致的流式观感。
                        for chunk in split_chunks(text, 4) {
                            if self.is_cancelled() {
                                return Err("cancelled".to_string());
                            }
                            acc.push_str(&chunk);
                            let _ = repo::save_message_progress(&self.pool, &msg.id, &acc).await;
                            self.record_text_segment(&msg.id, "message", &chunk).await;
                            self.emit(EngineEvent::MessageDelta {
                                message_id: msg.id.clone(),
                                delta: chunk,
                            })
                            .await;
                            let d = chunk_delay(self.delay_ms, chunk_step);
                            chunk_step += 1;
                            if d > 0 {
                                self.sleep_or_cancel(Duration::from_millis(d)).await;
                            }
                        }
                    }
                    _ => {}
                }
            }
        }
        if acc.trim().is_empty() {
            return Err("模型返回了空内容".to_string());
        }
        let kind = kind.map(str::to_string);
        let _ = repo::finish_message(&self.pool, &msg.id, &acc, "done", kind.as_deref()).await;
        self.emit(EngineEvent::MessageEnd {
            message_id: msg.id.clone(),
            kind,
        })
        .await;
        Ok(acc)
    }

    /// 带工具的模型调用循环：执行模型发起的 FunctionCall（list_files / read_file / write_file / run_command，
    /// 以及主控可用的 dispatch_agent 等），把结果以 FunctionResponse 回传模型继续推理，
    /// 直到模型不再调用工具或达到轮数上限。
    ///
    /// `split_after_dispatch` 仅追问阶段的主控调用传 `true`：当本轮确实发生过分派时，
    /// 最终无工具调用的答复写入新建的 lead 汇总消息（排在子 Agent 消息之后），工作消息只保留叙述与工具卡片；
    /// 未发生分派时行为与此前完全一致。
    ///
    /// 该函数会被 `dispatch_follow_up_agent` 递归调用（主控 → 子 Agent），因此装箱为 `Pin<Box<dyn Future>>` 打破 async 递归。
    #[allow(clippy::too_many_arguments)]
    fn stream_llm_with_tools<'a>(
        &'a self,
        client: &'a Arc<dyn Llm>,
        model: &'a str,
        msg: &'a Message,
        system: &'a str,
        user_prompt: &'a str,
        kind: Option<&'a str>,
        agent_id: &'a str,
        task_id: Option<&'a str>,
        tools: ToolDeclarations,
        split_after_dispatch: bool,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<String, String>> + Send + 'a>>
    {
        Box::pin(async move {
            let mut contents: Vec<Content> = vec![
                Content::new("system").with_text(system),
                Content::new("user").with_text(user_prompt),
            ];
            let mut tools_list: Vec<serde_json::Value> = Vec::new();
            let mut acc = String::new();
            // 当前活跃消息：AskUserQuestion 创建提问卡片后，后续输出会新建消息承载（active 置空后按需创建）。
            let mut active_msg: Option<Message> = Some(msg.clone());
            // 提问卡片之前那条消息的正文（若模型在提问后不再输出，用于返回已有内容）。
            let mut previous_acc = String::new();
            let mut tool_rounds = 0usize;
            let mut chunk_step = 0usize;
            let mut finished = false;
            let mut need_separator = false;
            let mut hit_tool_limit = false;
            // 工具执行受本次请求声明的工具集约束：只有声明过的工具才允许真正执行。
            // - 分派只有一层：仅当本次请求的工具集包含 `dispatch_agent`（主控追问）时才允许执行分派。
            //   子 Agent 的请求只声明 4 个会话工具，即使模型幻觉 / 被文件内容注入出同名 FunctionCall，
            //   也只能收到错误结果而不会递归分派。
            // - `AskUserQuestion` 同样只允许声明了该工具的主控请求调用。
            // - 其余会话工具（list_files / read_file / write_file / run_command）只允许声明过它们的请求执行；
            //   未声明的调用不执行、不生成工具卡片，只回错误 FunctionResponse（澄清阶段仅声明 `AskUserQuestion`，依赖此约束）。
            let can_dispatch = tools.contains_key("dispatch_agent");
            let can_ask_user = tools.contains_key("AskUserQuestion");
            // 分派后新建的主控汇总消息及其累积正文（仅 split_after_dispatch 且确实发生分派时使用）。
            let mut final_msg: Option<Message> = None;
            let mut final_acc = String::new();

            for _round in 0..agent_tools::MAX_TOOL_ROUNDS {
                if self.is_cancelled() {
                    return Ok(acc);
                }
                let mut request = LlmRequest::new(model.to_string(), contents.clone());
                request.tools = tools.clone();
                let deadline = tokio::time::Instant::now() + agents::LLM_REQUEST_TIMEOUT;
                let mut cancel = self.cancel.clone();
                let generated = tokio::select! {
                    res = tokio::time::timeout_at(deadline, client.generate_content(request, true)) => match res {
                        Ok(Ok(stream)) => Ok(stream),
                        Ok(Err(err)) => Err(err.to_string()),
                        Err(_) => Err(agents::llm_timeout_message()),
                    },
                    _ = wait_cancel(&mut cancel) => return Ok(acc),
                };
                let mut stream = match generated {
                    Ok(stream) => stream,
                    Err(err) => {
                        if acc.trim().is_empty() && tools_list.is_empty() {
                            return Err(err);
                        }
                        let active = self
                            .ensure_active_message(&mut active_msg, msg, kind)
                            .await?;
                        self.append_message_note(
                            &active.id,
                            &mut acc,
                            "\n\n（模型调用中断，已保留已生成内容）",
                        )
                        .await;
                        break;
                    }
                };
                let mut content_parts: Vec<Part> = Vec::new();
                let mut calls: Vec<(String, String, serde_json::Value, Option<String>)> =
                    Vec::new();
                let mut pending_text = String::new();
                // split_after_dispatch 模式下本轮文本先缓冲，待本轮是否发起工具调用确定后再决定写入哪条消息。
                let mut round_text = String::new();
                loop {
                    if self.is_cancelled() {
                        return Ok(acc);
                    }
                    let item = match tokio::time::timeout_at(deadline, stream.next()).await {
                        Ok(Some(item)) => item,
                        Ok(None) => break,
                        Err(_) => {
                            let timeout_msg = agents::llm_timeout_message();
                            if acc.trim().is_empty()
                                && tools_list.is_empty()
                                && pending_text.is_empty()
                            {
                                return Err(timeout_msg);
                            }
                            if split_after_dispatch && !round_text.is_empty() {
                                let active = self
                                    .ensure_active_message(&mut active_msg, msg, kind)
                                    .await?;
                                if self
                                    .flush_round_text(
                                        &active.id,
                                        &mut acc,
                                        &round_text,
                                        &mut need_separator,
                                        &mut chunk_step,
                                    )
                                    .await
                                {
                                    return Ok(acc);
                                }
                                round_text.clear();
                            }
                            let active = self
                                .ensure_active_message(&mut active_msg, msg, kind)
                                .await?;
                            self.append_message_note(
                                &active.id,
                                &mut acc,
                                &format!("\n\n（{timeout_msg}，已保留已生成内容）"),
                            )
                            .await;
                            break;
                        }
                    };
                    let response = match item {
                        Ok(response) => response,
                        Err(err) => {
                            if acc.trim().is_empty()
                                && tools_list.is_empty()
                                && pending_text.is_empty()
                            {
                                return Err(err.to_string());
                            }
                            if split_after_dispatch && !round_text.is_empty() {
                                // 先把已缓冲的本轮文本写入工作消息，避免中断时丢失正文。
                                let active = self
                                    .ensure_active_message(&mut active_msg, msg, kind)
                                    .await?;
                                if self
                                    .flush_round_text(
                                        &active.id,
                                        &mut acc,
                                        &round_text,
                                        &mut need_separator,
                                        &mut chunk_step,
                                    )
                                    .await
                                {
                                    return Ok(acc);
                                }
                                round_text.clear();
                            }
                            let active = self
                                .ensure_active_message(&mut active_msg, msg, kind)
                                .await?;
                            self.append_message_note(
                                &active.id,
                                &mut acc,
                                "\n\n（模型输出中断，已保留已生成内容）",
                            )
                            .await;
                            break;
                        }
                    };
                    let Some(content) = response.content else {
                        continue;
                    };
                    for part in content.parts {
                        match &part {
                            Part::Text { text } => {
                                if text.is_empty() {
                                    continue;
                                }
                                pending_text.push_str(text);
                                if split_after_dispatch {
                                    // 缓冲本轮文本，轮次结束后再决定写入工作消息还是新建的汇总消息。
                                    round_text.push_str(text);
                                } else {
                                    let active = self
                                        .ensure_active_message(&mut active_msg, msg, kind)
                                        .await?;
                                    if need_separator && !acc.is_empty() {
                                        acc.push_str("\n\n");
                                        let _ = repo::save_message_progress(
                                            &self.pool, &active.id, &acc,
                                        )
                                        .await;
                                        self.record_text_segment(&active.id, "message", "\n\n")
                                            .await;
                                        self.emit(EngineEvent::MessageDelta {
                                            message_id: active.id.clone(),
                                            delta: "\n\n".to_string(),
                                        })
                                        .await;
                                        need_separator = false;
                                    }
                                    if self
                                        .stream_text_chunks(
                                            &active.id,
                                            &mut acc,
                                            text,
                                            &mut chunk_step,
                                        )
                                        .await
                                    {
                                        return Ok(acc);
                                    }
                                }
                                content_parts.push(part);
                            }
                            Part::Thinking { thinking, .. } => {
                                if thinking.is_empty() {
                                    continue;
                                }
                                let active = self
                                    .ensure_active_message(&mut active_msg, msg, kind)
                                    .await?;
                                self.record_text_segment(&active.id, "thinking", thinking)
                                    .await;
                                self.emit(EngineEvent::ThinkingDelta {
                                    message_id: active.id.clone(),
                                    delta: thinking.clone(),
                                })
                                .await;
                                content_parts.push(part);
                            }
                            Part::FunctionCall {
                                name,
                                args,
                                id,
                                thought_signature,
                            } => {
                                let call_id = id.clone().unwrap_or_else(|| new_id("call"));
                                calls.push((
                                    call_id,
                                    name.clone(),
                                    args.clone(),
                                    thought_signature.clone(),
                                ));
                                content_parts.push(part);
                            }
                            _ => {}
                        }
                    }
                }
                if calls.is_empty() {
                    if split_after_dispatch {
                        let dispatched = self.dispatches.load(Ordering::SeqCst) > 0;
                        if dispatched && !round_text.trim().is_empty() {
                            // 已发生分派：最终答复写入新建的 lead 汇总消息（排在子 Agent 消息之后）。
                            let summary_msg = self
                                .start_message_full(
                                    "agent",
                                    Some("lead"),
                                    Some("normal"),
                                    None,
                                    Some(&self.run_id),
                                    None,
                                    None,
                                    None,
                                    "",
                                    "streaming",
                                )
                                .await
                                .map_err(|e| e.to_string())?;
                            if self
                                .stream_text_chunks(
                                    &summary_msg.id,
                                    &mut final_acc,
                                    &round_text,
                                    &mut chunk_step,
                                )
                                .await
                            {
                                return Ok(acc);
                            }
                            let _ = repo::finish_message(
                                &self.pool,
                                &summary_msg.id,
                                &final_acc,
                                "done",
                                Some("normal"),
                            )
                            .await;
                            self.emit(EngineEvent::MessageEnd {
                                message_id: summary_msg.id.clone(),
                                kind: Some("normal".to_string()),
                            })
                            .await;
                            final_msg = Some(summary_msg);
                        } else if !round_text.is_empty() {
                            // 未发生分派：正文写入当前活跃消息（AskUserQuestion 之后为新消息）。
                            let active = self
                                .ensure_active_message(&mut active_msg, msg, kind)
                                .await?;
                            if self
                                .flush_round_text(
                                    &active.id,
                                    &mut acc,
                                    &round_text,
                                    &mut need_separator,
                                    &mut chunk_step,
                                )
                                .await
                            {
                                return Ok(acc);
                            }
                        }
                    }
                    finished = true;
                    break;
                }
                if split_after_dispatch && !round_text.is_empty() {
                    // 本轮发起了工具调用：先把叙述文本写入当前活跃消息（工具卡片保持同消息），再执行工具调用。
                    let active = self
                        .ensure_active_message(&mut active_msg, msg, kind)
                        .await?;
                    if self
                        .flush_round_text(
                            &active.id,
                            &mut acc,
                            &round_text,
                            &mut need_separator,
                            &mut chunk_step,
                        )
                        .await
                    {
                        return Ok(acc);
                    }
                }
                contents.push(Content {
                    role: "model".to_string(),
                    parts: content_parts,
                });
                for (call_id, name, args, _) in calls {
                    if self.is_cancelled() {
                        return Ok(acc);
                    }
                    if tool_rounds >= agent_tools::MAX_TOOL_CALLS {
                        // 超出总次数上限：不再执行，直接结束工具循环并给出明确终止提示。
                        hit_tool_limit = true;
                        break;
                    }
                    tool_rounds += 1;
                    // `AskUserQuestion` 以独立提问卡片呈现，不写入主控消息的工具卡片 / 分段，也不发 tool_update。
                    let is_ask_user = name == "AskUserQuestion";
                    let declared = tools.contains_key(&name);
                    // 只有声明过的工具才生成工具卡片；未声明的调用（包括子 Agent / 澄清阶段幻觉的
                    // dispatch_agent）不执行、不生成任何工具卡片，只回错误结果。
                    let has_card = !is_ask_user && declared;
                    let mut tool = serde_json::Value::Null;
                    if has_card {
                        let active = self
                            .ensure_active_message(&mut active_msg, msg, kind)
                            .await?;
                        let action = agent_tools::action_label(&name);
                        let target = agent_tools::target_for(&name, &args);
                        let input = agent_tools::input_preview(&name, &args);
                        tool = serde_json::json!({
                            "id": new_id("tool"),
                            "name": name.clone(),
                            "action": action,
                            "target": target,
                            "input": input,
                            "status": "running",
                            "started_at": now_iso(),
                        });
                        tools_list.push(tool.clone());
                        let _ = repo::save_message_tools(
                            &self.pool,
                            &active.id,
                            &serde_json::Value::Array(tools_list.clone()),
                        )
                        .await;
                        self.record_tool_segment(&active.id, &tool).await;
                        self.emit(EngineEvent::ToolUpdate {
                            message_id: active.id.clone(),
                            tool: tool.clone(),
                        })
                        .await;
                        self.pause(8).await;
                    }
                    let result = if name == "dispatch_agent" {
                        if can_dispatch {
                            self.dispatch_follow_up_agent(&args).await
                        } else {
                            agent_tools::ToolResult {
                            ok: false,
                            events: vec![],
                            output: "只有主控可以在追问阶段调用 dispatch_agent；子 Agent 不能再次分派，请直接完成任务并输出结果".into(),
                        }
                        }
                    } else if is_ask_user {
                        if can_ask_user {
                            self.ask_user_question(&args, &self.run_id).await
                        } else {
                            agent_tools::ToolResult {
                            ok: false,
                            events: vec![],
                            output: "只有主控可以调用 AskUserQuestion；当前请求未声明该工具，请直接完成任务并输出结果".into(),
                        }
                        }
                    } else if declared {
                        agent_tools::execute(
                            &self.pool,
                            &self.config,
                            self.runtime,
                            &self.session_id,
                            agent_id,
                            task_id,
                            &name,
                            &args,
                        )
                        .await
                    } else {
                        agent_tools::ToolResult {
                            ok: false,
                            events: vec![],
                            output: format!("当前请求未声明工具 {name}，请只使用已声明的工具"),
                        }
                    };
                    if self.is_cancelled() {
                        return Ok(acc);
                    }
                    for event in result.events {
                        self.emit(event).await;
                    }
                    if is_ask_user && result.ok {
                        // 提问卡片是独立消息：结束当前消息，后续输出由新消息承载（排在提问卡片之后）。
                        let old = self
                            .finish_active_message(&mut active_msg, &mut acc, kind)
                            .await;
                        if !old.is_empty() {
                            previous_acc = old;
                        }
                        tools_list.clear();
                        chunk_step = 0;
                    }
                    if has_card {
                        let active = self
                            .ensure_active_message(&mut active_msg, msg, kind)
                            .await?;
                        tool["status"] =
                            serde_json::json!(if result.ok { "done" } else { "error" });
                        tool["output"] = serde_json::json!(result.output);
                        tool["finished_at"] = serde_json::json!(now_iso());
                        if let Some(last) = tools_list.last_mut() {
                            *last = tool.clone();
                        }
                        let _ = repo::save_message_tools(
                            &self.pool,
                            &active.id,
                            &serde_json::Value::Array(tools_list.clone()),
                        )
                        .await;
                        self.record_tool_segment(&active.id, &tool).await;
                        self.emit(EngineEvent::ToolUpdate {
                            message_id: active.id.clone(),
                            tool,
                        })
                        .await;
                    }
                    contents.push(Content {
                        role: "function".to_string(),
                        parts: vec![Part::FunctionResponse {
                            function_response: FunctionResponseData::new(
                                name,
                                serde_json::json!({ "ok": result.ok, "output": result.output }),
                            ),
                            id: Some(call_id),
                            annotations: None,
                        }],
                    });
                }
                if tool_rounds >= agent_tools::MAX_TOOL_CALLS {
                    hit_tool_limit = true;
                }
                if hit_tool_limit {
                    break;
                }
                need_separator = true;
            }
            if self.is_cancelled() {
                return Ok(acc);
            }
            if !finished {
                let reason = if hit_tool_limit {
                    format!(
                        "已达到工具调用次数上限（{} 次），已停止继续调用工具",
                        agent_tools::MAX_TOOL_CALLS
                    )
                } else {
                    format!(
                        "已达到最大工具调用轮数（{} 轮），已停止继续调用工具",
                        agent_tools::MAX_TOOL_ROUNDS
                    )
                };
                tracing::warn!("{reason}");
                let _ = self
                    .emit(EngineEvent::Warning {
                        message: format!("工具调用已终止：{reason}，已输出当前结果"),
                    })
                    .await;
                if !acc.trim().is_empty() && !acc.ends_with('\n') {
                    acc.push('\n');
                }
                let note = format!("\n\n> 工具调用已终止：{reason}。以上为已完成的工具调用结果。");
                acc.push_str(&note);
                let active = self
                    .ensure_active_message(&mut active_msg, msg, kind)
                    .await?;
                let _ = repo::save_message_progress(&self.pool, &active.id, &acc).await;
                self.record_text_segment(&active.id, "message", &note).await;
                self.emit(EngineEvent::MessageDelta {
                    message_id: active.id.clone(),
                    delta: note,
                })
                .await;
            }
            // 分派后最终答复在新建汇总消息里；工作消息可能只有工具卡片（正文为空）。
            let answer_is_empty = match &final_msg {
                Some(_) => final_acc.trim().is_empty(),
                None => {
                    active_msg.is_some() && acc.trim().is_empty() && previous_acc.trim().is_empty()
                }
            };
            if answer_is_empty {
                return Err("模型返回了空内容".to_string());
            }
            let kind_owned = kind.map(str::to_string);
            if let Some(active) = active_msg.take() {
                let _ = repo::finish_message(
                    &self.pool,
                    &active.id,
                    &acc,
                    "done",
                    kind_owned.as_deref(),
                )
                .await;
                self.emit(EngineEvent::MessageEnd {
                    message_id: active.id,
                    kind: kind_owned,
                })
                .await;
            }
            if final_msg.is_some() {
                return Ok(final_acc);
            }
            Ok(if acc.trim().is_empty() {
                previous_acc
            } else {
                acc
            })
        })
    }

    /// 执行主控发起的 `dispatch_agent`：建任务 → 发指派卡片 → 创建子 Agent 嵌套消息 →
    /// 以 4 个会话工具调用子 Agent 处理追加任务 → 收尾并把结果返回给主控。
    async fn dispatch_follow_up_agent(&self, args: &serde_json::Value) -> agent_tools::ToolResult {
        let role = args
            .get("agent")
            .and_then(serde_json::Value::as_str)
            .unwrap_or("")
            .trim()
            .to_string();
        let title = args
            .get("title")
            .and_then(serde_json::Value::as_str)
            .unwrap_or("")
            .trim()
            .to_string();
        let detail = args
            .get("description")
            .and_then(serde_json::Value::as_str)
            .unwrap_or("")
            .trim()
            .to_string();
        if !matches!(role.as_str(), "research" | "writer" | "coder" | "reviewer") {
            return agent_tools::ToolResult {
                ok: false,
                events: vec![],
                output: format!(
                    "未知子 Agent 角色：{role}（可用：research / writer / coder / reviewer）"
                ),
            };
        }
        if title.is_empty() || detail.is_empty() {
            return agent_tools::ToolResult {
                ok: false,
                events: vec![],
                output: "缺少 title 或 description 参数".into(),
            };
        }
        let n = self.dispatches.fetch_add(1, Ordering::SeqCst) + 1;
        if n > agent_tools::MAX_DISPATCHES {
            return agent_tools::ToolResult {
                ok: false,
                events: vec![],
                output: format!("已达到追问分派上限（{} 次）", agent_tools::MAX_DISPATCHES),
            };
        }
        // 1) 建任务（in_progress）
        let seq = repo::next_task_seq(&self.pool, &self.session_id)
            .await
            .unwrap_or(1);
        let now = now_iso();
        let task = Task {
            id: format!("tsk_{}_fu{}", self.run_id, n),
            session_id: self.session_id.clone(),
            seq,
            title: title.clone(),
            description: detail.clone(),
            assignee_agent_id: role.clone(),
            status: "in_progress".into(),
            result: None,
            created_at: now.clone(),
            updated_at: now,
        };
        if let Err(err) = repo::insert_task(&self.pool, &task).await {
            return agent_tools::ToolResult {
                ok: false,
                events: vec![],
                output: format!("创建任务失败：{err}"),
            };
        }
        self.emit(EngineEvent::TaskUpdate { task: task.clone() })
            .await;
        // 2) 指派卡片
        let assign = match self
            .open_assignment(&role, &title, &detail, Some(&task.id), &self.run_id)
            .await
        {
            Ok(m) => m,
            Err(err) => {
                return agent_tools::ToolResult {
                    ok: false,
                    events: vec![],
                    output: format!("发指派卡片失败：{err}"),
                };
            }
        };
        // 3) 嵌套消息
        let msg = match self
            .start_message_full(
                "agent",
                Some(&role),
                Some("normal"),
                Some(&task.id),
                Some(&self.run_id),
                None,
                None,
                Some(&assign.id),
                "",
                "streaming",
            )
            .await
        {
            Ok(m) => m,
            Err(err) => {
                return agent_tools::ToolResult {
                    ok: false,
                    events: vec![],
                    output: format!("创建子 Agent 消息失败：{err}"),
                };
            }
        };
        // 4-6) 组装提示词并调用子 Agent（仅 4 个会话工具）
        let history =
            crate::agent_history::build_agent_history(&self.pool, &self.session_id, &role).await;
        let system = format!(
            "{}\n\n你现在被主控在追问阶段分派处理一项追加任务。你可以使用工具：list_files / read_file 查看工作区文件，write_file 创建或修改文件，run_command 在会话沙箱容器中执行命令（受终端白名单限制）。修改文件后请用 run_command 验证。不要再次分派；如果缺少关键信息，把疑问写进结果由主控决定是否询问用户。",
            agents::instruction_for(&role)
        );
        let history_block = if history.trim().is_empty() {
            String::new()
        } else {
            format!("\n\n【你的历史工作】\n{history}")
        };
        let user = format!(
            "【用户当前追问】\n{}\n\n【主控分派的任务】\n标题：{}\n说明：{}{}",
            self.prompt, title, detail, history_block
        );
        let outcome = match &self.backend {
            TextBackend::Llm { client, model } => {
                match self
                    .stream_llm_with_tools(
                        client,
                        model,
                        &msg,
                        &system,
                        &user,
                        Some("normal"),
                        &role,
                        Some(&task.id),
                        agent_tools::declarations(),
                        false,
                    )
                    .await
                {
                    Ok(text) => text,
                    Err(err) => {
                        if self.is_cancelled() {
                            self.abort_dispatched_task(&task, &assign, &msg).await;
                            return agent_tools::ToolResult {
                                ok: false,
                                events: vec![],
                                output: "已取消".into(),
                            };
                        }
                        tracing::warn!("追问分派子 Agent 失败，回退演示文案：{err}");
                        self.emit(EngineEvent::Warning {
                            message: format!("子 Agent「{title}」处理失败，已回退演示文案：{err}"),
                        })
                        .await;
                        let stage = match role.as_str() {
                            "research" => "research",
                            "writer" => "writer",
                            "coder" => "coder",
                            _ => "review",
                        };
                        let fallback = mock::stage_text(&role, stage, &self.prompt, &detail);
                        self.stream_text(&msg, &fallback, Some("normal")).await
                    }
                }
            }
            TextBackend::Mock => {
                let stage = match role.as_str() {
                    "research" => "research",
                    "writer" => "writer",
                    "coder" => "coder",
                    _ => "review",
                };
                let text = mock::stage_text(&role, stage, &self.prompt, &detail);
                self.stream_text(&msg, &text, Some("normal")).await
            }
        };
        // 取消信号直接终止：`stream_llm_with_tools` 在取消时返回 `Ok(累积文本)`（可能为空），
        // 因此必须在收尾前显式检查，避免把已取消的任务 / 指派卡片误标为 done 并把空结果写入历史。
        if self.is_cancelled() {
            self.abort_dispatched_task(&task, &assign, &msg).await;
            return agent_tools::ToolResult {
                ok: false,
                events: vec![],
                output: "已取消".into(),
            };
        }
        // 7) 收尾
        let _ = repo::update_task(
            &self.pool,
            &task.id,
            UpdateTask {
                title: None,
                description: None,
                assignee_agent_id: None,
                status: Some("done".into()),
                result: Some(outcome.clone()),
            },
        )
        .await;
        if let Ok(updated) = repo::get_task(&self.pool, &task.id).await {
            self.emit(EngineEvent::TaskUpdate { task: updated }).await;
        }
        self.close_assignment(&assign).await;
        agent_tools::ToolResult {
            ok: true,
            events: vec![],
            output: clip_text(&outcome, 4000),
        }
    }

    /// 取消分派后的状态回收：子 Agent 消息以 error 收尾（保留已生成的片段），任务回落为 `pending`
    /// 并记录「已取消」，指派卡片标记为 `cancelled`。避免取消时仍把任务 / 卡片标成 done，
    /// 或让子 Agent 消息永久停留在 `streaming`、被后续追问的历史上下文误读。
    async fn abort_dispatched_task(&self, task: &Task, assign: &Message, msg: &Message) {
        // 1) 子 Agent 嵌套消息收尾，保留已保存的片段内容。
        let partial = repo::get_message(&self.pool, &msg.id)
            .await
            .map(|m| m.content)
            .unwrap_or_default();
        let _ = repo::finish_message(&self.pool, &msg.id, &partial, "error", Some("normal")).await;
        self.emit(EngineEvent::MessageEnd {
            message_id: msg.id.clone(),
            kind: Some("normal".to_string()),
        })
        .await;
        // 2) 任务回落为 pending（与 recover_after_failure 的回收约定一致），并写明取消原因。
        if let Ok(updated) = repo::update_task(
            &self.pool,
            &task.id,
            UpdateTask {
                title: None,
                description: None,
                assignee_agent_id: None,
                status: Some("pending".into()),
                result: Some("已取消".into()),
            },
        )
        .await
        {
            self.emit(EngineEvent::TaskUpdate { task: updated }).await;
        }
        // 3) 指派卡片标记为 cancelled（不标 done，避免误读为已完成）。
        if let Some(mut assignment) = assign.assignment.clone() {
            assignment["status"] = serde_json::json!("cancelled");
            let _ = repo::save_message_assignment(&self.pool, &assign.id, &assignment).await;
            self.emit(EngineEvent::AssignmentUpdate {
                message_id: assign.id.clone(),
                assignment,
            })
            .await;
        }
    }

    /// 真实模型首轮规划前的按需澄清：主控仅在需求存在关键歧义时调用 `AskUserQuestion`，
    /// 把收集到的逐题答案汇总为确认方向文本（未提问时返回空串）。
    async fn clarify_before_plan(&self, client: &Arc<dyn Llm>, model: &str) -> String {
        self.asked_outputs
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clear();
        self.asks.store(0, Ordering::SeqCst);
        self.ask_limit
            .store(agent_tools::MAX_ASK_USER, Ordering::SeqCst);
        let system = format!(
            "{}\n\n【需求澄清阶段】在拆解任务前，如果需求存在确实影响方案的关键歧义，可调用 AskUserQuestion（每次 1-4 个问题，最多 2 次提问）；如果信息足够明确，不要提问，直接回复“可以开始拆解”。不要为了确认而确认。",
            agents::instruction_for("lead")
        );
        let user = format!("用户需求：{}", self.prompt);
        let msg = match self
            .start_message(
                "agent",
                Some("lead"),
                Some("normal"),
                None,
                Some(&self.run_id),
                None,
                "",
                "streaming",
            )
            .await
        {
            Ok(m) => m,
            Err(err) => {
                tracing::warn!("创建需求澄清消息失败，直接开始拆解：{err}");
                return String::new();
            }
        };
        let tools = agent_tools::clarify_lead_declarations();
        if let Err(err) = self
            .stream_llm_with_tools(
                client,
                model,
                &msg,
                &system,
                &user,
                Some("normal"),
                "lead",
                None,
                tools,
                false,
            )
            .await
        {
            // 澄清调用失败不阻塞后续规划：收尾消息避免停留在 streaming，并按未提问继续。
            if self.is_cancelled() {
                return String::new();
            }
            tracing::warn!("需求澄清阶段模型调用失败，直接开始拆解：{err}");
            let _ = repo::finish_message(&self.pool, &msg.id, "", "done", Some("normal")).await;
            self.emit(EngineEvent::MessageEnd {
                message_id: msg.id.clone(),
                kind: Some("normal".to_string()),
            })
            .await;
        }
        let outputs = self
            .asked_outputs
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
        outputs.join("\n")
    }

    /// 评审后的修复决策：主控在需要时通过 `AskUserQuestion` 向用户确认是否立即修复，
    /// 最终输出 `{"action":"fix"|"skip","note":"..."}`；返回 `skip_fix`
    /// （`true` 跳过修复复检，`false` 走原有 coder 修复 + reviewer 复检）。
    ///
    /// 该阶段不创建可见消息、不流式输出决策文本（避免原始决策 JSON 进入时间线 / 导出 / 追问历史），
    /// 直接运行无副作用的工具循环：仅声明 `AskUserQuestion`（最多 1 次，由 `ask_user_question`
    /// 自行发布提问卡片），其余工具调用只向模型返回错误结果。模型调用或解析失败时广播 warning
    /// 并按默认修复继续。
    async fn decide_after_review(
        &self,
        client: &Arc<dyn Llm>,
        model: &str,
        review_result: &str,
        review_context: &str,
    ) -> bool {
        let system = format!(
            "{}\n\n【评审后的修复决策】评审已完成。如果存在需要用户取舍的待改进项，可调用一次 AskUserQuestion 向用户确认是否立即修复；确认后（或不提问）最终只输出一个 JSON 对象：{{\"action\":\"fix\"|\"skip\",\"note\":\"...\"}}。action=fix 表示安排编码 Agent 修复并复检，skip 表示暂不修复。",
            agents::instruction_for("lead")
        );
        let user = format!(
            "用户需求：{}\n\n评审结论：\n{}\n\n前序产出摘要：\n{}",
            self.prompt,
            clip_text(review_result, 1200),
            clip_text(review_context, 800)
        );
        self.asks.store(0, Ordering::SeqCst);
        // 评审后决策循环最多只允许 1 次提问。
        self.ask_limit.store(1, Ordering::SeqCst);
        self.asked_outputs
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clear();
        let tools = agent_tools::clarify_lead_declarations();
        let mut contents: Vec<Content> = vec![
            Content::new("system").with_text(system),
            Content::new("user").with_text(user),
        ];
        let mut text_acc = String::new();
        let decision = async {
            for _round in 0..agent_tools::MAX_TOOL_ROUNDS {
                if self.is_cancelled() {
                    return Err("已取消".to_string());
                }
                let mut request = LlmRequest::new(model.to_string(), contents.clone());
                request.tools = tools.clone();
                let deadline = tokio::time::Instant::now() + agents::LLM_REQUEST_TIMEOUT;
                let mut cancel = self.cancel.clone();
                let generated = tokio::select! {
                    res = tokio::time::timeout_at(deadline, client.generate_content(request, true)) => match res {
                        Ok(Ok(stream)) => Ok(stream),
                        Ok(Err(err)) => Err(err.to_string()),
                        Err(_) => Err(agents::llm_timeout_message()),
                    },
                    _ = wait_cancel(&mut cancel) => return Err("已取消".to_string()),
                };
                let mut stream = generated?;
                let mut content_parts: Vec<Part> = Vec::new();
                let mut calls: Vec<(String, String, serde_json::Value)> = Vec::new();
                loop {
                    if self.is_cancelled() {
                        return Err("已取消".to_string());
                    }
                    let item = match tokio::time::timeout_at(deadline, stream.next()).await {
                        Ok(Some(item)) => item,
                        Ok(None) => break,
                        Err(_) => return Err(agents::llm_timeout_message()),
                    };
                    let response = item.map_err(|e| e.to_string())?;
                    let Some(content) = response.content else {
                        continue;
                    };
                    for part in content.parts {
                        match &part {
                            Part::Text { text } => {
                                if text.is_empty() {
                                    continue;
                                }
                                text_acc.push_str(text);
                                content_parts.push(part);
                            }
                            Part::FunctionCall { name, args, id, .. } => {
                                let call_id = id.clone().unwrap_or_else(|| new_id("call"));
                                calls.push((call_id, name.clone(), args.clone()));
                                content_parts.push(part);
                            }
                            _ => {}
                        }
                    }
                }
                if calls.is_empty() {
                    return Ok(text_acc);
                }
                contents.push(Content {
                    role: "model".to_string(),
                    parts: content_parts,
                });
                for (call_id, name, args) in calls {
                    if self.is_cancelled() {
                        return Err("已取消".to_string());
                    }
                    let result = if name == "AskUserQuestion" {
                        self.ask_user_question(&args, &self.run_id).await
                    } else {
                        agent_tools::ToolResult {
                            ok: false,
                            events: vec![],
                            output: format!(
                                "当前阶段只允许调用 AskUserQuestion，请勿调用未声明的工具 {name}"
                            ),
                        }
                    };
                    contents.push(Content {
                        role: "function".to_string(),
                        parts: vec![Part::FunctionResponse {
                            function_response: FunctionResponseData::new(
                                name,
                                serde_json::json!({ "ok": result.ok, "output": result.output }),
                            ),
                            id: Some(call_id),
                            annotations: None,
                        }],
                    });
                }
            }
            Err(format!(
                "已达到最大工具调用轮数（{} 轮）",
                agent_tools::MAX_TOOL_ROUNDS
            ))
        }
        .await;
        let text = match decision {
            Ok(text) => text,
            Err(err) => {
                if self.is_cancelled() {
                    return false;
                }
                tracing::warn!("评审后修复决策失败，按默认修复继续：{err}");
                let _ = self
                    .emit(EngineEvent::Warning {
                        message: format!("评审后修复决策失败，已按默认修复继续：{err}"),
                    })
                    .await;
                return false;
            }
        };
        let Some(json) = planner::extract_json_object(&text) else {
            tracing::warn!("评审后修复决策不是 JSON，按默认修复继续");
            let _ = self
                .emit(EngineEvent::Warning {
                    message: "评审后修复决策解析失败，已按默认修复继续".into(),
                })
                .await;
            return false;
        };
        #[derive(serde::Deserialize)]
        struct Decision {
            action: String,
        }
        match serde_json::from_str::<Decision>(json) {
            Ok(d) if d.action.trim().eq_ignore_ascii_case("skip") => true,
            Ok(d) if d.action.trim().eq_ignore_ascii_case("fix") => false,
            _ => {
                let _ = self
                    .emit(EngineEvent::Warning {
                        message: "评审后修复决策无效，已按默认修复继续".into(),
                    })
                    .await;
                false
            }
        }
    }

    /// 多轮追问：结合历史对话与已产出文件，由主控直接回答；简单问题直接回复，
    /// 需要子 Agent 参与时可按需调用 `dispatch_agent` 分派（不重跑整套提问 / 拆解流程）。
    async fn stream_follow_up(&self, msg: &Message, history: &str) -> String {
        match &self.backend {
            TextBackend::Llm { client, model } => {
                let system = format!(
                    "{}\n\n这是同一会话中的后续追问。请结合历史对话与已产出文件直接回答用户，不要重新执行整套提问确认与任务拆解流程；简单问题直接回复即可，如果用户需要修改代码、运行验证、写文档或需要评审，请按需调用 dispatch_agent 把任务分派给对应的子 Agent（每次追问最多分派 3 次），等子 Agent 返回结果后再向用户汇总最终答复；如果缺少确实影响答复的关键信息，可以调用 AskUserQuestion 向用户确认（每次追问最多 2 次），不要为了确认而确认。\n你可以使用工具完成用户请求：list_files / read_file 查看工作区文件，write_file 创建或修改文件，run_command 在会话沙箱容器中执行命令（受终端白名单限制）。修改文件后请用 run_command 验证，并在最终回复中说明改动与结果。",
                    agents::instruction_for("lead")
                );
                match self
                    .stream_llm_with_tools(
                        client,
                        model,
                        msg,
                        &system,
                        history,
                        Some("normal"),
                        "lead",
                        None,
                        agent_tools::follow_up_lead_declarations(),
                        true,
                    )
                    .await
                {
                    Ok(text) => text,
                    Err(err) => {
                        if self.is_cancelled() {
                            return String::new();
                        }
                        tracing::warn!("真实模型处理追问失败，回退演示文案：{err}");
                        let _ = self
                            .emit(EngineEvent::Warning {
                                message: format!("模型处理追问失败，已回退演示文案：{err}"),
                            })
                            .await;
                        let fallback = self.mock_follow_up_text();
                        self.stream_text(msg, &fallback, Some("normal")).await
                    }
                }
            }
            TextBackend::Mock => {
                let fallback = self.mock_follow_up_text();
                self.stream_text(msg, &fallback, Some("normal")).await
            }
        }
    }

    fn mock_follow_up_text(&self) -> String {
        format!(
            "已收到你的后续消息：「{}」。我会沿用上一轮协作的上下文继续与你讨论，不会重新执行整套拆解与分派流程；你可以继续追问细节，或指出需要调整的方案与文件。",
            mock::truncate_chars(&self.prompt, 120)
        )
    }

    /// 生成并流式输出一个阶段的文本，返回最终完整内容（用于任务结果与汇总）。
    async fn stream_stage(
        &self,
        msg: &Message,
        role_id: &str,
        stage: &str,
        kind: Option<&str>,
        extra_context: &str,
    ) -> String {
        if let TextBackend::Llm { client, model } = &self.backend {
            match self
                .stream_from_llm(client, model, msg, role_id, stage, kind, extra_context)
                .await
            {
                Ok(text) => return text,
                Err(err) => {
                    if self.is_cancelled() {
                        return String::new();
                    }
                    tracing::warn!("真实模型调用失败（阶段 {stage}），回退到演示文案：{err}");
                    // 阶段级失败不是致命错误：发出非终止的 warning，并继续输出演示文案完成本轮。
                    let _ = self
                        .emit(EngineEvent::Warning {
                            message: format!("模型调用失败，已回退到演示文案：{err}"),
                        })
                        .await;
                    let fallback = mock::stage_text(role_id, stage, &self.prompt, extra_context);
                    return self.stream_text(msg, &fallback, kind).await;
                }
            }
        }
        let text = mock::stage_text(role_id, stage, &self.prompt, extra_context);
        self.stream_text(msg, &text, kind).await
    }

    async fn update_task(
        &mut self,
        idx: usize,
        status: &str,
        result: Option<String>,
    ) -> Result<(), AppError> {
        let id = self.tasks[idx].id.clone();
        let updated = repo::update_task(
            &self.pool,
            &id,
            UpdateTask {
                title: None,
                description: None,
                assignee_agent_id: None,
                status: Some(status.to_string()),
                result,
            },
        )
        .await?;
        self.tasks[idx] = updated.clone();
        self.emit(EngineEvent::TaskUpdate { task: updated }).await;
        Ok(())
    }
}

fn substitute_placeholders(text: &str, replacements: &[(String, String)]) -> String {
    let mut out = text.to_string();
    for (from, to) in replacements {
        if !from.is_empty() && from != to {
            out = out.replace(from, to);
        }
    }
    out
}

fn substitute_in_value(value: &mut serde_json::Value, replacements: &[(String, String)]) {
    match value {
        serde_json::Value::String(s) => *s = substitute_placeholders(s, replacements),
        serde_json::Value::Array(items) => {
            for item in items {
                substitute_in_value(item, replacements);
            }
        }
        serde_json::Value::Object(map) => {
            for item in map.values_mut() {
                substitute_in_value(item, replacements);
            }
        }
        _ => {}
    }
}

/// 把演示工具规格里写死的默认产物路径 / 名称替换为任务计划里的实际文件，
/// 并让检查命令与编码产物的语言匹配（`.py` → py_compile，`.js` → node --check）。
fn adapt_tool_specs(specs: &mut [mock::ToolSpec], plans: &[mock::TaskPlan]) {
    const DEFAULTS: [(&str, &str, usize); 5] = [
        ("调研报告.md", "docs/调研报告.md", 0),
        ("协作方案说明.md", "docs/协作方案说明.md", 1),
        ("api-contract.rs", "rust-backend/src/models.rs", 2),
        ("评审报告.md", "docs/评审报告.md", 3),
        ("src/lib/types.ts", "src/lib/types.ts", 2),
    ];
    let mut replacements: Vec<(String, String)> = Vec::new();
    let mut coder_path = String::new();
    for (default_name, default_path, idx) in DEFAULTS {
        let Some(d) = plans.get(idx).and_then(|p| p.deliverable.as_ref()) else {
            continue;
        };
        if idx == 2 {
            coder_path = d.path.clone();
        }
        replacements.push((default_path.to_string(), d.path.clone()));
        if default_name != default_path {
            replacements.push((default_name.to_string(), d.name.clone()));
        }
    }
    let check_command = match coder_path
        .rsplit('.')
        .next()
        .unwrap_or("")
        .to_ascii_lowercase()
        .as_str()
    {
        "py" => Some(format!("python3 -m py_compile '{}'", coder_path)),
        "js" | "mjs" | "cjs" => Some(format!("node --check '{}'", coder_path)),
        _ => None,
    };
    for spec in specs.iter_mut() {
        spec.target = substitute_placeholders(&spec.target, &replacements);
        spec.note = substitute_placeholders(&spec.note, &replacements);
        spec.output = substitute_placeholders(&spec.output, &replacements);
        substitute_in_value(&mut spec.input, &replacements);
        if let Some(cmd) = &check_command
            && (spec.name == "run_tests" || spec.name == "run_lint")
        {
            spec.target = cmd.clone();
            if let Some(obj) = spec.input.as_object_mut()
                && obj.contains_key("command")
            {
                obj.insert(
                    "command".to_string(),
                    serde_json::Value::String(cmd.clone()),
                );
            }
        }
    }
}

fn clip_text(text: &str, max_chars: usize) -> String {
    if text.chars().count() <= max_chars {
        text.to_string()
    } else {
        let mut clipped: String = text.chars().take(max_chars).collect();
        clipped.push('…');
        clipped
    }
}

/// 构造多轮追问的历史上下文：历史对话 + 已产出文件摘要与内容片段 + 任务列表 + 最新用户消息。
async fn build_follow_up_history(ctx: &RunContext, current_user_msg_id: &str) -> String {
    let mut sections: Vec<String> = Vec::new();
    let messages = repo::list_messages(&ctx.pool, &ctx.session_id)
        .await
        .unwrap_or_default();
    let mut dialog: Vec<String> = Vec::new();
    for m in messages.iter().filter(|m| m.id != current_user_msg_id) {
        // 提问卡片正文可能为空（AskUserQuestion 落库形态），需按 question 载荷生成摘要，不能被空正文过滤掉。
        if m.content.trim().is_empty() && m.kind.as_deref() != Some("question") {
            continue;
        }
        match m.role.as_str() {
            "user" => dialog.push(format!("用户：{}", clip_text(&m.content, 300))),
            "agent" if m.kind.as_deref() == Some("question") => {
                if let Some(summary) = m
                    .question
                    .as_ref()
                    .and_then(crate::ask_user::summarize_question_for_history)
                {
                    dialog.push(format!("主控提问：{}", clip_text(&summary, 300)));
                }
            }
            "agent"
                if matches!(
                    m.kind.as_deref(),
                    None | Some("normal") | Some("summary") | Some("dispatch")
                ) =>
            {
                let name = m.agent_id.as_deref().map(agent_label).unwrap_or("Agent");
                dialog.push(format!("{name}：{}", clip_text(&m.content, 400)));
            }
            _ => {}
        }
    }
    if dialog.len() > 12 {
        dialog = dialog.split_off(dialog.len() - 12);
    }
    if !dialog.is_empty() {
        sections.push(format!("【历史对话】\n{}", dialog.join("\n")));
    }

    let files = repo::list_files(&ctx.pool, &ctx.session_id)
        .await
        .unwrap_or_default();
    if !files.is_empty() {
        let mut lines = vec!["【已产出文件】".to_string()];
        for f in files.iter().take(6) {
            lines.push(format!(
                "- {}（{}）：{}",
                f.path,
                f.summary,
                clip_text(&f.content, 900)
            ));
        }
        sections.push(lines.join("\n"));
    }

    let tasks = repo::list_tasks(&ctx.pool, &ctx.session_id)
        .await
        .unwrap_or_default();
    if !tasks.is_empty() {
        let lines: Vec<String> = tasks
            .iter()
            .map(|t| format!("- {}（{}，{}）", t.title, t.assignee_agent_id, t.status))
            .collect();
        sections.push(format!("【任务】\n{}", lines.join("\n")));
    }

    let mut history = sections.join("\n\n");
    if history.chars().count() > 6000 {
        history = clip_text(&history, 6000);
    }
    format!("{history}\n\n【用户最新消息】\n{}", ctx.prompt)
}

/// 后续追问轮：保存用户消息后由主控结合上下文回复；演示模式下命中关键词时按需分派子 Agent，
/// 其余情况保持主控直接回复（不重跑提问 / 拆解流程）。
async fn finish_follow_up_run(
    ctx: &mut RunContext,
    run_id: &str,
    user_msg_id: &str,
) -> Result<(), AppError> {
    let history = build_follow_up_history(ctx, user_msg_id).await;
    // 演示模式命中追问关键词：走任务 + 指派卡片 + 子 Agent + 主控汇总流程。
    if let TextBackend::Mock = &ctx.backend
        && let Some(role) = mock::route_follow_up(&ctx.prompt)
    {
        // 主控分派说明（kind=dispatch）
        let lead_msg = ctx
            .start_message(
                "agent",
                Some("lead"),
                Some("dispatch"),
                None,
                Some(run_id),
                None,
                "",
                "streaming",
            )
            .await?;
        let intro = mock::stage_text("lead", "follow_up_dispatch", &ctx.prompt, role);
        ctx.stream_text(&lead_msg, &intro, Some("dispatch")).await;
        if ctx.is_cancelled() {
            return Ok(());
        }
        // 复用分派执行：内部会创建任务 / 指派卡片 / 子 Agent 消息并返回子 Agent 结果文本
        let args = serde_json::json!({
            "agent": role,
            "title": format!("处理追问：{}", mock::truncate_chars(&ctx.prompt, 20)),
            "description": ctx.prompt.clone(),
        });
        let result = ctx.dispatch_follow_up_agent(&args).await;
        if ctx.is_cancelled() {
            return Ok(());
        }
        // 主控汇总消息（在子 Agent 消息之后新建，保证按时间线排序）
        let summary_msg = ctx
            .start_message(
                "agent",
                Some("lead"),
                Some("normal"),
                None,
                Some(run_id),
                None,
                "",
                "streaming",
            )
            .await?;
        let summary = mock::stage_text("lead", "follow_up_summary", &ctx.prompt, &result.output);
        ctx.stream_text(&summary_msg, &summary, Some("normal"))
            .await;
        if ctx.is_cancelled() {
            return Ok(());
        }
        repo::set_session_status(&ctx.pool, &ctx.session_id, "done").await?;
        ctx.emit(EngineEvent::SessionDone {
            session_id: ctx.session_id.clone(),
        })
        .await;
        return Ok(());
    }
    let reply = ctx
        .start_message(
            "agent",
            Some("lead"),
            Some("normal"),
            None,
            Some(run_id),
            None,
            "",
            "streaming",
        )
        .await?;
    ctx.stream_follow_up(&reply, &history).await;
    if ctx.is_cancelled() {
        return Ok(());
    }
    repo::set_session_status(&ctx.pool, &ctx.session_id, "done").await?;
    ctx.emit(EngineEvent::SessionDone {
        session_id: ctx.session_id.clone(),
    })
    .await;
    Ok(())
}

/// 核心编排逻辑：提问卡片 → 主控拆解 → 分派子 Agent → 子 Agent 执行 → 评审 → 汇总回复。
#[allow(clippy::too_many_arguments)]
async fn execute_run(
    pool: SqlitePool,
    session_id: String,
    prompt: String,
    delay_ms: u64,
    backend: TextBackend,
    hub: Arc<EventHub>,
    config: Config,
    runtime: Runtime,
    cancel: watch::Receiver<bool>,
) -> Result<(), AppError> {
    repo::set_session_status(&pool, &session_id, "running").await?;
    hub.publish(EngineEvent::SessionStatus {
        session_id: session_id.clone(),
        status: "running".into(),
    });

    // 会话标题只在首条用户消息时生成（此时用户消息尚未落库）。
    let has_prior_user = repo::list_messages(&pool, &session_id)
        .await?
        .iter()
        .any(|m| m.role == "user");

    let run_id = new_id("run");
    let mut ctx = RunContext {
        pool: pool.clone(),
        hub,
        delay_ms,
        session_id: session_id.clone(),
        prompt: prompt.clone(),
        steps: step_defs(&run_id, &session_id),
        tasks: Vec::new(),
        backend,
        config,
        runtime,
        cancel,
        segments: Mutex::new(HashMap::new()),
        run_id: run_id.clone(),
        dispatches: AtomicUsize::new(0),
        asks: AtomicUsize::new(0),
        ask_limit: AtomicUsize::new(agent_tools::MAX_ASK_USER),
        asked_outputs: Mutex::new(Vec::new()),
    };

    // 持久化用户消息并广播
    let user_msg = ctx
        .start_message("user", None, None, None, None, None, &prompt, "done")
        .await?;

    // 首条用户消息生成会话标题：≤10 词直接取消息，>10 词调用模型总结（失败回退本地规则），
    // 结果持久化并通过 CUSTOM `session_title` 事件同步给前端。
    if !has_prior_user {
        let title_backend = ctx.backend.clone();
        let result = match &title_backend {
            TextBackend::Llm { client, model } => {
                crate::title::generate_title(&prompt, Some(client), model).await
            }
            TextBackend::Mock => crate::title::generate_title(&prompt, None, "").await,
        };
        tracing::info!(
            "会话标题已生成（source={}）：{}",
            result.source,
            result.title
        );
        if let Err(err) = repo::set_session_title(&pool, &session_id, &result.title).await {
            tracing::warn!("会话标题持久化失败：{err}");
        }
        ctx.emit(EngineEvent::SessionTitle {
            session_id: session_id.clone(),
            title: result.title,
            source: result.source,
        })
        .await;
    }
    if ctx.is_cancelled() {
        return Ok(());
    }

    // 多轮追问：会话已有用户消息时，不再重跑提问 / 拆解 / 分派流程，由主控结合上下文直接回复。
    if has_prior_user {
        finish_follow_up_run(&mut ctx, &run_id, &user_msg.id).await?;
        return Ok(());
    }

    // 首轮规划前确认方向：演示模式保持固定提问卡片；真实模型模式按需调用 AskUserQuestion 澄清。
    let (confirmed, confirmed_prefix) = match ctx.backend.clone() {
        TextBackend::Mock => {
            // 主控发布提问卡片（kind=question）并等待用户选择；60 秒倒计时结束或全速模式按默认选项继续。
            let auto_continue_at = (chrono::Utc::now() + chrono::Duration::seconds(60))
                .to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
            let question = mock::build_question(&prompt, &auto_continue_at);
            let (_q_msg, decision) = ctx
                .ask_question_wait(
                    question,
                    mock::DEFAULT_OPTION_ID,
                    "我已收到你的需求。在生成草案前，还有一个关键点需要与你确认，确认后我会立即开始拆解任务。",
                    &run_id,
                )
                .await?;
            let prefix = if decision.status == "answered" {
                format!("已确认：{}", decision.label)
            } else {
                format!("按默认方向继续：{}", decision.label)
            };
            (decision.label.clone(), prefix)
        }
        TextBackend::Llm { client, model } => {
            let confirmed = ctx.clarify_before_plan(&client, &model).await;
            let prefix = if confirmed.trim().is_empty() {
                "需求较明确，直接开始拆解".to_string()
            } else {
                format!("已确认：{}", mock::truncate_chars(&confirmed, 120))
            };
            (confirmed, prefix)
        }
    };
    if ctx.is_cancelled() {
        return Ok(());
    }

    // 主控发布「已处理 N 个步骤」活动卡片（空内容，前端按 run_ref 关联过程步骤）
    let activity = ctx
        .start_message(
            "agent",
            Some("lead"),
            Some("activity"),
            None,
            Some(&run_id),
            None,
            "",
            "done",
        )
        .await?;
    ctx.stream_text(&activity, "", Some("activity")).await;

    // 创建 5 个过程步骤并广播待处理状态
    for step in &ctx.steps {
        repo::insert_step(&pool, step).await?;
        ctx.emit(EngineEvent::StepUpdate { step: step.clone() })
            .await;
    }

    // 任务计划：真实模型模式由主控模型生成（4 个任务 + 各自的交付文件路径），失败时回退演示计划。
    let plans = match &ctx.backend {
        TextBackend::Llm { client, model } => {
            let fallback = mock::plan_from_prompt(&prompt);
            match planner::plan_with_llm(client, model, &prompt, &confirmed, fallback).await {
                Ok(plans) => {
                    tracing::info!(
                        "任务计划已由模型生成：{}",
                        plans
                            .iter()
                            .filter_map(|p| p
                                .deliverable
                                .as_ref()
                                .map(|d| format!("{}（{}）", d.path, p.agent)))
                            .collect::<Vec<_>>()
                            .join("、")
                    );
                    plans
                }
                Err(err) => {
                    tracing::warn!("真实模型生成任务计划失败，回退演示计划：{err}");
                    let _ = ctx
                        .emit(EngineEvent::Warning {
                            message: format!("模型生成任务计划失败，已回退演示计划：{err}"),
                        })
                        .await;
                    mock::plan_from_prompt(&prompt)
                }
            }
        }
        TextBackend::Mock => mock::plan_from_prompt(&prompt),
    };
    // 任务计划调用模型期间可能已被中断：不再继续写入步骤与消息，避免取消后的旧 worker 污染会话。
    if ctx.is_cancelled() {
        return Ok(());
    }
    let topic = mock::truncate_chars(&prompt, 30);
    let plan_brief = plans
        .iter()
        .enumerate()
        .map(|(i, p)| {
            format!(
                "{}. {}（{}）：{} → {}",
                i + 1,
                p.title,
                agent_label(&p.agent),
                p.description,
                p.deliverable
                    .as_ref()
                    .map(|d| d.path.as_str())
                    .unwrap_or("无")
            )
        })
        .collect::<Vec<_>>()
        .join("\n");
    let plan_brief = format!("用户确认的初版方向：{confirmed_prefix}\n{plan_brief}");

    // ---------- 1. 主控拆解 ----------
    ctx.set_step(0, "in_progress").await?;
    let lead1 = ctx
        .start_message(
            "agent",
            Some("lead"),
            Some("normal"),
            None,
            None,
            None,
            "",
            "streaming",
        )
        .await?;
    let intro_head = format!(
        "收到需求（{confirmed_prefix}）。我先将「{topic}」拆解为 {} 个任务，再分派给对应的子 Agent：\n",
        plans.len()
    );
    let lead_intro = format!(
        "{intro_head}{}",
        plans
            .iter()
            .enumerate()
            .map(|(i, p)| format!("{}. {} → {}\n", i + 1, p.title, agent_label(&p.agent)))
            .collect::<String>()
    );
    ctx.stream_text(&lead1, &lead_intro, Some("normal")).await;

    // 创建任务（pending）并广播
    let now = now_iso();
    for (i, plan) in plans.iter().enumerate() {
        let seq = repo::next_task_seq(&pool, &session_id).await?;
        let task = Task {
            id: format!("tsk_{run_id}_{}", i + 1),
            session_id: session_id.clone(),
            seq,
            title: plan.title.clone(),
            description: plan.description.clone(),
            assignee_agent_id: plan.agent.to_string(),
            status: "pending".into(),
            result: None,
            created_at: now.clone(),
            updated_at: now.clone(),
        };
        repo::insert_task(&pool, &task).await?;
        ctx.emit(EngineEvent::TaskUpdate { task: task.clone() })
            .await;
        ctx.tasks.push(task);
    }
    ctx.set_step(0, "done").await?;
    ctx.pause(8).await;

    // ---------- 2. 分派（@提及 + 指派卡片）----------
    ctx.set_step(1, "in_progress").await?;
    let lead2 = ctx
        .start_message(
            "agent",
            Some("lead"),
            Some("dispatch"),
            None,
            Some(&run_id),
            None,
            "",
            "streaming",
        )
        .await?;
    ctx.stream_stage(&lead2, "lead", "dispatch", Some("dispatch"), &plan_brief)
        .await;
    ctx.pause(6).await;

    let exec_count = plans.len().saturating_sub(1);
    let mut assigns: Vec<Option<Message>> = Vec::new();
    for i in 0..exec_count {
        let plan = &plans[i];
        let task_id = ctx.tasks[i].id.clone();
        let assignment = ctx
            .open_assignment(
                &plan.agent,
                &plan.title,
                &plan.description,
                Some(&task_id),
                &run_id,
            )
            .await?;
        assigns.push(Some(assignment));
    }
    ctx.set_step(1, "done").await?;
    ctx.pause(8).await;

    // ---------- 3. 子 Agent 执行（嵌套回复 + 工具调用）----------
    ctx.set_step(2, "in_progress").await?;
    let mut exec_results: Vec<String> = Vec::new();
    for i in 0..exec_count {
        if ctx.is_cancelled() {
            return Ok(());
        }
        ctx.update_task(i, "in_progress", None).await?;
        let task_id = ctx.tasks[i].id.clone();
        let plan = &plans[i];
        let role_id = plan.agent.as_str();
        let stage = match role_id {
            "research" => "research",
            "writer" => "writer",
            "coder" => "coder",
            _ => "research",
        };
        let task_context = format!(
            "任务：{}\n任务说明：{}\n交付文件：{}",
            plan.title,
            plan.description,
            plan.deliverable
                .as_ref()
                .map(|d| format!("{}（{}）", d.path, d.summary))
                .unwrap_or_else(|| "无".to_string())
        );
        let parent_id = assigns[i].as_ref().map(|m| m.id.clone());
        let msg = ctx
            .start_message_full(
                "agent",
                Some(role_id),
                Some("normal"),
                Some(&task_id),
                Some(&run_id),
                None,
                None,
                parent_id.as_deref(),
                "",
                "streaming",
            )
            .await?;
        ctx.pause(10).await;
        ctx.run_tools(&msg.id, stage, &plans).await;
        let result = ctx
            .stream_stage(&msg, role_id, stage, Some("normal"), &task_context)
            .await;
        if ctx.is_cancelled() {
            return Ok(());
        }
        ctx.update_task(i, "done", Some(result.clone())).await?;
        if let Some(assign) = &assigns[i] {
            ctx.close_assignment(assign).await;
        }
        exec_results.push(result);

        if let Some(d) = &plan.deliverable {
            let file_context = exec_results.join("\n\n");
            let deliverable = ctx
                .resolve_deliverable(role_id, plan, d, &file_context)
                .await;
            if ctx.is_cancelled() {
                return Ok(());
            }
            ctx.stream_file(&task_id, role_id, &deliverable).await?;
        }
        ctx.pause(10).await;
    }
    if ctx.is_cancelled() {
        return Ok(());
    }
    ctx.set_step(2, "done").await?;

    // ---------- 4. 评审（指派卡片 + 嵌套回复 + 工具调用）----------
    if ctx.is_cancelled() {
        return Ok(());
    }
    ctx.set_step(3, "in_progress").await?;
    let review_idx = plans.len() - 1;
    let review_task_id = ctx.tasks[review_idx].id.clone();
    let review_assign = ctx
        .open_assignment(
            "reviewer",
            &plans[review_idx].title,
            &plans[review_idx].description,
            Some(&review_task_id),
            &run_id,
        )
        .await?;
    ctx.update_task(review_idx, "in_progress", None).await?;
    let review_context = exec_results
        .iter()
        .map(|r| mock::truncate_chars(r, 90))
        .collect::<Vec<_>>()
        .join("\n");
    let review_msg = ctx
        .start_message_full(
            "agent",
            Some("reviewer"),
            Some("normal"),
            Some(&review_task_id),
            Some(&run_id),
            None,
            None,
            Some(&review_assign.id),
            "",
            "streaming",
        )
        .await?;
    ctx.pause(10).await;
    ctx.run_tools(&review_msg.id, "review", &plans).await;
    let review_result = ctx
        .stream_stage(
            &review_msg,
            "reviewer",
            "review",
            Some("normal"),
            &review_context,
        )
        .await;
    if ctx.is_cancelled() {
        return Ok(());
    }
    ctx.update_task(review_idx, "done", Some(review_result.clone()))
        .await?;
    if let Some(d) = &plans[review_idx].deliverable {
        let mut file_context = exec_results.join("\n\n");
        file_context.push_str("\n\n评审结论：\n");
        file_context.push_str(&review_result);
        let deliverable = ctx
            .resolve_deliverable("reviewer", &plans[review_idx], d, &file_context)
            .await;
        if ctx.is_cancelled() {
            return Ok(());
        }
        ctx.stream_file(&review_task_id, "reviewer", &deliverable)
            .await?;
    }

    if ctx.is_cancelled() {
        return Ok(());
    }
    // ---------- 4.1 追问确认：是否立即安排修复 ----------
    // 演示模式保留固定确认卡片；真实模型模式由主控按需调用 AskUserQuestion 并在内部工具循环中解析决策 JSON
    // （不创建可见消息 / 不流式输出，仅按需发布的提问卡片可见）。
    let skip_fix = match ctx.backend.clone() {
        TextBackend::Mock => {
            let auto_continue_at = (chrono::Utc::now() + chrono::Duration::seconds(60))
                .to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
            let (_fix_q_msg, fix_decision) = ctx
                .ask_question_wait(
                    mock::build_follow_up_question(&auto_continue_at),
                    mock::DEFAULT_FIX_OPTION_ID,
                    "评审已完成。在收尾前，还有一个点需要与你确认：评审发现 2 个待改进项，确认后我会安排编码 Agent 修复并请评审复检。",
                    &run_id,
                )
                .await?;
            // 用户明确选择「只记录问题」或「先交付」时跳过修复复检；其余情况（含跳过 / 超时）按默认继续修复。
            matches!(
                fix_decision.option_id.as_deref(),
                Some("opt_note") | Some("opt_ship")
            )
        }
        TextBackend::Llm { client, model } => {
            ctx.decide_after_review(&client, &model, &review_result, &review_context)
                .await
        }
    };
    if ctx.is_cancelled() {
        return Ok(());
    }
    let mut fix_result = String::new();
    let mut recheck_result = String::new();

    // ---------- 4.2 修复 + 复检（用户选择暂不修复时跳过）----------
    if !skip_fix {
        let fix_task_seq = repo::next_task_seq(&pool, &session_id).await?;
        let now_fix = now_iso();
        let fix_task = Task {
            id: format!("tsk_{run_id}_5"),
            session_id: session_id.clone(),
            seq: fix_task_seq,
            title: mock::FIX_TASK_TITLE.to_string(),
            description: mock::FIX_TASK_DESCRIPTION.to_string(),
            assignee_agent_id: "coder".into(),
            status: "pending".into(),
            result: None,
            created_at: now_fix.clone(),
            updated_at: now_fix,
        };
        repo::insert_task(&pool, &fix_task).await?;
        ctx.emit(EngineEvent::TaskUpdate {
            task: fix_task.clone(),
        })
        .await;
        ctx.tasks.push(fix_task);
        let fix_idx = ctx.tasks.len() - 1;

        let fix_assign = ctx
            .open_assignment(
                "coder",
                "修复评审问题",
                "修正字段命名不一致，并补充异常路径兜底；完成后交给评审复检。",
                None,
                &run_id,
            )
            .await?;
        ctx.update_task(fix_idx, "in_progress", None).await?;
        let fix_msg = ctx
            .start_message_full(
                "agent",
                Some("coder"),
                Some("normal"),
                Some(ctx.tasks[fix_idx].id.as_str()),
                Some(&run_id),
                None,
                None,
                Some(&fix_assign.id),
                "",
                "streaming",
            )
            .await?;
        ctx.pause(10).await;
        let fix_backend = ctx.backend.clone();
        match fix_backend {
            TextBackend::Llm { client, model } => {
                let fix_task_id = ctx.tasks[fix_idx].id.clone();
                let system = format!(
                    "{}\n\n你现在作为编码 Agent 修复评审提出的问题。你可以使用工具完成工作：list_files / read_file 查看工作区文件，write_file 修改文件，run_command 在会话沙箱容器中执行命令（受终端白名单限制）。修改文件后请用 run_command 验证，并用简洁中文说明修改内容与验证结果。",
                    agents::instruction_for("coder")
                );
                // 编码修复阶段注入 coder 自身的历史工作轨迹。
                let history =
                    crate::agent_history::build_agent_history(&ctx.pool, &ctx.session_id, "coder")
                        .await;
                let history_block = if history.trim().is_empty() {
                    String::new()
                } else {
                    format!("\n\n【你的历史工作】\n{history}")
                };
                let user_prompt = format!(
                    "用户需求：{}\n\n评审意见：\n{}\n\n前序产出摘要：\n{}\n\n请修复上述问题（必要时修改文件并运行验证）。{}",
                    ctx.prompt,
                    clip_text(&review_result, 1500),
                    review_context,
                    history_block
                );
                match ctx
                    .stream_llm_with_tools(
                        &client,
                        &model,
                        &fix_msg,
                        &system,
                        &user_prompt,
                        Some("normal"),
                        "coder",
                        Some(&fix_task_id),
                        agent_tools::declarations(),
                        false,
                    )
                    .await
                {
                    Ok(text) => fix_result = text,
                    Err(err) => {
                        if ctx.is_cancelled() {
                            fix_result = String::new();
                        } else {
                            tracing::warn!("真实模型修复阶段失败，回退演示文案：{err}");
                            let _ = ctx
                                .emit(EngineEvent::Warning {
                                    message: format!("模型修复阶段失败，已回退演示文案：{err}"),
                                })
                                .await;
                            let fallback =
                                mock::stage_text("coder", "fix", &ctx.prompt, &review_context);
                            fix_result = ctx.stream_text(&fix_msg, &fallback, Some("normal")).await;
                        }
                    }
                }
            }
            TextBackend::Mock => {
                ctx.run_tools(&fix_msg.id, "fix", &plans).await;
                fix_result = ctx
                    .stream_stage(&fix_msg, "coder", "fix", Some("normal"), &review_context)
                    .await;
            }
        }
        ctx.update_task(fix_idx, "done", Some(fix_result.clone()))
            .await?;
        ctx.close_assignment(&fix_assign).await;
        ctx.pause(6).await;

        if ctx.is_cancelled() {
            return Ok(());
        }
        let recheck_assign = ctx
            .open_assignment(
                "reviewer",
                "复检修复结果",
                "确认 2 个待改进项均已关闭。",
                None,
                &run_id,
            )
            .await?;
        let recheck_msg = ctx
            .start_message_full(
                "agent",
                Some("reviewer"),
                Some("normal"),
                Some(ctx.tasks[fix_idx].id.as_str()),
                Some(&run_id),
                None,
                None,
                Some(&recheck_assign.id),
                "",
                "streaming",
            )
            .await?;
        ctx.pause(8).await;
        ctx.run_tools(&recheck_msg.id, "recheck", &plans).await;
        recheck_result = ctx
            .stream_stage(
                &recheck_msg,
                "reviewer",
                "recheck",
                Some("normal"),
                &fix_result,
            )
            .await;
        ctx.close_assignment(&recheck_assign).await;
        ctx.close_assignment(&review_assign).await;
    } else {
        ctx.close_assignment(&review_assign).await;
    }
    ctx.set_step(3, "done").await?;
    ctx.pause(8).await;

    if ctx.is_cancelled() {
        return Ok(());
    }
    // ---------- 5. 汇总回复 ----------
    ctx.set_step(4, "in_progress").await?;
    let summary_msg = ctx
        .start_message(
            "agent",
            Some("lead"),
            Some("summary"),
            None,
            Some(&run_id),
            None,
            "",
            "streaming",
        )
        .await?;
    let file_list: Vec<&str> = plans
        .iter()
        .filter_map(|p| p.deliverable.as_ref().map(|d| d.path.as_str()))
        .collect();
    match &ctx.backend {
        TextBackend::Mock => {
            let flow = if skip_fix {
                "拆解 → 指派 → 执行 → 评审 → 确认 → 汇总"
            } else {
                "拆解 → 指派 → 执行 → 评审 → 确认 → 修复复检 → 汇总"
            };
            let mut summary = format!("本次协作已完成，共经过两轮协作（{flow}），汇总如下：\n\n");
            summary.push_str(&format!("1. 调研：{}\n", exec_results[0]));
            summary.push_str(&format!("2. 写作：{}\n", exec_results[1]));
            summary.push_str(&format!("3. 编码：{}\n", exec_results[2]));
            summary.push_str(&format!("4. 评审：{}\n", review_result));
            if skip_fix {
                summary.push_str("5. 修复复检：已按你的选择跳过。\n\n");
            } else {
                summary.push_str(&format!("5. 修复复检：{}\n\n", recheck_result));
            }
            if !file_list.is_empty() {
                summary.push_str(&format!("产出文件：{}。\n", file_list.join("、")));
            }
            summary.push_str(
                "你可以在任务 / 文件面板查看详情，也可以继续追问，我会结合当前上下文继续回复。",
            );
            ctx.stream_text(&summary_msg, &summary, Some("summary"))
                .await;
        }
        TextBackend::Llm { .. } => {
            let fix_text = if skip_fix {
                "已按用户选择跳过".to_string()
            } else {
                mock::truncate_chars(&fix_result, 120)
            };
            let recheck_text = if skip_fix {
                "已按用户选择跳过".to_string()
            } else {
                mock::truncate_chars(&recheck_result, 120)
            };
            let context = format!(
                "调研：{}\n写作：{}\n编码：{}\n评审：{}\n修复：{}\n复检：{}\n产出文件：{}",
                mock::truncate_chars(&exec_results[0], 120),
                mock::truncate_chars(&exec_results[1], 120),
                mock::truncate_chars(&exec_results[2], 120),
                mock::truncate_chars(&review_result, 120),
                fix_text,
                recheck_text,
                file_list.join("、")
            );
            ctx.stream_stage(&summary_msg, "lead", "summary", Some("summary"), &context)
                .await;
        }
    }
    if ctx.is_cancelled() {
        return Ok(());
    }
    ctx.set_step(4, "done").await?;

    repo::set_session_status(&pool, &session_id, "done").await?;
    ctx.emit(EngineEvent::SessionDone {
        session_id: session_id.clone(),
    })
    .await;
    Ok(())
}

/// 运行出现致命错误后回收会话状态：把会话从 `running` 回写为 `idle`，
/// 并把仍在进行中的任务 / 步骤回落为 `pending`、流式消息标为 `error`、流式文件归位为 `done`，
/// 避免会话永久停在 `running` 导致后续流式请求全部返回 409。
///
/// 同时与取消分派（`abort_dispatched_task`）的回收约定保持一致：
/// - 追问分派任务（id 含 `_fu`）回落 `pending` 且 `result = "已取消"`；
/// - 未完成的指派卡片（`pending` / `accepted`，且关联任务非 `done` 或不存在）标记为 `cancelled`；
/// - 等待中的多问题卡片置为 `skipped` 且 `answers = []`。
pub async fn recover_after_failure(pool: &SqlitePool, session_id: &str) {
    if let Err(err) = repo::set_session_status(pool, session_id, "idle").await {
        tracing::warn!("会话状态回收失败（{session_id}）：{err}");
    }
    match repo::list_files(pool, session_id).await {
        Ok(files) => {
            for file in files.into_iter().filter(|f| f.status == "streaming") {
                if let Err(err) = repo::update_file_content_versioned(
                    pool,
                    &file.id,
                    &file.content,
                    file.size_bytes,
                    "done",
                    "recovery",
                    "中断回收已写入内容",
                )
                .await
                {
                    tracing::warn!("文件状态回收失败（{}）：{err}", file.id);
                }
            }
        }
        Err(err) => tracing::warn!("读取文件失败（{session_id}）：{err}"),
    }
    let mut task_statuses: HashMap<String, String> = HashMap::new();
    match repo::list_tasks(pool, session_id).await {
        Ok(tasks) => {
            for task in tasks {
                task_statuses.insert(task.id.clone(), task.status.clone());
                if task.status == "in_progress" {
                    // 追问分派任务（tsk_<run>_fu<n>）记录取消原因；首轮任务保持原有 result=None 约定。
                    let result = if task.id.contains("_fu") {
                        Some("已取消".to_string())
                    } else {
                        None
                    };
                    let update = UpdateTask {
                        title: None,
                        description: None,
                        assignee_agent_id: None,
                        status: Some("pending".to_string()),
                        result,
                    };
                    if let Err(err) = repo::update_task(pool, &task.id, update).await {
                        tracing::warn!("任务状态回收失败（{}）：{err}", task.id);
                    }
                }
            }
        }
        Err(err) => tracing::warn!("读取任务失败（{session_id}）：{err}"),
    }
    match repo::list_steps(pool, session_id).await {
        Ok(steps) => {
            for step in steps.into_iter().filter(|s| s.status == "in_progress") {
                if let Err(err) = repo::update_step_status(pool, &step.id, "pending").await {
                    tracing::warn!("步骤状态回收失败（{}）：{err}", step.id);
                }
            }
        }
        Err(err) => tracing::warn!("读取步骤失败（{session_id}）：{err}"),
    }
    match repo::list_messages(pool, session_id).await {
        Ok(messages) => {
            for message in messages {
                if message.status == "streaming"
                    && let Err(err) = repo::finish_message(
                        pool,
                        &message.id,
                        &message.content,
                        "error",
                        message.kind.as_deref(),
                    )
                    .await
                {
                    tracing::warn!("消息状态回收失败（{}）：{err}", message.id);
                }
                if message.kind.as_deref() == Some("question")
                    && let Some(mut question) = message.question.clone()
                    && question.get("status").and_then(serde_json::Value::as_str) == Some("waiting")
                {
                    question["status"] = serde_json::json!("skipped");
                    // 多问题卡片按文档约定在 skipped 时落库空数组；旧单问题卡片保留旧字段不变。
                    if question.get("questions").is_some() {
                        question["answers"] = serde_json::json!([]);
                    }
                    let _ = repo::save_message_question(pool, &message.id, &question).await;
                }
                if message.kind.as_deref() == Some("assignment")
                    && let Some(mut assignment) = message.assignment.clone()
                {
                    let status = assignment
                        .get("status")
                        .and_then(serde_json::Value::as_str)
                        .unwrap_or("");
                    if status == "pending" || status == "accepted" {
                        // 关联任务已完成（done）时保留卡片；任务进行中 / 缺失 / 未关联任务都视为未完成并取消。
                        let backed_by_done_task = message
                            .task_ref
                            .as_deref()
                            .and_then(|task_id| task_statuses.get(task_id))
                            .map(|status| status == "done")
                            .unwrap_or(false);
                        if !backed_by_done_task {
                            assignment["status"] = serde_json::json!("cancelled");
                            if let Err(err) =
                                repo::save_message_assignment(pool, &message.id, &assignment).await
                            {
                                tracing::warn!("指派卡片状态回收失败（{}）：{err}", message.id);
                            }
                        }
                    }
                }
            }
        }
        Err(err) => tracing::warn!("读取消息失败（{session_id}）：{err}"),
    }
}

/// 服务启动时回收上次进程残留的 running 会话（运行中被重启 / 崩溃导致无法收尾）。
pub async fn recover_stale_running_sessions(pool: &SqlitePool) -> usize {
    let ids =
        match sqlx::query_scalar::<_, String>("SELECT id FROM sessions WHERE status = 'running'")
            .fetch_all(pool)
            .await
        {
            Ok(ids) => ids,
            Err(err) => {
                tracing::warn!("查询残留 running 会话失败：{err}");
                return 0;
            }
        };
    for id in &ids {
        tracing::warn!("检测到上次运行残留的 running 会话，回收为 idle：{id}");
        recover_after_failure(pool, id).await;
    }
    ids.len()
}

/// 启动一次协作：后台任务写入 SQLite 并向事件中心发布，返回独立的 `EngineEvent` 流。
///
/// - `llm = None`：内置演示编排；`llm = Some(client)`：真实模型（adk-rust OpenAI 兼容客户端）。
/// - HTTP/SSE 连接断开只结束当前订阅，不会取消后台运行；刷新页面后可通过
///   `attach_session_events` 重放当前运行历史并继续监听，只有显式中断接口才取消运行。
#[allow(clippy::too_many_arguments)]
pub async fn run_session_events(
    pool: SqlitePool,
    session_id: String,
    prompt: String,
    delay_ms: u64,
    llm: Option<Arc<dyn Llm>>,
    model: String,
    config: Config,
    runtime: Runtime,
) -> Result<impl Stream<Item = EngineEvent> + Send + 'static, RunAlreadyActive> {
    let backend = match llm {
        Some(client) => TextBackend::Llm { client, model },
        None => TextBackend::Mock,
    };
    let run_token = new_id("run");
    let (cancel_tx, cancel_rx) = watch::channel(false);
    let cancelled = Arc::new(AtomicBool::new(false));
    let (done_tx, done_rx) = watch::channel(false);
    let hub = EventHub::new();
    loop {
        enum Step {
            Inserted,
            Wait(watch::Receiver<bool>),
        }
        let step = {
            let mut runs = active_runs().lock().unwrap_or_else(|e| e.into_inner());
            match runs.get(&session_id) {
                Some(existing) if !existing.cancelled.load(Ordering::SeqCst) => {
                    return Err(RunAlreadyActive);
                }
                // 已取消的旧运行尚未退出：先等它收尾，避免新旧运行同时写同一会话。
                Some(existing) if !*existing.done.borrow() => Step::Wait(existing.done.clone()),
                _ => {
                    runs.insert(
                        session_id.clone(),
                        ActiveRun {
                            run_id: run_token.clone(),
                            cancel: cancel_tx.clone(),
                            cancelled: cancelled.clone(),
                            done: done_rx.clone(),
                            hub: hub.clone(),
                        },
                    );
                    Step::Inserted
                }
            }
        };
        match step {
            Step::Inserted => break,
            Step::Wait(mut done) => {
                let _ = tokio::time::timeout(
                    Duration::from_secs(3),
                    done.wait_for(|finished| *finished),
                )
                .await;
                // 若旧 worker 仍未退出，下一轮循环会重新检查并允许接管（避免永久阻塞新运行）。
                let mut runs = active_runs().lock().unwrap_or_else(|e| e.into_inner());
                if runs
                    .get(&session_id)
                    .map(|existing| existing.cancelled.load(Ordering::SeqCst))
                    .unwrap_or(false)
                {
                    runs.insert(
                        session_id.clone(),
                        ActiveRun {
                            run_id: run_token.clone(),
                            cancel: cancel_tx.clone(),
                            cancelled: cancelled.clone(),
                            done: done_rx.clone(),
                            hub: hub.clone(),
                        },
                    );
                    break;
                }
            }
        }
    }

    let worker_session = session_id.clone();
    let worker_pool = pool.clone();
    let worker_token = run_token.clone();
    let worker_cancel = cancel_rx.clone();
    let worker_hub = hub.clone();
    tokio::spawn(async move {
        async move {
            let outcome = std::panic::AssertUnwindSafe(execute_run(
                pool,
                session_id,
                prompt,
                delay_ms,
                backend,
                worker_hub.clone(),
                config,
                runtime,
                cancel_rx,
            ))
            .catch_unwind()
            .await;
            let result = match outcome {
                Ok(result) => result,
                Err(_) => {
                    tracing::error!("协作运行异常终止（会话 {worker_session}）");
                    if is_active_run(&worker_session, &worker_token) {
                        recover_after_failure(&worker_pool, &worker_session).await;
                    }
                    worker_hub.publish(EngineEvent::Error {
                        message: "协作运行异常终止".to_string(),
                        session_id: Some(worker_session.clone()),
                    });
                    worker_hub.finish();
                    unregister_active_run(&worker_session, &worker_token);
                    return;
                }
            };
            if *worker_cancel.borrow() {
                tracing::info!("会话 {worker_session} 已被中断，取消后台运行");
                if is_active_run(&worker_session, &worker_token) {
                    recover_after_failure(&worker_pool, &worker_session).await;
                }
                worker_hub.finish();
                unregister_active_run(&worker_session, &worker_token);
                return;
            }
            if let Err(err) = result {
                tracing::error!("协作运行失败（会话 {worker_session}）：{err}");
                // 致命错误：先把会话状态从 running 回收，避免后续请求全部 409，再通知客户端终止。
                recover_after_failure(&worker_pool, &worker_session).await;
                worker_hub.publish(EngineEvent::Error {
                    message: err.to_string(),
                    session_id: Some(worker_session.clone()),
                });
            }
            worker_hub.finish();
            unregister_active_run(&worker_session, &worker_token);
        }
        .await;
        let _ = done_tx.send(true);
    });

    Ok(subscribe_hub(hub, false))
}

/// 启动一次协作并把内部事件转成旧版 `event:` + JSON 的 SSE 帧（`/api/sessions/{id}/stream`）。
#[allow(clippy::too_many_arguments)]
pub async fn run_session_stream(
    pool: SqlitePool,
    session_id: String,
    prompt: String,
    delay_ms: u64,
    llm: Option<Arc<dyn Llm>>,
    model: String,
    config: Config,
    runtime: Runtime,
) -> Result<impl Stream<Item = Result<Event, Infallible>> + Send + 'static, RunAlreadyActive> {
    let events = run_session_events(
        pool, session_id, prompt, delay_ms, llm, model, config, runtime,
    )
    .await?;
    Ok(stream! {
        futures_util::pin_mut!(events);
        while let Some(event) = events.next().await {
            yield Ok::<Event, Infallible>(to_sse(&event));
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn split_chunks_round_trips_text_and_respects_base() {
        let text = "多智能体协作工作台：主控拆解 → 分派 → 执行 → 评审 → 汇总。";
        let chunks = split_chunks(text, 4);
        assert!(chunks.len() > 1);
        assert_eq!(chunks.concat(), text);
        assert!(chunks.iter().all(|c| !c.is_empty()));

        // 基准为 4 时，块大小为 PATTERN 原值（3,5,2,6,4 循环）。
        let ascii = "abcdefghijklmnopqrstuvwxyz";
        let sizes: Vec<usize> = split_chunks(ascii, 4)
            .iter()
            .map(|c| c.chars().count())
            .collect();
        assert_eq!(sizes, vec![3, 5, 2, 6, 4, 3, 3]);
        assert_eq!(split_chunks(ascii, 4).concat(), ascii);
    }

    #[test]
    fn split_chunks_handles_empty_and_tiny_inputs() {
        assert!(split_chunks("", 4).is_empty());
        assert_eq!(split_chunks("a", 4), vec!["a"]);
        assert_eq!(split_chunks("ab", 0), vec!["a", "b"]);
        assert_eq!(split_chunks("abcd", 0), vec!["a", "b", "c", "d"]);
    }

    #[test]
    fn split_chunks_preserves_unicode_boundaries() {
        let text = "调研报告：目标用户、核心场景与约束条件";
        let chunks = split_chunks(text, 4);
        for chunk in &chunks {
            assert!(text.contains(chunk.as_str()));
        }
        assert_eq!(chunks.concat(), text);
    }

    #[test]
    fn chunk_delay_follows_jitter_pattern_and_zero_base() {
        assert_eq!(chunk_delay(0, 0), 0);
        assert_eq!(chunk_delay(100, 0), 100);
        assert_eq!(chunk_delay(100, 1), 60);
        assert_eq!(chunk_delay(100, 2), 130);
        assert_eq!(chunk_delay(100, 3), 80);
        assert_eq!(chunk_delay(100, 4), 50);
        assert_eq!(chunk_delay(100, 5), 100);
        assert_eq!(chunk_delay(30, 2), 39);
    }

    #[test]
    fn agent_and_stage_labels_cover_known_and_unknown_ids() {
        assert_eq!(agent_label("lead"), "主控调度");
        assert_eq!(agent_label("research"), "调研 Agent");
        assert_eq!(agent_label("writer"), "写作 Agent");
        assert_eq!(agent_label("coder"), "编码 Agent");
        assert_eq!(agent_label("reviewer"), "评审 Agent");
        assert_eq!(agent_label("unknown"), "Agent");

        assert_eq!(stage_label("decompose"), "拆解任务");
        assert_eq!(stage_label("dispatch"), "分派任务");
        assert_eq!(stage_label("research"), "调研背景与约束");
        assert_eq!(stage_label("writer"), "撰写说明文档");
        assert_eq!(stage_label("coder"), "实现核心模块");
        assert_eq!(stage_label("review"), "评审产出");
        assert_eq!(stage_label("fix"), "修复评审问题");
        assert_eq!(stage_label("recheck"), "复检修复结果");
        assert_eq!(stage_label("summary"), "汇总回复");
        assert_eq!(stage_label("other"), "处理任务");
    }

    #[test]
    fn step_defs_build_five_ordered_pending_steps() {
        let steps = step_defs("run_x", "ses_x");
        assert_eq!(steps.len(), 5);
        let keys: Vec<&str> = steps.iter().map(|s| s.key.as_str()).collect();
        assert_eq!(
            keys,
            vec!["decompose", "dispatch", "execute", "review", "summarize"]
        );
        let agents: Vec<&str> = steps.iter().map(|s| s.agent_id.as_str()).collect();
        assert_eq!(agents, vec!["lead", "lead", "coder", "reviewer", "lead"]);
        for (i, step) in steps.iter().enumerate() {
            assert_eq!(step.id, format!("stp_run_x_{}", keys[i]));
            assert_eq!(step.session_id, "ses_x");
            assert_eq!(step.seq, (i + 1) as i64);
            assert_eq!(step.status, "pending");
            assert!(!step.title.is_empty());
            assert!(!step.detail.is_empty());
            assert_eq!(step.created_at, steps[0].created_at);
            assert_eq!(step.updated_at, steps[0].created_at);
        }
        assert_eq!(steps[0].title, "主控拆解");
        assert_eq!(steps[1].title, "分派子 Agent");
        assert_eq!(steps[2].title, "子 Agent 执行");
        assert_eq!(steps[3].title, "评审");
        assert_eq!(steps[4].title, "汇总回复");
    }

    #[tokio::test]
    async fn to_sse_frames_event_name_and_json_payload() {
        use axum::response::IntoResponse;
        let event = EngineEvent::MessageDelta {
            message_id: "msg_1".into(),
            delta: "你好".into(),
        };
        let frame = to_sse(&event);
        let sse =
            axum::response::Sse::new(futures_util::stream::iter(vec![Ok::<Event, Infallible>(
                frame,
            )]));
        let resp = sse.into_response();
        let body = axum::body::to_bytes(resp.into_body(), usize::MAX)
            .await
            .unwrap();
        let text = String::from_utf8_lossy(&body);
        assert!(text.contains("event: message_delta"), "frame: {text}");
        assert!(text.contains("\"type\":\"message_delta\""), "frame: {text}");
        assert!(text.contains("msg_1"), "frame: {text}");
        assert!(text.contains("你好"), "frame: {text}");
    }

    #[test]
    fn to_sse_event_name_matches_event_variant() {
        assert_eq!(
            EngineEvent::SessionStatus {
                session_id: "ses".into(),
                status: "running".into()
            }
            .event_name(),
            "session_status"
        );
        assert_eq!(
            EngineEvent::SessionDone {
                session_id: "ses".into()
            }
            .event_name(),
            "session_done"
        );
        assert_eq!(
            EngineEvent::Error {
                message: "x".into(),
                session_id: None
            }
            .event_name(),
            "error"
        );
    }

    #[tokio::test]
    async fn event_hub_replay_window_is_bounded_and_keeps_streaming() {
        let hub = EventHub::new();
        for _ in 0..(MAX_HUB_EVENTS + 5) {
            hub.publish(EngineEvent::ReplayComplete);
        }
        let (replay, next_index, finished, _) = hub.snapshot();
        assert_eq!(replay.len(), MAX_HUB_EVENTS);
        assert_eq!(next_index, (MAX_HUB_EVENTS + 5) as u64);
        assert!(!finished);

        let mut sub = Box::pin(subscribe_hub(hub.clone(), true));
        for _ in 0..(MAX_HUB_EVENTS + 1) {
            assert!(sub.next().await.is_some());
        }
        hub.publish(EngineEvent::SessionDone {
            session_id: "ses_bounded".into(),
        });
        let event = sub.next().await.expect("live event after replay");
        assert!(matches!(event, EngineEvent::SessionDone { .. }));
        assert!(
            sub.next().await.is_none(),
            "stream ends after terminal event"
        );
    }
}
