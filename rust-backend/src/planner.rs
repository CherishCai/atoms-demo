//! 真实模型模式下的任务计划与产物文件生成。
//!
//! - `plan_with_llm`：让主控模型输出 4 个任务（调研 / 写作 / 编码 / 评审）及各自的交付文件路径，解析失败时由调用方回退 `mock::plan_from_prompt`；
//! - `generate_deliverable_content`：让对应角色的模型直接产出交付文件的完整内容；
//! - `clean_file_content` / `parse_plans` / `sanitize_rel_path` 为纯函数，便于单元测试。

use std::sync::Arc;

use adk_rust::prelude::{Content, Llm, LlmRequest};
use futures_util::StreamExt;
use serde::Deserialize;

use crate::agents;
use crate::mock::{Deliverable, TaskPlan};
use crate::repo::language_from_name;

/// 编排流程固定的 4 个角色顺序。
pub const ROLE_ORDER: [&str; 4] = ["research", "writer", "coder", "reviewer"];

/// 规范化模型给出的文件相对路径：去掉空段与 `.` / `..`，把不安全字符替换为 `_`。
pub fn sanitize_rel_path(raw: &str) -> Option<String> {
    let normalized = raw.trim().replace('\\', "/");
    let mut parts: Vec<String> = Vec::new();
    for segment in normalized.split('/') {
        let seg = segment.trim();
        if seg.is_empty() || seg == "." || seg == ".." {
            continue;
        }
        let cleaned: String = seg
            .chars()
            .map(|c| {
                if c.is_alphanumeric() || matches!(c, '_' | '-' | '.' | ' ') {
                    c
                } else {
                    '_'
                }
            })
            .collect();
        let cleaned = cleaned.trim().to_string();
        if !cleaned.is_empty() {
            parts.push(cleaned);
        }
    }
    if parts.is_empty() {
        None
    } else {
        Some(parts.join("/"))
    }
}

/// 从路径中取文件名。
pub fn file_name_from_path(path: &str) -> String {
    path.rsplit('/').next().unwrap_or(path).to_string()
}

/// 去掉整段包裹的 Markdown 代码块围栏（```lang ... ```）。
fn unwrap_fence(text: &str) -> Option<String> {
    let s = text.trim();
    if s.len() < 6 || !s.starts_with("```") || !s.ends_with("```") {
        return None;
    }
    let first_nl = s.find('\n')?;
    let inner = &s[first_nl + 1..s.len() - 3];
    Some(inner.trim_end_matches(['\n', '\r']).to_string())
}

/// 清理模型返回的文件正文：去掉外层代码块围栏与首尾空白。
///
/// Markdown / 纯文本只在整段被围栏包裹时拆包，避免误伤正文内的代码块；
/// 代码类文件还允许模型先输出一句说明再给出唯一代码块。
pub fn clean_file_content(raw: &str, language: &str) -> String {
    let trimmed = raw.trim();
    if let Some(inner) = unwrap_fence(trimmed) {
        return inner.trim().to_string();
    }
    if !matches!(language, "markdown" | "text") {
        if let (Some(start), Some(end)) = (trimmed.find("```"), trimmed.rfind("```")) {
            if end > start {
                if let Some(inner) = unwrap_fence(&trimmed[start..end + 3]) {
                    return inner.trim().to_string();
                }
            }
        }
    }
    trimmed.to_string()
}

/// 去除 JSON 外层可能存在的 ```json 围栏或前后说明文字。
fn extract_json_object(raw: &str) -> Option<&str> {
    let start = raw.find('{')?;
    let end = raw.rfind('}')?;
    if end <= start {
        return None;
    }
    Some(&raw[start..=end])
}

#[derive(Debug, Deserialize)]
struct RawPlan {
    #[serde(default)]
    tasks: Vec<RawTask>,
}

#[derive(Debug, Deserialize)]
struct RawTask {
    #[serde(default)]
    agent: Option<String>,
    #[serde(default)]
    title: Option<String>,
    #[serde(default)]
    description: Option<String>,
    #[serde(default)]
    deliverable: Option<RawDeliverable>,
}

#[derive(Debug, Deserialize)]
struct RawDeliverable {
    #[serde(default)]
    path: Option<String>,
    #[serde(default)]
    summary: Option<String>,
}

