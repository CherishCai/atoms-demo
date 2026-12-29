//! 真实模型模式下的任务计划与产物文件生成。
//!
//! - `plan_with_llm`：让主控模型输出 4 个任务（调研 / 写作 / 编码 / 评审）及各自的交付文件路径，解析失败时由调用方回退 `mock::plan_from_prompt`；
//! - `generate_deliverable_content`：让对应角色的模型直接产出交付文件的完整内容；
//! - `clean_file_content` / `parse_plans` / `sanitize_rel_path` 为纯函数，便于单元测试。

use std::collections::HashSet;
use std::sync::Arc;

use adk_rust::prelude::{Content, Llm, LlmRequest};
use serde::Deserialize;

use crate::mock::{Deliverable, TaskPlan};
use crate::repo::language_from_name;

/// 编排流程固定的 4 个角色顺序。
pub const ROLE_ORDER: [&str; 4] = ["research", "writer", "coder", "reviewer"];
/// 单个任务计划最多接受的交付文件数，避免模型一次规划过多文件。
pub const MAX_DELIVERABLES_PER_TASK: usize = 5;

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

/// 跨任务交付文件路径去重：已占用时追加 `-<agent>`（必要时再加序号）保留在目录内。
fn unique_plan_path(path: &str, agent: &str, seen: &mut HashSet<String>) -> String {
    if seen.insert(path.to_string()) {
        return path.to_string();
    }
    let (dir, name) = match path.rsplit_once('/') {
        Some((dir, name)) => (dir, name),
        None => ("", path),
    };
    let (stem, ext) = match name.rsplit_once('.') {
        Some((stem, ext)) if !stem.is_empty() && !ext.is_empty() => (stem, format!(".{ext}")),
        _ => (name, String::new()),
    };
    let mut counter = 1;
    loop {
        let candidate_name = if counter == 1 {
            format!("{stem}-{agent}{ext}")
        } else {
            format!("{stem}-{agent}-{counter}{ext}")
        };
        let candidate = if dir.is_empty() {
            candidate_name
        } else {
            format!("{dir}/{candidate_name}")
        };
        if seen.insert(candidate.clone()) {
            return candidate;
        }
        counter += 1;
    }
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
    if !matches!(language, "markdown" | "text")
        && let (Some(start), Some(end)) = (trimmed.find("```"), trimmed.rfind("```"))
        && end > start
        && let Some(inner) = unwrap_fence(&trimmed[start..end + 3])
    {
        return inner.trim().to_string();
    }
    trimmed.to_string()
}

/// 去除 JSON 外层可能存在的 ```json 围栏或前后说明文字。
pub fn extract_json_object(raw: &str) -> Option<&str> {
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
    /// 兼容旧格式：单个交付文件。
    #[serde(default)]
    deliverable: Option<RawDeliverable>,
    /// 多文件产物：每个任务 1–5 个交付文件，首个为主交付文件。
    #[serde(default)]
    deliverables: Option<Vec<RawDeliverable>>,
}

#[derive(Debug, Deserialize)]
struct RawDeliverable {
    #[serde(default)]
    path: Option<String>,
    #[serde(default)]
    summary: Option<String>,
}

fn non_empty(value: Option<String>) -> Option<String> {
    value
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
}

