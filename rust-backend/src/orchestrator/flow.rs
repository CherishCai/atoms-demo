//! 编排流程：产出文件流式写出、指派卡片、追问历史与核心执行流程。

use std::collections::{HashMap, HashSet};
use std::future::Future;
use std::pin::Pin;

type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;
use std::sync::atomic::AtomicUsize;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use futures_util::StreamExt;

use adk_rust::prelude::Llm;
use sqlx::SqlitePool;
use tokio::sync::watch;

use crate::agent_tools;
use crate::agents::UsageContext;
use crate::config::Config;
use crate::error::AppError;
use crate::mock;
use crate::models::{EngineEvent, FileArtifact, Message, Task};
use crate::planner;
use crate::repo::{self, byte_len, new_id, now_iso};
use crate::sandbox::Runtime;
use crate::text::{truncate_chars, truncate_collapsed};

use super::context::ProgressTracker;
use super::hub::{EventHub, wait_cancel};
use super::{RunContext, TextBackend, agent_label, chunk_delay, split_chunks, step_defs};

impl RunContext {
    /// 按角色构建带滚动摘要与最近窗口的历史上下文（使用会话配置与对应角色模型后端）。
    pub(super) async fn agent_history(&self, role_id: &str) -> String {
        let backend = self.backend_for_role(role_id);
        let llm = match &backend {
            TextBackend::Llm { client, model } => Some((client, model.as_str())),
            TextBackend::Mock => None,
        };
        crate::agent_history::build_agent_history_with_config(
            &self.pool,
            &self.session_id,
            role_id,
            &self.config,
            llm,
        )
        .await
    }

    /// 逐块写出一个产出文件：`file_created(streaming)` → `editor_open` → `file_delta` → `file_update(done)`。
    ///
    /// 与前端 `demoEngine.streamFile` 一致：代码面板随 `file_delta` 实时刷新正在生成的报告 / 代码。
    pub(super) async fn stream_file(
        &self,
        task_id: &str,
        agent: &str,
        d: &mock::Deliverable,
    ) -> Result<(), AppError> {
        let file = self.create_streaming_file(task_id, agent, d).await?;
        self.stream_prepared_file(file, &d.content).await
    }

    /// 创建 `streaming` 状态的文件产物并广播 `file_created` / `editor_open`；
    /// 拆分出来供并行首轮按计划顺序预创建文件（保证最终文件列表顺序稳定）。
    pub(super) async fn create_streaming_file(
        &self,
        task_id: &str,
        agent: &str,
        d: &mock::Deliverable,
    ) -> Result<FileArtifact, AppError> {
        let language = repo::language_from_name(&d.path);
        let file = FileArtifact {
            id: new_id("fil"),
            session_id: self.session_id.clone(),
            task_id: Some(task_id.to_string()),
            agent_id: Some(agent.to_string()),
            name: d.name.clone(),
            path: d.path.clone(),
            language,
            size_bytes: 0,
            summary: d.summary.clone(),
            content: String::new(),
            status: "streaming".to_string(),
            created_at: now_iso(),
        };
        repo::insert_file(&self.pool, &file).await?;
        self.emit(EngineEvent::FileCreated { file: file.clone() })
            .await;
        self.emit(EngineEvent::EditorOpen {
            session_id: self.session_id.clone(),
            file_id: file.id.clone(),
        })
        .await;
        Ok(file)
    }

    /// 把内容分块流式写入已创建的 streaming 文件，完成后落 done 版本并广播 `file_update`；
    /// 取消时只保留已累积的 streaming 内容，不写 done 版本 / 事件（留给恢复流程收尾）。
    pub(super) async fn stream_prepared_file(
        &self,
        file: FileArtifact,
        content: &str,
    ) -> Result<(), AppError> {
        let mut acc = String::new();
        let mut tracker = ProgressTracker::default();
        // 模型生成的文件通常远长于演示文案：按长度放大分块，避免逐字推送拖慢整轮协作。
        let chunk_base = (content.chars().count() / 160).clamp(4, 48);
        for (i, chunk) in split_chunks(content, chunk_base).into_iter().enumerate() {
            if self.is_cancelled() {
                break;
            }
            acc.push_str(&chunk);
            tracker.add_chars(chunk.chars().count());
            if tracker.should_flush() {
                let _ = repo::update_file_content(
                    &self.pool,
                    &file.id,
                    &acc,
                    byte_len(&acc),
                    "streaming",
                )
                .await;
                tracker.mark_flushed();
            }
            self.emit(EngineEvent::FileDelta {
                file_id: file.id.clone(),
                delta: chunk,
            })
            .await;
            let dly = chunk_delay(self.delay_ms, i);
            if dly > 0 {
                self.sleep_or_cancel(Duration::from_millis(dly)).await;
            }
            if self.is_cancelled() {
                break;
            }
        }
        if self.is_cancelled() {
            // 取消时把已累积内容以 streaming 落库，留给恢复流程收尾；不写 done 版本 / FileUpdate 事件。
            let _ =
                repo::update_file_content(&self.pool, &file.id, &acc, byte_len(&acc), "streaming")
                    .await;
            return Ok(());
        }
        let size = byte_len(&acc);
        let _ = repo::update_file_content_versioned(
            &self.pool,
            &file.id,
            &acc,
            size,
            "done",
            "model",
            "模型生成文件",
        )
        .await;
        let done = FileArtifact {
            content: acc,
            size_bytes: size,
            status: "done".to_string(),
            ..file
        };
        self.emit(EngineEvent::FileUpdate { file: done }).await;
        self.pause(6).await;
        Ok(())
    }

    /// 生成一个交付文件的最终内容：真实模型模式调用模型按角色产出，失败时回退占位内容并发出 warning；
    /// 演示模式直接使用内置演示内容。
    pub(super) async fn resolve_deliverable(
        &self,
        role_id: &str,
        plan: &mock::TaskPlan,
        deliverable: &mock::Deliverable,
        context: &str,
    ) -> mock::Deliverable {
        let backend = self.backend_for_role(role_id);
        match &backend {
            TextBackend::Mock => deliverable.clone(),
            TextBackend::Llm { client, model } => {
                // 注入该交付物所属角色的历史工作轨迹。
                let history = self.agent_history(role_id).await;
                let role_prompt = self.instruction_for(role_id).await;
                let prompt_with_attachments = self.prompt_with_attachments();
                let mut cancel = self.cancel.clone();
                let generation = tokio::select! {
                    res = planner::generate_deliverable_content(
                        client,
                        model,
                        &role_prompt,
                        &prompt_with_attachments,
                        plan,
                        deliverable,
                        context,
                        &history,
                        Some(UsageContext {
                            pool: &self.pool,
                            session_id: &self.session_id,
                            role: role_id,
                        }),
                    ) => res,
                    _ = wait_cancel(&mut cancel) => Err("cancelled".to_string()),
                };
                match generation {
                    Ok(content) => {
                        tracing::info!(
                            "模型已生成产物文件：{}（{} 字符）",
                            deliverable.path,
                            content.chars().count()
                        );
                        mock::Deliverable {
                            content,
                            ..deliverable.clone()
                        }
                    }
                    Err(err) => {
                        if self.is_cancelled() {
                            return mock::Deliverable {
                                content: String::new(),
                                ..deliverable.clone()
                            };
                        }
                        tracing::warn!(
                            "真实模型生成文件内容失败（{}），已回退占位内容：{err}",
                            deliverable.path
                        );
                        let _ = self
                            .emit(EngineEvent::Warning {
                                message: format!(
                                    "模型生成文件 {} 失败，已回退占位内容：{err}",
                                    deliverable.path
                                ),
                            })
                            .await;
                        mock::Deliverable {
                            content: planner::placeholder_content(&deliverable.path, &err),
                            ..deliverable.clone()
                        }
                    }
                }
            }
        }
    }

