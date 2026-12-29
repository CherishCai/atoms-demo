//! 长会话滚动上下文摘要：阈值触发、增量覆盖（旧摘要 + 未覆盖新增记录）与本地 / 模型双路径。
//!
//! - 模型可用时沿用 adk-rust OpenAI 兼容客户端（非流式、20 秒超时、单次尝试）；输出被截断、
//!   为空、失败或超时时回退确定性本地摘要并记录 warn，不中断主流程。
//! - 演示 / Mock 模式（无 LLM 客户端）直接使用确定性本地摘要。
//! - 摘要按 `(session_id, scope)` 持久化在 `session_summaries` 表，`covered_upto` 记录已覆盖游标。

use std::future::Future;
use std::sync::Arc;
use std::time::Duration;

use adk_rust::prelude::{Content, Llm, LlmRequest};
use sqlx::SqlitePool;

use crate::models::SessionSummary;
use crate::repo;
use crate::text::truncate_trimmed;

/// 摘要生成模型的单次调用超时（20 秒）。
pub const SUMMARY_LLM_TIMEOUT: Duration = Duration::from_secs(20);
/// 摘要生成最多尝试次数：单次失败即回退本地摘要，不重试。
pub const SUMMARY_LLM_ATTEMPTS: usize = 1;

/// 追问历史对话摘要作用域。
pub const SCOPE_DIALOG: &str = "dialog";

/// 角色历史摘要作用域（`agent:<role_id>`）。
pub fn scope_agent(role_id: &str) -> String {
    format!("agent:{role_id}")
}

/// 摘要来源。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SummarySource {
    Llm,
    Local,
    Mock,
}

/// 一次摘要生成结果。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GeneratedSummary {
    pub summary: String,
    pub source: SummarySource,
}

/// 确定性本地摘要：保留旧摘要（最多约 1/3 预算）并拼接新增记录的最新若干条，总长不超过 `max_chars`。
pub fn local_summary(old_summary: &str, new_entries: &[String], max_chars: usize) -> String {
    if max_chars == 0 {
        return String::new();
    }
    let old = old_summary.trim();
    if new_entries.is_empty() {
        return truncate_trimmed(old, max_chars);
    }
    let mut out = String::new();
    if !old.is_empty() {
        let old_budget = (max_chars / 3).clamp(1, max_chars);
        out.push_str(&truncate_trimmed(old, old_budget));
        if out.chars().count() < max_chars {
            out.push('；');
        }
    }
    let mut remaining = max_chars.saturating_sub(out.chars().count());
    let mut selected: Vec<String> = Vec::new();
    for entry in new_entries.iter().rev() {
        let entry = entry.trim();
        if entry.is_empty() {
            continue;
        }
        if remaining == 0 {
            break;
        }
        let line_budget = remaining.min(160);
        let clipped = truncate_trimmed(entry, line_budget);
        let cost = clipped.chars().count() + usize::from(!selected.is_empty());
        if cost > remaining {
            if selected.is_empty() && remaining > 0 {
                selected.push(truncate_trimmed(entry, remaining));
            }
            break;
        }
        remaining -= cost;
        selected.push(clipped);
    }
    selected.reverse();
    if !selected.is_empty() {
        out.push_str(&selected.join("；"));
    }
    if out.chars().count() > max_chars {
        truncate_trimmed(&out, max_chars)
    } else {
        out.trim().to_string()
    }
}

/// 构造摘要提示词：明确包含既有摘要与新增未覆盖记录，便于模型做增量压缩。
pub fn build_summary_prompt(old_summary: &str, new_entries: &[String], max_chars: usize) -> String {
    let old = if old_summary.trim().is_empty() {
        "（无）".to_string()
    } else {
        old_summary.trim().to_string()
    };
    let new_text = new_entries
        .iter()
        .map(|e| truncate_trimmed(e, 600))
        .filter(|e| !e.is_empty())
        .collect::<Vec<_>>()
        .join("\n");
    format!(
        "以下是会话的既有摘要与此后新增的历史记录。请合并为一段简洁、事实完整的中文上下文摘要，\
保留用户目标、关键决策、已完成事项、文件名与待办；不要编造未出现的信息。\
摘要不超过 {max_chars} 个字符，只返回摘要正文。\n\n【既有摘要】\n{old}\n\n【新增记录】\n{new_text}"
    )
}

/// 通过闭包注入模型调用生成摘要；调用失败或返回空文本时回退确定性本地摘要。
pub async fn generate_summary_with<F, Fut>(
    old_summary: &str,
    new_entries: &[String],
    max_chars: usize,
    generate: F,
) -> GeneratedSummary
where
    F: FnOnce(String) -> Fut,
    Fut: Future<Output = Result<String, String>>,
{
    let max_chars = max_chars.max(1);
    if new_entries.is_empty() {
        return GeneratedSummary {
            summary: truncate_trimmed(old_summary, max_chars),
            source: SummarySource::Local,
        };
    }
    let prompt = build_summary_prompt(old_summary, new_entries, max_chars);
    match generate(prompt).await {
        Ok(raw) => {
            let cleaned = truncate_trimmed(&raw, max_chars);
            if cleaned.is_empty() {
                GeneratedSummary {
                    summary: local_summary(old_summary, new_entries, max_chars),
                    source: SummarySource::Local,
                }
            } else {
                GeneratedSummary {
                    summary: cleaned,
                    source: SummarySource::Llm,
                }
            }
        }
        Err(_) => GeneratedSummary {
            summary: local_summary(old_summary, new_entries, max_chars),
            source: SummarySource::Local,
        },
    }
}

