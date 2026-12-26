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
) -> Option<(impl Stream<Item = EngineEvent> + Send + 'static, String)> {
    let (hub, run_id) = {
        let runs = active_runs().lock().unwrap_or_else(|e| e.into_inner());
        let run = runs.get(session_id)?;
        (run.hub.clone(), run.run_id.clone())
    };
    Some((subscribe_hub(hub, true), run_id))
}

pub(super) fn subscribe_hub(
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

/// 等待当前所有活动运行收尾（最多 `timeout`）；无活动运行或全部退出返回 true。
pub async fn wait_for_all_active_runs(timeout: std::time::Duration) -> bool {
    let mut dones: Vec<tokio::sync::watch::Receiver<bool>> = {
        let runs = active_runs().lock().unwrap_or_else(|e| e.into_inner());
        runs.values().map(|run| run.done.clone()).collect()
    };
    if dones.is_empty() {
        return true;
    }
    let wait_all = async {
        for done in &mut dones {
            let _ = done.wait_for(|finished| *finished).await;
        }
    };
    tokio::time::timeout(timeout, wait_all).await.is_ok()
}

/// 取消所有活动运行（进程优雅退出时调用），返回触发取消的运行数量。
pub fn cancel_all_active_runs() -> usize {
    let runs = active_runs().lock().unwrap_or_else(|e| e.into_inner());
    let mut count = 0;
    for run in runs.values() {
        if !run.cancelled.load(Ordering::SeqCst) {
            run.cancelled.store(true, Ordering::SeqCst);
            let _ = run.cancel.send(true);
            count += 1;
        }
    }
    count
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