/// 解析模型返回的计划 JSON，并按固定角色顺序归一化为 4 个 `TaskPlan`；
/// 缺失字段沿用 `fallback` 中的默认值。
pub fn parse_plans(raw: &str, fallback: Vec<TaskPlan>) -> Result<Vec<TaskPlan>, String> {
    let json = extract_json_object(raw).ok_or_else(|| "模型未返回 JSON 对象".to_string())?;
    let parsed: RawPlan =
        serde_json::from_str(json).map_err(|e| format!("计划 JSON 解析失败：{e}"))?;
    if parsed.tasks.is_empty() {
        return Err("计划 JSON 中没有任何任务".to_string());
    }
    if fallback.len() != ROLE_ORDER.len() {
        return Err("内置回退计划格式异常".to_string());
    }

    let mut plans: Vec<TaskPlan> = Vec::with_capacity(ROLE_ORDER.len());
    let mut used: Vec<usize> = Vec::new();
    let mut global_paths: HashSet<String> = HashSet::new();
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
            let blank_agent = task
                .agent
                .as_deref()
                .map(|a| a.trim().is_empty())
                .unwrap_or(true);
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

        if default.deliverables.is_empty() {
            return Err(format!("内置回退计划缺少角色 {role} 的交付物"));
        }
        let raw_deliverables: Vec<&RawDeliverable> = raw_task
            .and_then(|t| t.deliverables.as_ref())
            .filter(|list| !list.is_empty())
            .map(|list| list.iter().collect())
            .or_else(|| {
                raw_task
                    .and_then(|t| t.deliverable.as_ref())
                    .map(|single| vec![single])
            })
            .unwrap_or_default();
        let mut deliverables: Vec<Deliverable> = Vec::new();
        let mut seen_paths: HashSet<String> = HashSet::new();
        for (index, raw) in raw_deliverables
            .iter()
            .take(MAX_DELIVERABLES_PER_TASK)
            .enumerate()
        {
            let base = default
                .deliverables
                .get(index)
                .unwrap_or(&default.deliverables[0]);
            let path = non_empty(raw.path.clone())
                .and_then(|p| sanitize_rel_path(&p))
                .unwrap_or_else(|| base.path.clone());
            if !seen_paths.insert(path.clone()) {
                continue;
            }
            let summary = non_empty(raw.summary.clone()).unwrap_or_else(|| base.summary.clone());
            deliverables.push(Deliverable {
                name: file_name_from_path(&path),
                path,
                summary,
                content: base.content.clone(),
            });
        }
        if deliverables.is_empty() {
            deliverables = default.deliverables.clone();
        }
        // 不同角色不应写入同一路径：重复时追加 `-<agent>` 重映射，避免后续任务覆盖前序产物。
        for deliverable in deliverables.iter_mut() {
            let unique = unique_plan_path(&deliverable.path, role, &mut global_paths);
            if unique != deliverable.path {
                deliverable.path = unique;
                deliverable.name = file_name_from_path(&deliverable.path);
            }
        }

        plans.push(TaskPlan {
            title,
            description,
            agent: (*role).to_string(),
            deliverables,
        });
    }
    Ok(plans)
}

async fn collect_text(
    client: &Arc<dyn Llm>,
    request: LlmRequest,
    usage: Option<crate::agents::UsageContext<'_>>,
) -> Result<crate::agents::CollectedText, String> {
    crate::agents::collect_text_with_retry_and_usage(client, request, usage).await
}

