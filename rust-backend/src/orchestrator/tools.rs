//! 工具调用：模拟工具卡片、追问分派子 Agent、取消回收与工具规格适配。

use std::sync::atomic::Ordering;

use crate::agent_tools;
use crate::mock;
use crate::models::{EngineEvent, Message, Task, UpdateTask};
use crate::repo::{self, new_id, now_iso};
use crate::text::truncate_chars;

use super::{RunContext, TextBackend};

impl RunContext {
    /// 模拟工具调用：每条先广播 running，等待片刻后再广播 done，并同步写入消息的 tools 字段。
    /// 工具目标会按模型生成的任务计划替换为实际的交付文件路径。
    pub(super) async fn run_tools(&self, message_id: &str, stage: &str, plans: &[mock::TaskPlan]) {
        let mut specs = mock::tools_for_stage(stage, &self.prompt);
        adapt_tool_specs(&mut specs, plans);
        let mut calls: Vec<serde_json::Value> = Vec::new();
        for spec in specs {
            if self.is_cancelled() {
                return;
            }
            let slot = calls.len();
            let mut tool = serde_json::json!({
                "id": new_id("tool"),
                "name": spec.name,
                "action": spec.action,
                "target": spec.target,
                "note": spec.note,
                "input": serde_json::to_string_pretty(&spec.input).unwrap_or_default(),
                "status": "running",
                "started_at": now_iso()
            });
            calls.push(tool.clone());
            let _ = repo::save_message_tools(
                &self.pool,
                message_id,
                &serde_json::Value::Array(calls.clone()),
            )
            .await;
            self.record_tool_segment(message_id, &tool).await;
            self.emit(EngineEvent::ToolUpdate {
                message_id: message_id.to_string(),
                tool: tool.clone(),
            })
            .await;
            self.pause(14).await;
            if self.is_cancelled() {
                tool["status"] = serde_json::json!("error");
                tool["output"] = serde_json::json!("已取消");
                tool["finished_at"] = serde_json::json!(now_iso());
                calls[slot] = tool.clone();
                let _ = repo::save_message_tools(
                    &self.pool,
                    message_id,
                    &serde_json::Value::Array(calls.clone()),
                )
                .await;
                self.record_tool_segment(message_id, &tool).await;
                self.emit(EngineEvent::ToolUpdate {
                    message_id: message_id.to_string(),
                    tool,
                })
                .await;
                return;
            }
            tool["status"] = serde_json::json!("done");
            tool["output"] = serde_json::json!(spec.output);
            tool["finished_at"] = serde_json::json!(now_iso());
            calls[slot] = tool.clone();
            let _ = repo::save_message_tools(
                &self.pool,
                message_id,
                &serde_json::Value::Array(calls.clone()),
            )
            .await;
            self.record_tool_segment(message_id, &tool).await;
            self.emit(EngineEvent::ToolUpdate {
                message_id: message_id.to_string(),
                tool,
            })
            .await;
            self.pause(4).await;
        }
    }