    /// 首轮真实模型阶段：通过会话工具循环完成阶段任务并写出交付文件。
    #[allow(clippy::too_many_arguments)]
    pub(super) async fn run_first_round_llm_stage(
        &self,
        client: &Arc<dyn Llm>,
        model: &str,
        msg: &Message,
        role_id: &str,
        stage: &str,
        task_id: &str,
        plan: &mock::TaskPlan,
        context: &str,
    ) -> Result<String, String> {
        let system = format!(
            "{}\n\n你在首轮协作中负责「{}」阶段。请使用工具完成工作：list_files / search_files 查看或检索工作区文件，read_file 读取文件，\
write_file 创建或覆盖文件，edit_file 修改已有文件，run_command 在会话沙箱容器中执行命令验证（受终端白名单限制）。\
必须用 write_file 把所有指定交付文件写入工作区，路径必须与计划一致；可按需创建额外支撑文件。\
完成后用简洁中文总结产出与验证结果。",
            self.instruction_for(role_id).await,
            crate::orchestrator::stage_label(stage)
        );
        let history = self.agent_history(role_id).await;
        let history_block = if history.trim().is_empty() {
            String::new()
        } else {
            format!("\n\n【你的历史工作】\n{history}")
        };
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
            self.prompt_with_attachments(),
            agent_label(role_id),
            crate::orchestrator::stage_label(stage),
            plan.title,
            plan.description,
            deliverables_list,
            context_block,
            history_block
        );
        self.stream_llm_with_tools(
            client,
            model,
            msg,
            &system,
            &user,
            Some("normal"),
            role_id,
            Some(task_id),
            agent_tools::declarations(),
            false,
        )
        .await
    }

    /// 写前审批模式下，回退生成同样不能绕过审批直接落库；提示模型改用 write_file 工具。
    async fn skip_unapproved_fallback(&self, path: &str) {
        tracing::info!(
            "ask 模式跳过未审批的交付文件回退生成：{path}（session={}）",
            self.session_id
        );
        self.emit(EngineEvent::Warning {
            message: format!(
                "写前审批已开启，模型未通过 write_file 写入 {path}，已跳过自动回退写入；请重新发起或切换为自动应用"
            ),
        })
        .await;
    }

    /// 补全计划中尚未落库的交付文件：模型已通过工具写入的跳过，缺失的走单文件生成回退。
    pub(super) async fn ensure_planned_deliverables(
        &self,
        task_id: &str,
        role_id: &str,
        plan: &mock::TaskPlan,
        context: &str,
    ) -> Result<(), AppError> {
        let mut existing: HashSet<String> = repo::list_files(&self.pool, &self.session_id)
            .await?
            .into_iter()
            .map(|f| f.path)
            .collect();
        let ask_policy = repo::get_write_policy(&self.pool, &self.session_id)
            .await
            .map(|policy| policy == "ask")
            .unwrap_or(false);
        for deliverable in &plan.deliverables {
            if existing.contains(&deliverable.path) {
                continue;
            }
            if ask_policy {
                self.skip_unapproved_fallback(&deliverable.path).await;
                continue;
            }
            let resolved = self
                .resolve_deliverable(role_id, plan, deliverable, context)
                .await;
            if self.is_cancelled() {
                return Ok(());
            }
            self.stream_file(task_id, role_id, &resolved).await?;
            existing.insert(deliverable.path.clone());
        }
        Ok(())
    }

    /// 主控 → 子 Agent 指派卡片：先以 pending 广播，短暂停顿后更新为 accepted。
    pub(super) async fn open_assignment(
        &self,
        to: &str,
        title: &str,
        detail: &str,
        task_ref: Option<&str>,
        run_ref: &str,
    ) -> Result<Message, AppError> {
        let assignment = serde_json::json!({
            "from": "lead",
            "to": to,
            "title": title,
            "detail": detail,
            "task_ref": task_ref,
            "status": "pending"
        });
        let mut accepted = self
            .start_message_full(
                "agent",
                Some("lead"),
                Some("assignment"),
                task_ref,
                Some(run_ref),
                None,
                Some(assignment),
                None,
                "",
                "done",
            )
            .await?;
        self.end_message(&accepted, "assignment").await;
        self.pause(12).await;
        if let Some(a) = accepted.assignment.as_mut() {
            a["status"] = serde_json::json!("accepted");
        }
        if let Some(a) = accepted.assignment.clone() {
            let _ = repo::save_message_assignment(&self.pool, &accepted.id, &a).await;
            self.emit(EngineEvent::AssignmentUpdate {
                message_id: accepted.id.clone(),
                assignment: a,
            })
            .await;
        }
        self.pause(4).await;
        Ok(accepted)
    }

    /// 子 Agent 完成（或被复检覆盖）后，把指派卡片标记为 done 并广播。
    pub(super) async fn close_assignment(&self, msg: &Message) {
        let Some(mut assignment) = msg.assignment.clone() else {
            return;
        };
        assignment["status"] = serde_json::json!("done");
        let _ = repo::save_message_assignment(&self.pool, &msg.id, &assignment).await;
        self.emit(EngineEvent::AssignmentUpdate {
            message_id: msg.id.clone(),
            assignment,
        })
        .await;
    }
}

