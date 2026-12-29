use sqlx::SqlitePool;

use crate::error::AppError;
use crate::models::WriteApproval;

use super::now_iso;

/// 默认写文件审批策略：自动应用（保持历史行为）。
pub const DEFAULT_WRITE_POLICY: &str = "auto";
/// 默认命令执行审批策略：直接执行（保持历史行为）。
pub const DEFAULT_EXEC_POLICY: &str = "auto";

fn validate_policy(policy: &str) -> Result<&str, AppError> {
    match policy {
        "auto" | "ask" => Ok(policy),
        _ => Err(AppError::BadRequest(
            "policy must be auto | ask".to_string(),
        )),
    }
}

/// 读取会话级写文件审批策略；未配置时返回默认 `auto`。
pub async fn get_write_policy(pool: &SqlitePool, session_id: &str) -> Result<String, AppError> {
    let row: Option<(String,)> =
        sqlx::query_as("SELECT policy FROM session_write_policies WHERE session_id = ?")
            .bind(session_id)
            .fetch_optional(pool)
            .await?;
    Ok(row
        .map(|(p,)| p)
        .unwrap_or_else(|| DEFAULT_WRITE_POLICY.to_string()))
}

/// 更新会话级写文件审批策略（auto | ask）。
pub async fn set_write_policy(
    pool: &SqlitePool,
    session_id: &str,
    policy: &str,
) -> Result<String, AppError> {
    let policy = validate_policy(policy.trim())?;
    let updated_at = now_iso();
    sqlx::query(
        "INSERT INTO session_write_policies (session_id, policy, updated_at) VALUES (?, ?, ?) \
         ON CONFLICT(session_id) DO UPDATE SET policy = excluded.policy, updated_at = excluded.updated_at",
    )
    .bind(session_id)
    .bind(policy)
    .bind(&updated_at)
    .execute(pool)
    .await?;
    Ok(policy.to_string())
}

/// 读取会话级命令执行审批策略；未配置时返回默认 `auto`（存储于 `sessions.exec_policy`）。
pub async fn get_exec_policy(pool: &SqlitePool, session_id: &str) -> Result<String, AppError> {
    let row: Option<(String,)> = sqlx::query_as("SELECT exec_policy FROM sessions WHERE id = ?")
        .bind(session_id)
        .fetch_optional(pool)
        .await?;
    Ok(row
        .map(|(p,)| p)
        .unwrap_or_else(|| DEFAULT_EXEC_POLICY.to_string()))
}

/// 更新会话级命令执行审批策略（auto | ask）。
pub async fn set_exec_policy(
    pool: &SqlitePool,
    session_id: &str,
    policy: &str,
) -> Result<String, AppError> {
    let policy = validate_policy(policy.trim())?;
    let updated_at = now_iso();
    let updated = sqlx::query("UPDATE sessions SET exec_policy = ?, updated_at = ? WHERE id = ?")
        .bind(policy)
        .bind(&updated_at)
        .bind(session_id)
        .execute(pool)
        .await?;
    if updated.rows_affected() == 0 {
        return Err(AppError::NotFound(format!(
            "session {session_id} not found"
        )));
    }
    Ok(policy.to_string())
}