fn non_empty(value: Option<String>) -> Option<String> {
    value.map(|v| v.trim().to_string()).filter(|v| !v.is_empty())
}

/// 解析模型返回的计划 JSON，并按固定角色顺序归一化为 4 个 `TaskPlan`；
/// 缺失字段沿用 `fallback` 中的默认值。
pub fn parse_plans(raw: &str, fallback: Vec<TaskPlan>) -> Result<Vec<TaskPlan>, String> {
    let json = extract_json_object(raw).ok_or_else(|| "模型未返回 JSON 对象".to_string())?;
    let parsed: RawPlan = serde_json::from_str(json).map_err(|e| format!("计划 JSON 解析失败：{e}"))?;
    if parsed.tasks.is_empty() {
        return Err("计划 JSON 中没有任何任务".to_string());
    }
    if fallback.len() != ROLE_ORDER.len() {
        return Err("内置回退计划格式异常".to_string());
    }

    let mut plans: Vec<TaskPlan> = Vec::with_capacity(ROLE_ORDER.len());
    let mut used: Vec<usize> = Vec::new();
    for (idx, role) in ROLE_ORDER.iter().enumerate() {
        let default = &fallback[idx];
        // 优先按 agent 字段匹配角色。
        let mut chosen: Option<usize> = None;
        for (i, task) in parsed.tasks.iter().enumerate() {
            if used.contains(&i) {
                continue;
            }
            let is_role = task
                .agent
                .as_deref()
                .map(|a| a.trim().eq_ignore_ascii_case(role))
                .unwrap_or(false);
            if is_role {
                chosen = Some(i);
                break;
            }
        }
        // 模型没有写 agent 字段且任务数一致时按顺序兜底匹配。
        if chosen.is_none() && parsed.tasks.len() == ROLE_ORDER.len() && !used.contains(&idx) {
            let task = &parsed.tasks[idx];
            let blank_agent = task.agent.as_deref().map(|a| a.trim().is_empty()).unwrap_or(true);
            if blank_agent {
                chosen = Some(idx);
            }
        }
        let raw_task: Option<&RawTask> = chosen.map(|i| {
            used.push(i);
            &parsed.tasks[i]
        });

        let title = raw_task
            .and_then(|t| non_empty(t.title.clone()))
            .unwrap_or_else(|| default.title.clone());
        let description = raw_task
            .and_then(|t| non_empty(t.description.clone()))
            .unwrap_or_else(|| default.description.clone());

        let base_deliverable = default.deliverable.clone().ok_or_else(|| {
            format!("内置回退计划缺少角色 {role} 的交付物")
        })?;
        let raw_deliverable = raw_task.and_then(|t| t.deliverable.as_ref());
        let path = raw_deliverable
            .and_then(|d| non_empty(d.path.clone()))
            .and_then(|p| sanitize_rel_path(&p))
            .unwrap_or_else(|| base_deliverable.path.clone());
        let name = file_name_from_path(&path);
        let summary = raw_deliverable
            .and_then(|d| non_empty(d.summary.clone()))
            .unwrap_or_else(|| base_deliverable.summary.clone());

        plans.push(TaskPlan {
            title,
            description,
            agent: (*role).to_string(),
            deliverable: Some(Deliverable {
                name,
                path,
                summary,
                content: base_deliverable.content,
            }),
        });
    }
    Ok(plans)
}

async fn collect_text(client: &Arc<dyn Llm>, request: LlmRequest) -> Result<String, String> {
    let mut stream = client.generate_content(request, false).await.map_err(|e| e.to_string())?;
    let mut acc = String::new();
    while let Some(item) = stream.next().await {
        let response = item.map_err(|e| e.to_string())?;
        if let Some(content) = response.content {
            for part in content.parts.iter() {
                if let Some(text) = part.text() {
                    acc.push_str(text);
                }
            }
        }
    }
    Ok(acc)
}

