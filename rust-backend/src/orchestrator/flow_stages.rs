//! 追问阶段辅助：多轮追问历史上下文构建与追问运行收尾。

use super::*;

/// 构造首轮真实模型阶段（子 Agent / 评审）的系统与用户提示词、交付清单与前序摘要。
pub(super) async fn first_round_llm_prompts(
    ctx: &RunContext,
    role_id: &str,
    stage: &str,
    plan: &mock::TaskPlan,
    context: &str,
) -> (String, String) {
    let system = ctx
        .role_system_prompt(
            role_id,
            &format!(
                "你在首轮协作中负责「{}」阶段。请使用工具完成工作：list_files / search_files 查看或检索工作区文件，read_file 读取文件，\
write_file 创建或覆盖文件，edit_file 修改已有文件，run_command 在会话沙箱容器中执行命令验证（受终端白名单限制）。\
必须用 write_file 把所有指定交付文件写入工作区，路径必须与计划一致；可按需创建额外支撑文件。\
完成后用简洁中文总结产出与验证结果。",
                crate::orchestrator::stage_label(stage)
            ),
        )
        .await;
    let history_block = history_block(&ctx.agent_history(role_id).await);
    let deliverables_list = plan
        .deliverables
        .iter()
        .map(|d| format!("- {}（{}）", d.path, d.summary))
        .collect::<Vec<_>>()
        .join("\n");
    let context_block = if context.trim().is_empty() {
        "（无）".to_string()
    } else {
        truncate_collapsed(context, 2000)
    };
    let user = format!(
        "用户需求：{}\n\n请以「{}」角色完成「{}」阶段。\n任务标题：{}\n任务说明：{}\n\
需要产出的交付文件（全部写入工作区，路径必须一致）：\n{}\n前序产出摘要：\n{}{}",
        ctx.prompt_with_attachments(),
        agent_label(role_id),
        crate::orchestrator::stage_label(stage),
        plan.title,
        plan.description,
        deliverables_list,
        context_block,
        history_block
    );
    (system, user)
}

/// 构造修复阶段的系统 / 用户提示词（注入 coder 历史工作轨迹与按需检索的工作区产物清单）。
pub(super) async fn fix_stage_prompts(ctx: &RunContext, review: &ReviewStage) -> (String, String) {
    let system = ctx
        .role_system_prompt(
            "coder",
            "你现在作为编码 Agent 修复评审提出的问题。你可以使用工具完成工作：list_files / search_files 查看或检索工作区文件，read_file 读取文件，edit_file 对已有交付文件做精确修改（优先），write_file 覆盖或新增文件，run_command 在会话沙箱容器中执行命令（受终端白名单限制）。修复结果必须写回会话产物文件（修改会立即持久化并记录版本），不要只在回复文字里描述改法；修改文件后请用 run_command 验证，并用简洁中文说明修改了哪些文件与验证结果。",
        )
        .await;
    // 编码修复阶段注入 coder 自身的历史工作轨迹。
    let history_block = history_block(&ctx.agent_history("coder").await);
    let workspace_files = repo::list_files(&ctx.pool, &ctx.session_id)
        .await
        .unwrap_or_default();
    let prompt_with_attachments = ctx.prompt_with_attachments();
    let workspace_query = format!("{prompt_with_attachments} {}", review.review_result);
    let workspace_list = crate::context_retrieval::render_file_list(
        &workspace_query,
        &workspace_files,
        ctx.config.context_file_top_k,
    );
    let user_prompt = format!(
        "用户需求：{}\n\n评审意见：\n{}\n\n前序产出摘要：\n{}\n\n当前工作区产物：\n{}\n\n请修复上述问题（必要时修改文件并运行验证）。{}",
        prompt_with_attachments,
        truncate_chars(&review.review_result, 1500, true),
        review.review_context,
        workspace_list,
        history_block
    );
    (system, user_prompt)
}

/// 构造复检阶段的系统 / 用户提示词（注入 reviewer 历史工作轨迹与修复说明）。
pub(super) async fn recheck_stage_prompts(ctx: &RunContext, fix_text: &str) -> (String, String) {
    let system = ctx
        .role_system_prompt(
            "reviewer",
            "你现在作为评审 Agent 复检编码 Agent 的修复结果。你可以使用工具：list_files / search_files 查看或检索最新工作区文件内容，read_file 读取文件，run_command 执行验证命令（受终端白名单限制）；如复检发现仍有关键问题，可用 write_file / edit_file 更新评审报告文件。请用简洁中文给出复检结论（已修复项与遗留问题）。",
        )
        .await;
    let history_block = history_block(&ctx.agent_history("reviewer").await);
    let user_prompt = format!(
        "用户需求：{}\n\n编码 Agent 的修复说明：\n{}\n\n请复检修复结果，验证工作区产物文件是否已更新，并给出复检结论。{}",
        ctx.prompt_with_attachments(),
        truncate_chars(fix_text, 2000, true),
        history_block
    );
    (system, user_prompt)
}