/// 构造多轮追问的历史上下文：早期摘要 + 最近历史对话 + 按需检索的已产出文件 + 最近任务 + 最新用户消息。
async fn build_follow_up_history(ctx: &RunContext, current_user_msg_id: &str) -> String {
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
async fn finish_follow_up_run(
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

/// 首轮子 Agent 阶段准备信息（消息已在并行启动前按计划顺序创建，保证最终排序稳定）。
struct PreparedStageTask {
    idx: usize,
    task_id: String,
    role_id: String,
    stage: &'static str,
    task_context: String,
    msg: Message,
    assignment: Option<Message>,
}

enum StageTaskOutcome {
    Completed(String),
    Cancelled,
}

/// 待补齐的交付文件（并行组内按计划顺序预创建、并行流式写入）。
struct PendingDeliverable {
    task_id: String,
    role_id: String,
    plan: mock::TaskPlan,
    deliverable: mock::Deliverable,
    context: String,
}

fn stage_for_role(role_id: &str) -> &'static str {
    match role_id {
        "research" => "research",
        "writer" => "writer",
        "coder" => "coder",
        _ => "research",
    }
}

fn stage_task_context(plan: &mock::TaskPlan) -> String {
    format!(
        "任务：{}\n任务说明：{}\n交付文件：{}",
        plan.title,
        plan.description,
        if plan.deliverables.is_empty() {
            "无".to_string()
        } else {
            plan.deliverables
                .iter()
                .map(|d| format!("{}（{}）", d.path, d.summary))
                .collect::<Vec<_>>()
                .join("、")
        }
    )
}

impl RunContext {
    /// 执行单个首轮子 Agent 任务（流式消息 / 工具调用），完成后按未取消语义落任务 done 并关闭指派卡片。
    async fn execute_stage_task(
        &self,
        plans: &[mock::TaskPlan],
        task: &PreparedStageTask,
    ) -> Result<StageTaskOutcome, AppError> {
        if self.is_cancelled() {
            return Ok(StageTaskOutcome::Cancelled);
        }
        self.pause(10).await;
        if self.is_cancelled() {
            return Ok(StageTaskOutcome::Cancelled);
        }
        let result = match self.backend_for_role(&task.role_id) {
            TextBackend::Llm { client, model } => {
                match self
                    .run_first_round_llm_stage(
                        &client,
                        &model,
                        &task.msg,
                        &task.role_id,
                        task.stage,
                        &task.task_id,
                        &plans[task.idx],
                        &task.task_context,
                    )
                    .await
                {
                    Ok(text) => text,
                    Err(err) => {
                        if self.is_cancelled() {
                            return Ok(StageTaskOutcome::Cancelled);
                        }
                        tracing::warn!("真实模型首轮阶段 {} 失败，回退演示文案：{err}", task.stage);
                        self.fallback_stage_text(
                            &task.msg,
                            &task.role_id,
                            task.stage,
                            Some("normal"),
                            &task.task_context,
                            format!("模型调用失败，已回退到演示文案：{err}"),
                            false,
                        )
                        .await
                    }
                }
            }
            TextBackend::Mock => {
                self.run_tools(&task.msg.id, task.stage, plans).await;
                self.stream_stage(
                    &task.msg,
                    &task.role_id,
                    task.stage,
                    Some("normal"),
                    &task.task_context,
                )
                .await
            }
        };
        // 取消信号直接终止：不把任务标为 done、不关闭指派卡片、不写入过期结果。
        if self.is_cancelled() {
            return Ok(StageTaskOutcome::Cancelled);
        }
        self.update_task(task.idx, "done", Some(result.clone()))
            .await?;
        if let Some(assign) = &task.assignment {
            self.close_assignment(assign).await;
        }
        Ok(StageTaskOutcome::Completed(result))
    }

    /// 并行组收尾：按计划顺序检查并补齐缺失的交付文件。文件创建顺序固定为计划顺序（保证最终列表顺序稳定），
    /// 内容解析（真实模型单文件生成回退）与分块流式写入按 `MAX_PARALLEL_SUBAGENTS` 有界并发执行。
    /// 返回 `true` 表示期间发生取消，调用方应立即结束本轮且不再写入完成态。
    async fn finalize_group_deliverables(
        &self,
        group: &[usize],
        plans: &[mock::TaskPlan],
        task_ids: &[String],
        all_results: &[String],
    ) -> Result<bool, AppError> {
        let mut existing: HashSet<String> = repo::list_files(&self.pool, &self.session_id)
            .await?
            .into_iter()
            .map(|f| f.path)
            .collect();
        let ask_policy = repo::get_write_policy(&self.pool, &self.session_id)
            .await
            .map(|policy| policy == "ask")
            .unwrap_or(false);
        let mut jobs: Vec<PendingDeliverable> = Vec::new();
        for (&idx, task_id) in group.iter().zip(task_ids.iter()) {
            let plan = &plans[idx];
            let context = all_results
                .get(..=idx)
                .map(|slice| slice.join("\n\n"))
                .unwrap_or_default();
            for deliverable in &plan.deliverables {
                if existing.contains(&deliverable.path) {
                    continue;
                }
                if ask_policy {
                    self.skip_unapproved_fallback(&deliverable.path).await;
                    continue;
                }
                // 计划内 / 组内同一路径只由首个任务负责，避免并行覆盖竞态。
                existing.insert(deliverable.path.clone());
                jobs.push(PendingDeliverable {
                    task_id: task_id.clone(),
                    role_id: plan.agent.clone(),
                    plan: plan.clone(),
                    deliverable: deliverable.clone(),
                    context: context.clone(),
                });
            }
        }
        if jobs.is_empty() {
            return Ok(false);
        }
        if self.is_cancelled() {
            return Ok(true);
        }
        let limit = self.config.max_parallel_subagents.max(1);
        let resolved: Vec<mock::Deliverable> = match &self.backend {
            TextBackend::Mock => jobs.iter().map(|job| job.deliverable.clone()).collect(),
            TextBackend::Llm { .. } => {
                let mut in_flight: futures_util::stream::FuturesUnordered<
                    BoxFuture<'_, (usize, mock::Deliverable)>,
                > = futures_util::stream::FuturesUnordered::new();
                let mut pending = jobs.iter().enumerate();
                for _ in 0..limit {
                    if let Some((slot, job)) = pending.next() {
                        in_flight.push(Box::pin(async move {
                            let resolved = self
                                .resolve_deliverable(
                                    &job.role_id,
                                    &job.plan,
                                    &job.deliverable,
                                    &job.context,
                                )
                                .await;
                            (slot, resolved)
                        }));
                    }
                }
                let mut resolved: Vec<Option<mock::Deliverable>> = vec![None; jobs.len()];
                let mut aborted = false;
                while let Some((slot, deliverable)) = in_flight.next().await {
                    resolved[slot] = Some(deliverable);
                    if let Some((next_slot, job)) = pending.next() {
                        in_flight.push(Box::pin(async move {
                            let resolved = self
                                .resolve_deliverable(
                                    &job.role_id,
                                    &job.plan,
                                    &job.deliverable,
                                    &job.context,
                                )
                                .await;
                            (next_slot, resolved)
                        }));
                    }
                    if self.is_cancelled() {
                        aborted = true;
                    }
                }
                if aborted || self.is_cancelled() {
                    return Ok(true);
                }
                resolved
                    .into_iter()
                    .map(|item| item.expect("resolved"))
                    .collect()
            }
        };
        if self.is_cancelled() {
            return Ok(true);
        }
        // 按计划顺序预创建 streaming 文件，固定 file_created / editor_open 与最终文件列表顺序。
        let mut prepared = Vec::with_capacity(jobs.len());
        for (job, resolved) in jobs.iter().zip(resolved) {
            if self.is_cancelled() {
                return Ok(true);
            }
            let file = self
                .create_streaming_file(&job.task_id, &job.role_id, &resolved)
                .await?;
            prepared.push((file, resolved.content));
        }
        let mut in_flight: futures_util::stream::FuturesUnordered<
            BoxFuture<'_, Result<(), AppError>>,
        > = futures_util::stream::FuturesUnordered::new();
        let mut pending = prepared.into_iter();
        for _ in 0..limit {
            if let Some((file, content)) = pending.next() {
                in_flight.push(Box::pin(async move {
                    self.stream_prepared_file(file, &content).await
                }));
            }
        }
        let mut first_err: Option<AppError> = None;
        while let Some(result) = in_flight.next().await {
            if let Err(err) = result
                && first_err.is_none()
            {
                first_err = Some(err);
            }
            // 取消后不再启动新的文件流，但让已在途的流式写出自然收尾并持久化已累积内容。
            if !self.is_cancelled()
                && let Some((file, content)) = pending.next()
            {
                in_flight.push(Box::pin(async move {
                    self.stream_prepared_file(file, &content).await
                }));
            }
        }
        if self.is_cancelled() {
            return Ok(true);
        }
        if let Some(err) = first_err {
            return Err(err);
        }
        Ok(false)
    }
}

/// 执行一组首轮子 Agent 任务：先按计划顺序创建消息（保证 seq 稳定），再以有界并发执行；
/// 任一任务取消/出错时不写入完成态，返回 `true` 表示整轮已取消。
async fn run_exec_group(
    ctx: &RunContext,
    plans: &[mock::TaskPlan],
    group: &[usize],
    assigns: &[Option<Message>],
    exec_results: &mut Vec<String>,
) -> Result<bool, AppError> {
    if ctx.is_cancelled() {
        return Ok(true);
    }
    let run_id = ctx.run_id.clone();
    let mut prepared: Vec<PreparedStageTask> = Vec::with_capacity(group.len());
    let mut task_ids: Vec<String> = Vec::with_capacity(group.len());
    for &idx in group {
        if ctx.is_cancelled() {
            return Ok(true);
        }
        let plan = &plans[idx];
        let task_id = ctx
            .task_id_at(idx)
            .ok_or_else(|| AppError::internal(format!("task index {idx} out of range")))?;
        ctx.update_task(idx, "in_progress", None).await?;
        let role_id = plan.agent.clone();
        let stage = stage_for_role(&role_id);
        let task_context = stage_task_context(plan);
        let parent_id = assigns
            .get(idx)
            .and_then(|assignment| assignment.as_ref())
            .map(|message| message.id.clone());
        let msg = ctx
            .start_message_full(
                "agent",
                Some(&role_id),
                Some("normal"),
                Some(&task_id),
                Some(&run_id),
                None,
                None,
                parent_id.as_deref(),
                "",
                "streaming",
            )
            .await?;
        let assignment = assigns.get(idx).and_then(|assignment| assignment.clone());
        task_ids.push(task_id.clone());
        prepared.push(PreparedStageTask {
            idx,
            task_id,
            role_id,
            stage,
            task_context,
            msg,
            assignment,
        });
    }
    let limit = ctx.config.max_parallel_subagents.max(1);
    let mut in_flight: futures_util::stream::FuturesUnordered<
        BoxFuture<'_, (usize, Result<StageTaskOutcome, AppError>)>,
    > = futures_util::stream::FuturesUnordered::new();
    let mut pending = prepared.iter().enumerate();
    for _ in 0..limit {
        if let Some((slot, task)) = pending.next() {
            in_flight.push(Box::pin(async move {
                (slot, ctx.execute_stage_task(plans, task).await)
            }));
        }
    }
    let mut outcomes: Vec<Option<StageTaskOutcome>> = (0..prepared.len()).map(|_| None).collect();
    let mut aborted = false;
    while let Some((slot, outcome)) = in_flight.next().await {
        match outcome? {
            StageTaskOutcome::Completed(text) => {
                outcomes[slot] = Some(StageTaskOutcome::Completed(text))
            }
            StageTaskOutcome::Cancelled => aborted = true,
        }
        if ctx.is_cancelled() {
            aborted = true;
        }
        if let Some((next_slot, task)) = pending.next() {
            in_flight.push(Box::pin(async move {
                (next_slot, ctx.execute_stage_task(plans, task).await)
            }));
        }
    }
    if aborted || ctx.is_cancelled() {
        return Ok(true);
    }
    let mut group_results = Vec::with_capacity(prepared.len());
    for outcome in outcomes {
        match outcome {
            Some(StageTaskOutcome::Completed(text)) => group_results.push(text),
            _ => return Ok(true),
        }
    }
    let mut all_results = exec_results.clone();
    all_results.extend(group_results.iter().cloned());
    let cancelled = ctx
        .finalize_group_deliverables(group, plans, &task_ids, &all_results)
        .await?;
    if cancelled {
        return Ok(true);
    }
    exec_results.extend(group_results);
    Ok(false)
}

/// 安全读取第 `idx` 个任务执行结果：计划任务数变化时返回占位文本而不是 panic。
fn exec_result_text(exec_results: &[String], idx: usize) -> &str {
    exec_results
        .get(idx)
        .map(String::as_str)
        .unwrap_or("（无结果）")
}

/// 核心编排逻辑：提问卡片 → 主控拆解 → 分派子 Agent → 子 Agent 执行 → 评审 → 汇总回复。
#[allow(clippy::too_many_arguments)]
pub(super) async fn execute_run(
    pool: SqlitePool,
    session_id: String,
    prompt: String,
    attachment_ids: Vec<String>,
    delay_ms: u64,
    backend: TextBackend,
    hub: Arc<EventHub>,
    config: Config,
    runtime: Runtime,
    cancel: watch::Receiver<bool>,
) -> Result<(), AppError> {
    // 先校验附件归属 / 可绑定（不合法时不创建用户消息，直接失败并回收会话状态）。
    let claimable = repo::validate_claimable(&pool, &session_id, &attachment_ids).await?;
    repo::set_session_status(&pool, &session_id, "running").await?;
    hub.publish(EngineEvent::SessionStatus {
        session_id: session_id.clone(),
        status: "running".into(),
    });
    // 每轮协作开始前自动保存一次工作区快照（供用户回退到本轮开始前的状态）。
    if let Err(err) =
        repo::create_checkpoint(&pool, &session_id, "auto", "协作开始前自动快照").await
    {
        tracing::warn!("创建自动工作区快照失败（会话 {session_id}）：{err}");
    }

    // 会话标题只在首条用户消息时生成（此时用户消息尚未落库）。
    let has_prior_user = repo::session_has_user_message(&pool, &session_id).await?;

    let run_id = new_id("run");
    let mut ctx = RunContext {
        pool: pool.clone(),
        hub,
        delay_ms,
        session_id: session_id.clone(),
        prompt: prompt.clone(),
        steps: Mutex::new(step_defs(&run_id, &session_id)),
        tasks: Mutex::new(Vec::new()),
        backend,
        config,
        runtime,
        cancel,
        segments: Mutex::new(HashMap::new()),
        run_id: run_id.clone(),
        dispatches: AtomicUsize::new(0),
        asks: AtomicUsize::new(0),
        ask_limit: AtomicUsize::new(agent_tools::MAX_ASK_USER),
        asked_outputs: Mutex::new(Vec::new()),
        write_lock: tokio::sync::Mutex::new(()),
        attachments: Vec::new(),
    };

    // 持久化用户消息并广播
    let user_msg = ctx
        .start_message("user", None, None, None, None, None, &prompt, "done")
        .await?;
    // 把本轮附件绑定到该用户消息，并放入运行上下文用于模型附件清单注入。
    if !claimable.is_empty() {
        ctx.attachments =
            repo::claim_attachments(&pool, &session_id, &attachment_ids, &user_msg.id).await?;
    }

    // 首条用户消息生成会话标题：≤10 词直接取消息，>10 词调用模型总结（失败回退本地规则），
    // 结果持久化并通过 CUSTOM `session_title` 事件同步给前端。
    if !has_prior_user {
        let title_backend = ctx.backend.clone();
        let result = match &title_backend {
            TextBackend::Llm { client, model } => {
                let mut cancel = ctx.cancel.clone();
                tokio::select! {
                    res = crate::title::generate_title_with_usage(&prompt, Some(client), model, Some(UsageContext { pool: &ctx.pool, session_id: &ctx.session_id, role: "title" })) => res,
                    _ = wait_cancel(&mut cancel) => return Ok(()),
                }
            }
            TextBackend::Mock => crate::title::generate_title(&prompt, None, "").await,
        };
        tracing::info!(
            "会话标题已生成（source={}）：{}",
            result.source,
            result.title
        );
        if let Err(err) = repo::set_session_title(&pool, &session_id, &result.title).await {
            tracing::warn!("会话标题持久化失败：{err}");
        }
        ctx.emit(EngineEvent::SessionTitle {
            session_id: session_id.clone(),
            title: result.title,
            source: result.source,
        })
        .await;
    }
    if ctx.is_cancelled() {
        return Ok(());
    }

    // 多轮追问：会话已有用户消息时，不再重跑提问 / 拆解 / 分派流程，由主控结合上下文直接回复。
    if has_prior_user {
        finish_follow_up_run(&ctx, &run_id, &user_msg.id).await?;
        return Ok(());
    }

    // 首轮规划前确认方向：演示模式保持固定提问卡片；真实模型模式按需调用 AskUserQuestion 澄清。
    let (confirmed, confirmed_prefix) = match ctx.backend_for_role("lead") {
        TextBackend::Mock => {
            // 主控发布提问卡片（kind=question）并等待用户选择；60 秒倒计时结束或全速模式按默认选项继续。
            let auto_continue_at = (chrono::Utc::now() + chrono::Duration::seconds(60))
                .to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
            let question = mock::build_question(&prompt, &auto_continue_at);
            let (_q_msg, decision) = ctx
                .ask_question_wait(
                    question,
                    mock::DEFAULT_OPTION_ID,
                    "我已收到你的需求。在生成草案前，还有一个关键点需要与你确认，确认后我会立即开始拆解任务。",
                    &run_id,
                )
                .await?;
            let prefix = if decision.status == "answered" {
                format!("已确认：{}", decision.label)
            } else {
                format!("按默认方向继续：{}", decision.label)
            };
            (decision.label.clone(), prefix)
        }
        TextBackend::Llm { client, model } => {
            let confirmed = ctx.clarify_before_plan(&client, &model).await;
            let prefix = if confirmed.trim().is_empty() {
                "需求较明确，直接开始拆解".to_string()
            } else {
                format!("已确认：{}", truncate_collapsed(&confirmed, 120))
            };
            (confirmed, prefix)
        }
    };
    if ctx.is_cancelled() {
        return Ok(());
    }

    // 主控发布「已处理 N 个步骤」活动卡片（空内容，前端按 run_ref 关联过程步骤）
    let activity = ctx
        .start_message(
            "agent",
            Some("lead"),
            Some("activity"),
            None,
            Some(&run_id),
            None,
            "",
            "done",
        )
        .await?;
    ctx.stream_text(&activity, "", Some("activity")).await;

    // 创建 5 个过程步骤并广播待处理状态
    for step in ctx.steps_snapshot() {
        repo::insert_step(&pool, &step).await?;
        ctx.emit(EngineEvent::StepUpdate { step }).await;
    }

    // 任务计划：真实模型模式由主控模型生成（4 个任务 + 各自的交付文件路径），失败时回退演示计划。
    let plans = match &ctx.backend {
        TextBackend::Llm { client, model } => {
            let fallback = mock::plan_from_prompt(&prompt);
            let lead_prompt = ctx.instruction_for("lead").await;
            let mut cancel = ctx.cancel.clone();
            let prompt_for_model = ctx.prompt_with_attachments();
            let plan_result = tokio::select! {
                res = planner::plan_with_llm(client, model, &lead_prompt, &prompt_for_model, &confirmed, fallback, Some(UsageContext { pool: &ctx.pool, session_id: &ctx.session_id, role: "planner" })) => res,
                _ = wait_cancel(&mut cancel) => return Ok(()),
            };
            match plan_result {
                Ok(plans) => {
                    tracing::info!(
                        "任务计划已由模型生成：{}",
                        plans
                            .iter()
                            .flat_map(|p| p
                                .deliverables
                                .iter()
                                .map(|d| format!("{}（{}）", d.path, p.agent)))
                            .collect::<Vec<_>>()
                            .join("、")
                    );
                    plans
                }
                Err(err) => {
                    tracing::warn!("真实模型生成任务计划失败，回退演示计划：{err}");
                    let _ = ctx
                        .emit(EngineEvent::Warning {
                            message: format!("模型生成任务计划失败，已回退演示计划：{err}"),
                        })
                        .await;
                    mock::plan_from_prompt(&prompt)
                }
            }
        }
        TextBackend::Mock => mock::plan_from_prompt(&prompt),
    };
    // 计划为空时回退演示计划，避免后续按索引取评审任务时越界 panic。
    let plans = if plans.is_empty() {
        tracing::warn!("任务计划为空，回退演示计划");
        mock::plan_from_prompt(&prompt)
    } else {
        plans
    };
    // 任务计划调用模型期间可能已被中断：不再继续写入步骤与消息，避免取消后的旧 worker 污染会话。
    if ctx.is_cancelled() {
        return Ok(());
    }
    let topic = truncate_collapsed(&prompt, 30);
    let plan_brief = plans
        .iter()
        .enumerate()
        .map(|(i, p)| {
            let paths = if p.deliverables.is_empty() {
                "无".to_string()
            } else {
                p.deliverables
                    .iter()
                    .map(|d| d.path.as_str())
                    .collect::<Vec<_>>()
                    .join("、")
            };
            format!(
                "{}. {}（{}）：{} → {}",
                i + 1,
                p.title,
                agent_label(&p.agent),
                p.description,
                paths
            )
        })
        .collect::<Vec<_>>()
        .join("\n");
    let plan_brief = format!("用户确认的初版方向：{confirmed_prefix}\n{plan_brief}");

    // ---------- 1. 主控拆解 ----------
    ctx.set_step(0, "in_progress").await?;
    let lead1 = ctx
        .start_message(
            "agent",
            Some("lead"),
            Some("normal"),
            None,
            None,
            None,
            "",
            "streaming",
        )
        .await?;
    let intro_head = format!(
        "收到需求（{confirmed_prefix}）。我先将「{topic}」拆解为 {} 个任务，再分派给对应的子 Agent：\n",
        plans.len()
    );
    let lead_intro = format!(
        "{intro_head}{}",
        plans
            .iter()
            .enumerate()
            .map(|(i, p)| format!("{}. {} → {}\n", i + 1, p.title, agent_label(&p.agent)))
            .collect::<String>()
    );
    ctx.stream_text(&lead1, &lead_intro, Some("normal")).await;

    // 创建任务（pending）并广播
    let now = now_iso();
    for (i, plan) in plans.iter().enumerate() {
        let seq = repo::next_task_seq(&pool, &session_id).await?;
        let task = Task {
            id: format!("tsk_{run_id}_{}", i + 1),
            session_id: session_id.clone(),
            seq,
            title: plan.title.clone(),
            description: plan.description.clone(),
            assignee_agent_id: plan.agent.to_string(),
            status: "pending".into(),
            result: None,
            created_at: now.clone(),
            updated_at: now.clone(),
        };
        repo::insert_task(&pool, &task).await?;
        ctx.emit(EngineEvent::TaskUpdate { task: task.clone() })
            .await;
        ctx.push_task(task);
    }
    ctx.set_step(0, "done").await?;
    ctx.pause(8).await;

    // ---------- 2. 分派（@提及 + 指派卡片）----------
    ctx.set_step(1, "in_progress").await?;
    let lead2 = ctx
        .start_message(
            "agent",
            Some("lead"),
            Some("dispatch"),
            None,
            Some(&run_id),
            None,
            "",
            "streaming",
        )
        .await?;
    ctx.stream_stage(&lead2, "lead", "dispatch", Some("dispatch"), &plan_brief)
        .await;
    ctx.pause(6).await;

    let exec_count = plans.len().saturating_sub(1);
    let mut assigns: Vec<Option<Message>> = Vec::new();
    for (i, plan) in plans.iter().take(exec_count).enumerate() {
        let task_id = ctx
            .task_id_at(i)
            .ok_or_else(|| AppError::internal(format!("task index {i} out of range")))?;
        let assignment = ctx
            .open_assignment(
                &plan.agent,
                &plan.title,
                &plan.description,
                Some(&task_id),
                &run_id,
            )
            .await?;
        assigns.push(Some(assignment));
    }
    ctx.set_step(1, "done").await?;
    ctx.pause(8).await;

    // ---------- 3. 子 Agent 执行（嵌套回复 + 工具调用，首轮任务有界并行）----------
    ctx.set_step(2, "in_progress").await?;
    let mut exec_results: Vec<String> = Vec::new();
    let max_parallel = ctx.config.max_parallel_subagents.max(1);
    // 并行分组规则：无交付文件或与更早任务共享交付路径（视为有顺序依赖）的任务保留顺序执行；
    // 其余互不依赖的首轮任务按 up to `max_parallel` 组成并行组。
    let mut seen_paths: HashSet<String> = HashSet::new();
    let mut idx = 0usize;
    while idx < exec_count {
        if ctx.is_cancelled() {
            return Ok(());
        }
        let plan = &plans[idx];
        let paths: Vec<String> = plan.deliverables.iter().map(|d| d.path.clone()).collect();
        let eligible = !paths.is_empty() && paths.iter().all(|path| !seen_paths.contains(path));
        let mut group: Vec<usize> = vec![idx];
        let group_end = if eligible && max_parallel > 1 {
            seen_paths.extend(paths);
            let mut group_paths: HashSet<String> =
                plan.deliverables.iter().map(|d| d.path.clone()).collect();
            let mut next = idx + 1;
            while next < exec_count && group.len() < max_parallel {
                let candidate = &plans[next];
                if candidate.deliverables.is_empty() {
                    break;
                }
                let candidate_paths: Vec<&str> = candidate
                    .deliverables
                    .iter()
                    .map(|d| d.path.as_str())
                    .collect();
                if candidate_paths
                    .iter()
                    .any(|path| seen_paths.contains(*path) || group_paths.contains(*path))
                {
                    break;
                }
                for path in candidate_paths {
                    group_paths.insert(path.to_string());
                    seen_paths.insert(path.to_string());
                }
                group.push(next);
                next += 1;
            }
            next
        } else {
            seen_paths.extend(paths);
            idx + 1
        };
        let cancelled = run_exec_group(&ctx, &plans, &group, &assigns, &mut exec_results).await?;
        if cancelled || ctx.is_cancelled() {
            return Ok(());
        }
        idx = group_end;
    }
    if ctx.is_cancelled() {
        return Ok(());
    }
    ctx.set_step(2, "done").await?;

    // ---------- 4. 评审（指派卡片 + 嵌套回复 + 工具调用）----------
    if ctx.is_cancelled() {
        return Ok(());
    }
    ctx.set_step(3, "in_progress").await?;
    let review_idx = plans.len() - 1;
    let review_task_id = ctx
        .task_id_at(review_idx)
        .ok_or_else(|| AppError::internal(format!("task index {review_idx} out of range")))?;
    let review_assign = ctx
        .open_assignment(
            "reviewer",
            &plans[review_idx].title,
            &plans[review_idx].description,
            Some(&review_task_id),
            &run_id,
        )
        .await?;
    ctx.update_task(review_idx, "in_progress", None).await?;
    let review_context = exec_results
        .iter()
        .map(|r| truncate_collapsed(r, 90))
        .collect::<Vec<_>>()
        .join("\n");
    let review_msg = ctx
        .start_message_full(
            "agent",
            Some("reviewer"),
            Some("normal"),
            Some(&review_task_id),
            Some(&run_id),
            None,
            None,
            Some(&review_assign.id),
            "",
            "streaming",
        )
        .await?;
    ctx.pause(10).await;
    let review_result = match ctx.backend_for_role("reviewer") {
        TextBackend::Llm { client, model } => {
            match ctx
                .run_first_round_llm_stage(
                    &client,
                    &model,
                    &review_msg,
                    "reviewer",
                    "review",
                    &review_task_id,
                    &plans[review_idx],
                    &review_context,
                )
                .await
            {
                Ok(text) => text,
                Err(err) => {
                    if ctx.is_cancelled() {
                        return Ok(());
                    }
                    tracing::warn!("真实模型评审阶段失败，回退演示文案：{err}");
                    ctx.fallback_stage_text(
                        &review_msg,
                        "reviewer",
                        "review",
                        Some("normal"),
                        &review_context,
                        format!("模型调用失败，已回退到演示文案：{err}"),
                        false,
                    )
                    .await
                }
            }
        }
        TextBackend::Mock => {
            ctx.run_tools(&review_msg.id, "review", &plans).await;
            ctx.stream_stage(
                &review_msg,
                "reviewer",
                "review",
                Some("normal"),
                &review_context,
            )
            .await
        }
    };
    if ctx.is_cancelled() {
        return Ok(());
    }
    ctx.update_task(review_idx, "done", Some(review_result.clone()))
        .await?;
    let mut file_context = exec_results.join("\n\n");
    file_context.push_str("\n\n评审结论：\n");
    file_context.push_str(&review_result);
    ctx.ensure_planned_deliverables(
        &review_task_id,
        "reviewer",
        &plans[review_idx],
        &file_context,
    )
    .await?;

    if ctx.is_cancelled() {
        return Ok(());
    }
    // ---------- 4.1 追问确认：是否立即安排修复 ----------
    // 演示模式保留固定确认卡片；真实模型模式由主控按需调用 AskUserQuestion 并在内部工具循环中解析决策 JSON
    // （不创建可见消息 / 不流式输出，仅按需发布的提问卡片可见）。
    let skip_fix = match ctx.backend_for_role("lead") {
        TextBackend::Mock => {
            let auto_continue_at = (chrono::Utc::now() + chrono::Duration::seconds(60))
                .to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
            let (_fix_q_msg, fix_decision) = ctx
                .ask_question_wait(
                    mock::build_follow_up_question(&auto_continue_at),
                    mock::DEFAULT_FIX_OPTION_ID,
                    "评审已完成。在收尾前，还有一个点需要与你确认：评审发现 2 个待改进项，确认后我会安排编码 Agent 修复并请评审复检。",
                    &run_id,
                )
                .await?;
            // 用户明确选择「只记录问题」或「先交付」时跳过修复复检；其余情况（含跳过 / 超时）按默认继续修复。
            matches!(
                fix_decision.option_id.as_deref(),
                Some("opt_note") | Some("opt_ship")
            )
        }
        TextBackend::Llm { client, model } => {
            ctx.decide_after_review(&client, &model, &review_result, &review_context)
                .await
        }
    };
    if ctx.is_cancelled() {
        return Ok(());
    }
    let mut fix_result = String::new();
    let mut recheck_result = String::new();

    // ---------- 4.2 修复 + 复检（用户选择暂不修复时跳过）----------
    if !skip_fix {
        let fix_task_seq = repo::next_task_seq(&pool, &session_id).await?;
        let now_fix = now_iso();
        let fix_task = Task {
            id: format!("tsk_{run_id}_5"),
            session_id: session_id.clone(),
            seq: fix_task_seq,
            title: mock::FIX_TASK_TITLE.to_string(),
            description: mock::FIX_TASK_DESCRIPTION.to_string(),
            assignee_agent_id: "coder".into(),
            status: "pending".into(),
            result: None,
            created_at: now_fix.clone(),
            updated_at: now_fix,
        };
        repo::insert_task(&pool, &fix_task).await?;
        ctx.emit(EngineEvent::TaskUpdate {
            task: fix_task.clone(),
        })
        .await;
        let fix_idx = ctx.push_task(fix_task);

        let fix_assign = ctx
            .open_assignment(
                "coder",
                "修复评审问题",
                "修正字段命名不一致，并补充异常路径兜底；完成后交给评审复检。",
                None,
                &run_id,
            )
            .await?;
        ctx.update_task(fix_idx, "in_progress", None).await?;
        let fix_task_id = ctx
            .task_id_at(fix_idx)
            .ok_or_else(|| AppError::internal(format!("task index {fix_idx} out of range")))?;
        let fix_msg = ctx
            .start_message_full(
                "agent",
                Some("coder"),
                Some("normal"),
                Some(fix_task_id.as_str()),
                Some(&run_id),
                None,
                None,
                Some(&fix_assign.id),
                "",
                "streaming",
            )
            .await?;
        ctx.pause(10).await;
        let fix_backend = ctx.backend_for_role("coder");
        match fix_backend {
            TextBackend::Llm { client, model } => {
                let system = format!(
                    "{}\n\n你现在作为编码 Agent 修复评审提出的问题。你可以使用工具完成工作：list_files / search_files 查看或检索工作区文件，read_file 读取文件，edit_file 对已有交付文件做精确修改（优先），write_file 覆盖或新增文件，run_command 在会话沙箱容器中执行命令（受终端白名单限制）。修复结果必须写回会话产物文件（修改会立即持久化并记录版本），不要只在回复文字里描述改法；修改文件后请用 run_command 验证，并用简洁中文说明修改了哪些文件与验证结果。",
                    ctx.instruction_for("coder").await
                );
                // 编码修复阶段注入 coder 自身的历史工作轨迹。
                let history = ctx.agent_history("coder").await;
                let history_block = if history.trim().is_empty() {
                    String::new()
                } else {
                    format!("\n\n【你的历史工作】\n{history}")
                };
                let workspace_files = repo::list_files(&ctx.pool, &ctx.session_id)
                    .await
                    .unwrap_or_default();
                let prompt_with_attachments = ctx.prompt_with_attachments();
                let workspace_query = format!("{prompt_with_attachments} {review_result}");
                let workspace_list = crate::context_retrieval::render_file_list(
                    &workspace_query,
                    &workspace_files,
                    ctx.config.context_file_top_k,
                );
                let user_prompt = format!(
                    "用户需求：{}\n\n评审意见：\n{}\n\n前序产出摘要：\n{}\n\n当前工作区产物：\n{}\n\n请修复上述问题（必要时修改文件并运行验证）。{}",
                    prompt_with_attachments,
                    truncate_chars(&review_result, 1500, true),
                    review_context,
                    workspace_list,
                    history_block
                );
                match ctx
                    .stream_llm_with_tools(
                        &client,
                        &model,
                        &fix_msg,
                        &system,
                        &user_prompt,
                        Some("normal"),
                        "coder",
                        Some(&fix_task_id),
                        agent_tools::declarations(),
                        false,
                    )
                    .await
                {
                    Ok(text) => fix_result = text,
                    Err(err) => {
                        if ctx.is_cancelled() {
                            return Ok(());
                        } else {
                            tracing::warn!("真实模型修复阶段失败，回退演示文案：{err}");
                            fix_result = ctx
                                .fallback_stage_text(
                                    &fix_msg,
                                    "coder",
                                    "fix",
                                    Some("normal"),
                                    &review_context,
                                    format!("模型修复阶段失败，已回退演示文案：{err}"),
                                    true,
                                )
                                .await;
                        }
                    }
                }
            }
            TextBackend::Mock => {
                ctx.run_tools(&fix_msg.id, "fix", &plans).await;
                fix_result = ctx
                    .stream_stage(&fix_msg, "coder", "fix", Some("normal"), &review_context)
                    .await;
            }
        }
        if ctx.is_cancelled() {
            return Ok(());
        }
        ctx.update_task(fix_idx, "done", Some(fix_result.clone()))
            .await?;
        ctx.close_assignment(&fix_assign).await;
        ctx.pause(6).await;

        if ctx.is_cancelled() {
            return Ok(());
        }
        let recheck_assign = ctx
            .open_assignment(
                "reviewer",
                "复检修复结果",
                "确认 2 个待改进项均已关闭。",
                None,
                &run_id,
            )
            .await?;
        let recheck_msg = ctx
            .start_message_full(
                "agent",
                Some("reviewer"),
                Some("normal"),
                Some(fix_task_id.as_str()),
                Some(&run_id),
                None,
                None,
                Some(&recheck_assign.id),
                "",
                "streaming",
            )
            .await?;
        ctx.pause(8).await;
        recheck_result = match ctx.backend_for_role("reviewer") {
            TextBackend::Llm { client, model } => {
                let system = format!(
                    "{}\n\n你现在作为评审 Agent 复检编码 Agent 的修复结果。你可以使用工具：list_files / search_files 查看或检索最新工作区文件内容，read_file 读取文件，run_command 执行验证命令（受终端白名单限制）；如复检发现仍有关键问题，可用 write_file / edit_file 更新评审报告文件。请用简洁中文给出复检结论（已修复项与遗留问题）。",
                    ctx.instruction_for("reviewer").await
                );
                let history = ctx.agent_history("reviewer").await;
                let history_block = if history.trim().is_empty() {
                    String::new()
                } else {
                    format!("\n\n【你的历史工作】\n{history}")
                };
                let user_prompt = format!(
                    "用户需求：{}\n\n编码 Agent 的修复说明：\n{}\n\n请复检修复结果，验证工作区产物文件是否已更新，并给出复检结论。{}",
                    ctx.prompt_with_attachments(),
                    truncate_chars(&fix_result, 2000, true),
                    history_block
                );
                match ctx
                    .stream_llm_with_tools(
                        &client,
                        &model,
                        &recheck_msg,
                        &system,
                        &user_prompt,
                        Some("normal"),
                        "reviewer",
                        Some(review_task_id.as_str()),
                        agent_tools::declarations(),
                        false,
                    )
                    .await
                {
                    Ok(text) => text,
                    Err(err) => {
                        if ctx.is_cancelled() {
                            return Ok(());
                        }
                        tracing::warn!("真实模型复检阶段失败，回退演示文案：{err}");
                        ctx.fallback_stage_text(
                            &recheck_msg,
                            "reviewer",
                            "recheck",
                            Some("normal"),
                            &fix_result,
                            format!("模型复检阶段失败，已回退演示文案：{err}"),
                            true,
                        )
                        .await
                    }
                }
            }
            TextBackend::Mock => {
                ctx.run_tools(&recheck_msg.id, "recheck", &plans).await;
                ctx.stream_stage(
                    &recheck_msg,
                    "reviewer",
                    "recheck",
                    Some("normal"),
                    &fix_result,
                )
                .await
            }
        };
        if ctx.is_cancelled() {
            return Ok(());
        }
        ctx.close_assignment(&recheck_assign).await;
        ctx.close_assignment(&review_assign).await;
    } else {
        ctx.close_assignment(&review_assign).await;
    }
    ctx.set_step(3, "done").await?;
    ctx.pause(8).await;

    if ctx.is_cancelled() {
        return Ok(());
    }
    // ---------- 5. 汇总回复 ----------
    ctx.set_step(4, "in_progress").await?;
    let summary_msg = ctx
        .start_message(
            "agent",
            Some("lead"),
            Some("summary"),
            None,
            Some(&run_id),
            None,
            "",
            "streaming",
        )
        .await?;
    let file_list: Vec<&str> = plans
        .iter()
        .flat_map(|p| p.deliverables.iter().map(|d| d.path.as_str()))
        .collect();
    match &ctx.backend {
        TextBackend::Mock => {
            let flow = if skip_fix {
                "拆解 → 指派 → 执行 → 评审 → 确认 → 汇总"
            } else {
                "拆解 → 指派 → 执行 → 评审 → 确认 → 修复复检 → 汇总"
            };
            let mut summary = format!("本次协作已完成，共经过两轮协作（{flow}），汇总如下：\n\n");
            summary.push_str(&format!(
                "1. 调研：{}\n",
                exec_result_text(&exec_results, 0)
            ));
            summary.push_str(&format!(
                "2. 写作：{}\n",
                exec_result_text(&exec_results, 1)
            ));
            summary.push_str(&format!(
                "3. 编码：{}\n",
                exec_result_text(&exec_results, 2)
            ));
            summary.push_str(&format!("4. 评审：{}\n", review_result));
            if skip_fix {
                summary.push_str("5. 修复复检：已按你的选择跳过。\n\n");
            } else {
                summary.push_str(&format!("5. 修复复检：{}\n\n", recheck_result));
            }
            if !file_list.is_empty() {
                summary.push_str(&format!("产出文件：{}。\n", file_list.join("、")));
            }
            summary.push_str(
                "你可以在任务 / 文件面板查看详情，也可以继续追问，我会结合当前上下文继续回复。",
            );
            ctx.stream_text(&summary_msg, &summary, Some("summary"))
                .await;
        }
        TextBackend::Llm { .. } => {
            let fix_text = if skip_fix {
                "已按用户选择跳过".to_string()
            } else {
                truncate_collapsed(&fix_result, 120)
            };
            let recheck_text = if skip_fix {
                "已按用户选择跳过".to_string()
            } else {
                truncate_collapsed(&recheck_result, 120)
            };
            let context = format!(
                "调研：{}\n写作：{}\n编码：{}\n评审：{}\n修复：{}\n复检：{}\n产出文件：{}",
                truncate_collapsed(exec_result_text(&exec_results, 0), 120),
                truncate_collapsed(exec_result_text(&exec_results, 1), 120),
                truncate_collapsed(exec_result_text(&exec_results, 2), 120),
                truncate_collapsed(&review_result, 120),
                fix_text,
                recheck_text,
                file_list.join("、")
            );
            ctx.stream_stage(&summary_msg, "lead", "summary", Some("summary"), &context)
                .await;
        }
    }
    if ctx.is_cancelled() {
        return Ok(());
    }
    ctx.set_step(4, "done").await?;

    repo::set_session_status(&pool, &session_id, "done").await?;
    ctx.emit(EngineEvent::SessionDone {
        session_id: session_id.clone(),
    })
    .await;
    Ok(())
}

#[cfg(test)]
mod tests {
    use std::str::FromStr;
    use std::sync::atomic::AtomicUsize;
    use std::sync::{Arc, Mutex};

    use sqlx::SqlitePool;
    use sqlx::sqlite::{SqliteConnectOptions, SqlitePoolOptions};

    use super::*;
    use crate::orchestrator::{RunContext, TextBackend};

    async fn streaming_test_pool() -> SqlitePool {
        let options = SqliteConnectOptions::from_str("sqlite::memory:")
            .expect("valid sqlite url")
            .create_if_missing(true)
            .foreign_keys(true);
        let pool = SqlitePoolOptions::new()
            .max_connections(1)
            .connect_with(options)
            .await
            .expect("connect in-memory sqlite");
        sqlx::migrate!("./migrations")
            .run(&pool)
            .await
            .expect("run migrations");
        sqlx::query(
            "INSERT INTO projects (id, name, description, created_at, updated_at) VALUES ('prj_t', 't', '', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')",
        )
        .execute(&pool)
        .await
        .expect("insert project");
        sqlx::query(
            "INSERT INTO sessions (id, project_id, title, status, created_at, updated_at) VALUES ('ses_t', 'prj_t', 't', 'idle', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')",
        )
        .execute(&pool)
        .await
        .expect("insert session");
        sqlx::query(
            "INSERT INTO tasks (id, session_id, seq, title, description, assignee_agent_id, status, created_at, updated_at) VALUES ('tsk_t', 'ses_t', 1, 't', 't', 'writer', 'pending', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')",
        )
        .execute(&pool)
        .await
        .expect("insert task");
        pool
    }

    fn test_context(pool: SqlitePool, cancel: watch::Receiver<bool>, delay_ms: u64) -> RunContext {
        RunContext {
            pool,
            hub: EventHub::new(),
            delay_ms,
            session_id: "ses_t".to_string(),
            prompt: String::new(),
            steps: Mutex::new(Vec::new()),
            tasks: Mutex::new(Vec::new()),
            backend: TextBackend::Mock,
            config: Config::from_lookup(|_| None),
            runtime: Runtime::Simulated,
            cancel,
            segments: Mutex::new(HashMap::new()),
            run_id: "run_t".to_string(),
            dispatches: AtomicUsize::new(0),
            asks: AtomicUsize::new(0),
            ask_limit: AtomicUsize::new(agent_tools::MAX_ASK_USER),
            asked_outputs: Mutex::new(Vec::new()),
            write_lock: tokio::sync::Mutex::new(()),
            attachments: Vec::new(),
        }
    }

    #[tokio::test]
    async fn stream_file_stops_on_cancel_and_leaves_streaming_file_without_done_event() {
        let pool = streaming_test_pool().await;
        let (cancel_tx, cancel_rx) = watch::channel(false);
        let ctx = test_context(pool.clone(), cancel_rx, 20);
        let deliverable = mock::Deliverable {
            name: "调研报告.md".to_string(),
            path: "docs/调研报告.md".to_string(),
            summary: "调研结论".to_string(),
            content: "多智能体协作调研报告正文-".repeat(40),
        };

        // 收到首个 file_delta 后立即请求取消，模拟运行中被中断。
        let hub = Arc::clone(&ctx.hub);
        let watcher = tokio::spawn(async move {
            loop {
                let (events, _, _, _) = hub.snapshot();
                if events
                    .iter()
                    .any(|event| matches!(event, EngineEvent::FileDelta { .. }))
                {
                    let _ = cancel_tx.send(true);
                    return;
                }
                tokio::time::sleep(Duration::from_millis(2)).await;
            }
        });

        tokio::time::timeout(
            Duration::from_secs(3),
            ctx.stream_file("tsk_t", "writer", &deliverable),
        )
        .await
        .expect("stream_file must stop promptly after cancellation")
        .expect("stream_file result");
        watcher.await.expect("cancel watcher");

        let (events, _, _, _) = ctx.hub.snapshot();
        assert!(
            !events
                .iter()
                .any(|event| matches!(event, EngineEvent::FileUpdate { .. })),
            "cancelled stream must not emit file_update: {events:?}"
        );
        let deltas: Vec<String> = events
            .iter()
            .filter_map(|event| match event {
                EngineEvent::FileDelta { delta, .. } => Some(delta.clone()),
                _ => None,
            })
            .collect();
        assert!(
            !deltas.is_empty(),
            "expected at least one delta before cancellation"
        );
        assert!(
            deltas.len() < 100,
            "streaming must stop after cancellation, got {} deltas",
            deltas.len()
        );

        let files = repo::list_files(&pool, "ses_t").await.expect("list files");
        assert_eq!(files.len(), 1);
        assert_eq!(
            files[0].status, "streaming",
            "cancelled stream must leave the file streaming for recovery"
        );
        assert_eq!(
            files[0].content,
            deltas.concat(),
            "persisted streaming content must match emitted deltas"
        );
        let versions = repo::list_file_versions(&pool, &files[0].id)
            .await
            .expect("list versions");
        assert!(
            versions.is_empty(),
            "cancelled stream must not persist a done version: {versions:?}"
        );
    }
    #[tokio::test]
    async fn mock_group_runs_first_round_tasks_concurrently_with_interleaved_deltas() {
        let pool = streaming_test_pool().await;
        let (_tx, rx) = watch::channel(false);
        let mut ctx = test_context(pool.clone(), rx, 2);
        ctx.prompt = "帮我做一个多智能体协作工作台".to_string();
        let plans = mock::plan_from_prompt(&ctx.prompt);
        let exec_count = plans.len() - 1;
        let now = now_iso();
        let mut tasks = Vec::new();
        for (i, plan) in plans.iter().take(exec_count).enumerate() {
            let task = Task {
                id: format!("tsk_exec_{i}"),
                session_id: "ses_t".to_string(),
                seq: (i + 2) as i64,
                title: plan.title.clone(),
                description: plan.description.clone(),
                assignee_agent_id: plan.agent.clone(),
                status: "pending".to_string(),
                result: None,
                created_at: now.clone(),
                updated_at: now.clone(),
            };
            repo::insert_task(&pool, &task).await.expect("insert task");
            tasks.push(task);
        }
        ctx.tasks = Mutex::new(tasks);
        let group: Vec<usize> = (0..exec_count).collect();
        let assigns: Vec<Option<Message>> = vec![None; exec_count];
        let mut exec_results = Vec::new();
        let cancelled = tokio::time::timeout(
            Duration::from_secs(10),
            run_exec_group(&ctx, &plans, &group, &assigns, &mut exec_results),
        )
        .await
        .expect("mock parallel group should finish promptly")
        .expect("mock parallel group result");
        assert!(!cancelled);
        assert_eq!(exec_results.len(), exec_count);

        let sub_message_ids: Vec<String> = {
            let tasks = ctx.tasks.lock().unwrap_or_else(|e| e.into_inner());
            let event_tasks: Vec<String> = tasks
                .iter()
                .take(exec_count)
                .map(|t| t.id.clone())
                .collect();
            let (events, _, _, _) = ctx.hub.snapshot();
            events
                .into_iter()
                .filter_map(|event| match event {
                    EngineEvent::MessageStart { message }
                        if message
                            .task_ref
                            .as_ref()
                            .map(|id| event_tasks.contains(id))
                            .unwrap_or(false) =>
                    {
                        Some(message.id)
                    }
                    _ => None,
                })
                .collect()
        };
        assert_eq!(sub_message_ids.len(), exec_count);

        let (events, _, _, _) = ctx.hub.snapshot();
        let first_end = events
            .iter()
            .position(|event| {
                matches!(event, EngineEvent::MessageEnd { message_id, .. } if sub_message_ids.contains(message_id))
            })
            .expect("subagent message_end emitted");
        let interleaved: HashSet<String> = events[..first_end]
            .iter()
            .filter_map(|event| match event {
                EngineEvent::MessageDelta { message_id, .. }
                    if sub_message_ids.contains(message_id) =>
                {
                    Some(message_id.clone())
                }
                _ => None,
            })
            .collect();
        assert!(
            interleaved.len() >= 2,
            "mock parallel tasks should interleave message deltas before any ends: {interleaved:?}"
        );
        {
            let tasks = ctx.tasks.lock().unwrap_or_else(|e| e.into_inner());
            assert!(tasks.iter().take(exec_count).all(|t| t.status == "done"));
        }
        let files = repo::list_files(&pool, "ses_t").await.expect("list files");
        assert_eq!(files.len(), exec_count);
        assert_eq!(
            files.iter().map(|f| f.path.as_str()).collect::<Vec<_>>(),
            plans
                .iter()
                .take(exec_count)
                .flat_map(|p| p.deliverables.iter().map(|d| d.path.as_str()))
                .collect::<Vec<_>>()
        );
    }
}
