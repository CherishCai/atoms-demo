//! 模型调用用量统计仓储：落库单次调用、会话级汇总与全局汇总。

use sqlx::SqlitePool;

use crate::config::Config;
use crate::error::AppError;
use crate::models::{
    GlobalUsage, LlmUsage, SessionUsage, SessionUsageSummary, UsageBudget, UsageByRole,
};

use super::{new_id, now_iso};

/// 全局汇总返回的会话 Top 条数。
const GLOBAL_USAGE_SESSION_LIMIT: i64 = 20;

/// 落库一次模型调用用量。
pub async fn insert_llm_usage(
    pool: &SqlitePool,
    session_id: &str,
    role: &str,
    model: &str,
    usage: &LlmUsage,
) -> Result<(), AppError> {
    let id = new_id("usage");
    let created_at = now_iso();
    sqlx::query(
        "INSERT INTO llm_usage (id, session_id, role, model, prompt_tokens, candidates_tokens, total_tokens, cost, created_at) \
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(&id)
    .bind(session_id)
    .bind(role)
    .bind(model)
    .bind(usage.prompt_tokens)
    .bind(usage.candidates_tokens)
    .bind(usage.total_tokens)
    .bind(usage.cost)
    .bind(&created_at)
    .execute(pool)
    .await?;
    Ok(())
}

/// 尽力落库一次模型调用用量：失败仅记录 warn，不影响编排流程继续执行。
pub async fn record_llm_usage(
    pool: &SqlitePool,
    session_id: &str,
    role: &str,
    model: &str,
    usage: &LlmUsage,
) {
    if let Err(err) = insert_llm_usage(pool, session_id, role, model, usage).await {
        tracing::warn!("记录模型用量失败（session={session_id} role={role} model={model}）：{err}");
    }
}

/// 汇总单个会话的模型用量（总计 + 按角色 / 模型明细）；无记录时各项为 0。
pub async fn summarize_session_usage(
    pool: &SqlitePool,
    session_id: &str,
) -> Result<SessionUsage, AppError> {
    let by_role: Vec<UsageByRole> = sqlx::query_as(
        "SELECT role, model, \
            CAST(COALESCE(SUM(prompt_tokens), 0) AS INTEGER) AS prompt_tokens, \
            CAST(COALESCE(SUM(candidates_tokens), 0) AS INTEGER) AS completion_tokens, \
            CAST(COALESCE(SUM(total_tokens), 0) AS INTEGER) AS total_tokens, \
            CAST(COALESCE(SUM(cost), 0.0) AS REAL) AS cost, \
            CAST(COUNT(*) AS INTEGER) AS calls \
         FROM llm_usage WHERE session_id = ? \
         GROUP BY role, model ORDER BY total_tokens DESC, calls DESC, role ASC, model ASC",
    )
    .bind(session_id)
    .fetch_all(pool)
    .await?;
    Ok(totals_for_session(session_id, by_role))
}

/// 根据已用量与预算阈值计算预算状态（纯函数，阈值 `<= 0` 表示对应维度不启用）；
/// 已用量达到或超过阈值即判定超限，剩余值夹紧到 0。
pub fn evaluate_usage_budget(
    tokens_used: i64,
    cost_used: f64,
    tokens_limit: i64,
    cost_limit: f64,
) -> UsageBudget {
    let tokens_limit = tokens_limit.max(0);
    let cost_limit = if cost_limit.is_finite() && cost_limit > 0.0 {
        cost_limit
    } else {
        0.0
    };
    let tokens_enabled = tokens_limit > 0;
    let cost_enabled = cost_limit > 0.0;
    let tokens_exceeded = tokens_enabled && tokens_used >= tokens_limit;
    let cost_exceeded = cost_enabled && cost_used >= cost_limit;
    UsageBudget {
        enabled: tokens_enabled || cost_enabled,
        tokens_limit,
        cost_limit,
        tokens_used,
        cost_used,
        tokens_remaining: tokens_enabled.then(|| (tokens_limit - tokens_used).max(0)),
        cost_remaining: cost_enabled.then(|| (cost_limit - cost_used).max(0.0)),
        tokens_exceeded,
        cost_exceeded,
        exceeded: tokens_exceeded || cost_exceeded,
    }
}

/// 汇总全局用量总计（总 token、总费用、调用次数）；无记录时全为 0。
pub async fn summarize_usage_totals(pool: &SqlitePool) -> Result<(i64, f64, i64), AppError> {
    let row: (i64, f64, i64) = sqlx::query_as(
        "SELECT CAST(COALESCE(SUM(total_tokens), 0) AS INTEGER), \
            CAST(COALESCE(SUM(cost), 0.0) AS REAL), \
            CAST(COUNT(*) AS INTEGER) \
         FROM llm_usage",
    )
    .fetch_one(pool)
    .await?;
    Ok(row)
}

/// 计算当前全局预算状态（已用 vs 阈值）。
pub async fn usage_budget_status(
    pool: &SqlitePool,
    tokens_limit: i64,
    cost_limit: f64,
) -> Result<UsageBudget, AppError> {
    let (tokens_used, cost_used, _) = summarize_usage_totals(pool).await?;
    Ok(evaluate_usage_budget(
        tokens_used,
        cost_used,
        tokens_limit,
        cost_limit,
    ))
}

/// 运行前预算熔断校验：开启预算且已超限时返回 429（`too_many_requests`）错误。
///
/// 由运行启动入口 `orchestrator::run_session_events_with_attachments` 在真实模型模式下统一调用
/// （演示模式不调用）；未启用预算（阈值为 0）或未超限时直接放行。
pub async fn ensure_usage_budget_available(
    pool: &SqlitePool,
    config: &Config,
) -> Result<(), AppError> {
    // 两个维度均未启用预算时无需查库，直接放行。
    if config.llm_budget_tokens <= 0 && config.llm_budget_cost_usd <= 0.0 {
        return Ok(());
    }
    let budget =
        usage_budget_status(pool, config.llm_budget_tokens, config.llm_budget_cost_usd).await?;
    if !budget.exceeded {
        return Ok(());
    }
    Err(AppError::TooManyRequests(format!(
        "模型用量预算已超限（tokens {}/{}，cost {:.4}/{:.4}），请调整 LLM_BUDGET_TOKENS / LLM_BUDGET_COST_USD",
        budget.tokens_used, budget.tokens_limit, budget.cost_used, budget.cost_limit
    )))
}

/// 汇总全局模型用量并附带预算状态（阈值来自配置，`<= 0` 表示对应维度不启用）。
pub async fn summarize_global_usage_with_budget(
    pool: &SqlitePool,
    tokens_limit: i64,
    cost_limit: f64,
) -> Result<GlobalUsage, AppError> {
    let by_role: Vec<UsageByRole> = sqlx::query_as(
        "SELECT role, model, \
            CAST(COALESCE(SUM(prompt_tokens), 0) AS INTEGER) AS prompt_tokens, \
            CAST(COALESCE(SUM(candidates_tokens), 0) AS INTEGER) AS completion_tokens, \
            CAST(COALESCE(SUM(total_tokens), 0) AS INTEGER) AS total_tokens, \
            CAST(COALESCE(SUM(cost), 0.0) AS REAL) AS cost, \
            CAST(COUNT(*) AS INTEGER) AS calls \
         FROM llm_usage \
         GROUP BY role, model ORDER BY total_tokens DESC, calls DESC, role ASC, model ASC",
    )
    .fetch_all(pool)
    .await?;
    let totals = aggregate_totals(&by_role);
    let sessions: Vec<SessionUsageSummary> = sqlx::query_as(
        "SELECT u.session_id AS session_id, COALESCE(s.title, '') AS title, \
            CAST(COALESCE(SUM(u.prompt_tokens), 0) AS INTEGER) AS prompt_tokens, \
            CAST(COALESCE(SUM(u.candidates_tokens), 0) AS INTEGER) AS completion_tokens, \
            CAST(COALESCE(SUM(u.total_tokens), 0) AS INTEGER) AS total_tokens, \
            CAST(COALESCE(SUM(u.cost), 0.0) AS REAL) AS cost, \
            CAST(COUNT(*) AS INTEGER) AS calls \
         FROM llm_usage u LEFT JOIN sessions s ON s.id = u.session_id \
         GROUP BY u.session_id \
         ORDER BY total_tokens DESC, calls DESC, u.session_id ASC \
         LIMIT ?",
    )
    .bind(GLOBAL_USAGE_SESSION_LIMIT)
    .fetch_all(pool)
    .await?;
    let budget = evaluate_usage_budget(totals.2, totals.3, tokens_limit, cost_limit);
    Ok(GlobalUsage {
        prompt_tokens: totals.0,
        completion_tokens: totals.1,
        total_tokens: totals.2,
        cost: totals.3,
        calls: totals.4,
        by_role,
        sessions,
        budget,
    })
}

fn aggregate_totals(by_role: &[UsageByRole]) -> (i64, i64, i64, f64, i64) {
    let mut prompt_tokens = 0i64;
    let mut completion_tokens = 0i64;
    let mut total_tokens = 0i64;
    let mut cost = 0.0f64;
    let mut calls = 0i64;
    for row in by_role {
        prompt_tokens += row.prompt_tokens;
        completion_tokens += row.completion_tokens;
        total_tokens += row.total_tokens;
        cost += row.cost;
        calls += row.calls;
    }
    (prompt_tokens, completion_tokens, total_tokens, cost, calls)
}

fn totals_for_session(session_id: &str, by_role: Vec<UsageByRole>) -> SessionUsage {
    let (prompt_tokens, completion_tokens, total_tokens, cost, calls) = aggregate_totals(&by_role);
    SessionUsage {
        session_id: session_id.to_string(),
        prompt_tokens,
        completion_tokens,
        total_tokens,
        cost,
        calls,
        by_role,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn budget_disabled_when_limits_are_zero() {
        let budget = evaluate_usage_budget(120, 0.5, 0, 0.0);
        assert!(!budget.enabled);
        assert!(!budget.exceeded);
        assert!(!budget.tokens_exceeded);
        assert!(!budget.cost_exceeded);
        assert_eq!(budget.tokens_remaining, None);
        assert_eq!(budget.cost_remaining, None);
        assert_eq!(budget.tokens_used, 120);
        assert_eq!(budget.cost_used, 0.5);
    }

    #[test]
    fn budget_computes_remaining_and_exceeded_for_tokens_and_cost() {
        let ok = evaluate_usage_budget(30, 0.25, 100, 1.0);
        assert!(ok.enabled);
        assert!(!ok.exceeded);
        assert_eq!(ok.tokens_remaining, Some(70));
        assert_eq!(ok.cost_remaining, Some(0.75));
        assert!(!ok.tokens_exceeded);
        assert!(!ok.cost_exceeded);

        let tokens_hit = evaluate_usage_budget(100, 0.0, 100, 0.0);
        assert!(tokens_hit.exceeded);
        assert!(tokens_hit.tokens_exceeded);
        assert!(!tokens_hit.cost_exceeded);
        assert_eq!(tokens_hit.tokens_remaining, Some(0));
        assert_eq!(tokens_hit.cost_remaining, None);

        let tokens_over = evaluate_usage_budget(150, 0.0, 100, 0.0);
        assert_eq!(tokens_over.tokens_remaining, Some(0));

        let cost_hit = evaluate_usage_budget(10, 2.5, 0, 2.5);
        assert!(cost_hit.enabled);
        assert!(cost_hit.exceeded);
        assert!(cost_hit.cost_exceeded);
        assert!(!cost_hit.tokens_exceeded);
        assert_eq!(cost_hit.cost_remaining, Some(0.0));

        // 非有限 / 负数阈值按不启用处理。
        for bad in [f64::NAN, f64::INFINITY, -1.0] {
            let budget = evaluate_usage_budget(1, 1.0, 0, bad);
            assert!(!budget.enabled, "bad={bad}");
            assert_eq!(budget.cost_limit, 0.0);
        }
    }
}