    /// 执行主控发起的 `dispatch_agent`：建任务 → 发指派卡片 → 创建子 Agent 嵌套消息 →
    /// 以 6 个会话工具调用子 Agent 处理追加任务 → 收尾并把结果返回给主控。
    pub(super) async fn dispatch_follow_up_agent(
        &self,
        args: &serde_json::Value,
    ) -> agent_tools::ToolResult {
        let role = args
            .get("agent")
            .and_then(serde_json::Value::as_str)
            .unwrap_or("")
            .trim()
            .to_string();
        let title = args
            .get("title")
            .and_then(serde_json::Value::as_str)
            .unwrap_or("")
            .trim()
            .to_string();
        let detail = args
            .get("description")
            .and_then(serde_json::Value::as_str)
            .unwrap_or("")
            .trim()
            .to_string();
        if !matches!(role.as_str(), "research" | "writer" | "coder" | "reviewer") {
            return agent_tools::ToolResult {
                ok: false,
                events: vec![],
                output: format!(
                    "未知子 Agent 角色：{role}（可用：research / writer / coder / reviewer）"
                ),
            };
        }
        if title.is_empty() || detail.is_empty() {
            return agent_tools::ToolResult {
                ok: false,
                events: vec![],
                output: "缺少 title 或 description 参数".into(),
            };
        }
        let Some(n) = try_reserve_dispatch(&self.dispatches) else {
            return agent_tools::ToolResult {
                ok: false,
                events: vec![],
                output: format!("已达到追问分派上限（{} 次）", agent_tools::MAX_DISPATCHES),
            };
        };
        // 1) 建任务（in_progress）
        let seq = repo::next_task_seq(&self.pool, &self.session_id)
            .await
            .unwrap_or(1);
        let now = now_iso();
        let task = Task {
            id: format!("tsk_{}_fu{}_{}", self.run_id, n, new_id("d")),
            session_id: self.session_id.clone(),
            seq,
            title: title.clone(),
            description: detail.clone(),
            assignee_agent_id: role.clone(),
            status: "in_progress".into(),
            result: None,
            created_at: now.clone(),
            updated_at: now,
        };
        if let Err(err) = repo::insert_task(&self.pool, &task).await {
            release_dispatch(&self.dispatches);
            return agent_tools::ToolResult {
                ok: false,
                events: vec![],
                output: format!("创建任务失败：{err}"),
            };
        }
        self.emit(EngineEvent::TaskUpdate { task: task.clone() })
            .await;
        // 2) 指派卡片
        let assign = match self
            .open_assignment(&role, &title, &detail, Some(&task.id), &self.run_id)
            .await
        {
            Ok(m) => m,
            Err(err) => {
                release_dispatch(&self.dispatches);
                self.fail_dispatched_task(&task, None, &format!("发指派卡片失败：{err}"))
                    .await;
                return agent_tools::ToolResult {
                    ok: false,
                    events: vec![],
                    output: format!("发指派卡片失败：{err}"),
                };
            }
        };
        // 3) 嵌套消息
        let msg = match self
            .start_message_full(
                "agent",
                Some(&role),
                Some("normal"),
                Some(&task.id),
                Some(&self.run_id),
                None,
                None,
                Some(&assign.id),
                "",
                "streaming",
            )
            .await
        {
            Ok(m) => m,
            Err(err) => {
                release_dispatch(&self.dispatches);
                self.fail_dispatched_task(
                    &task,
                    Some(&assign),
                    &format!("创建子 Agent 消息失败：{err}"),
                )
                .await;
                return agent_tools::ToolResult {
                    ok: false,
                    events: vec![],
                    output: format!("创建子 Agent 消息失败：{err}"),
                };
            }
        };
        // 4-6) 组装提示词并调用子 Agent（仅 6 个会话工具）
        let history = self.agent_history(&role).await;
        let system = format!(
            "{}\n\n你现在被主控在追问阶段分派处理一项追加任务。你可以使用工具：list_files / search_files 查看或检索工作区文件，read_file 读取文件，write_file 创建或修改文件，run_command 在会话沙箱容器中执行命令（受终端白名单限制）。修改文件后请用 run_command 验证。不要再次分派；如果缺少关键信息，把疑问写进结果由主控决定是否询问用户。",
            self.instruction_for(&role).await
        );
        let history_block = if history.trim().is_empty() {
            String::new()
        } else {
            format!("\n\n【你的历史工作】\n{history}")
        };
        let user = format!(
            "【用户当前追问】\n{}\n\n【主控分派的任务】\n标题：{}\n说明：{}{}",
            self.prompt_with_attachments(),
            title,
            detail,
            history_block
        );
        let role_backend = self.backend_for_role(&role);
        let outcome = match &role_backend {
            TextBackend::Llm { client, model } => {
                match self
                    .stream_llm_with_tools(
                        client,
                        model,
                        &msg,
                        &system,
                        &user,
                        Some("normal"),
                        &role,
                        Some(&task.id),
                        agent_tools::declarations(),
                        false,
                    )
                    .await
                {
                    Ok(text) => text,
                    Err(err) => {
                        if self.is_cancelled() {
                            self.abort_dispatched_task(&task, &assign, &msg).await;
                            return agent_tools::ToolResult {
                                ok: false,
                                events: vec![],
                                output: "已取消".into(),
                            };
                        }
                        tracing::warn!("追问分派子 Agent 失败，回退演示文案：{err}");
                        let stage = match role.as_str() {
                            "research" => "research",
                            "writer" => "writer",
                            "coder" => "coder",
                            _ => "review",
                        };
                        self.fallback_stage_text(
                            &msg,
                            &role,
                            stage,
                            Some("normal"),
                            &detail,
                            format!("子 Agent「{title}」处理失败，已回退演示文案：{err}"),
                            true,
                        )
                        .await
                    }
                }
            }
            TextBackend::Mock => {
                let stage = match role.as_str() {
                    "research" => "research",
                    "writer" => "writer",
                    "coder" => "coder",
                    _ => "review",
                };
                let text = mock::stage_text(&role, stage, &self.prompt, &detail);
                self.stream_text(&msg, &text, Some("normal")).await
            }
        };
        // 取消信号直接终止：`stream_llm_with_tools` 在取消时返回 `Ok(累积文本)`（可能为空），
        // 因此必须在收尾前显式检查，避免把已取消的任务 / 指派卡片误标为 done 并把空结果写入历史。
        if self.is_cancelled() {
            self.abort_dispatched_task(&task, &assign, &msg).await;
            return agent_tools::ToolResult {
                ok: false,
                events: vec![],
                output: "已取消".into(),
            };
        }
        // 7) 收尾
        let _ = repo::update_task(
            &self.pool,
            &task.id,
            UpdateTask {
                title: None,
                description: None,
                assignee_agent_id: None,
                status: Some("done".into()),
                result: Some(outcome.clone()),
            },
        )
        .await;
        if let Ok(updated) = repo::get_task(&self.pool, &task.id).await {
            self.emit(EngineEvent::TaskUpdate { task: updated }).await;
        }
        self.close_assignment(&assign).await;
        agent_tools::ToolResult {
            ok: true,
            events: vec![],
            output: truncate_chars(&outcome, 4000, true),
        }
    }

