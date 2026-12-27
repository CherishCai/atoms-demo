use sqlx::SqlitePool;

use crate::error::AppError;
use crate::models::{CreateTask, Task, UpdateTask};

use super::sessions::get_session;
use super::{new_id, now_iso};

// ===================== Tasks =====================

pub async fn list_tasks(pool: &SqlitePool, session_id: &str) -> Result<Vec<Task>, AppError> {
    let rows = sqlx::query_as::<_, Task>(
        "SELECT id, session_id, seq, title, description, assignee_agent_id, status, result, created_at, updated_at \
         FROM tasks WHERE session_id = ? ORDER BY seq ASC",
    )
    .bind(session_id)
    .fetch_all(pool)
    .await?;
    Ok(rows)
}

pub async fn get_task(pool: &SqlitePool, id: &str) -> Result<Task, AppError> {
    sqlx::query_as::<_, Task>(
        "SELECT id, session_id, seq, title, description, assignee_agent_id, status, result, created_at, updated_at \
         FROM tasks WHERE id = ?",
    )
    .bind(id)
    .fetch_optional(pool)
    .await?
    .ok_or_else(|| AppError::NotFound(format!("task {id} not found")))
}

pub async fn next_task_seq(pool: &SqlitePool, session_id: &str) -> Result<i64, AppError> {
    let (max,): (Option<i64>,) = sqlx::query_as("SELECT MAX(seq) FROM tasks WHERE session_id = ?")
        .bind(session_id)
        .fetch_one(pool)
        .await?;
    Ok(max.unwrap_or(0) + 1)
}

pub async fn insert_task(pool: &SqlitePool, task: &Task) -> Result<(), AppError> {
    sqlx::query(
        "INSERT INTO tasks (id, session_id, seq, title, description, assignee_agent_id, status, result, created_at, updated_at) \
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(&task.id)
    .bind(&task.session_id)
    .bind(task.seq)
    .bind(&task.title)
    .bind(&task.description)
    .bind(&task.assignee_agent_id)
    .bind(&task.status)
    .bind(&task.result)
    .bind(&task.created_at)
    .bind(&task.updated_at)
    .execute(pool)
    .await?;
    Ok(())
}

pub async fn create_task(
    pool: &SqlitePool,
    session_id: &str,
    input: CreateTask,
) -> Result<Task, AppError> {
    let _ = get_session(pool, session_id).await?;
    let now = now_iso();
    let seq = match input.seq {
        Some(v) => v,
        None => next_task_seq(pool, session_id).await?,
    };
    let task = Task {
        id: new_id("tsk"),
        session_id: session_id.to_string(),
        seq,
        title: input.title,
        description: input.description,
        assignee_agent_id: input.assignee_agent_id,
        status: "pending".to_string(),
        result: None,
        created_at: now.clone(),
        updated_at: now,
    };
    insert_task(pool, &task).await?;
    Ok(task)
}

pub async fn update_task(pool: &SqlitePool, id: &str, input: UpdateTask) -> Result<Task, AppError> {
    let current = get_task(pool, id).await?;
    let status = input.status.unwrap_or(current.status.clone());
    if !matches!(status.as_str(), "pending" | "in_progress" | "done") {
        return Err(AppError::BadRequest(
            "status must be pending | in_progress | done".into(),
        ));
    }
    let task = Task {
        title: input.title.unwrap_or(current.title),
        description: input.description.unwrap_or(current.description),
        assignee_agent_id: input.assignee_agent_id.unwrap_or(current.assignee_agent_id),
        status,
        result: input.result.or(current.result),
        updated_at: now_iso(),
        ..current
    };
    sqlx::query(
        "UPDATE tasks SET title = ?, description = ?, assignee_agent_id = ?, status = ?, result = ?, updated_at = ? WHERE id = ?",
    )
    .bind(&task.title)
    .bind(&task.description)
    .bind(&task.assignee_agent_id)
    .bind(&task.status)
    .bind(&task.result)
    .bind(&task.updated_at)
    .bind(id)
    .execute(pool)
    .await?;
    Ok(task)
}

pub async fn delete_task(pool: &SqlitePool, id: &str) -> Result<(), AppError> {
    let _ = get_task(pool, id).await?;
    sqlx::query("DELETE FROM tasks WHERE id = ?")
        .bind(id)
        .execute(pool)
        .await?;
    Ok(())
}
