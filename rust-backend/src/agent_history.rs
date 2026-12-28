//! 按角色重建会话内的工作轨迹上下文（纯渲染 + 数据库查询，不新增迁移）。
//!
//! 从既有 `messages` / `tasks` / `file_artifacts` 中筛选目标角色（`role_id`）的任务、回复、
//! 工具调用与产出文件，渲染为有长度预算的中文文本，供后续任务注入模型提示词。

use std::sync::Arc;

use adk_rust::prelude::Llm;
use sqlx::SqlitePool;

use crate::config::Config;
use crate::models::Message;
use crate::repo;
use crate::session_context;

/// 渲染结果的最大字符数上限（含需求、省略提示与全部任务块）。
pub const MAX_AGENT_HISTORY_CHARS: usize = 4000;
/// 最多保留的最近任务数量，更早的任务整体省略。
pub const MAX_AGENT_HISTORY_TASKS: usize = 6;
/// 单条回复的最大字符数，超出截断并追加省略号。
pub const MAX_AGENT_HISTORY_REPLY_CHARS: usize = 600;
/// 原始需求的最大字符数。
const MAX_REQUIREMENT_CHARS: usize = 600;

/// 历史记录中的一次工具调用（名称、目标与状态）。
#[derive(Debug, Clone)]
pub struct HistoryTool {
    pub name: String,
    pub target: String,
    pub status: String,
}

/// 历史记录中的一条角色回复及其工具调用。
#[derive(Debug, Clone)]
pub struct HistoryReply {
    pub content: String,
    pub tools: Vec<HistoryTool>,
}

/// 历史记录中的一个任务（标题、说明、回复与产出文件）。
#[derive(Debug, Clone)]
pub struct HistoryTask {
    pub title: String,
    pub description: String,
    pub replies: Vec<HistoryReply>,
    pub files: Vec<String>,
}

/// 按字符上限截断文本并追加 `…`；未超限时仅去除首尾空白。
fn clip(text: &str, max: usize) -> String {
    let count = text.chars().count();
    if count <= max {
        return text.trim().to_string();
    }
    let mut out: String = text.chars().take(max).collect();
    out.push('…');
    out.trim().to_string()
}

/// 把原始需求与任务历史渲染为提示词片段（不带滚动摘要，保留最近 6 个任务）。
///
/// - 需求与任务均为空、或没有任何任务时返回空字符串；
/// - 仅保留最近 `MAX_AGENT_HISTORY_TASKS` 个任务，并按时间正序输出；
/// - 从最新任务向前装入字符预算，装不下或已被裁剪时追加省略提示。
pub fn render_agent_history(requirement: &str, tasks: &[HistoryTask]) -> String {
    render_agent_history_with_summary(requirement, tasks, None, MAX_AGENT_HISTORY_TASKS)
}

/// 带滚动摘要与可配置最近任务窗口的历史渲染：摘要放在原始需求之后、任务块之前，
/// 总输出仍遵守 `MAX_AGENT_HISTORY_CHARS` 字符预算。
pub fn render_agent_history_with_summary(
    requirement: &str,
    tasks: &[HistoryTask],
    summary: Option<&str>,
    recent_task_limit: usize,
) -> String {
    if requirement.trim().is_empty() && tasks.is_empty() {
        return String::new();
    }
    if tasks.is_empty() {
        return String::new();
    }
    let mut header = format!(
        "【用户原始需求】\n{}\n",
        clip(requirement, MAX_REQUIREMENT_CHARS)
    );
    if let Some(summary) = summary.filter(|s| !s.trim().is_empty()) {
        header.push_str(&format!(
            "\n【早期工作摘要】\n{}\n",
            clip(summary, MAX_AGENT_HISTORY_CHARS / 2)
        ));
    }
    let limit = recent_task_limit.max(1);
    let keep = tasks.len().saturating_sub(limit);
    let mut blocks: Vec<String> = Vec::new();
    for task in tasks.iter().skip(keep) {
        let mut block = format!("任务：{}\n说明：{}", task.title, task.description);
        for reply in &task.replies {
            if !reply.content.trim().is_empty() {
                block.push_str(&format!(
                    "\n回复：{}",
                    clip(&reply.content, MAX_AGENT_HISTORY_REPLY_CHARS)
                ));
            }
            for tool in &reply.tools {
                block.push_str(&format!(
                    "\n工具：{} → {}（{}）",
                    tool.name, tool.target, tool.status
                ));
            }
        }
        for file in &task.files {
            block.push_str(&format!("\n产出文件：{file}"));
        }
        blocks.push(block);
    }
    // 从最新任务向前装预算，保持时间正序输出。
    // 预算中固定预留省略提示的字符数，并保证最终输出不超过 MAX_AGENT_HISTORY_CHARS。
    const OMITTED_MARKER: &str = "（更早的工作记录已省略）\n";
    let marker_len = OMITTED_MARKER.chars().count();
    let mut kept: Vec<String> = Vec::new();
    let mut used = header.chars().count() + marker_len;
    for block in blocks.iter().rev() {
        let block = block.trim_end();
        let sep = if kept.is_empty() { 0 } else { 2 };
        let remaining = MAX_AGENT_HISTORY_CHARS.saturating_sub(used + sep);
        if remaining == 0 {
            break;
        }
        let block_len = block.chars().count();
        if block_len <= remaining {
            used += sep + block_len;
            kept.push(block.to_string());
        } else {
            // 单个任务块超出剩余预算：最新块裁剪后装入，其余块丢弃。
            if kept.is_empty() {
                kept.push(clip(block, remaining.saturating_sub(1)));
            }
            break;
        }
    }
    kept.reverse();
    // 早于保留窗口的任务与预算不足被丢弃的任务都计入省略。
    let omitted = keep + (blocks.len() - kept.len());
    let mut out = header;
    if omitted > 0 {
        out.push_str(OMITTED_MARKER);
    }
    for block in kept {
        out.push_str(&block);
        out.push_str("\n\n");
    }
    out.trim_end().to_string()
}

