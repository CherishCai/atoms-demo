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
