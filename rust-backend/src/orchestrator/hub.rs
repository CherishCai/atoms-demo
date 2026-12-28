//! 事件中心与活动运行注册表：事件重放、订阅通知与按会话取消/接管。

use std::collections::{HashMap, VecDeque};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use async_stream::stream;
use futures_util::Stream;
use tokio::sync::watch;

use crate::models::EngineEvent;

/// 事件重放历史上限：超出后丢弃最旧事件（订阅者自动跳到窗口起点），避免超长运行无限占用内存。
pub(super) const MAX_HUB_EVENTS: usize = 20_000;

/// 单次运行的事件历史与订阅通知：客户端断开不再取消运行，刷新后可从历史起点重放并继续监听。
struct HubState {
    events: VecDeque<EngineEvent>,
    /// 下一条事件将分配到的绝对序号（含已被丢弃的旧事件），供订阅者计算游标。
    next_index: u64,
    finished: bool,
    generation: u64,
}

pub(super) struct EventHub {
    state: Mutex<HubState>,
    version: watch::Sender<u64>,
}

impl EventHub {
    pub(super) fn new() -> Arc<Self> {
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

    pub(super) fn publish(&self, event: EngineEvent) {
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
        self.version.send_replace(generation);
    }

    pub(super) fn snapshot(&self) -> (Vec<EngineEvent>, u64, bool, watch::Receiver<u64>) {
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
pub(super) struct ActiveRun {
    pub(super) run_id: String,
    pub(super) cancel: watch::Sender<bool>,
    pub(super) cancelled: Arc<AtomicBool>,
    /// 运行收尾后由 worker 置为 true，供中断 / 接管流程等待旧 worker 真正退出。
    pub(super) done: watch::Receiver<bool>,
    pub(super) hub: Arc<EventHub>,
}

/// 同一会话已有活动运行时再次启动返回的错误（映射为 HTTP 409）。
#[derive(Debug, Clone, Copy)]
pub struct RunAlreadyActive;

pub(super) fn active_runs() -> &'static Mutex<HashMap<String, ActiveRun>> {
    static ACTIVE: OnceLock<Mutex<HashMap<String, ActiveRun>>> = OnceLock::new();
    ACTIVE.get_or_init(|| Mutex::new(HashMap::new()))
}

/// 返回指定会话当前活动运行的事件流与运行令牌（不存在则返回 None）。
pub fn attach_session_events(
    session_id: &str,
    after: Option<u64>,
    client_run_id: Option<&str>,
) -> Option<(impl Stream<Item = EngineEvent> + Send + 'static, String)> {
    let (hub, after, run_id) = attach_target(session_id, after, client_run_id)?;
    Some((
        subscribe_hub(hub, true, after, Some(run_id.clone())),
        run_id,
    ))
}

/// 同 [`attach_session_events`]，但额外返回游标之前被跳过的历史事件，用于预热上层映射器状态
/// （例如 AG-UI 重连时从流式消息中间恢复，需让 mapper 知道该消息已开启）。
pub fn attach_session_events_with_warmup(
    session_id: &str,
    after: Option<u64>,
    client_run_id: Option<&str>,
) -> Option<(
    Vec<EngineEvent>,
    impl Stream<Item = EngineEvent> + Send + 'static,
    String,
)> {
    let (hub, after, run_id) = attach_target(session_id, after, client_run_id)?;
    let (warmup, events) = subscribe_hub_with_warmup(hub, true, after, Some(run_id.clone()));
    Some((warmup, events, run_id))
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
    let (replay, next_index, finished, mut version) = hub.snapshot();
    let base = next_index.saturating_sub(replay.len() as u64);
    // 游标是「下一条要接收的绝对序号」；窗口溢出时从当前窗口起点开始，避免向已丢弃区间请求。
    let start_cursor = after.unwrap_or(base).clamp(base, next_index);
    let skip = (start_cursor - base) as usize;
    let warmup: Vec<EngineEvent> = replay.iter().take(skip).cloned().collect();
    let events = stream! {
        let mut cursor = start_cursor;
        let mut emitted_cursor = false;
        for event in replay.into_iter().skip(skip) {
            yield event;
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
                        let events: Vec<EngineEvent> =
                            state.events.iter().skip(skip).cloned().collect();
                        Some(events)
                    } else {
                        None
                    }
                };
                let Some(batch) = batch else { break; };
                for event in batch {
                    yield event;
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