    /// 取消分派后的状态回收：子 Agent 消息以 error 收尾（保留已生成的片段），任务回落为 `pending`
    /// 并记录「已取消」，指派卡片标记为 `cancelled`。避免取消时仍把任务 / 卡片标成 done，
    /// 或让子 Agent 消息永久停留在 `streaming`、被后续追问的历史上下文误读。
    pub(super) async fn abort_dispatched_task(&self, task: &Task, assign: &Message, msg: &Message) {
        // 1) 子 Agent 嵌套消息收尾，保留已保存的片段内容。
        let partial = repo::get_message(&self.pool, &msg.id)
            .await
            .map(|m| m.content)
            .unwrap_or_default();
        let _ = repo::finish_message(&self.pool, &msg.id, &partial, "error", Some("normal")).await;
        self.emit(EngineEvent::MessageEnd {
            message_id: msg.id.clone(),
            kind: Some("normal".to_string()),
        })
        .await;
        // 2) 任务回落为 pending（与 recover_after_failure 的回收约定一致），并写明取消原因。
        if let Ok(updated) = repo::update_task(
            &self.pool,
            &task.id,
            UpdateTask {
                title: None,
                description: None,
                assignee_agent_id: None,
                status: Some("pending".into()),
                result: Some("已取消".into()),
            },
        )
        .await
        {
            self.emit(EngineEvent::TaskUpdate { task: updated }).await;
        }
        // 3) 指派卡片标记为 cancelled（不标 done，避免误读为已完成）。
        if let Some(mut assignment) = assign.assignment.clone() {
            assignment["status"] = serde_json::json!("cancelled");
            let _ = repo::save_message_assignment(&self.pool, &assign.id, &assignment).await;
            self.emit(EngineEvent::AssignmentUpdate {
                message_id: assign.id.clone(),
                assignment,
            })
            .await;
        }
    }

    /// 分派前置步骤失败时的状态回收：任务回落为 pending 并记录失败原因，已创建的指派卡片标记为 cancelled。
    async fn fail_dispatched_task(&self, task: &Task, assign: Option<&Message>, reason: &str) {
        if let Some(assign) = assign
            && let Some(mut assignment) = assign.assignment.clone()
        {
            assignment["status"] = serde_json::json!("cancelled");
            let _ = repo::save_message_assignment(&self.pool, &assign.id, &assignment).await;
            self.emit(EngineEvent::AssignmentUpdate {
                message_id: assign.id.clone(),
                assignment,
            })
            .await;
        }
        if let Ok(updated) = repo::update_task(
            &self.pool,
            &task.id,
            UpdateTask {
                title: None,
                description: None,
                assignee_agent_id: None,
                status: Some("pending".into()),
                result: Some(format!("分派失败：{reason}")),
            },
        )
        .await
        {
            self.emit(EngineEvent::TaskUpdate { task: updated }).await;
        }
    }
}