/// 调用模型生成任务计划（4 个任务 + 各自的交付文件路径）。
pub async fn plan_with_llm(
    client: &Arc<dyn Llm>,
    model: &str,
    prompt: &str,
    direction: &str,
    fallback: Vec<TaskPlan>,
) -> Result<Vec<TaskPlan>, String> {
    let system = "你是多智能体协作工作台的主控调度 Agent。请根据用户需求规划 4 个任务，分别由 research（调研）、\
writer（写作）、coder（编码）、reviewer（评审）各负责一个，并按此顺序输出。\n\
每个任务都要附带一个可交付文件：\n\
- research：调研报告（Markdown）；\n\
- writer：方案 / 说明文档（Markdown）；\n\
- coder：与用户需求技术栈匹配的可运行源码文件（如用户要 Python 就选 .py，要 Rust 就选 .rs，要前端页面就选 .tsx/.js 等），路径与扩展名必须体现真实语言；\n\
- reviewer：评审报告（Markdown）。\n\
文件路径必须是相对路径（例如 docs/research.md、app/main.py）。\n\
只输出一个 JSON 对象，不要解释，不要 Markdown 代码块，格式为：\n\
{\"tasks\":[{\"agent\":\"research\",\"title\":\"...\",\"description\":\"...\",\"deliverable\":{\"path\":\"...\",\"summary\":\"...\"}}, ...]}";
    let user = if direction.trim().is_empty() {
        format!("用户需求：{prompt}\n\n请输出这 4 个任务的任务计划 JSON。")
    } else {
        format!(
            "用户需求：{prompt}\n\n用户已确认的初版方向：{}\n请围绕该方向输出这 4 个任务的任务计划 JSON。",
            direction.trim()
        )
    };
    let request = LlmRequest::new(
        model.to_string(),
        vec![
            Content::new("system").with_text(system),
            Content::new("user").with_text(user),
        ],
    );
    let raw = collect_text(client, request).await?;
    if raw.trim().is_empty() {
        return Err("模型返回了空计划".to_string());
    }
    parse_plans(&raw, fallback)
}

/// 调用模型生成某个交付文件的完整内容。
#[allow(clippy::too_many_arguments)]
pub async fn generate_deliverable_content(
    client: &Arc<dyn Llm>,
    model: &str,
    role_id: &str,
    prompt: &str,
    plan: &TaskPlan,
    deliverable: &Deliverable,
    context: &str,
) -> Result<String, String> {
    let language = language_from_name(&deliverable.path);
    let is_markdown = matches!(language.as_str(), "markdown" | "text");
    let format_hint = if is_markdown {
        "直接输出该 Markdown 文档的完整正文。"
    } else {
        "只输出文件源码正文，可运行、完整，不要用 Markdown 代码块围栏包裹，不要额外解释。"
    };
    let system = format!(
        "{}\n\n你当前负责产出文件 `{}`（{}）。{}\n只输出文件内容本身，不要开场白或“以下是…”之类文字。\n\
内容要精炼、可直接使用，不要冗长铺陈：Markdown 文档控制在 120 行以内；源码文件完整可运行且不超过 200 行。",
        agents::instruction_for(role_id),
        deliverable.path,
        language,
        format_hint
    );
    let context_block = if context.trim().is_empty() {
        "（无）".to_string()
    } else {
        crate::mock::truncate_chars(context, 2000)
    };
    let user = format!(
        "用户需求：{prompt}\n\n任务标题：{}\n任务说明：{}\n文件路径：{}\n文件摘要：{}\n前序产出摘要：\n{context_block}\n\n请输出 `{}` 的完整内容。",
        plan.title, plan.description, deliverable.path, deliverable.summary, deliverable.path
    );
    let request = LlmRequest::new(
        model.to_string(),
        vec![
            Content::new("system").with_text(system),
            Content::new("user").with_text(user),
        ],
    );
    let raw = collect_text(client, request).await?;
    if raw.trim().is_empty() {
        return Err("模型返回了空文件内容".to_string());
    }
    let mut cleaned = clean_file_content(&raw, &language);
    if cleaned.trim().is_empty() {
        return Err("模型输出的文件内容为空".to_string());
    }
    if !cleaned.ends_with('\n') {
        cleaned.push('\n');
    }
    Ok(cleaned)
}

