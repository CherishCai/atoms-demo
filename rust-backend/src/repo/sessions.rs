use sqlx::SqlitePool;

use crate::error::AppError;
use crate::models::{CreateSession, Session, UpdateSession};

use super::projects::get_project;
use super::{new_id, now_iso, validate_custom_id};

// ===================== Sessions =====================

pub async fn list_sessions(
    pool: &SqlitePool,
    project_id: Option<&str>,
) -> Result<Vec<Session>, AppError> {
    let rows = match project_id {
        Some(pid) => {
            sqlx::query_as::<_, Session>(
                "SELECT id, project_id, title, status, created_at, updated_at FROM sessions WHERE project_id = ? ORDER BY updated_at DESC",
            )
            .bind(pid)
            .fetch_all(pool)
            .await?
        }
        None => {
            sqlx::query_as::<_, Session>(
                "SELECT id, project_id, title, status, created_at, updated_at FROM sessions ORDER BY updated_at DESC",
            )
            .fetch_all(pool)
            .await?
        }
    };
    Ok(rows)
}

pub async fn get_session(pool: &SqlitePool, id: &str) -> Result<Session, AppError> {
    sqlx::query_as::<_, Session>(
        "SELECT id, project_id, title, status, created_at, updated_at FROM sessions WHERE id = ?",
    )
    .bind(id)
    .fetch_optional(pool)
    .await?
    .ok_or_else(|| AppError::NotFound(format!("session {id} not found")))
}

pub async fn create_session(pool: &SqlitePool, input: CreateSession) -> Result<Session, AppError> {
    let _ = get_project(pool, &input.project_id).await?;
    let custom_id = input
        .id
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    if let Some(ref custom) = custom_id {
        validate_custom_id(custom, "session")?;
        if get_session(pool, custom).await.is_ok() {
            return Err(AppError::Conflict(format!(
                "session {custom} already exists"
            )));
        }
    }
    let now = now_iso();
    let session = Session {
        id: custom_id.unwrap_or_else(|| new_id("ses")),
        project_id: input.project_id,
        title: input
            .title
            .map(|t| t.trim().to_string())
            .filter(|t| !t.is_empty())
            .unwrap_or_else(|| "新的协作会话".to_string()),
        status: "idle".to_string(),
        created_at: now.clone(),
        updated_at: now,
    };
    sqlx::query(
        "INSERT INTO sessions (id, project_id, title, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
    )
    .bind(&session.id)
    .bind(&session.project_id)
    .bind(&session.title)
    .bind(&session.status)
    .bind(&session.created_at)
    .bind(&session.updated_at)
    .execute(pool)
    .await?;
    Ok(session)
}

pub async fn update_session(
    pool: &SqlitePool,
    id: &str,
    input: UpdateSession,
) -> Result<Session, AppError> {
    let current = get_session(pool, id).await?;
    let title = input
        .title
        .map(|t| t.trim().to_string())
        .filter(|t| !t.is_empty())
        .unwrap_or(current.title);
    let status = input.status.unwrap_or(current.status);
    if !matches!(status.as_str(), "idle" | "running" | "done") {
        return Err(AppError::BadRequest(
            "status must be idle | running | done".into(),
        ));
    }
    let updated_at = now_iso();
    sqlx::query("UPDATE sessions SET title = ?, status = ?, updated_at = ? WHERE id = ?")
        .bind(&title)
        .bind(&status)
        .bind(&updated_at)
        .bind(id)
        .execute(pool)
        .await?;
    Ok(Session {
        title,
        status,
        updated_at,
        ..current
    })
}

/// 删除会话关联的数据行（附件、文件、步骤、任务、消息）；供删除会话与删除项目复用。
/// 调用方负责外层事务与会话行本身的删除（其余表通过外键级联清理）。
pub(super) async fn delete_session_rows(
    conn: &mut sqlx::SqliteConnection,
    session_id: &str,
) -> Result<(), AppError> {
    for table in [
        "attachments",
        "file_artifacts",
        "process_steps",
        "tasks",
        "messages",
    ] {
        sqlx::query(sqlx::AssertSqlSafe(format!(
            "DELETE FROM {table} WHERE session_id = ?"
        )))
        .bind(session_id)
        .execute(&mut *conn)
        .await?;
    }
    Ok(())
}

pub async fn delete_session(pool: &SqlitePool, id: &str) -> Result<(), AppError> {
    let _ = get_session(pool, id).await?;
    let mut tx = pool.begin().await?;
    delete_session_rows(&mut tx, id).await?;
    sqlx::query("DELETE FROM sessions WHERE id = ?")
        .bind(id)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    Ok(())
}

/// 更新会话状态并刷新 updated_at。
pub async fn set_session_status(
    pool: &SqlitePool,
    session_id: &str,
    status: &str,
) -> Result<Session, AppError> {
    update_session(
        pool,
        session_id,
        UpdateSession {
            title: None,
            status: Some(status.to_string()),
        },
    )
    .await
}

/// 更新会话标题并刷新 updated_at（保留当前状态）。
pub async fn set_session_title(
    pool: &SqlitePool,
    session_id: &str,
    title: &str,
) -> Result<Session, AppError> {
    update_session(
        pool,
        session_id,
        UpdateSession {
            title: Some(title.to_string()),
            status: None,
        },
    )
    .await
}
