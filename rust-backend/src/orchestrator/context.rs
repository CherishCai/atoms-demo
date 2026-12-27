//! 编排上下文核心辅助：消息 / 步骤 / 任务 / 取消与事件广播。

use std::time::Duration;

use crate::error::AppError;
use crate::models::{EngineEvent, Message, UpdateTask};
use crate::repo::{self, new_id, now_iso};

use super::RunContext;
use super::hub::wait_cancel;

impl RunContext {
    pub(super) async fn emit(&self, event: EngineEvent) {
        self.hub.publish(event);
    }

    /// 追加一段思考 / 正文文本分段并持久化；同类型连续增量合并到最后一个分段。
    pub(super) async fn record_text_segment(&self, message_id: &str, kind: &str, delta: &str) {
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
    pub(super) async fn append_message_note(&self, msg_id: &str, acc: &mut String, note: &str) {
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
    pub(super) async fn record_tool_segment(&self, message_id: &str, tool: &serde_json::Value) {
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

    pub(super) fn is_cancelled(&self) -> bool {
        *self.cancel.borrow()
    }

    pub(super) async fn pause(&self, multiplier: u64) {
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
    pub(super) async fn sleep_or_cancel(&self, duration: Duration) {
        if self.is_cancelled() {
            return;
        }
        let mut cancel = self.cancel.clone();
        tokio::select! {
            _ = tokio::time::sleep(duration) => {}
            _ = wait_cancel(&mut cancel) => {}
        }
    }

    pub(super) async fn set_step(&mut self, idx: usize, status: &str) -> Result<(), AppError> {
        let updated = repo::update_step_status(&self.pool, &self.steps[idx].id, status).await?;
        self.steps[idx] = updated.clone();
        self.emit(EngineEvent::StepUpdate { step: updated }).await;
        Ok(())
    }

    /// 写入并广播一条消息（不携带 assignment / parent_ref 的简化入口）。
    #[allow(clippy::too_many_arguments)]
    pub(super) async fn start_message(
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
    pub(super) async fn start_message_full(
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
    pub(super) async fn end_message(&self, msg: &Message, kind: &str) {
        self.emit(EngineEvent::MessageEnd {
            message_id: msg.id.clone(),
            kind: Some(kind.to_string()),
        })
        .await;
    }

    /// 确保主控当前活跃消息存在：`AskUserQuestion` 之后的输出需要新建消息（排在提问卡片之后）。
    pub(super) async fn ensure_active_message(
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
    pub(super) async fn finish_active_message(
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

    pub(super) async fn update_task(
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
