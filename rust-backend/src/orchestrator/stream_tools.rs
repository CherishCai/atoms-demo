//! 工具循环辅助：工具卡片落库 / 分段 / 广播与单轮工具调用执行（声明校验、审批门禁、取消处理）。

use adk_rust::FunctionResponseData;

use super::*;

/// 阶段级流式调用的用户提示词：按是否有前序摘要拼接，保持与演示模式一致的简洁输出约束。
pub(super) fn build_stage_user_prompt(
    prompt_with_attachments: &str,
    role_id: &str,
    stage: &str,
    extra_context: &str,
    history_block: &str,
) -> String {
    if extra_context.trim().is_empty() {
        format!(
            "用户需求：{}\n\n请以「{}」角色完成「{}」阶段，直接用简洁的中文输出结果（不超过 260 字），不要复述指令。{}",
            prompt_with_attachments,
            agent_label(role_id),
            stage_label(stage),
            history_block
        )
    } else {
        format!(
            "用户需求：{}\n\n前序产出摘要：\n{}\n\n请以「{}」角色完成「{}」阶段，直接用简洁的中文输出结果（不超过 260 字），不要复述指令。{}",
            prompt_with_attachments,
            extra_context,
            agent_label(role_id),
            stage_label(stage),
            history_block
        )
    }
}

/// 多轮追问的主控系统提示词后缀（与历史对话、工具声明配合）。
pub(super) const FOLLOW_UP_LEAD_SYSTEM_SUFFIX: &str = "这是同一会话中的后续追问。请结合历史对话与已产出文件直接回答用户，不要重新执行整套提问确认与任务拆解流程；简单问题直接回复即可，如果用户需要修改代码、运行验证、写文档或需要评审，请按需调用 dispatch_agent 把任务分派给对应的子 Agent（每次追问最多分派 3 次），等子 Agent 返回结果后再向用户汇总最终答复；如果缺少确实影响答复的关键信息，可以调用 AskUserQuestion 向用户确认（每次追问最多 2 次），不要为了确认而确认。\n你可以使用工具完成用户请求：list_files / read_file 查看工作区文件，write_file 创建或修改文件，run_command 在会话沙箱容器中执行命令（受终端白名单限制）。修改文件后请用 run_command 验证，并在最终回复中说明改动与结果。";

impl RunContext {
    /// 工具卡片统一落库 + 分段记录 + 广播，避免开始 / 取消 / 完成三处路径漂移。
    async fn publish_tool_card(
        &self,
        active_id: &str,
        tools_list: &[serde_json::Value],
        tool: &serde_json::Value,
    ) {
        let _ = repo::save_message_tools(
            &self.pool,
            active_id,
            &serde_json::Value::Array(tools_list.to_vec()),
        )
        .await;
        self.record_tool_segment(active_id, tool).await;
        self.emit(EngineEvent::ToolUpdate {
            message_id: active_id.to_string(),
            tool: tool.clone(),
        })
        .await;
    }

