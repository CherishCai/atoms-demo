//! 事件中心与活动运行注册表：事件重放、订阅通知与按会话取消/接管。

use std::collections::{HashMap, VecDeque};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use async_stream::stream;
use futures_util::Stream;
use sqlx::SqlitePool;
use tokio::sync::watch;

use crate::models::EngineEvent;

use super::journal::{self, RunJournal};

/// 事件重放历史上限：超出后丢弃最旧事件（订阅者自动跳到窗口起点），避免超长运行无限占用内存。
pub(super) const MAX_HUB_EVENTS: usize = 20_000;

/// 事件历史近似体积上限（16 MiB）：事件可携带完整文件正文 / 工具载荷，
/// 仅限制事件条数无法约束内存，超出后同样从队首淘汰最旧事件。
pub(super) const MAX_HUB_BYTES: usize = 16 * 1024 * 1024;

/// 单条事件的固定开销近似（事件类型标签与序列化键名）。
const EVENT_BASE_BYTES: usize = 32;

fn str_bytes(value: &str) -> usize {
    value.len()
}

fn opt_str_bytes(value: &Option<String>) -> usize {
    value.as_deref().map(str::len).unwrap_or(0)
}

fn json_bytes(value: &serde_json::Value) -> usize {
    serde_json::to_string(value).map(|s| s.len()).unwrap_or(0)
}

fn serialized_bytes<T: serde::Serialize>(value: &T) -> usize {
    serde_json::to_string(value).map(|s| s.len()).unwrap_or(0)
}

/// 估算事件在内存中的近似字节占用：按各变体的字符串 / 文件正文 / JSON 载荷长度累加。
pub(super) fn event_approx_bytes(event: &EngineEvent) -> usize {
    let payload = match event {
        EngineEvent::SessionStatus { session_id, status } => {
            str_bytes(session_id) + str_bytes(status)
        }
        EngineEvent::SessionTitle {
            session_id,
            title,
            source,
        } => str_bytes(session_id) + str_bytes(title) + str_bytes(source),
        EngineEvent::MessageStart { message } => serialized_bytes(message),
        EngineEvent::MessageDelta { message_id, delta } => str_bytes(message_id) + str_bytes(delta),
        EngineEvent::ThinkingDelta { message_id, delta } => {
            str_bytes(message_id) + str_bytes(delta)
        }
        EngineEvent::ReplayComplete => 0,
        EngineEvent::StreamCursor { index, run_id } => {
            std::mem::size_of_val(index) + str_bytes(run_id)
        }
        EngineEvent::MessageEnd { message_id, kind } => str_bytes(message_id) + opt_str_bytes(kind),
        EngineEvent::QuestionUpdate {
            message_id,
            question,
        } => str_bytes(message_id) + json_bytes(question),
        EngineEvent::AssignmentUpdate {
            message_id,
            assignment,
        } => str_bytes(message_id) + json_bytes(assignment),
        EngineEvent::ToolUpdate { message_id, tool } => str_bytes(message_id) + json_bytes(tool),
        EngineEvent::WriteApprovalUpdate { approval } => serialized_bytes(approval),
        EngineEvent::StepUpdate { step } => serialized_bytes(step),
        EngineEvent::TaskUpdate { task } => serialized_bytes(task),
        EngineEvent::FileCreated { file } => serialized_bytes(file),
        EngineEvent::FileDelta { file_id, delta } => str_bytes(file_id) + str_bytes(delta),
        EngineEvent::FileUpdate { file } => serialized_bytes(file),
        EngineEvent::EditorOpen {
            session_id,
            file_id,
        } => str_bytes(session_id) + str_bytes(file_id),
        EngineEvent::RunStarted { run } => serialized_bytes(run),
        EngineEvent::RunOutput {
            run_id,
            stream,
            delta,
        } => str_bytes(run_id) + str_bytes(stream) + str_bytes(delta),
        EngineEvent::RunFinished { run } => serialized_bytes(run),
        EngineEvent::TerminalOutput {
            session_id,
            stream,
            delta,
        } => str_bytes(session_id) + str_bytes(stream) + str_bytes(delta),
        EngineEvent::TerminalDone {
            session_id,
            command,
            exit_code,
        } => str_bytes(session_id) + str_bytes(command) + std::mem::size_of_val(exit_code),
        EngineEvent::SessionDone { session_id } => str_bytes(session_id),
        EngineEvent::Warning { message } => str_bytes(message),
        EngineEvent::Error {
            message,
            session_id,
        } => str_bytes(message) + opt_str_bytes(session_id),
    };
    EVENT_BASE_BYTES.saturating_add(payload)
}

