//! Agent 写文件 / 执行命令前审批（会话策略 ask）：落库待审批记录、发布待审批事件并挂起工具执行，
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

/// 审批等待结果：决定调用方是否需要继续执行工具（写入 / 运行命令）。
enum ApprovalGate {
    /// 用户批准且记录已成功落为 approved。
    Approved,
    /// 用户拒绝（含拒绝原因）。
    Rejected(WriteApproval),
    /// 等待超时，记录已落为 expired。
    Expired,
    /// 用户提交批准但记录已不是 approved（并发 / 已失效）。
    Stale(WriteApproval),
    /// 等待期间运行被取消（已收束审批与工具卡片）。
    Cancelled,
    /// 落库审批记录失败。
    CreateFailed,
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
        let record = WriteApproval {
            id: approval_id,
            session_id: self.session_id.clone(),
            message_id: message_id.clone(),
            tool_id,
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
        match self
            .gate_tool_approval(record, has_card, tool, tools_list)
            .await
        {
            ApprovalGate::Approved => {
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
            }
            ApprovalGate::Stale(record) => Some(agent_tools::ToolResult {
                ok: false,
                events: Vec::new(),
                output: format!(
                    "审批已失效或已处理（当前状态：{}），未写入文件 {}，请重新尝试。",
                    record.status, plan.path
                ),
            }),
            ApprovalGate::Rejected(record) => {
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
            ApprovalGate::Expired => Some(agent_tools::ToolResult {
                ok: false,
                events: Vec::new(),
                output: format!(
                    "写文件操作未获批准：等待用户审批超时（{}），已跳过本次写入。",
                    plan.path
                ),
            }),
            ApprovalGate::Cancelled => None,
            ApprovalGate::CreateFailed => {
                tracing::error!(
                    "落库写文件审批记录失败（session={} path={}）",
                    self.session_id,
                    plan.path
                );
                Some(agent_tools::ToolResult {
                    ok: false,
                    events: Vec::new(),
                    output: "创建写文件审批失败，请稍后重试".into(),
                })
            }
        }
    }

    /// 在会话 exec_policy 为 ask 时执行一次 run_command 调用：
    /// 先按终端白名单校验命令 → 复用写审批记录 / 注册表 / 事件机制挂起等待 →
    /// 批准后执行原有 `run_command`，拒绝 / 超时返回失败结果给模型，取消时收束审批并结束工具循环。
    ///
    /// 返回 `None` 表示运行被取消，调用方应保存进度并结束本轮工具循环。
    #[allow(clippy::too_many_arguments)]
    pub(super) async fn execute_command_with_approval(
        &self,
        agent_id: &str,
        task_id: Option<&str>,
        args: &Value,
        tool: &mut Value,
        has_card: bool,
        active_msg: &mut Option<Message>,
        msg_template: &Message,
        kind: Option<&str>,
        tools_list: &mut [Value],
    ) -> Option<agent_tools::ToolResult> {
        let Some(raw_command) = args
            .get("command")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
        else {
            return Some(agent_tools::ToolResult {
                ok: false,
                events: Vec::new(),
                output: "缺少参数 command".into(),
            });
        };
        // 审批前先做终端白名单校验：非法命令直接拒绝，不产生无意义的审批请求。
        let command = match crate::sandbox::validate_terminal_command(&raw_command) {
            Ok(command) => command,
            Err(err) => {
                return Some(agent_tools::ToolResult {
                    ok: false,
                    events: Vec::new(),
                    output: format!("命令被拒绝：{err}"),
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
        let record = WriteApproval {
            id: approval_id.clone(),
            session_id: self.session_id.clone(),
            message_id: message_id.clone(),
            tool_id,
            tool_name: "run_command".to_string(),
            agent_id: agent_id.to_string(),
            path: "command".to_string(),
            change_type: "command".to_string(),
            old_content: String::new(),
            new_content: command.clone(),
            diff: format!("执行命令：{command}"),
            status: "pending".to_string(),
            reason: String::new(),
            requested_at,
            decided_at: None,
            decided_by: String::new(),
        };
        match self
            .gate_tool_approval(record, has_card, tool, tools_list)
            .await
        {
            ApprovalGate::Approved => {
                // 批准后调用原有 run_command 分发：保留白名单、后台任务闸门、沙箱与模拟运行行为。
                let mut cancel = self.cancel.clone();
                let exec = agent_tools::execute(
                    &self.pool,
                    &self.config,
                    self.runtime,
                    &self.session_id,
                    agent_id,
                    task_id,
                    "run_command",
                    args,
                );
                let result = tokio::select! {
                    res = exec => res,
                    _ = wait_cancel(&mut cancel) => {
                        self.mark_tool_cancelled(tool, has_card, message_id.as_deref(), tools_list)
                            .await;
                        return None;
                    }
                };
                Some(result)
            }
            ApprovalGate::Rejected(record) => {
                let reason_text = if record.reason.trim().is_empty() {
                    "未说明原因".to_string()
                } else {
                    record.reason.trim().to_string()
                };
                Some(agent_tools::ToolResult {
                    ok: false,
                    events: Vec::new(),
                    output: format!("用户拒绝执行命令：{reason_text}"),
                })
            }
            ApprovalGate::Stale(record) => Some(agent_tools::ToolResult {
                ok: false,
                events: Vec::new(),
                output: format!(
                    "审批已失效或已处理（当前状态：{}），未执行命令，请重新尝试。",
                    record.status
                ),
            }),
            ApprovalGate::Expired => Some(agent_tools::ToolResult {
                ok: false,
                events: Vec::new(),
                output: "命令执行未获批准：等待用户审批超时，已跳过执行。".into(),
            }),
            ApprovalGate::Cancelled => None,
            ApprovalGate::CreateFailed => {
                tracing::error!(
                    "落库命令执行审批记录失败（session={} command={}）",
                    self.session_id,
                    command
                );
                Some(agent_tools::ToolResult {
                    ok: false,
                    events: Vec::new(),
                    output: "创建命令执行审批失败，请稍后重试".into(),
                })
            }
        }
    }

    /// 通用审批挂起流程（写文件与命令执行共用）：
    /// 注册等待通道 → 落库 pending 记录 → 工具卡片切 awaiting_approval 并推送事件 →
    /// 等待批准 / 拒绝 / 超时 / 取消 → 落库终态并推送审批更新事件。
    async fn gate_tool_approval(
        &self,
        mut record: WriteApproval,
        has_card: bool,
        tool: &mut Value,
        tools_list: &mut [Value],
    ) -> ApprovalGate {
        let approval_id = record.id.clone();
        let mut rx = approvals::register(&approval_id);
        let _pending_guard = approvals::PendingGuard::new(&approval_id);
        if let Err(err) = repo::insert_write_approval(&self.pool, &record).await {
            approvals::cancel(&approval_id);
            tracing::warn!("落库审批记录失败（{approval_id}）：{err}");
            return ApprovalGate::CreateFailed;
        }
        if has_card {
            tool["status"] = json!("awaiting_approval");
            tool["approval_id"] = json!(approval_id);
            if let Some(last) = tools_list.last_mut() {
                *last = tool.clone();
            }
            if let Some(mid) = record.message_id.as_deref() {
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
                        tracing::warn!("更新审批状态失败（{approval_id}）：{err}");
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
                if outcome.approved {
                    if record.status == "approved" {
                        ApprovalGate::Approved
                    } else {
                        ApprovalGate::Stale(record)
                    }
                } else {
                    ApprovalGate::Rejected(record)
                }
            }
            ApprovalWait::TimedOut => {
                let reason = "等待用户审批超时，已跳过本次操作";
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
                        tracing::warn!("超时收束审批失败（{approval_id}）：{err}");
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
                ApprovalGate::Expired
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
                        tracing::warn!("取消收束审批失败（{approval_id}）：{err}");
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
                    self.mark_tool_cancelled(
                        tool,
                        has_card,
                        record.message_id.as_deref(),
                        tools_list,
                    )
                    .await;
                }
                ApprovalGate::Cancelled
            }
        }
    }

    /// 把工具卡片标为已取消并持久化 / 推送（审批等待或执行期间运行被取消）。
    async fn mark_tool_cancelled(
        &self,
        tool: &mut Value,
        has_card: bool,
        message_id: Option<&str>,
        tools_list: &mut [Value],
    ) {
        if !has_card {
            return;
        }
        tool["status"] = json!("error");
        tool["output"] = json!("已取消");
        tool["finished_at"] = json!(now_iso());
        if let Some(last) = tools_list.last_mut() {
            *last = tool.clone();
        }
        if let Some(mid) = message_id {
            let _ =
                repo::save_message_tools(&self.pool, mid, &Value::Array(tools_list.to_vec())).await;
            self.record_tool_segment(mid, tool).await;
            self.emit(EngineEvent::ToolUpdate {
                message_id: mid.to_string(),
                tool: tool.clone(),
            })
            .await;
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