    /// 执行一轮解析出的工具调用（含审批门禁、取消处理、工具卡片与 FunctionResponse 回传）。
    #[allow(clippy::too_many_arguments)]
    pub(super) async fn run_tool_calls(
        &self,
        state: &mut ToolLoopState,
        calls: Vec<PendingToolCall>,
        msg: &Message,
        kind: Option<&str>,
        agent_id: &str,
        task_id: Option<&str>,
        tools: &ToolDeclarations,
        can_dispatch: bool,
        can_ask_user: bool,
        hit_tool_limit: &mut bool,
    ) -> ToolCallsRun {
        for call in calls {
            if self.is_cancelled() {
                return ToolCallsRun::Cancelled;
            }
            if state.tool_rounds >= agent_tools::MAX_TOOL_CALLS {
                // 超出总次数上限：不再执行，直接结束工具循环并给出明确终止提示。
                *hit_tool_limit = true;
                break;
            }
            state.tool_rounds += 1;
            let PendingToolCall {
                call_id,
                name,
                args,
            } = call;
            // `AskUserQuestion` 以独立提问卡片呈现，不写入主控消息的工具卡片 / 分段，也不发 tool_update。
            let is_ask_user = name == "AskUserQuestion";
            let declared = tools.contains_key(&name);
            // 只有声明过的工具才生成工具卡片；未声明的调用（包括子 Agent / 澄清阶段幻觉的
            // dispatch_agent）不执行、不生成任何工具卡片，只回错误结果。
            let has_card = !is_ask_user && declared;
            let mut tool = serde_json::Value::Null;
            if has_card {
                let active = match self
                    .ensure_active_message(&mut state.active_msg, msg, kind)
                    .await
                {
                    Ok(active) => active,
                    Err(err) => return ToolCallsRun::Failed(err),
                };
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
                state.tools_list.push(tool.clone());
                self.publish_tool_card(&active.id, &state.tools_list, &tool)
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
                let is_write = agent_tools::is_write_tool(&name);
                // 写文件审批策略只在写工具调用时读取，read/list 等只读工具避免多查一次 DB。
                let policy = if is_write {
                    match repo::get_write_policy(&self.pool, &self.session_id).await {
                        Ok(policy) => policy,
                        Err(err) => {
                            tracing::warn!(
                                "读取会话 {} 写文件审批策略失败，按 auto 处理：{err}",
                                self.session_id
                            );
                            repo::DEFAULT_WRITE_POLICY.to_string()
                        }
                    }
                } else {
                    String::new()
                };
                // 命令执行审批策略只在真正调用 run_command 时读取，auto 模式保持原有直接执行行为。
                let exec_policy = if name == "run_command" {
                    self.exec_policy().await
                } else {
                    String::new()
                };
                if policy == "ask" && is_write {
                    match self
                        .execute_write_tool_with_approval(
                            agent_id,
                            task_id,
                            &name,
                            &args,
                            &mut tool,
                            has_card,
                            &mut state.active_msg,
                            msg,
                            kind,
                            &mut state.tools_list,
                        )
                        .await
                    {
                        Some(res) => res,
                        None => return ToolCallsRun::Cancelled,
                    }
                } else if name == "run_command" && exec_policy == "ask" {
                    match self
                        .execute_command_with_approval(
                            agent_id,
                            task_id,
                            &args,
                            &mut tool,
                            has_card,
                            &mut state.active_msg,
                            msg,
                            kind,
                            &mut state.tools_list,
                        )
                        .await
                    {
                        Some(res) => res,
                        None => return ToolCallsRun::Cancelled,
                    }
                } else {
                    let mut cancel = self.cancel.clone();
                    let exec = async {
                        // 写文件工具串行执行 prepare + apply，避免并行子 Agent 同时写同一路径产生重复文件。
                        let _write_guard = if is_write {
                            Some(self.write_lock.lock().await)
                        } else {
                            None
                        };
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
                    };
                    tokio::select! {
                        res = exec => res,
                        _ = wait_cancel(&mut cancel) => {
                            if has_card {
                                tool["status"] = serde_json::json!("error");
                                tool["output"] = serde_json::json!("已取消");
                                tool["finished_at"] = serde_json::json!(now_iso());
                                if let Some(last) = state.tools_list.last_mut() {
                                    *last = tool.clone();
                                }
                                let active = match self
                                    .ensure_active_message(&mut state.active_msg, msg, kind)
                                    .await
                                {
                                    Ok(active) => active,
                                    Err(err) => return ToolCallsRun::Failed(err),
                                };
                                self.publish_tool_card(&active.id, &state.tools_list, &tool)
                                    .await;
                            }
                            return ToolCallsRun::Cancelled;
                        }
                    }
                }
            } else {
                agent_tools::ToolResult {
                    ok: false,
                    events: vec![],
                    output: format!("当前请求未声明工具 {name}，请只使用已声明的工具"),
                }
            };
            if self.is_cancelled() {
                return ToolCallsRun::Cancelled;
            }
            for event in result.events {
                self.emit(event).await;
            }
            if is_ask_user && result.ok {
                // 提问卡片是独立消息：结束当前消息，后续输出由新消息承载（排在提问卡片之后）。
                let old = self
                    .finish_active_message(&mut state.active_msg, &mut state.acc, kind)
                    .await;
                if !old.is_empty() {
                    state.previous_acc = old;
                }
                state.tools_list.clear();
                state.chunk_step = 0;
            }
            if has_card {
                let active = match self
                    .ensure_active_message(&mut state.active_msg, msg, kind)
                    .await
                {
                    Ok(active) => active,
                    Err(err) => return ToolCallsRun::Failed(err),
                };
                tool["status"] = serde_json::json!(if result.ok { "done" } else { "error" });
                tool["output"] = serde_json::json!(result.output);
                tool["finished_at"] = serde_json::json!(now_iso());
                if let Some(last) = state.tools_list.last_mut() {
                    *last = tool.clone();
                }
                self.publish_tool_card(&active.id, &state.tools_list, &tool)
                    .await;
            }
            state.contents.push(Content {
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
        ToolCallsRun::Continue
    }
}