/// 事件中心中的单条事件：Arc 共享存放，attach 快照只复制引用，按需在流输出时克隆事件体。
struct HubEvent {
    event: EngineEvent,
    approx_bytes: usize,
}

/// 单次运行的事件历史与订阅通知：客户端断开不再取消运行，刷新后可从历史起点重放并继续监听。
struct HubState {
    /// 事件队列与其近似字节占用成对保存（Arc 共享给多个订阅者），淘汰时直接扣减计数。
    events: VecDeque<Arc<HubEvent>>,
    /// 当前队列内事件的近似字节总和。
    approx_bytes: usize,
    /// 下一条事件将分配到的绝对序号（含已被丢弃的旧事件），供订阅者计算游标。
    next_index: u64,
    finished: bool,
    generation: u64,
}

pub(super) struct EventHub {
    state: Mutex<HubState>,
    version: watch::Sender<u64>,
    max_events: usize,
    max_bytes: usize,
    /// 可选的运行事件持久化句柄（运行登记成功后启用；单测 / 独立使用可为空）。
    journal: OnceLock<RunJournal>,
}

impl EventHub {
    pub(super) fn new() -> Arc<Self> {
        Self::with_limits(MAX_HUB_EVENTS, MAX_HUB_BYTES)
    }

    /// 运行登记成功后启用事件日志：事件按绝对序号顺序异步落库，用于重启 / 刷新后的重放。
    pub(super) fn enable_journal(&self, pool: SqlitePool, session_id: String, run_id: String) {
        let _ = self
            .journal
            .set(RunJournal::start(pool, session_id, run_id));
    }

    /// 可配置上限的构造器（单测用于缩小窗口验证淘汰与游标语义）。
    fn with_limits(max_events: usize, max_bytes: usize) -> Arc<Self> {
        let (version, _) = watch::channel(0u64);
        Arc::new(Self {
            state: Mutex::new(HubState {
                events: VecDeque::new(),
                approx_bytes: 0,
                next_index: 0,
                finished: false,
                generation: 0,
            }),
            version,
            max_events,
            max_bytes,
            journal: OnceLock::new(),
        })
    }

    pub(super) fn publish(&self, event: EngineEvent) {
        let terminal = matches!(
            event,
            EngineEvent::SessionDone { .. } | EngineEvent::Error { .. }
        );
        // 事件只序列化一次：序列化后的 JSON 字节长度用作窗口预算，同一份 JSON 直接交给日志落库。
        let (event_json, event_bytes) = match serde_json::to_string(&event) {
            Ok(json) => {
                let len = json.len();
                (Some(json), len)
            }
            Err(err) => {
                tracing::warn!("运行事件序列化失败：{err}");
                (None, event_approx_bytes(&event))
            }
        };
        let generation = {
            let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
            if state.finished {
                return;
            }
            state.next_index = state.next_index.wrapping_add(1);
            // 绝对序号与事件中心游标一致（首条事件序号为 1），入队顺序即落库顺序。
            let seq = state.next_index as i64;
            if let Some(journal) = self.journal.get()
                && let Some(json) = event_json
            {
                journal.enqueue(seq, json, terminal);
            }
            state.events.push_back(Arc::new(HubEvent {
                event,
                approx_bytes: event_bytes,
            }));
            state.approx_bytes = state.approx_bytes.saturating_add(event_bytes);
            // 同时满足事件数与字节预算，且始终至少保留最新一条事件。
            while state.events.len() > self.max_events || state.approx_bytes > self.max_bytes {
                if state.events.len() <= 1 {
                    break;
                }
                if let Some(evicted) = state.events.pop_front() {
                    state.approx_bytes = state.approx_bytes.saturating_sub(evicted.approx_bytes);
                } else {
                    break;
                }
            }
            if terminal {
                state.finished = true;
            }
            state.generation = state.generation.wrapping_add(1);
            state.generation
        };
        if terminal && let Some(journal) = self.journal.get() {
            journal.clear_replay_candidate();
        }
        self.version.send_replace(generation);
    }