/// 纯前端（尤其 React）需求：确保 coder 交付单文件 React 组件（`src/App.tsx`），避免误用 `.rs` / `.py` 路径导致无法直接预览。
pub fn ensure_frontend_deliverable(plans: &mut [TaskPlan], prompt: &str) {
    if !crate::sandbox::is_frontend_prompt(prompt) {
        return;
    }
    let lower = prompt.to_lowercase();
    let mixed_backend = [
        "rust",
        "后端",
        "axum",
        "服务端",
        "sqlite",
        "数据库",
        "前后端",
        "接口",
    ]
    .iter()
    .any(|keyword| lower.contains(keyword));
    if mixed_backend {
        return;
    }
    let wants_react = lower.contains("react");
    let allowed: &[&str] = if wants_react {
        &[".tsx", ".jsx", ".ts", ".js"]
    } else {
        &[".tsx", ".jsx", ".ts", ".js", ".html", ".vue", ".svelte"]
    };
    for plan in plans.iter_mut() {
        if plan.agent != "coder" {
            continue;
        }
        let has_allowed_ext = plan.deliverables.iter().any(|d| {
            allowed
                .iter()
                .any(|ext| d.path.to_lowercase().ends_with(ext))
        });
        // React 需求要求真正存在组件 / 入口文件，不能只靠任意 .js 辅助文件满足。
        let has_react_component = plan.deliverables.iter().any(|d| {
            let path = d.path.to_lowercase();
            path.ends_with(".tsx")
                || path.ends_with(".jsx")
                || ((path.ends_with(".ts") || path.ends_with(".js"))
                    && (path.contains("app") || path.contains("index") || path.contains("main")))
        });
        let satisfied = if wants_react {
            has_react_component
        } else {
            has_allowed_ext
        };
        if satisfied {
            continue;
        }
        let fallback_path = if wants_react {
            "src/App.tsx"
        } else {
            "src/App.jsx"
        };
        if plan.deliverables.iter().any(|d| d.path == fallback_path) {
            continue;
        }
        // 单文件且没有可用扩展名时沿用旧行为整体替换；多文件计划保留配置 / 辅助文件，新增组件交付。
        if plan.deliverables.len() == 1 && !has_allowed_ext {
            if let Some(deliverable) = plan.deliverables.first_mut() {
                deliverable.path = fallback_path.to_string();
                deliverable.name = file_name_from_path(fallback_path);
            }
            continue;
        }
        let summary = if wants_react {
            "可直接用 Vite 构建预览的自包含 React 组件".to_string()
        } else {
            "可直接用 Vite 构建预览的前端入口".to_string()
        };
        plan.deliverables.insert(
            0,
            Deliverable {
                name: file_name_from_path(fallback_path),
                path: fallback_path.to_string(),
                summary,
                content: String::new(),
            },
        );
        if plan.deliverables.len() > MAX_DELIVERABLES_PER_TASK {
            plan.deliverables.truncate(MAX_DELIVERABLES_PER_TASK);
        }
    }
}

/// 调用模型生成任务计划（4 个任务 + 每个任务的 1–5 个交付文件路径）。
pub async fn plan_with_llm(
    client: &Arc<dyn Llm>,
    model: &str,
    role_prompt: &str,
    prompt: &str,
    direction: &str,
    fallback: Vec<TaskPlan>,
    usage: Option<crate::agents::UsageContext<'_>>,
) -> Result<Vec<TaskPlan>, String> {
    let system = format!(
        "{}\n\n【任务规划】请根据用户需求规划 4 个任务，分别由 research（调研）、\
writer（写作）、coder（编码）、reviewer（评审）各负责一个，并按此顺序输出。\n\
每个任务要附带 1–5 个可交付文件（deliverables 数组，第一个为主交付文件）：\n\
- research：调研报告（Markdown），可按需补充调研笔记；\n\
- writer：方案 / 说明文档（Markdown），可按需拆分为多份文档；\n\
- coder：与用户需求技术栈匹配的可运行源码文件（如用户要 Python 就选 .py，要 Rust 就选 .rs，要前端页面就选 .tsx/.js 等），路径与扩展名必须体现真实语言，多文件项目应把配置、辅助模块与入口一并列出；\n\
- reviewer：评审报告（Markdown）。\n\
若用户要求 React / 前端页面 / 小游戏，coder 交付文件中必须包含自包含的单文件 React 组件（主文件路径用 `src/App.tsx`，不要用 .rs / .py / .html），组件需可直接用 Vite 构建预览。\n\
文件路径必须是相对路径（例如 docs/research.md、app/main.py）。\n\
只输出一个 JSON 对象，不要解释，不要 Markdown 代码块，格式为：\n\
{{\"tasks\":[{{\"agent\":\"research\",\"title\":\"...\",\"description\":\"...\",\"deliverables\":[{{\"path\":\"...\",\"summary\":\"...\"}}]}}, ...]}}",
        role_prompt.trim()
    );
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
    let collected = collect_text(client, request, usage).await?;
    if let Some(reason) = collected.truncation_reason() {
        return Err(reason);
    }
    let raw = collected.text;
    if raw.trim().is_empty() {
        return Err("模型返回了空计划".to_string());
    }
    let mut plans = parse_plans(&raw, fallback)?;
    ensure_frontend_deliverable(&mut plans, prompt);
    Ok(plans)
}

