use sqlx::SqlitePool;

use crate::error::AppError;
use crate::models::ProcessStep;

use super::now_iso;

// ===================== Process steps =====================

pub async fn list_steps(pool: &SqlitePool, session_id: &str) -> Result<Vec<ProcessStep>, AppError> {
    let rows = sqlx::query_as::<_, ProcessStep>(
        "SELECT id, session_id, seq, key, title, detail, agent_id, status, created_at, updated_at \
         FROM process_steps WHERE session_id = ? ORDER BY seq ASC",
    )
    .bind(session_id)
    .fetch_all(pool)
    .await?;
    Ok(rows)
}

pub async fn insert_step(pool: &SqlitePool, step: &ProcessStep) -> Result<(), AppError> {
    sqlx::query(
        "INSERT INTO process_steps (id, session_id, seq, key, title, detail, agent_id, status, created_at, updated_at) \
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(&step.id)
    .bind(&step.session_id)
    .bind(step.seq)
    .bind(&step.key)
    .bind(&step.title)
    .bind(&step.detail)
    .bind(&step.agent_id)
    .bind(&step.status)
    .bind(&step.created_at)
    .bind(&step.updated_at)
    .execute(pool)
    .await?;
    Ok(())
}

pub async fn update_step_status(
    pool: &SqlitePool,
    id: &str,
    status: &str,
) -> Result<ProcessStep, AppError> {
    let updated_at = now_iso();
    sqlx::query("UPDATE process_steps SET status = ?, updated_at = ? WHERE id = ?")
        .bind(status)
        .bind(&updated_at)
        .bind(id)
        .execute(pool)
        .await?;
    sqlx::query_as::<_, ProcessStep>(
        "SELECT id, session_id, seq, key, title, detail, agent_id, status, created_at, updated_at \
         FROM process_steps WHERE id = ?",
    )
    .bind(id)
    .fetch_one(pool)
    .await
    .map_err(AppError::from)
}

pub async fn delete_step(pool: &SqlitePool, id: &str) -> Result<(), AppError> {
    let result = sqlx::query("DELETE FROM process_steps WHERE id = ?")
        .bind(id)
        .execute(pool)
        .await?;
    if result.rows_affected() == 0 {
        return Err(AppError::NotFound(format!("step {id} not found")));
    }
    Ok(())
}