    /// 等待运行事件日志队列排空：确保此前发布的所有事件已落库后再结束运行 / 允许下一轮 reset。
    pub(super) async fn flush_journal(&self) {
        if let Some(journal) = self.journal.get() {
            journal.flush().await;
        }
    }

    /// 结束本次运行事件流（取消或异常退出且没有终止事件时使用）。
    pub(super) fn finish(&self) {
        let generation = {
            let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
            if state.finished {
                return;
            }
            state.finished = true;
            state.generation = state.generation.wrapping_add(1);
            state.generation
        };
        // 未收到终止事件即结束：保留可重放标记，下次 attach 可从 run_events 重放最近一轮。
        if let Some(journal) = self.journal.get() {
            journal.mark_replay_candidate();
        }
        self.version.send_replace(generation);
    }

    /// 本次运行事件流是否已收到终止事件并结束（worker 可能尚在排空日志 / 收尾）。
    pub(super) fn is_finished(&self) -> bool {
        self.state
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .finished
    }

    /// 共享快照：只复制事件的 Arc 引用，不在锁内复制事件载荷；订阅流按需克隆事件体。
    fn snapshot_shared(&self) -> (Vec<Arc<HubEvent>>, u64, bool, watch::Receiver<u64>) {
        let state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        let rx = self.version.subscribe();
        (
            state.events.iter().cloned().collect(),
            state.next_index,
            state.finished,
            rx,
        )
    }

    /// 全量克隆快照（仅单测断言数据库事件列表时使用）。
    #[cfg(test)]
    pub(super) fn snapshot(&self) -> (Vec<EngineEvent>, u64, bool, watch::Receiver<u64>) {
        let (events, next_index, finished, rx) = self.snapshot_shared();
        (
            events
                .into_iter()
                .map(|stored| stored.event.clone())
                .collect(),
            next_index,
            finished,
            rx,
        )
    }
}

/// 正在运行的会话注册表：支持按 session_id 取消（仅显式中断接口）与重连订阅。
pub(super) struct ActiveRun {
    pub(super) run_id: String,
    pub(super) cancel: watch::Sender<bool>,
    pub(super) cancelled: Arc<AtomicBool>,
    /// 运行收尾后由 worker 置为 true，供中断 / 接管流程等待旧 worker 真正退出。
    pub(super) done: watch::Receiver<bool>,
    pub(super) hub: Arc<EventHub>,
}

/// 启动运行被拒绝的原因。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RunStartError {
    /// 同一会话已有活动运行（映射为 HTTP 409）。
    AlreadyActive,
    /// 全局活跃协作会话数已达 `max_active_runs` 上限（映射为 HTTP 429）。
    TooManyActive,
    /// 服务正在优雅退出（映射为 HTTP 503）。
    ShuttingDown,
    /// 真实模型运行前预算熔断（映射为 HTTP 429，保留原始预算提示消息）。
    BudgetExceeded(String),
    /// 运行启动阶段的内部错误（映射为 HTTP 500）。
    Internal(String),
}

pub(super) fn active_runs() -> &'static Mutex<HashMap<String, ActiveRun>> {
    static ACTIVE: OnceLock<Mutex<HashMap<String, ActiveRun>>> = OnceLock::new();
    ACTIVE.get_or_init(|| Mutex::new(HashMap::new()))
}

/// 当前全局活跃协作会话数量（供 `/api/metrics` 与测试查询）。
pub fn active_run_count() -> usize {
    let runs = active_runs().lock().unwrap_or_else(|e| e.into_inner());
    runs.len()
}