/// 模型生成文件内容失败时的占位内容（保持对应语言的注释语法）。
pub fn placeholder_content(path: &str, err: &str) -> String {
    let language = language_from_name(path);
    let name = file_name_from_path(path);
    match language.as_str() {
        "markdown" | "text" => format!("# {name}\n\n> 模型生成文件内容失败：{err}\n"),
        "python" | "shell" | "yaml" | "toml" => format!("# 模型生成文件内容失败：{err}\n"),
        "sql" => format!("-- 模型生成文件内容失败：{err}\n"),
        _ => format!("// 模型生成文件内容失败：{err}\n"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mock;

    fn fallback() -> Vec<TaskPlan> {
        mock::plan_from_prompt("帮我做一个多智能体协作工作台")
    }

    #[test]
    fn sanitize_rel_path_rejects_traversal_and_unsafe_chars() {
        assert_eq!(sanitize_rel_path("app/main.py").as_deref(), Some("app/main.py"));
        assert_eq!(sanitize_rel_path("../../etc/passwd").as_deref(), Some("etc/passwd"));
        assert_eq!(sanitize_rel_path("  docs\\报告 1.md ").as_deref(), Some("docs/报告 1.md"));
        assert_eq!(sanitize_rel_path("a;rm -rf '.py").as_deref(), Some("a_rm -rf _.py"));
        assert_eq!(sanitize_rel_path(" / ./ "), None);
    }

    #[test]
    fn clean_file_content_unwraps_fences_for_code_and_keeps_markdown_untouched() {
        let fenced = "```python\ndef main():\n    print('hi')\n```";
        assert_eq!(clean_file_content(fenced, "python"), "def main():\n    print('hi')");

        let with_preamble = "以下是文件内容：\n```python\nprint(1)\n```";
        assert_eq!(clean_file_content(with_preamble, "python"), "print(1)");

        let markdown = "# 报告\n\n```python\nprint(1)\n```\n\n结尾。";
        assert_eq!(clean_file_content(markdown, "markdown"), markdown);

        let wrapped_md = "```markdown\n# 报告\n\n正文\n```";
        assert_eq!(clean_file_content(wrapped_md, "markdown"), "# 报告\n\n正文");
    }

    #[test]
    fn parse_plans_uses_model_paths_and_falls_back_for_missing_fields() {
        let raw = r#"```json
        {"tasks":[
          {"agent":"research","title":"调研需求","description":"梳理背景","deliverable":{"path":"docs/research.md","summary":"调研结论"}},
          {"agent":"writer","title":"撰写方案","description":"整理文档","deliverable":{"path":"docs/design.md"}},
          {"agent":"coder","title":"实现脚本","description":"写 Python 脚本","deliverable":{"path":"app/main.py","summary":"命令行入口"}},
          {"agent":"reviewer","title":"评审代码","description":"检查质量","deliverable":{"path":"docs/review.md"}}
        ]}"#;
        let plans = parse_plans(raw, fallback()).expect("parse ok");
        assert_eq!(plans.len(), 4);
        let agents: Vec<&str> = plans.iter().map(|p| p.agent.as_str()).collect();
        assert_eq!(agents, vec!["research", "writer", "coder", "reviewer"]);
        assert_eq!(plans[0].title, "调研需求");
        let coder = plans[2].deliverable.as_ref().unwrap();
        assert_eq!(coder.path, "app/main.py");
        assert_eq!(coder.name, "main.py");
        assert_eq!(coder.summary, "命令行入口");
        // 缺失 summary 时沿用默认摘要。
        let writer = plans[1].deliverable.as_ref().unwrap();
        assert_eq!(writer.path, "docs/design.md");
        assert!(!writer.summary.is_empty());
    }

    #[test]
    fn parse_plans_rejects_garbage_and_fills_missing_roles() {
        assert!(parse_plans("完全不是 JSON", fallback()).is_err());
        assert!(parse_plans("{\"tasks\":[]}", fallback()).is_err());

        let raw = r#"{"tasks":[{"agent":"coder","title":"写脚本","description":"Python","deliverable":{"path":"main.py","summary":"入口"}}]}"#;
        let plans = parse_plans(raw, fallback()).expect("parse ok");
        assert_eq!(plans.len(), 4);
        assert_eq!(plans[2].deliverable.as_ref().unwrap().path, "main.py");
        // 未提供的角色沿用回退计划。
        assert_eq!(plans[0].title, "调研背景与约束");
        assert_eq!(plans[0].deliverable.as_ref().unwrap().path, "docs/调研报告.md");
    }

    #[test]
    fn placeholder_content_uses_language_comment() {
        assert!(placeholder_content("app/main.py", "boom").starts_with("# 模型生成文件内容失败"));
        assert!(placeholder_content("docs/a.md", "boom").starts_with("# a.md"));
        assert!(placeholder_content("src/main.rs", "boom").starts_with("// 模型生成文件内容失败"));
    }
}