/// 构造多轮追问的历史上下文：早期摘要 + 最近历史对话 + 按需检索的已产出文件 + 最近任务 + 最新用户消息。
pub(super) async fn build_follow_up_history(ctx: &RunContext, current_user_msg_id: &str) -> String {
    let mut sections: Vec<String> = Vec::new();
    let messages = repo::list_messages(&ctx.pool, &ctx.session_id)
        .await
        .unwrap_or_default();
    let mut dialog_items: Vec<(i64, String)> = Vec::new();
    for m in messages.iter().filter(|m| m.id != current_user_msg_id) {
        // 提问卡片正文可能为空（AskUserQuestion 落库形态），需按 question 载荷生成摘要，不能被空正文过滤掉。
        if m.content.trim().is_empty() && m.kind.as_deref() != Some("question") {
            continue;
        }
        let line = match m.role.as_str() {
            "user" => {
                let mut line = format!("用户：{}", truncate_chars(&m.content, 300, true));
                if !m.attachments.is_empty() {
                    let names: Vec<&str> =
                        m.attachments.iter().map(|a| a.filename.as_str()).collect();
                    line.push_str(&format!("（附件：{}）", names.join("、")));
                }
                Some(line)
            }
            "agent" if m.kind.as_deref() == Some("question") => m
                .question
                .as_ref()
                .and_then(crate::ask_user::summarize_question_for_history)
                .map(|summary| format!("主控提问：{}", truncate_chars(&summary, 300, true))),
            "agent"
                if matches!(
                    m.kind.as_deref(),
                    None | Some("normal") | Some("summary") | Some("dispatch")
                ) =>
            {
                let name = m.agent_id.as_deref().map(agent_label).unwrap_or("Agent");
                Some(format!("{name}：{}", truncate_chars(&m.content, 400, true)))
            }
            _ => None,
        };
        if let Some(line) = line {
            dialog_items.push((m.seq, line));
        }
    }
    let summary_backend = ctx.backend_for_role("lead");
    let llm = match &summary_backend {
        TextBackend::Llm { client, model } => Some((client, model.as_str())),
        TextBackend::Mock => None,
    };
    let summary = crate::session_context::apply_rolling_summary(
        &ctx.pool,
        &ctx.session_id,
        crate::session_context::SCOPE_DIALOG,
        &dialog_items,
        ctx.config.context_recent_dialog_limit,
        ctx.config.context_summary_trigger_chars,
        ctx.config.context_summary_max_chars,
        llm,
    )
    .await;
    let mut covered_seq = i64::MIN;
    if let Some(row) = &summary {
        if let Ok(seq) = row.covered_upto.trim().parse::<i64>() {
            covered_seq = seq;
        }
        if !row.summary.trim().is_empty() {
            sections.push(format!("【早期对话摘要】\n{}", row.summary.trim()));
        }
    }
    let mut dialog: Vec<String> = dialog_items
        .into_iter()
        .filter(|(seq, _)| *seq > covered_seq)
        .map(|(_, line)| line)
        .collect();
    let dialog_limit = ctx.config.context_recent_dialog_limit;
    if dialog_limit > 0 && dialog.len() > dialog_limit {
        dialog = dialog.split_off(dialog.len() - dialog_limit);
    }
    if !dialog.is_empty() {
        sections.push(format!("【历史对话】\n{}", dialog.join("\n")));
    }

    let tasks = repo::list_tasks(&ctx.pool, &ctx.session_id)
        .await
        .unwrap_or_default();
    let task_titles = tasks
        .iter()
        .map(|t| t.title.as_str())
        .collect::<Vec<_>>()
        .join(" ");

    // 会话内全部附件清单（含当前消息新增附件），让多轮追问中的真实模型知晓文件名、类型、大小与工作区路径。
    let attachments = repo::list_attachments(&ctx.pool, &ctx.session_id)
        .await
        .unwrap_or_default();
    let manifest = crate::attachments::format_manifest(&attachments);
    if !manifest.is_empty() {
        sections.push(manifest);
    }

    let files = repo::list_files(&ctx.pool, &ctx.session_id)
        .await
        .unwrap_or_default();
    if !files.is_empty() {
        // 结合当前追问与任务上下文检索相关文件，避免无关文件占满提示词预算。
        let query = format!("{} {}", ctx.prompt, task_titles);
        let files_block = crate::context_retrieval::render_file_context(
            &query,
            &files,
            ctx.config.context_file_top_k,
            ctx.config.context_file_excerpt_chars,
        );
        sections.push(format!("【已产出文件】\n{files_block}"));
    }

    if !tasks.is_empty() {
        let task_limit = ctx.config.context_recent_task_limit;
        let start = if task_limit > 0 && tasks.len() > task_limit {
            tasks.len() - task_limit
        } else {
            0
        };
        let lines: Vec<String> = tasks
            .iter()
            .skip(start)
            .map(|t| format!("- {}（{}，{}）", t.title, t.assignee_agent_id, t.status))
            .collect();
        let mut block = format!("【任务】\n{}", lines.join("\n"));
        if start > 0 {
            block.push_str(&format!("\n（更早的 {start} 个任务已省略）"));
        }
        sections.push(block);
    }

    // 续跑上下文：明确列出未完成任务并提示模型优先继续完成，避免追问时忽略遗留任务。
    let unfinished: Vec<&crate::models::Task> =
        tasks.iter().filter(|task| task.status != "done").collect();
    if !unfinished.is_empty() {
        let lines: Vec<String> = unfinished
            .iter()
            .map(|task| format!("- {}（{}）", task.title, task.status))
            .collect();
        sections.push(format!(
            "【未完成任务】\n以下任务尚未完成，请优先继续完成这些任务（若无法继续，请说明阻塞原因）：\n{}",
            lines.join("\n")
        ));
    }

    let history = sections.join("\n\n");
    format!("{history}\n\n【用户最新消息】\n{}", ctx.prompt)
}

/// 后续追问轮：保存用户消息后由主控结合上下文回复；演示模式下命中关键词时按需分派子 Agent，
/// 其余情况保持主控直接回复（不重跑提问 / 拆解流程）。
pub(super) async fn finish_follow_up_run(
    ctx: &RunContext,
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
            "title": format!("处理追问：{}", truncate_collapsed(&ctx.prompt, 20)),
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