/// 落库一条写文件审批记录（通常为 pending 状态）。
pub async fn insert_write_approval(
    pool: &SqlitePool,
    approval: &WriteApproval,
) -> Result<(), AppError> {
    sqlx::query(
        "INSERT INTO write_approvals (id, session_id, message_id, tool_id, tool_name, agent_id, path, change_type, old_content, new_content, diff, status, reason, requested_at, decided_at, decided_by) \
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(&approval.id)
    .bind(&approval.session_id)
    .bind(&approval.message_id)
    .bind(&approval.tool_id)
    .bind(&approval.tool_name)
    .bind(&approval.agent_id)
    .bind(&approval.path)
    .bind(&approval.change_type)
    .bind(&approval.old_content)
    .bind(&approval.new_content)
    .bind(&approval.diff)
    .bind(&approval.status)
    .bind(&approval.reason)
    .bind(&approval.requested_at)
    .bind(&approval.decided_at)
    .bind(&approval.decided_by)
    .execute(pool)
    .await?;
    Ok(())
}

/// 按 id 读取审批记录。
pub async fn get_write_approval(pool: &SqlitePool, id: &str) -> Result<WriteApproval, AppError> {
    sqlx::query_as::<_, WriteApproval>(
        "SELECT id, session_id, message_id, tool_id, tool_name, agent_id, path, change_type, old_content, new_content, diff, status, reason, requested_at, decided_at, decided_by \
         FROM write_approvals WHERE id = ?",
    )
    .bind(id)
    .fetch_optional(pool)
    .await?
    .ok_or_else(|| AppError::NotFound(format!("approval {id} not found")))
}

/// 列出会话的审批记录（最新在前）；`status` 可选过滤（pending / approved / ...）。
pub async fn list_write_approvals(
    pool: &SqlitePool,
    session_id: &str,
    status: Option<&str>,
) -> Result<Vec<WriteApproval>, AppError> {
    let rows = match status.map(str::trim).filter(|s| !s.is_empty()) {
        Some(status) => {
            sqlx::query_as::<_, WriteApproval>(
                "SELECT id, session_id, message_id, tool_id, tool_name, agent_id, path, change_type, old_content, new_content, diff, status, reason, requested_at, decided_at, decided_by \
                 FROM write_approvals WHERE session_id = ? AND status = ? ORDER BY requested_at DESC, rowid DESC",
            )
            .bind(session_id)
            .bind(status)
            .fetch_all(pool)
            .await?
        }
        None => {
            sqlx::query_as::<_, WriteApproval>(
                "SELECT id, session_id, message_id, tool_id, tool_name, agent_id, path, change_type, old_content, new_content, diff, status, reason, requested_at, decided_at, decided_by \
                 FROM write_approvals WHERE session_id = ? ORDER BY requested_at DESC, rowid DESC",
            )
            .bind(session_id)
            .fetch_all(pool)
            .await?
        }
    };
    Ok(rows)
}

/// 跨会话列出审批记录（设置页审计面板用）；`status` 可选过滤，`limit` 限制条数（1..=200）。
pub async fn list_all_write_approvals(
    pool: &SqlitePool,
    status: Option<&str>,
    limit: i64,
) -> Result<Vec<WriteApproval>, AppError> {
    let limit = limit.clamp(1, 200);
    let rows = match status.map(str::trim).filter(|s| !s.is_empty()) {
        Some(status) => {
            sqlx::query_as::<_, WriteApproval>(
                "SELECT id, session_id, message_id, tool_id, tool_name, agent_id, path, change_type, old_content, new_content, diff, status, reason, requested_at, decided_at, decided_by \
                 FROM write_approvals WHERE status = ? ORDER BY requested_at DESC, rowid DESC LIMIT ?",
            )
            .bind(status)
            .bind(limit)
            .fetch_all(pool)
            .await?
        }
        None => {
            sqlx::query_as::<_, WriteApproval>(
                "SELECT id, session_id, message_id, tool_id, tool_name, agent_id, path, change_type, old_content, new_content, diff, status, reason, requested_at, decided_at, decided_by \
                 FROM write_approvals ORDER BY requested_at DESC, rowid DESC LIMIT ?",
            )
            .bind(limit)
            .fetch_all(pool)
            .await?
        }
    };
    Ok(rows)
}

/// 更新审批记录终态（仅当当前仍为 pending 时生效，避免覆盖已决记录）；返回是否更新成功。
pub async fn settle_write_approval(
    pool: &SqlitePool,
    id: &str,
    status: &str,
    reason: &str,
    decided_by: &str,
) -> Result<Option<WriteApproval>, AppError> {
    if !matches!(status, "approved" | "rejected" | "expired" | "cancelled") {
        return Err(AppError::BadRequest(format!(
            "invalid approval status {status}"
        )));
    }
    let decided_at = now_iso();
    let updated = sqlx::query(
        "UPDATE write_approvals SET status = ?, reason = ?, decided_by = ?, decided_at = ? \
         WHERE id = ? AND status = 'pending'",
    )
    .bind(status)
    .bind(reason)
    .bind(decided_by)
    .bind(&decided_at)
    .bind(id)
    .execute(pool)
    .await?;
    if updated.rows_affected() == 0 {
        return Ok(None);
    }
    Ok(Some(get_write_approval(pool, id).await?))
}

/// 恢复 / 中断时把所有等待中的审批收束为 cancelled，避免刷新后残留永久 pending。
pub async fn cancel_pending_approvals_for_session(
    pool: &SqlitePool,
    session_id: &str,
    reason: &str,
) -> Result<u64, AppError> {
    let decided_at = now_iso();
    let result = sqlx::query(
        "UPDATE write_approvals SET status = 'cancelled', reason = ?, decided_by = 'system', decided_at = ? \
         WHERE session_id = ? AND status = 'pending'",
    )
    .bind(reason)
    .bind(&decided_at)
    .bind(session_id)
    .execute(pool)
    .await?;
    Ok(result.rows_affected())
}