/// 调用 adk-rust OpenAI 兼容客户端生成摘要（非流式；20 秒超时、单次尝试）。
pub async fn summarize_with_llm(
    client: &Arc<dyn Llm>,
    model: &str,
    prompt: &str,
) -> Result<String, String> {
    summarize_with_llm_with_options(
        client,
        model,
        prompt,
        SUMMARY_LLM_TIMEOUT,
        SUMMARY_LLM_ATTEMPTS,
        None,
    )
    .await
}

/// 生成摘要并（可选）落库本次模型调用用量。
async fn summarize_with_llm_with_options(
    client: &Arc<dyn Llm>,
    model: &str,
    prompt: &str,
    timeout: Duration,
    max_attempts: usize,
    usage: Option<crate::agents::UsageContext<'_>>,
) -> Result<String, String> {
    let system = "你是会话上下文摘要生成器。根据既有摘要与新增历史记录生成简洁中文摘要，\
保留用户目标、关键决策、文件与待办，只返回摘要正文，不要解释或 Markdown 标题。";
    let request = LlmRequest::new(
        model.to_string(),
        vec![
            Content::new("system").with_text(system),
            Content::new("user").with_text(prompt),
        ],
    );
    let collected = crate::agents::collect_text_with_options_and_usage(
        client,
        request,
        timeout,
        max_attempts,
        usage,
    )
    .await?;
    if let Some(reason) = collected.truncation_reason() {
        return Err(format!("摘要生成被截断：{reason}"));
    }
    if collected.text.trim().is_empty() {
        Err("模型返回了空摘要".to_string())
    } else {
        Ok(collected.text)
    }
}

/// 滚动摘要核心逻辑：历史记录总字符数超过 `trigger_chars` 时，仅把「旧摘要游标之后、
/// 最近窗口之外」的新增记录交给模型 / 本地摘要压缩，并持久化推进 `covered_upto`。
///
/// `items` 为按时间正序排列的 `(游标序号, 渲染文本)`；返回最新摘要（未触发且无旧摘要时为 `None`）。
#[allow(clippy::too_many_arguments)]
pub async fn apply_rolling_summary(
    pool: &SqlitePool,
    session_id: &str,
    scope: &str,
    items: &[(i64, String)],
    recent_limit: usize,
    trigger_chars: usize,
    max_chars: usize,
    llm: Option<(&Arc<dyn Llm>, &str)>,
) -> Option<SessionSummary> {
    let existing = match repo::get_session_summary(pool, session_id, scope).await {
        Ok(row) => row,
        Err(err) => {
            tracing::warn!("读取会话摘要失败（{session_id}/{scope}）：{err}");
            None
        }
    };
    let total_chars: usize = items.iter().map(|(_, text)| text.chars().count()).sum();
    if total_chars <= trigger_chars || items.is_empty() {
        return existing;
    }
    let recent_limit = recent_limit.max(1);
    let mut split = items.len().saturating_sub(recent_limit);
    if split == 0 && items.len() > 1 {
        // 条目数不超过最近窗口但总字符已超阈值：至少把最后一条之外的历史纳入摘要。
        split = items.len() - 1;
    }
    if split == 0 {
        return existing;
    }
    let prefix = &items[..split];
    let covered_before = existing
        .as_ref()
        .and_then(|row| row.covered_upto.trim().parse::<i64>().ok())
        .unwrap_or(i64::MIN);
    let uncovered_entries: Vec<String> = prefix
        .iter()
        .filter(|(cursor, _)| *cursor > covered_before)
        .map(|(_, text)| text.clone())
        .collect();
    if uncovered_entries.is_empty() {
        return existing;
    }
    let old_summary = existing
        .as_ref()
        .map(|row| row.summary.as_str())
        .unwrap_or("");
    let max_chars = max_chars.max(1);
    let generated = match llm {
        Some((client, model)) => {
            let client = client.clone();
            let model = model.to_string();
            let usage = Some(crate::agents::UsageContext {
                pool,
                session_id,
                role: "summary",
            });
            let result =
                generate_summary_with(old_summary, &uncovered_entries, max_chars, move |prompt| {
                    let client = client.clone();
                    let model = model.clone();
                    async move {
                        summarize_with_llm_with_options(
                            &client,
                            &model,
                            &prompt,
                            SUMMARY_LLM_TIMEOUT,
                            SUMMARY_LLM_ATTEMPTS,
                            usage,
                        )
                        .await
                    }
                })
                .await;
            if result.source == SummarySource::Local {
                tracing::warn!(
                    "会话摘要模型生成失败或输出无效，已回退本地摘要（{session_id}/{scope}）"
                );
            }
            result
        }
        None => GeneratedSummary {
            summary: local_summary(old_summary, &uncovered_entries, max_chars),
            source: SummarySource::Mock,
        },
    };
    let covered_upto = prefix
        .last()
        .map(|(cursor, _)| cursor.to_string())
        .unwrap_or_else(|| covered_before.to_string());
    if let Err(err) =
        repo::upsert_session_summary(pool, session_id, scope, &generated.summary, &covered_upto)
            .await
    {
        tracing::warn!("持久化会话摘要失败（{session_id}/{scope}）：{err}");
        return None;
    }
    repo::get_session_summary(pool, session_id, scope)
        .await
        .unwrap_or_else(|_| {
            Some(SessionSummary {
                session_id: session_id.to_string(),
                scope: scope.to_string(),
                summary: generated.summary,
                covered_upto,
                updated_at: repo::now_iso(),
            })
        })
}