/// 从数据库中筛选目标角色的任务、回复、工具与文件，返回原始需求、任务历史与摘要条目。
async fn collect_role_history(
    pool: &SqlitePool,
    session_id: &str,
    role_id: &str,
) -> (String, Vec<HistoryTask>, Vec<(i64, String)>) {
    let messages = repo::list_messages(pool, session_id)
        .await
        .unwrap_or_default();
    let tasks = repo::list_tasks(pool, session_id).await.unwrap_or_default();
    let files = repo::list_files(pool, session_id).await.unwrap_or_default();
    let requirement = messages
        .iter()
        .find(|m| m.role == "user")
        .map(|m| m.content.clone())
        .unwrap_or_default();
    let mut history_tasks: Vec<HistoryTask> = Vec::new();
    let mut summary_items: Vec<(i64, String)> = Vec::new();
    for task in tasks.iter().filter(|t| t.assignee_agent_id == role_id) {
        let task_msgs: Vec<&Message> = messages
            .iter()
            .filter(|m| {
                m.role == "agent"
                    && m.agent_id.as_deref() == Some(role_id)
                    && m.task_ref.as_deref() == Some(task.id.as_str())
                    && m.status == "done"
                    && matches!(m.kind.as_deref(), None | Some("normal") | Some("summary"))
            })
            .collect();
        let mut replies: Vec<HistoryReply> = Vec::new();
        for m in &task_msgs {
            let tools = m
                .tools
                .as_ref()
                .and_then(|v| v.as_array())
                .map(|arr| {
                    arr.iter()
                        .filter_map(|t| {
                            Some(HistoryTool {
                                name: t.get("name")?.as_str()?.to_string(),
                                target: t
                                    .get("target")
                                    .and_then(|v| v.as_str())
                                    .unwrap_or("")
                                    .to_string(),
                                status: t
                                    .get("status")
                                    .and_then(|v| v.as_str())
                                    .unwrap_or("")
                                    .to_string(),
                            })
                        })
                        .collect()
                })
                .unwrap_or_default();
            replies.push(HistoryReply {
                content: m.content.clone(),
                tools,
            });
        }
        // 兼容历史数据：没有关联回复消息时回退到任务结果字段。
        if replies.is_empty()
            && let Some(result) = task.result.as_ref().filter(|r| !r.trim().is_empty())
        {
            replies.push(HistoryReply {
                content: result.clone(),
                tools: Vec::new(),
            });
        }
        let task_files: Vec<String> = files
            .iter()
            .filter(|f| f.task_id.as_deref() == Some(task.id.as_str()))
            .map(|f| {
                if f.summary.is_empty() {
                    f.path.clone()
                } else {
                    format!("{}（{}）", f.path, f.summary)
                }
            })
            .collect();
        let mut entry = format!("任务：{}；说明：{}", task.title, task.description);
        for reply in &replies {
            if !reply.content.trim().is_empty() {
                entry.push_str(&format!("；回复：{}", clip(&reply.content, 300)));
            }
        }
        summary_items.push((task.seq, entry));
        history_tasks.push(HistoryTask {
            title: task.title.clone(),
            description: task.description.clone(),
            replies,
            files: task_files,
        });
    }
    // 兜底：该角色未关联 task_ref 的回复（例如直接对话）。
    let loose: Vec<HistoryReply> = messages
        .iter()
        .filter(|m| {
            m.role == "agent"
                && m.agent_id.as_deref() == Some(role_id)
                && m.task_ref.is_none()
                && m.status == "done"
                && matches!(m.kind.as_deref(), None | Some("normal") | Some("summary"))
                && !m.content.trim().is_empty()
        })
        .map(|m| HistoryReply {
            content: m.content.clone(),
            tools: Vec::new(),
        })
        .collect();
    if !loose.is_empty() {
        history_tasks.push(HistoryTask {
            title: "其他记录".into(),
            description: String::new(),
            replies: loose,
            files: Vec::new(),
        });
    }
    (requirement, history_tasks, summary_items)
}