/// 返回指定会话当前活动运行的事件流与运行令牌，并额外返回游标之前被跳过的历史事件，
/// 用于预热上层映射器状态（例如 AG-UI 重连时从流式消息中间恢复，需让 mapper 知道该消息已开启）。
pub async fn attach_session_events_with_warmup(
    session_id: &str,
    after: Option<u64>,
    client_run_id: Option<&str>,
) -> Option<(Vec<EngineEvent>, journal::JournalReplayStream, String)> {
    if let Some((hub, after, run_id)) = attach_target(session_id, after, client_run_id) {
        let (warmup, events) = subscribe_hub_with_warmup(hub, true, after, Some(run_id.clone()));
        let boxed: journal::JournalReplayStream = Box::pin(events);
        return Some((warmup, boxed, run_id));
    }
    // 内存中没有活动运行（例如进程重启后）：若该会话最近一轮运行未正常收尾，
    // 从 run_events 读取事件重放（按最新 run_id 过滤，并按 after 游标生成 warmup）。
    journal::attach_journal_replay(session_id, after, client_run_id).await
}

fn attach_target(
    session_id: &str,
    after: Option<u64>,
    client_run_id: Option<&str>,
) -> Option<(Arc<EventHub>, Option<u64>, String)> {
    let (hub, run_id) = {
        let runs = active_runs().lock().unwrap_or_else(|e| e.into_inner());
        let run = runs.get(session_id)?;
        (run.hub.clone(), run.run_id.clone())
    };
    // 游标只在同一 run 内有效：客户端带入的 run 与当前活动运行不一致时从头重放（新 run 序号从 0 开始）。
    let after = if client_run_id == Some(run_id.as_str()) {
        after
    } else {
        None
    };
    Some((hub, after, run_id))
}

pub(super) fn subscribe_hub(
    hub: Arc<EventHub>,
    replay_marker: bool,
    after: Option<u64>,
    run_id: Option<String>,
) -> impl Stream<Item = EngineEvent> + Send + 'static {
    let (_, events) = subscribe_hub_with_warmup(hub, replay_marker, after, run_id);
    events
}

/// 订阅事件中心：返回（游标之前被跳过的历史事件, 从游标开始的重放与后续事件流）。
/// 预热事件只用于还原上层状态，不会随事件流再次下发。
pub(super) fn subscribe_hub_with_warmup(
    hub: Arc<EventHub>,
    replay_marker: bool,
    after: Option<u64>,
    run_id: Option<String>,
) -> (
    Vec<EngineEvent>,
    impl Stream<Item = EngineEvent> + Send + 'static,
) {
    let (replay, next_index, finished, mut version) = hub.snapshot_shared();
    let base = next_index.saturating_sub(replay.len() as u64);
    // 游标是「下一条要接收的绝对序号」；窗口溢出时从当前窗口起点开始，避免向已丢弃区间请求。
    let start_cursor = after.unwrap_or(base).clamp(base, next_index);
    let skip = (start_cursor - base) as usize;
    let warmup: Vec<EngineEvent> = replay
        .iter()
        .take(skip)
        .map(|stored| stored.event.clone())
        .collect();
    let events = stream! {
        let mut cursor = start_cursor;
        let mut emitted_cursor = false;
        for stored in replay.into_iter().skip(skip) {
            yield stored.event.clone();
            cursor += 1;
            if replay_marker {
                yield EngineEvent::StreamCursor {
                    index: cursor,
                    run_id: run_id.clone().unwrap_or_default(),
                };
                emitted_cursor = true;
            }
        }
        if replay_marker {
            if !emitted_cursor {
                yield EngineEvent::StreamCursor {
                    index: cursor,
                    run_id: run_id.clone().unwrap_or_default(),
                };
            }
            yield EngineEvent::ReplayComplete;
        }
        cursor = next_index;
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
                        let events: Vec<Arc<HubEvent>> = state
                            .events
                            .iter()
                            .skip(skip)
                            .cloned()
                            .collect();
                        Some(events)
                    } else {
                        None
                    }
                };
                let Some(batch) = batch else { break; };
                for stored in batch {
                    yield stored.event.clone();
                    cursor += 1;
                    if replay_marker {
                        yield EngineEvent::StreamCursor {
                            index: cursor,
                            run_id: run_id.clone().unwrap_or_default(),
                        };
                    }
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
    };
    (warmup, events)
}

