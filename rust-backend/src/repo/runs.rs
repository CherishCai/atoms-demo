use sqlx::SqlitePool;

use crate::error::AppError;
use crate::models::RunRecord;

// ===================== Run records =====================

pub async fn list_runs(pool: &SqlitePool, session_id: &str) -> Result<Vec<RunRecord>, AppError> {
    let rows = sqlx::query_as::<_, RunRecord>(
        "SELECT id, session_id, file_id, command, status, output, exit_code, container_id, runtime, created_at, finished_at \
         FROM run_records WHERE session_id = ? ORDER BY created_at ASC",
    )
    .bind(session_id)
    .fetch_all(pool)
    .await?;
    Ok(rows)
}

pub async fn insert_run(pool: &SqlitePool, run: &RunRecord) -> Result<(), AppError> {
    sqlx::query(
        "INSERT INTO run_records (id, session_id, file_id, command, status, output, exit_code, container_id, runtime, created_at, finished_at) \
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(&run.id)
    .bind(&run.session_id)
    .bind(&run.file_id)
    .bind(&run.command)
    .bind(&run.status)
    .bind(&run.output)
    .bind(run.exit_code)
    .bind(&run.container_id)
    .bind(&run.runtime)
    .bind(&run.created_at)
    .bind(&run.finished_at)
    .execute(pool)
    .await?;
    Ok(())
}

pub async fn update_run(
    pool: &SqlitePool,
    id: &str,
    status: &str,
    output: &str,
    exit_code: Option<i64>,
    container_id: Option<&str>,
    finished_at: Option<&str>,
) -> Result<(), AppError> {
    sqlx::query(
        "UPDATE run_records SET status = ?, output = ?, exit_code = ?, container_id = COALESCE(?, container_id), finished_at = ? WHERE id = ?",
    )
    .bind(status)
    .bind(output)
    .bind(exit_code)
    .bind(container_id)
    .bind(finished_at)
    .bind(id)
    .execute(pool)
    .await?;
    Ok(())
}