/// 从数据库中筛选目标角色的任务、回复、工具与文件并渲染为历史上下文（兼容签名）。
///
/// 内部读取已持久化的角色滚动摘要（若有），并与最近 `MAX_AGENT_HISTORY_TASKS` 个任务组合；
/// 查询失败时按空结果降级（返回空字符串或部分内容），不阻塞主流程。
pub async fn build_agent_history(pool: &SqlitePool, session_id: &str, role_id: &str) -> String {
    let summary =
        repo::get_session_summary(pool, session_id, &session_context::scope_agent(role_id))
            .await
            .ok()
            .flatten()
            .map(|row| row.summary);
    let (requirement, history_tasks, _) = collect_role_history(pool, session_id, role_id).await;
    render_agent_history_with_summary(
        &requirement,
        &history_tasks,
        summary.as_deref(),
        MAX_AGENT_HISTORY_TASKS,
    )
}

/// 带配置与模型客户端的角色历史构建：超过触发阈值时滚动生成 / 更新角色摘要，
/// 并只渲染「摘要 + 最近 `CONTEXT_RECENT_TASK_LIMIT` 个任务」。
pub async fn build_agent_history_with_config(
    pool: &SqlitePool,
    session_id: &str,
    role_id: &str,
    config: &Config,
    llm: Option<(&Arc<dyn Llm>, &str)>,
) -> String {
    let (requirement, history_tasks, summary_items) =
        collect_role_history(pool, session_id, role_id).await;
    let summary = session_context::apply_rolling_summary(
        pool,
        session_id,
        &session_context::scope_agent(role_id),
        &summary_items,
        config.context_recent_task_limit,
        config.context_summary_trigger_chars,
        config.context_summary_max_chars,
        llm,
    )
    .await;
    let summary_text = summary
        .map(|row| row.summary)
        .filter(|s| !s.trim().is_empty());
    render_agent_history_with_summary(
        &requirement,
        &history_tasks,
        summary_text.as_deref(),
        config.context_recent_task_limit,
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn task(title: &str, reply: &str, file: &str) -> HistoryTask {
        HistoryTask {
            title: title.into(),
            description: format!("{title} 说明"),
            replies: vec![HistoryReply {
                content: reply.into(),
                tools: vec![HistoryTool {
                    name: "write_file".into(),
                    target: file.into(),
                    status: "done".into(),
                }],
            }],
            files: vec![file.into()],
        }
    }

    #[test]
    fn render_empty_when_no_tasks() {
        assert!(render_agent_history("做一个工具", &[]).is_empty());
        assert!(
            !render_agent_history("", &[task("实现脚本", "完成", "scripts/todo.py")]).is_empty()
        );
    }

    #[test]
    fn render_includes_requirement_tasks_tools_files_in_order() {
        let out = render_agent_history(
            "做一个待办工具",
            &[task("实现脚本", "已实现 add/done", "scripts/todo.py")],
        );
        assert!(out.contains("【用户原始需求】"));
        assert!(out.contains("实现脚本"));
        assert!(out.contains("已实现 add/done"));
        assert!(out.contains("write_file → scripts/todo.py（done）"));
        assert!(out.contains("scripts/todo.py"));
        assert!(out.find("【用户原始需求】") < out.find("实现脚本"));
    }

    #[test]
    fn render_keeps_newest_tasks_and_marks_truncation() {
        let tasks: Vec<HistoryTask> = (0..8)
            .map(|i| {
                task(
                    &format!("任务{i}"),
                    &"回复内容".repeat(120),
                    &format!("docs/f{i}.md"),
                )
            })
            .collect();
        let out = render_agent_history("需求", &tasks);
        assert!(out.chars().count() <= MAX_AGENT_HISTORY_CHARS + 40);
        assert!(out.contains("（更早的工作记录已省略）"));
        assert!(out.contains("任务7"));
        assert!(!out.contains("任务0"));
    }

    #[test]
    fn render_clips_long_reply() {
        let mut t = task("实现", &"长".repeat(1500), "scripts/a.py");
        t.replies[0].content = "长".repeat(1500);
        let out = render_agent_history("需求", &[t]);
        assert!(out.contains('…'));
        assert!(out.chars().count() < 1500);
    }

    #[test]
    fn render_caps_single_huge_task_block() {
        let t = HistoryTask {
            title: "超长任务".repeat(300),
            description: "说明".repeat(3000),
            replies: (0..20)
                .map(|i| HistoryReply {
                    content: format!("回复{i}").repeat(2000),
                    tools: (0..20)
                        .map(|j| HistoryTool {
                            name: "write_file".into(),
                            target: format!("scripts/f{j}.py"),
                            status: "done".into(),
                        })
                        .collect(),
                })
                .collect(),
            files: (0..200)
                .map(|j| format!("docs/file{j}.md（{}）", "摘要".repeat(100)))
                .collect(),
        };
        let out = render_agent_history(&"需求".repeat(1000), &[t]);
        assert!(out.chars().count() <= MAX_AGENT_HISTORY_CHARS);
        assert!(out.contains("【用户原始需求】"));
        assert!(out.contains('…'));
    }
}
