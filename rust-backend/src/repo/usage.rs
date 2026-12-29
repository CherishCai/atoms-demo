//! 模型调用用量统计仓储：落库单次调用、会话级汇总与全局汇总。

use sqlx::SqlitePool;

use crate::error::AppError;
use crate::models::{GlobalUsage, LlmUsage, SessionUsage, SessionUsageSummary, UsageByRole};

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

/// 汇总全局模型用量（总计 + 按角色 / 模型明细 + 会话 Top 列表）；无记录时各项为 0。
pub async fn summarize_global_usage(pool: &SqlitePool) -> Result<GlobalUsage, AppError> {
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
    Ok(GlobalUsage {
        prompt_tokens: totals.0,
        completion_tokens: totals.1,
        total_tokens: totals.2,
        cost: totals.3,
        calls: totals.4,
        by_role,
        sessions,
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