#[cfg(test)]
mod tests {
    use super::*;
    use adk_rust::prelude::LlmResponse;

    #[test]
    fn local_summary_incremental_preserves_old_and_respects_budget() {
        let old = "旧摘要：已实现待办脚本 scripts/todo.py";
        let entries = vec![
            "用户：请补充导出功能".to_string(),
            "Agent：已新增导出函数 export_csv".to_string(),
        ];
        let out = local_summary(old, &entries, 200);
        assert!(out.contains("旧摘要"));
        assert!(out.contains("export_csv"));
        assert!(out.chars().count() <= 200);

        // 预算很小时仍满足上限且保留最新内容。
        let tiny = local_summary(old, &entries, 40);
        assert!(tiny.chars().count() <= 40);
        assert!(tiny.contains("export") || tiny.contains("导出"));

        // 无新增记录时保持旧摘要。
        assert_eq!(local_summary(old, &[], 100), old);
    }

    #[test]
    fn build_summary_prompt_contains_old_summary_and_new_entries() {
        let prompt = build_summary_prompt(
            "旧摘要内容",
            &["新增消息 A".to_string(), "新增消息 B".to_string()],
            300,
        );
        assert!(prompt.contains("旧摘要内容"));
        assert!(prompt.contains("新增消息 A") && prompt.contains("新增消息 B"));
        assert!(prompt.contains("300"));
    }

    #[tokio::test]
    async fn generate_summary_with_uses_llm_and_clips() {
        let generated = generate_summary_with(
            "旧摘要",
            &["新增内容".to_string()],
            20,
            |prompt| async move {
                assert!(prompt.contains("旧摘要") && prompt.contains("新增内容"));
                Ok::<String, String>("模型生成的完整摘要文本可能超过预算需要被截断".repeat(3))
            },
        )
        .await;
        assert_eq!(generated.source, SummarySource::Llm);
        assert!(generated.summary.chars().count() <= 20);
        assert!(generated.summary.ends_with('…'));
    }

    #[tokio::test]
    async fn generate_summary_with_falls_back_to_local_on_failure_or_empty() {
        let old = "旧摘要要点";
        let entries = vec!["新增记录：完成了缓存模块".to_string()];
        let failed = generate_summary_with(old, &entries, 100, |_| async {
            Err::<String, String>("model down".to_string())
        })
        .await;
        assert_eq!(failed.source, SummarySource::Local);
        assert!(failed.summary.contains("旧摘要要点"));
        assert!(failed.summary.contains("缓存模块"));

        let empty = generate_summary_with(old, &entries, 100, |_| async {
            Ok::<String, String>("   ".to_string())
        })
        .await;
        assert_eq!(empty.source, SummarySource::Local);
        assert!(empty.summary.contains("缓存模块"));
    }

    struct StaticSummaryLlm(&'static str);

    #[adk_rust::async_trait]
    impl Llm for StaticSummaryLlm {
        fn name(&self) -> &str {
            "static-summary-llm"
        }

        async fn generate_content(
            &self,
            _req: LlmRequest,
            _stream: bool,
        ) -> adk_rust::Result<adk_rust::LlmResponseStream> {
            let stream = futures_util::stream::iter(vec![Ok(LlmResponse {
                content: Some(Content::new("model").with_text(self.0)),
                partial: false,
                turn_complete: true,
                ..Default::default()
            })]);
            Ok(Box::pin(stream))
        }
    }

    #[tokio::test]
    async fn summarize_with_llm_returns_text_or_empty_error() {
        let ok: Arc<dyn Llm> = Arc::new(StaticSummaryLlm("模型摘要结果"));
        let text = summarize_with_llm(&ok, "m", "prompt")
            .await
            .expect("summary");
        assert_eq!(text.trim(), "模型摘要结果");

        let empty: Arc<dyn Llm> = Arc::new(StaticSummaryLlm("   "));
        assert!(summarize_with_llm(&empty, "m", "prompt").await.is_err());
    }
}
