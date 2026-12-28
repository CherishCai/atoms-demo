use sqlx::SqlitePool;

use crate::error::AppError;
use crate::models::SessionSummary;

use super::now_iso;

/// 查询指定会话与作用域的滚动摘要（不存在时返回 `None`）。
pub async fn get_session_summary(
    pool: &SqlitePool,
    session_id: &str,
    scope: &str,
) -> Result<Option<SessionSummary>, AppError> {
    let row = sqlx::query_as::<_, SessionSummary>(
        "SELECT session_id, scope, summary, covered_upto, updated_at \
         FROM session_summaries WHERE session_id = ? AND scope = ?",
    )
    .bind(session_id)
    .bind(scope)
    .fetch_optional(pool)
    .await?;
    Ok(row)
}

/// 写入或覆盖指定会话与作用域的滚动摘要。
pub async fn upsert_session_summary(
    pool: &SqlitePool,
    session_id: &str,
    scope: &str,
    summary: &str,
    covered_upto: &str,
) -> Result<(), AppError> {
    let now = now_iso();
    sqlx::query(
        "INSERT INTO session_summaries (session_id, scope, summary, covered_upto, updated_at) \
         VALUES (?, ?, ?, ?, ?) \
         ON CONFLICT(session_id, scope) DO UPDATE SET \
         summary = excluded.summary, covered_upto = excluded.covered_upto, updated_at = excluded.updated_at",
    )
    .bind(session_id)
    .bind(scope)
    .bind(summary)
    .bind(covered_upto)
    .bind(now)
    .execute(pool)
    .await?;
    Ok(())
}

/// 删除指定会话与作用域的滚动摘要。
pub async fn delete_session_summary(
    pool: &SqlitePool,
    session_id: &str,
    scope: &str,
) -> Result<(), AppError> {
    sqlx::query("DELETE FROM session_summaries WHERE session_id = ? AND scope = ?")
        .bind(session_id)
        .bind(scope)
        .execute(pool)
        .await?;
    Ok(())
}