fn session_op_locks() -> &'static Mutex<HashMap<String, std::sync::Weak<tokio::sync::Mutex<()>>>> {
    static LOCKS: OnceLock<Mutex<HashMap<String, std::sync::Weak<tokio::sync::Mutex<()>>>>> =
        OnceLock::new();
    LOCKS.get_or_init(|| Mutex::new(HashMap::new()))
}

/// 获取会话级进程内异步操作锁，用于串行化「快照恢复」与「运行启动登记」两个副作用较大的操作，
/// 避免恢复在工作区文件生成途中执行而破坏运行状态。
///
/// 返回的 `OwnedMutexGuard` 在 drop 时释放；与 `sandbox/workspace.rs` 的会话锁相同，
/// 全局表只保留 `Weak` 引用并在获取时清理失效条目，避免会话 id 无界累积。
/// 锁顺序约定：先获取本操作锁，再访问 `active_runs()`，两个调用方保持一致避免死锁。
pub async fn acquire_session_op_lock(session_id: &str) -> tokio::sync::OwnedMutexGuard<()> {
    let lock = {
        let mut map = session_op_locks().lock().unwrap_or_else(|e| e.into_inner());
        map.retain(|_, weak| weak.strong_count() > 0);
        if let Some(existing) = map.get(session_id).and_then(std::sync::Weak::upgrade) {
            existing
        } else {
            let lock = Arc::new(tokio::sync::Mutex::new(()));
            map.insert(session_id.to_string(), Arc::downgrade(&lock));
            lock
        }
    };
    lock.lock_owned().await
}

/// 请求取消指定会话当前正在进行的运行（若存在）；返回是否找到活动运行。
/// 标记为已取消后，需等待旧 worker 真正退出才允许新运行接管（最多等待 5 秒），避免新旧运行同时写库。
pub fn request_cancel(session_id: &str) -> bool {
    let mut runs = active_runs().lock().unwrap_or_else(|e| e.into_inner());
    let Some(run) = runs.get_mut(session_id) else {
        return false;
    };
    run.cancelled.store(true, Ordering::SeqCst);
    let _ = run.cancel.send(true);
    true
}

/// 进程是否已进入优雅退出流程（退出期间拒绝注册新运行）。
static SHUTTING_DOWN: AtomicBool = AtomicBool::new(false);

/// 标记进入优雅退出并返回当前是否有活动运行。
pub fn begin_shutdown() {
    SHUTTING_DOWN.store(true, Ordering::SeqCst);
}

/// 是否正在优雅退出。
pub fn is_shutting_down() -> bool {
    SHUTTING_DOWN.load(Ordering::SeqCst)
}

/// 指定会话当前是否存在活动运行。
pub fn has_active_run(session_id: &str) -> bool {
    let runs = active_runs().lock().unwrap_or_else(|e| e.into_inner());
    runs.contains_key(session_id)
}

/// 等待当前所有活动运行收尾（最多 `timeout`）；无活动运行或全部退出返回 true。
/// 退出期间已拒绝新运行；循环再检查一次以覆盖取消瞬间注册的运行。
pub async fn wait_for_all_active_runs(timeout: std::time::Duration) -> bool {
    let deadline = tokio::time::Instant::now() + timeout;
    loop {
        let mut dones: Vec<tokio::sync::watch::Receiver<bool>> = {
            let runs = active_runs().lock().unwrap_or_else(|e| e.into_inner());
            runs.values().map(|run| run.done.clone()).collect()
        };
        if dones.is_empty() {
            return true;
        }
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        if remaining.is_zero() {
            return false;
        }
        let wait_all = async {
            for done in &mut dones {
                let _ = done.wait_for(|finished| *finished).await;
            }
        };
        if tokio::time::timeout(remaining, wait_all).await.is_err() {
            return false;
        }
    }
}