/// 是否应对该源码文件施加「自包含 React 组件」生成约束：
/// 仅 React 需求或 `.tsx/.jsx` 交付文件生效，避免把普通 HTML + JS 计算器 / Node 脚本误写成 React 组件。
fn ui_react_hint(prompt: &str, path: &str) -> bool {
    let lower_prompt = prompt.to_lowercase();
    let lower_path = path.to_lowercase();
    let wants_react = lower_prompt.contains("react");
    let is_jsx_file = lower_path.ends_with(".tsx") || lower_path.ends_with(".jsx");
    let ui_file = [".tsx", ".jsx", ".ts", ".js"]
        .iter()
        .any(|ext| lower_path.ends_with(ext));
    let ui_prompt = wants_react
        || ["页面", "前端", "界面", "网页", "组件"]
            .iter()
            .any(|keyword| lower_prompt.contains(keyword));
    ui_prompt && ui_file && (wants_react || is_jsx_file)
}

/// 调用模型生成某个交付文件的完整内容。
#[allow(clippy::too_many_arguments)]
pub async fn generate_deliverable_content(
    client: &Arc<dyn Llm>,
    model: &str,
    role_prompt: &str,
    prompt: &str,
    plan: &TaskPlan,
    deliverable: &Deliverable,
    context: &str,
    agent_history: &str,
    usage: Option<crate::agents::UsageContext<'_>>,
) -> Result<String, String> {
    let language = language_from_name(&deliverable.path);
    let is_markdown = matches!(language.as_str(), "markdown" | "text");
    let format_hint = if is_markdown {
        "直接输出该 Markdown 文档的完整正文。"
    } else if ui_react_hint(prompt, &deliverable.path) {
        "只输出单个自包含 React 组件文件源码（默认导出 App 组件），可运行、完整，不要用 Markdown 代码块围栏包裹，不要额外解释。样式写在组件内（内联样式或 <style>），除 react 外不要引入第三方包，也不要 import 不存在的本地模块；需要键盘交互时在 useEffect 中监听 window 并清理。源码控制在 260 行以内。"
    } else {
        "只输出文件源码正文，可运行、完整，不要用 Markdown 代码块围栏包裹，不要额外解释。"
    };
    let system = format!(
        "{}\n\n你当前负责产出文件 `{}`（{}）。{}\n只输出文件内容本身，不要开场白或“以下是…”之类文字。\n\
内容要精炼、可直接使用，不要冗长铺陈：Markdown 文档控制在 120 行以内；源码文件完整可运行且不超过 200 行。",
        role_prompt, deliverable.path, language, format_hint
    );
    let context_block = if context.trim().is_empty() {
        "（无）".to_string()
    } else {
        crate::text::truncate_collapsed(context, 2000)
    };
    let history_block = if agent_history.trim().is_empty() {
        String::new()
    } else {
        format!("\n\n【你的历史工作】\n{agent_history}")
    };
    let user = format!(
        "用户需求：{prompt}\n\n任务标题：{}\n任务说明：{}\n文件路径：{}\n文件摘要：{}\n前序产出摘要：\n{context_block}\n\n请输出 `{}` 的完整内容。{}",
        plan.title,
        plan.description,
        deliverable.path,
        deliverable.summary,
        deliverable.path,
        history_block
    );
    let request = LlmRequest::new(
        model.to_string(),
        vec![
            Content::new("system").with_text(system),
            Content::new("user").with_text(user),
        ],
    );
    let collected = collect_text(client, request, usage).await?;
    if let Some(reason) = collected.truncation_reason() {
        return Err(reason);
    }
    let raw = collected.text;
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
        assert_eq!(
            sanitize_rel_path("app/main.py").as_deref(),
            Some("app/main.py")
        );
        assert_eq!(
            sanitize_rel_path("../../etc/passwd").as_deref(),
            Some("etc/passwd")
        );
        assert_eq!(
            sanitize_rel_path("  docs\\报告 1.md ").as_deref(),
            Some("docs/报告 1.md")
        );
        assert_eq!(
            sanitize_rel_path("a;rm -rf '.py").as_deref(),
            Some("a_rm -rf _.py")
        );
        assert_eq!(sanitize_rel_path(" / ./ "), None);
    }

    #[test]
    fn clean_file_content_unwraps_fences_for_code_and_keeps_markdown_untouched() {
        let fenced = "```python\ndef main():\n    print('hi')\n```";
        assert_eq!(
            clean_file_content(fenced, "python"),
            "def main():\n    print('hi')"
        );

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
        let coder = plans[2].primary_deliverable().unwrap();
        assert_eq!(coder.path, "app/main.py");
        assert_eq!(coder.name, "main.py");
        assert_eq!(coder.summary, "命令行入口");
        // 缺失 summary 时沿用默认摘要。
        let writer = plans[1].primary_deliverable().unwrap();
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
        assert_eq!(plans[2].primary_deliverable().unwrap().path, "main.py");
        // 未提供的角色沿用回退计划。
        assert_eq!(plans[0].title, "调研背景与约束");
        assert_eq!(
            plans[0].primary_deliverable().unwrap().path,
            "docs/调研报告.md"
        );
    }

    #[test]
    fn frontend_deliverable_path_is_normalized_for_react_prompts() {
        let mut plans = fallback();
        ensure_frontend_deliverable(&mut plans, "请使用 React 生成一个可直接运行的 2048 小游戏");
        let coder = plans[2].primary_deliverable().unwrap();
        assert_eq!(coder.path, "src/App.tsx");
        assert_eq!(coder.name, "App.tsx");

        // 混合 Rust + React 需求保持模型给出的原始路径。
        let mut mixed = fallback();
        ensure_frontend_deliverable(&mut mixed, "帮我做一个 Rust + React 的多智能体协作工作台");
        assert_eq!(
            mixed[2].primary_deliverable().unwrap().path,
            "rust-backend/src/models.rs"
        );

        // 已是 React 组件路径保持不变；HTML 路径在 React 需求下改为组件路径。
        let mut jsx = fallback();
        jsx[2].deliverables.first_mut().unwrap().path = "web/App.jsx".into();
        ensure_frontend_deliverable(&mut jsx, "React 2048");
        assert_eq!(jsx[2].primary_deliverable().unwrap().path, "web/App.jsx");
        let mut html = fallback();
        html[2].deliverables.first_mut().unwrap().path = "src/index.html".into();
        ensure_frontend_deliverable(&mut html, "使用 React 做页面");
        assert_eq!(html[2].primary_deliverable().unwrap().path, "src/App.tsx");
    }

    #[test]
    fn react_hint_only_applies_to_react_or_jsx_deliverables() {
        assert!(ui_react_hint(
            "请使用 React 生成 2048 小游戏",
            "src/App.tsx"
        ));
        assert!(ui_react_hint("做一个前端页面", "src/App.jsx"));
        assert!(!ui_react_hint("写一个 HTML + JS 计算器", "scripts/calc.js"));
        assert!(!ui_react_hint("写一个 Node 脚本", "scripts/cli.js"));
    }

    #[test]
    fn placeholder_content_uses_language_comment() {
        assert!(placeholder_content("app/main.py", "boom").starts_with("# 模型生成文件内容失败"));
        assert!(placeholder_content("docs/a.md", "boom").starts_with("# a.md"));
        assert!(placeholder_content("src/main.rs", "boom").starts_with("// 模型生成文件内容失败"));
    }

    #[test]
    fn parse_plans_accepts_multiple_deliverables_and_dedupes_paths() {
        let raw = r#"{"tasks":[
          {"agent":"research","title":"调研","description":"梳理","deliverables":[
            {"path":"docs/research.md","summary":"主报告"},
            {"path":"docs/notes.md","summary":"调研笔记"},
            {"path":"docs/research.md","summary":"重复路径应去重"},
            {"path":"../escape.md"}
          ]},
          {"agent":"coder","title":"编码","description":"实现","deliverables":[
            {"path":"scripts/todo.py","summary":"入口"},
            {"path":"scripts/helpers.py"}
          ]},
          {"agent":"reviewer","title":"评审","description":"检查","deliverable":{"path":"docs/review.md","summary":"评审报告"}}
        ]}"#;
        let plans = parse_plans(raw, fallback()).expect("parse ok");
        assert_eq!(plans.len(), 4);
        let research: Vec<&str> = plans[0]
            .deliverables
            .iter()
            .map(|d| d.path.as_str())
            .collect();
        assert_eq!(
            research,
            vec!["docs/research.md", "docs/notes.md", "escape.md"]
        );
        assert_eq!(plans[0].deliverables[1].name, "notes.md");
        assert_eq!(plans[0].deliverables[1].summary, "调研笔记");
        let coder: Vec<&str> = plans[2]
            .deliverables
            .iter()
            .map(|d| d.path.as_str())
            .collect();
        assert_eq!(coder, vec!["scripts/todo.py", "scripts/helpers.py"]);
        // 旧单文件 deliverable 字段继续兼容。
        assert_eq!(
            plans[3].primary_deliverable().unwrap().path,
            "docs/review.md"
        );
        // 未提供交付文件的角色沿用内置回退交付文件。
        assert_eq!(
            plans[1].primary_deliverable().unwrap().path,
            "docs/协作方案说明.md"
        );
    }

    #[test]
    fn parse_plans_caps_deliverables_and_remaps_cross_task_duplicates() {
        let raw = r#"{"tasks":[
          {"agent":"research","title":"调研","description":"梳理","deliverables":[
            {"path":"docs/shared.md","summary":"共享文件"},
            {"path":"docs/a.md"},
            {"path":"docs/b.md"},
            {"path":"docs/c.md"},
            {"path":"docs/d.md"},
            {"path":"docs/e.md","summary":"超出上限应丢弃"}
          ]},
          {"agent":"writer","title":"写作","description":"文档","deliverables":[
            {"path":"docs/shared.md","summary":"写作文档"}
          ]}
        ]}"#;
        let plans = parse_plans(raw, fallback()).expect("parse ok");
        let research: Vec<&str> = plans[0]
            .deliverables
            .iter()
            .map(|d| d.path.as_str())
            .collect();
        assert_eq!(
            research,
            vec![
                "docs/shared.md",
                "docs/a.md",
                "docs/b.md",
                "docs/c.md",
                "docs/d.md"
            ]
        );
        // 第二个任务重复使用已被占用的路径时重映射到独立文件名，不覆盖前序产物。
        let writer = &plans[1].deliverables[0];
        assert_eq!(writer.path, "docs/shared-writer.md");
        assert_eq!(writer.name, "shared-writer.md");
        assert_eq!(writer.summary, "写作文档");
    }

    #[test]
    fn frontend_multifile_plans_keep_config_files_and_require_react_component() {
        let file = |path: &str| Deliverable {
            name: file_name_from_path(path),
            path: path.to_string(),
            summary: String::new(),
            content: String::new(),
        };
        // 多文件项目没有 React 组件时新增 src/App.tsx，并保留 package.json / index.html / 样式文件。
        let mut plans = fallback();
        plans[2].deliverables = vec![
            file("package.json"),
            file("index.html"),
            file("src/styles.css"),
        ];
        ensure_frontend_deliverable(&mut plans, "帮我用 React 做一个页面");
        let paths: Vec<&str> = plans[2]
            .deliverables
            .iter()
            .map(|d| d.path.as_str())
            .collect();
        assert_eq!(
            paths,
            vec![
                "src/App.tsx",
                "package.json",
                "index.html",
                "src/styles.css"
            ]
        );
        assert_eq!(plans[2].deliverables[0].name, "App.tsx");

        // 仅有普通 .js 辅助文件不视为满足 React 组件要求：新增 App.tsx 并保留辅助文件。
        let mut helper = fallback();
        helper[2].deliverables = vec![file("scripts/helper.js")];
        ensure_frontend_deliverable(&mut helper, "使用 React 做页面");
        let helper_paths: Vec<&str> = helper[2]
            .deliverables
            .iter()
            .map(|d| d.path.as_str())
            .collect();
        assert_eq!(helper_paths, vec!["src/App.tsx", "scripts/helper.js"]);
    }
}