/// 原子占用一次追问分派名额；达到上限时返回 None（不增加计数，失败时需调用 `release_dispatch` 归还）。
fn try_reserve_dispatch(dispatches: &std::sync::atomic::AtomicUsize) -> Option<usize> {
    let mut current = dispatches.load(Ordering::SeqCst);
    loop {
        if current >= agent_tools::MAX_DISPATCHES {
            return None;
        }
        match dispatches.compare_exchange(current, current + 1, Ordering::SeqCst, Ordering::SeqCst)
        {
            Ok(_) => return Some(current + 1),
            Err(actual) => current = actual,
        }
    }
}

fn release_dispatch(dispatches: &std::sync::atomic::AtomicUsize) {
    dispatches.fetch_sub(1, Ordering::SeqCst);
}

fn substitute_placeholders(text: &str, replacements: &[(String, String)]) -> String {
    let mut out = text.to_string();
    for (from, to) in replacements {
        if !from.is_empty() && from != to {
            out = out.replace(from, to);
        }
    }
    out
}

fn substitute_in_value(value: &mut serde_json::Value, replacements: &[(String, String)]) {
    match value {
        serde_json::Value::String(s) => *s = substitute_placeholders(s, replacements),
        serde_json::Value::Array(items) => {
            for item in items {
                substitute_in_value(item, replacements);
            }
        }
        serde_json::Value::Object(map) => {
            for item in map.values_mut() {
                substitute_in_value(item, replacements);
            }
        }
        _ => {}
    }
}

/// 把演示工具规格里写死的默认产物路径 / 名称替换为任务计划里的实际文件，
/// 并让检查命令与编码产物的语言匹配（`.py` → py_compile，`.js` → node --check）。
fn adapt_tool_specs(specs: &mut [mock::ToolSpec], plans: &[mock::TaskPlan]) {
    const DEFAULTS: [(&str, &str, usize); 5] = [
        ("调研报告.md", "docs/调研报告.md", 0),
        ("协作方案说明.md", "docs/协作方案说明.md", 1),
        ("api-contract.rs", "rust-backend/src/models.rs", 2),
        ("评审报告.md", "docs/评审报告.md", 3),
        ("src/lib/types.ts", "src/lib/types.ts", 2),
    ];
    let mut replacements: Vec<(String, String)> = Vec::new();
    let mut coder_path = String::new();
    for (default_name, default_path, idx) in DEFAULTS {
        let Some(d) = plans.get(idx).and_then(|p| p.primary_deliverable()) else {
            continue;
        };
        if idx == 2 {
            coder_path = d.path.clone();
        }
        replacements.push((default_path.to_string(), d.path.clone()));
        if default_name != default_path {
            replacements.push((default_name.to_string(), d.name.clone()));
        }
    }
    let check_command = match coder_path
        .rsplit('.')
        .next()
        .unwrap_or("")
        .to_ascii_lowercase()
        .as_str()
    {
        "py" => Some(format!("python3 -m py_compile '{}'", coder_path)),
        "js" | "mjs" | "cjs" => Some(format!("node --check '{}'", coder_path)),
        _ => None,
    };
    for spec in specs.iter_mut() {
        spec.target = substitute_placeholders(&spec.target, &replacements);
        spec.note = substitute_placeholders(&spec.note, &replacements);
        spec.output = substitute_placeholders(&spec.output, &replacements);
        substitute_in_value(&mut spec.input, &replacements);
        if let Some(cmd) = &check_command
            && (spec.name == "run_tests" || spec.name == "run_lint")
        {
            spec.target = cmd.clone();
            if let Some(obj) = spec.input.as_object_mut()
                && obj.contains_key("command")
            {
                obj.insert(
                    "command".to_string(),
                    serde_json::Value::String(cmd.clone()),
                );
            }
        }
    }
}