/// 取消所有活动运行（进程优雅退出时调用），返回当前活动运行数量（含已取消尚未退出的）。
pub fn cancel_all_active_runs() -> usize {
    begin_shutdown();
    let runs = active_runs().lock().unwrap_or_else(|e| e.into_inner());
    let total = runs.len();
    for run in runs.values() {
        if !run.cancelled.load(Ordering::SeqCst) {
            run.cancelled.store(true, Ordering::SeqCst);
            let _ = run.cancel.send(true);
        }
    }
    total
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

pub(super) fn unregister_active_run(session_id: &str, run_id: &str) {
    let mut runs = active_runs().lock().unwrap_or_else(|e| e.into_inner());
    if runs
        .get(session_id)
        .map(|run| run.run_id == run_id)
        .unwrap_or(false)
    {
        runs.remove(session_id);
    }
}

pub(super) fn is_active_run(session_id: &str, run_id: &str) -> bool {
    let runs = active_runs().lock().unwrap_or_else(|e| e.into_inner());
    runs.get(session_id)
        .map(|run| run.run_id == run_id)
        .unwrap_or(false)
}

pub(super) async fn wait_cancel(rx: &mut tokio::sync::watch::Receiver<bool>) {
    if *rx.borrow() {
        return;
    }
    let _ = rx.changed().await;
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::FileArtifact;
    use futures_util::{Stream, StreamExt};
    use std::time::Duration;

    fn warning(message: &str) -> EngineEvent {
        EngineEvent::Warning {
            message: message.to_string(),
        }
    }

    fn approx_bytes_in_state(hub: &EventHub) -> usize {
        hub.state
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .approx_bytes
    }

    fn serialized_len(event: &EngineEvent) -> usize {
        serde_json::to_string(event).expect("serialize event").len()
    }

    async fn collect_replay(stream: impl Stream<Item = EngineEvent>) -> (Vec<String>, Vec<u64>) {
        let mut stream = Box::pin(stream);
        let mut messages = Vec::new();
        let mut cursors = Vec::new();
        loop {
            match stream.next().await.expect("replay event") {
                EngineEvent::StreamCursor { index, run_id } => {
                    assert_eq!(run_id, "run_test");
                    cursors.push(index);
                }
                EngineEvent::ReplayComplete => break,
                EngineEvent::Warning { message } => messages.push(message),
                other => panic!("unexpected replay event: {other:?}"),
            }
        }
        (messages, cursors)
    }

    #[test]
    fn event_approx_bytes_counts_strings_files_and_json_payloads() {
        let small = EngineEvent::MessageDelta {
            message_id: "msg_1".into(),
            delta: "x".into(),
        };
        let large = EngineEvent::MessageDelta {
            message_id: "msg_1".into(),
            delta: "x".repeat(4096),
        };
        assert_eq!(
            event_approx_bytes(&large) - event_approx_bytes(&small),
            4095
        );

        let file_event = EngineEvent::FileUpdate {
            file: FileArtifact {
                id: "file_1".into(),
                session_id: "ses_1".into(),
                task_id: None,
                agent_id: None,
                name: "report.md".into(),
                path: "report.md".into(),
                language: "markdown".into(),
                size_bytes: 0,
                summary: "summary".into(),
                content: "a".repeat(10_000),
                status: "done".into(),
                created_at: "2026-01-01T00:00:00Z".into(),
            },
        };
        assert!(
            event_approx_bytes(&file_event) >= 10_000,
            "file content must be counted in the byte budget"
        );

        let question_event = EngineEvent::QuestionUpdate {
            message_id: "msg_q".into(),
            question: serde_json::json!({ "prompt": "q".repeat(2048) }),
        };
        assert!(
            event_approx_bytes(&question_event) >= 2048,
            "JSON payload must be counted in the byte budget"
        );
    }

    #[tokio::test]
    async fn byte_budget_evicts_oldest_and_keeps_latest() {
        let unit = serialized_len(&warning("e000"));
        let hub = EventHub::with_limits(100, unit * 3);
        for i in 0..5 {
            hub.publish(warning(&format!("e{i:03}")));
        }
        let (replay, next_index, finished, _) = hub.snapshot();
        assert_eq!(next_index, 5, "absolute cursor must count evicted events");
        assert!(!finished);
        assert_eq!(replay.len(), 3, "byte budget should cap retained events");
        let messages: Vec<String> = replay
            .into_iter()
            .map(|event| match event {
                EngineEvent::Warning { message } => message,
                other => panic!("unexpected event: {other:?}"),
            })
            .collect();
        assert_eq!(messages, vec!["e002", "e003", "e004"]);
        assert_eq!(approx_bytes_in_state(&hub), unit * 3);

        // 单条事件超过字节预算时至少保留最新 1 条；后续小事件发布后淘汰该超大事件。
        let hub = EventHub::with_limits(100, 128);
        let huge = "h".repeat(1024);
        hub.publish(warning(&huge));
        let (replay, next_index, _, _) = hub.snapshot();
        assert_eq!(next_index, 1);
        assert_eq!(replay.len(), 1);
        match &replay[0] {
            EngineEvent::Warning { message } => assert_eq!(message, &huge),
            other => panic!("unexpected event: {other:?}"),
        }
        let huge_bytes = serialized_len(&warning(&huge));
        assert!(huge_bytes > 128);
        assert_eq!(approx_bytes_in_state(&hub), huge_bytes);

        hub.publish(warning("small"));
        let (replay, next_index, _, _) = hub.snapshot();
        assert_eq!(next_index, 2);
        assert_eq!(replay.len(), 1);
        match &replay[0] {
            EngineEvent::Warning { message } => assert_eq!(message, "small"),
            other => panic!("unexpected event: {other:?}"),
        }
        assert_eq!(
            approx_bytes_in_state(&hub),
            serialized_len(&warning("small"))
        );
    }

    #[tokio::test]
    async fn event_count_limit_applies_with_custom_limits() {
        let hub = EventHub::with_limits(3, 1024 * 1024);
        for i in 0..5 {
            hub.publish(warning(&format!("c{i}")));
        }
        let (replay, next_index, _, _) = hub.snapshot();
        assert_eq!(replay.len(), 3);
        assert_eq!(next_index, 5);
    }

    #[tokio::test]
    async fn byte_budget_window_preserves_cursors_and_replay() {
        let unit = serialized_len(&warning("r000"));
        let hub = EventHub::with_limits(100, unit * 3);
        for i in 0..5u64 {
            hub.publish(warning(&format!("r{i:03}")));
        }

        // 窗口为 r002/r003/r004，next_index=5，base=2；重放游标从 base 开始。
        let mut sub = Box::pin(subscribe_hub(
            hub.clone(),
            true,
            None,
            Some("run_test".into()),
        ));
        let mut messages = Vec::new();
        let mut cursors = Vec::new();
        loop {
            match sub.next().await.expect("replay event") {
                EngineEvent::StreamCursor { index, run_id } => {
                    assert_eq!(run_id, "run_test");
                    cursors.push(index);
                }
                EngineEvent::ReplayComplete => break,
                EngineEvent::Warning { message } => messages.push(message),
                other => panic!("unexpected event: {other:?}"),
            }
        }
        assert_eq!(messages, vec!["r002", "r003", "r004"]);
        assert_eq!(cursors, vec![3, 4, 5]);

        // 游标落在窗口内时只重放其后事件。
        let (messages, cursors) = collect_replay(subscribe_hub(
            hub.clone(),
            true,
            Some(4),
            Some("run_test".into()),
        ))
        .await;
        assert_eq!(messages, vec!["r004"]);
        assert_eq!(cursors, vec![5]);

        // 游标早于窗口起点时夹到 base，仍覆盖当前窗口内全部事件。
        let (messages, cursors) = collect_replay(subscribe_hub(
            hub.clone(),
            true,
            Some(0),
            Some("run_test".into()),
        ))
        .await;
        assert_eq!(messages, vec!["r002", "r003", "r004"]);
        assert_eq!(cursors, vec![3, 4, 5]);

        // 重放后继续接收实时事件，窗口淘汰不破坏绝对序号游标。
        hub.publish(EngineEvent::SessionDone {
            session_id: "ses_bounded".into(),
        });
        let mut saw_done = false;
        let mut last_cursor = 5;
        tokio::time::timeout(Duration::from_secs(2), async {
            while let Some(event) = sub.next().await {
                match event {
                    EngineEvent::StreamCursor { index, .. } => last_cursor = index,
                    EngineEvent::SessionDone { .. } => saw_done = true,
                    EngineEvent::Warning { .. } => {}
                    other => panic!("unexpected live event: {other:?}"),
                }
            }
        })
        .await
        .expect("stream should end after terminal event");
        assert!(saw_done, "stream should deliver terminal event then end");
        assert_eq!(last_cursor, 6);
    }

    #[tokio::test]
    async fn session_op_lock_serializes_restore_and_run_registration() {
        let sid = "op_lock_mutual_exclusion";
        // 模拟恢复流程先获取会话操作锁。
        let restore_guard = acquire_session_op_lock(sid).await;

        // 模拟运行启动：按 run.rs 的顺序先拿同一把操作锁，再登记 active run。
        let run_sid = sid.to_string();
        let starter = tokio::spawn(async move {
            let guard = acquire_session_op_lock(&run_sid).await;
            let (cancel_tx, _cancel_rx) = watch::channel(false);
            let (_done_tx, done_rx) = watch::channel(false);
            active_runs()
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .insert(
                    run_sid.clone(),
                    ActiveRun {
                        run_id: "run_op_lock".to_string(),
                        cancel: cancel_tx,
                        cancelled: Arc::new(AtomicBool::new(false)),
                        done: done_rx,
                        hub: EventHub::new(),
                    },
                );
            drop(guard);
        });

        // 持锁期间运行启动被阻塞，尚未登记 active run；其他会话不受影响。
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert!(
            !has_active_run(sid),
            "run registration must wait for the session op lock"
        );
        let other = tokio::time::timeout(
            Duration::from_millis(100),
            acquire_session_op_lock("op_lock_other_session"),
        )
        .await
        .expect("different sessions should not block each other");
        drop(other);

        drop(restore_guard);
        starter.await.expect("run registration task");
        assert!(
            has_active_run(sid),
            "run registers only after restore releases the lock"
        );

        // 运行已登记后恢复重新获取锁并检查 has_active_run：必须看到运行并拒绝恢复。
        let restore_again = acquire_session_op_lock(sid).await;
        assert!(has_active_run(sid));
        unregister_active_run(sid, "run_op_lock");
        drop(restore_again);
        assert!(!has_active_run(sid));
    }

    #[tokio::test]
    async fn snapshot_shared_reuses_event_arcs_and_preserves_order_and_cursors() {
        let hub = EventHub::new();
        for i in 0..4u64 {
            hub.publish(warning(&format!("s{i}")));
        }
        let (first, next_first, finished, _) = hub.snapshot_shared();
        let (second, next_second, _, _) = hub.snapshot_shared();
        assert_eq!(next_first, 4);
        assert_eq!(next_second, 4);
        assert!(!finished);
        assert_eq!(first.len(), 4);
        // 多次快照共享同一 Arc 事件，避免每次 attach 全量复制事件载荷。
        for (a, b) in first.iter().zip(second.iter()) {
            assert!(Arc::ptr_eq(a, b), "snapshot must share event allocation");
        }
        // 订阅重放仍按序输出事件与绝对游标。
        let (messages, cursors) = collect_replay(subscribe_hub(
            hub.clone(),
            true,
            Some(2),
            Some("run_test".into()),
        ))
        .await;
        assert_eq!(messages, vec!["s2", "s3"]);
        assert_eq!(cursors, vec![3, 4]);
    }
}
