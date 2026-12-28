//! Agent 写文件前审批（会话策略 ask）：生成统一 diff、发布待审批事件并挂起工具执行，
//! 等待用户批准 / 拒绝 / 超时 / 取消后收束审批记录并继续工具循环。

use std::time::Duration;

use serde_json::{Value, json};

use crate::agent_tools;
use crate::approvals::{self, ApprovalOutcome};
use crate::models::{EngineEvent, Message, WriteApproval};
use crate::repo::{self, new_id, now_iso};

use super::RunContext;
use super::hub::wait_cancel;

enum ApprovalWait {
    Decided(ApprovalOutcome),
    TimedOut,
    Cancelled,
}

impl RunContext {
    /// 在会话策略为 ask 时执行一次写文件工具调用（write_file / edit_file）：
    /// 先校验并准备写入计划 → 落库 pending 审批记录 → 工具卡片切换 awaiting_approval 并推送事件 →
    /// 等待用户决定（支持超时 / 运行取消）→ 批准后真正落库，拒绝 / 超时返回失败结果给模型。
    ///
    /// 返回 `None` 表示等待期间运行被取消，调用方应保存进度并结束本轮工具循环。
    #[allow(clippy::too_many_arguments)]
    pub(super) async fn execute_write_tool_with_approval(
        &self,
        agent_id: &str,
        task_id: Option<&str>,
        name: &str,
        args: &Value,
        tool: &mut Value,
        has_card: bool,
        active_msg: &mut Option<Message>,
        msg_template: &Message,
        kind: Option<&str>,
        tools_list: &mut [Value],
    ) -> Option<agent_tools::ToolResult> {
        let plan = match agent_tools::prepare_write(&self.pool, &self.session_id, name, args).await
        {
            Ok(plan) => plan,
            Err(message) => {
                return Some(agent_tools::ToolResult {
                    ok: false,
                    events: Vec::new(),
                    output: message,
                });
            }
        };
        let message_id = if has_card {
            match self
                .ensure_active_message(active_msg, msg_template, kind)
                .await
            {
                Ok(active) => Some(active.id),
                Err(err) => {
                    return Some(agent_tools::ToolResult {
                        ok: false,
                        events: Vec::new(),
                        output: format!("创建工具消息失败：{err}"),
                    });
                }
            }
        } else {
            None
        };
        let tool_id = tool.get("id").and_then(Value::as_str).map(str::to_string);
        let approval_id = new_id("appr");
        let requested_at = now_iso();
        let diff = agent_tools::unified_diff(&plan.path, &plan.old_content, &plan.content);
        let mut record = WriteApproval {
            id: approval_id.clone(),
            session_id: self.session_id.clone(),
            message_id: message_id.clone(),
            tool_id: tool_id.clone(),
            tool_name: name.to_string(),
            agent_id: agent_id.to_string(),
            path: plan.path.clone(),
            change_type: plan.change_type.clone(),
            old_content: plan.old_content.clone(),
            new_content: plan.content.clone(),
            diff,
            status: "pending".to_string(),
            reason: String::new(),
            requested_at,
            decided_at: None,
            decided_by: String::new(),
        };
        let mut rx = approvals::register(&approval_id);
        let _pending_guard = approvals::PendingGuard::new(&approval_id);
        if let Err(err) = repo::insert_write_approval(&self.pool, &record).await {
            approvals::cancel(&approval_id);
            tracing::error!(
                "落库写文件审批记录失败（session={} path={}）：{err}",
                self.session_id,
                plan.path
            );
            return Some(agent_tools::ToolResult {
                ok: false,
                events: Vec::new(),
                output: "创建写文件审批失败，请稍后重试".into(),
            });
        }
        if has_card {
            tool["status"] = json!("awaiting_approval");
            tool["approval_id"] = json!(approval_id);
            if let Some(last) = tools_list.last_mut() {
                *last = tool.clone();
            }
            if let Some(mid) = message_id.as_deref() {
                let _ =
                    repo::save_message_tools(&self.pool, mid, &Value::Array(tools_list.to_vec()))
                        .await;
                self.record_tool_segment(mid, tool).await;
                self.emit(EngineEvent::ToolUpdate {
                    message_id: mid.to_string(),
                    tool: tool.clone(),
                })
                .await;
            }
        }
        self.emit(EngineEvent::WriteApprovalUpdate {
            approval: record.clone(),
        })
        .await;

        let wait = self.wait_for_approval_decision(&approval_id, &mut rx).await;
        match wait {
            ApprovalWait::Decided(outcome) => {
                let status = if outcome.approved {
                    "approved"
                } else {
                    "rejected"
                };
                let reason = outcome.reason.unwrap_or_default();
                let settled =
                    repo::settle_write_approval(&self.pool, &approval_id, status, &reason, "user")
                        .await;
                let approval = match settled {
                    Ok(Some(record)) => record,
                    Ok(None) => repo::get_write_approval(&self.pool, &approval_id)
                        .await
                        .unwrap_or_else(|_| record.clone()),
                    Err(err) => {
                        tracing::warn!("更新写文件审批状态失败（{approval_id}）：{err}");
                        let mut fallback = record.clone();
                        fallback.status = status.to_string();
                        fallback.reason = reason.clone();
                        fallback.decided_by = "user".to_string();
                        fallback.decided_at = Some(now_iso());
                        fallback
                    }
                };
                record = approval.clone();
                self.emit(EngineEvent::WriteApprovalUpdate { approval })
                    .await;
                if outcome.approved && record.status == "approved" {
                    // 与自动应用路径共用写锁：审批通过后应用写操作时串行校验并落库，避免并发覆盖。
                    let _write_guard = self.write_lock.lock().await;
                    let result = agent_tools::apply_prepared_write(
                        &self.pool,
                        &self.session_id,
                        agent_id,
                        task_id,
                        &plan,
                    )
                    .await;
                    Some(result)
                } else if outcome.approved {
                    Some(agent_tools::ToolResult {
                        ok: false,
                        events: Vec::new(),
                        output: format!(
                            "审批已失效或已处理（当前状态：{}），未写入文件 {}，请重新尝试。",
                            record.status, plan.path
                        ),
                    })
                } else {
                    let reason_text = if record.reason.trim().is_empty() {
                        "未说明原因".to_string()
                    } else {
                        record.reason.trim().to_string()
                    };
                    Some(agent_tools::ToolResult {
                        ok: false,
                        events: Vec::new(),
                        output: format!(
                            "用户拒绝了写文件操作 {}（原因：{reason_text}）。不要重复写入相同内容，请根据用户意见调整方案后继续。",
                            plan.path
                        ),
                    })
                }
            }
            ApprovalWait::TimedOut => {
                let reason = "等待用户审批超时，已跳过本次写入";
                let settled = repo::settle_write_approval(
                    &self.pool,
                    &approval_id,
                    "expired",
                    reason,
                    "system",
                )
                .await;
                let approval = match settled {
                    Ok(Some(record)) => record,
                    Ok(None) => repo::get_write_approval(&self.pool, &approval_id)
                        .await
                        .unwrap_or_else(|_| record.clone()),
                    Err(err) => {
                        tracing::warn!("超时收束写文件审批失败（{approval_id}）：{err}");
                        let mut fallback = record.clone();
                        fallback.status = "expired".to_string();
                        fallback.reason = reason.to_string();
                        fallback.decided_by = "system".to_string();
                        fallback.decided_at = Some(now_iso());
                        fallback
                    }
                };
                self.emit(EngineEvent::WriteApprovalUpdate { approval })
                    .await;
                Some(agent_tools::ToolResult {
                    ok: false,
                    events: Vec::new(),
                    output: format!(
                        "写文件操作未获批准：等待用户审批超时（{}），已跳过本次写入。",
                        plan.path
                    ),
                })
            }
            ApprovalWait::Cancelled => {
                let reason = "运行已取消";
                let settled = repo::settle_write_approval(
                    &self.pool,
                    &approval_id,
                    "cancelled",
                    reason,
                    "system",
                )
                .await;
                let approval = match settled {
                    Ok(Some(record)) => record,
                    Ok(None) => repo::get_write_approval(&self.pool, &approval_id)
                        .await
                        .unwrap_or_else(|_| record.clone()),
                    Err(err) => {
                        tracing::warn!("取消收束写文件审批失败（{approval_id}）：{err}");
                        let mut fallback = record.clone();
                        fallback.status = "cancelled".to_string();
                        fallback.reason = reason.to_string();
                        fallback.decided_by = "system".to_string();
                        fallback.decided_at = Some(now_iso());
                        fallback
                    }
                };
                self.emit(EngineEvent::WriteApprovalUpdate { approval })
                    .await;
                if has_card {
                    tool["status"] = json!("error");
                    tool["output"] = json!("已取消");
                    tool["finished_at"] = json!(now_iso());
                    if let Some(last) = tools_list.last_mut() {
                        *last = tool.clone();
                    }
                    if let Some(mid) = message_id.as_deref() {
                        let _ = repo::save_message_tools(
                            &self.pool,
                            mid,
                            &Value::Array(tools_list.to_vec()),
                        )
                        .await;
                        self.record_tool_segment(mid, tool).await;
                        self.emit(EngineEvent::ToolUpdate {
                            message_id: mid.to_string(),
                            tool: tool.clone(),
                        })
                        .await;
                    }
                }
                None
            }
        }
    }

