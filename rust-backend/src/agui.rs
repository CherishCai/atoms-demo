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
//! 顺序要点：`TOOL_CALL_START` 之前必须先关闭文本消息；同一 id 的文本消息在整条消息结束（`MessageEnd`）
//! 前若因工具调用关闭了文本分段，后续正文到达时会重新开启一个 `TEXT_MESSAGE_START` / `TEXT_MESSAGE_END`
//! 分段继续输出（`Streaming` 消息的 `MessageEnd` 才对应 CUSTOM `message_end` 收尾）。
//! 编排器中「流式消息」的正文总是在首段正文到达时才开启文本分段。

use ag_ui::Event;
use async_stream::stream;
use futures_util::{Stream, StreamExt};

use crate::models::EngineEvent;

mod constants;
mod mapper;

pub use constants::*;
pub use mapper::AgUiMapper;

#[cfg(test)]
mod tests;

/// 把内部事件流转换为 AG-UI `Event` 流：首帧 `RUN_STARTED`，末帧 `RUN_FINISHED` / `RUN_ERROR`。
///
/// 若上游事件流未发出终止帧就结束，这里补发 `RUN_ERROR`，保证客户端看到的流始终合法。
pub fn map_stream(
    events: impl Stream<Item = EngineEvent> + Send + 'static,
    thread_id: String,
    run_id: String,
) -> impl Stream<Item = Event> + Send + 'static {
    map_stream_with_warmup(events, Vec::new(), thread_id, run_id)
}

/// 带历史预热事件的映射入口：先把游标之前被跳过的历史事件按顺序喂给 mapper 并丢弃其输出，
/// 仅让其内部状态生效（如已开启的流式消息、工具调用与步骤），再从 `events` 正常输出。
///
/// 这样重连游标位于某条流式消息中间时，mapper 已知道该消息 `opened=true`，只补发后续
/// `TEXT_MESSAGE_CONTENT` 与 `TEXT_MESSAGE_END`，不会重复 `TEXT_MESSAGE_START`；同时预热阶段
/// 记录的 `saw_started` / `saw_terminal` 可避免收尾时误补 `RUN_STARTED`。
/// 无预热历史时与 [`map_stream`] 行为完全一致。
pub fn map_stream_with_warmup(
    events: impl Stream<Item = EngineEvent> + Send + 'static,
    warmup: Vec<EngineEvent>,
    thread_id: String,
    run_id: String,
) -> impl Stream<Item = Event> + Send + 'static {
    stream! {
        let mut mapper = AgUiMapper::new(thread_id.clone(), run_id.clone());
        let mut saw_started = false;
        let mut saw_terminal = false;
        let mut saw_replay_complete = false;
        for event in &warmup {
            if matches!(event, EngineEvent::ReplayComplete) {
                saw_replay_complete = true;
            }
            for ev in mapper.map(event) {
                match ev.event_type() {
                    ag_ui::EventType::RunStarted => saw_started = true,
                    ag_ui::EventType::RunFinished | ag_ui::EventType::RunError => saw_terminal = true,
                    _ => {}
                }
            }
        }
        futures_util::pin_mut!(events);
        while let Some(event) = events.next().await {
            if matches!(event, EngineEvent::ReplayComplete) {
                saw_replay_complete = true;
            }
            for ev in mapper.map(&event) {
                match ev.event_type() {
                    ag_ui::EventType::RunStarted => saw_started = true,
                    ag_ui::EventType::RunFinished | ag_ui::EventType::RunError => saw_terminal = true,
                    _ => {}
                }
                yield ev;
            }
        }
        // 重放流以 ReplayComplete 正常收尾（如进程重启后读取 run_events 结束），
        // 不应再补发 RUN_ERROR 或 RUN_STARTED。
        if !saw_terminal && !saw_replay_complete {
            if !saw_started {
                yield Event::run_started(thread_id, run_id);
            }
            yield Event::run_error("event stream ended before the run finished");
        }
    }
}