    /// 等待审批决定：优先响应已到达的决定；超时 / 运行取消时原子抢占等待项并返回对应终态。
    async fn wait_for_approval_decision(
        &self,
        approval_id: &str,
        rx: &mut tokio::sync::oneshot::Receiver<ApprovalOutcome>,
    ) -> ApprovalWait {
        let timeout = Duration::from_millis(self.config.write_approval_timeout_ms);
        let deadline = tokio::time::Instant::now() + timeout;
        let mut cancel = self.cancel.clone();
        tokio::select! {
            biased;
            res = &mut *rx => match res {
                Ok(outcome) => ApprovalWait::Decided(outcome),
                Err(_) => {
                    if self.is_cancelled() {
                        ApprovalWait::Cancelled
                    } else {
                        ApprovalWait::TimedOut
                    }
                }
            },
            _ = tokio::time::sleep_until(deadline) => {
                if approvals::cancel(approval_id) {
                    ApprovalWait::TimedOut
                } else {
                    Self::resolve_late_decision(rx, ApprovalWait::TimedOut).await
                }
            },
            _ = wait_cancel(&mut cancel) => {
                if approvals::cancel(approval_id) {
                    ApprovalWait::Cancelled
                } else {
                    Self::resolve_late_decision(rx, ApprovalWait::Cancelled).await
                }
            },
        }
    }

    /// 审批等待项已被另一路径决定移除时，短暂等待决定送达（避免与提交决定的发送窗口竞态）。
    async fn resolve_late_decision(
        rx: &mut tokio::sync::oneshot::Receiver<ApprovalOutcome>,
        fallback: ApprovalWait,
    ) -> ApprovalWait {
        if let Ok(outcome) = rx.try_recv() {
            return ApprovalWait::Decided(outcome);
        }
        match tokio::time::timeout(Duration::from_millis(200), &mut *rx).await {
            Ok(Ok(outcome)) => ApprovalWait::Decided(outcome),
            _ => fallback,
        }
    }
}
