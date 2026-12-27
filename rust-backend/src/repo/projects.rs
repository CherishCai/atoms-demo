use sqlx::SqlitePool;

use crate::error::AppError;
use crate::models::{CreateProject, Project, UpdateProject};

use super::{new_id, now_iso, validate_custom_id};

// ===================== Projects =====================

pub async fn list_projects(pool: &SqlitePool) -> Result<Vec<Project>, AppError> {
    let rows = sqlx::query_as::<_, Project>(
        "SELECT id, name, description, created_at, updated_at FROM projects ORDER BY updated_at DESC",
    )
    .fetch_all(pool)
    .await?;
    Ok(rows)
}

pub async fn get_project(pool: &SqlitePool, id: &str) -> Result<Project, AppError> {
    sqlx::query_as::<_, Project>(
        "SELECT id, name, description, created_at, updated_at FROM projects WHERE id = ?",
    )
    .bind(id)
    .fetch_optional(pool)
    .await?
    .ok_or_else(|| AppError::NotFound(format!("project {id} not found")))
}

pub async fn create_project(pool: &SqlitePool, input: CreateProject) -> Result<Project, AppError> {
    let name = input.name.trim();
    if name.is_empty() {
        return Err(AppError::BadRequest("project name is required".into()));
    }
    let custom_id = input
        .id
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    if let Some(ref custom) = custom_id {
        validate_custom_id(custom, "project")?;
        if get_project(pool, custom).await.is_ok() {
            return Err(AppError::Conflict(format!(
                "project {custom} already exists"
            )));
        }
    }
    let now = now_iso();
    let project = Project {
        id: custom_id.unwrap_or_else(|| new_id("prj")),
        name: name.to_string(),
        description: input.description.trim().to_string(),
        created_at: now.clone(),
        updated_at: now,
    };
    sqlx::query(
        "INSERT INTO projects (id, name, description, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
    )
    .bind(&project.id)
    .bind(&project.name)
    .bind(&project.description)
    .bind(&project.created_at)
    .bind(&project.updated_at)
    .execute(pool)
    .await?;
    Ok(project)
}

pub async fn update_project(
    pool: &SqlitePool,
    id: &str,
    input: UpdateProject,
) -> Result<Project, AppError> {
    let current = get_project(pool, id).await?;
    let name = input
        .name
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
        .unwrap_or(current.name);
    let description = input.description.unwrap_or(current.description);
    let updated_at = now_iso();
    sqlx::query("UPDATE projects SET name = ?, description = ?, updated_at = ? WHERE id = ?")
        .bind(&name)
        .bind(&description)
        .bind(&updated_at)
        .bind(id)
        .execute(pool)
        .await?;
    Ok(Project {
        name,
        description,
        updated_at,
        ..current
    })
}

/// 删除项目，并级联删除其会话、消息、任务、文件与步骤。
pub async fn delete_project(pool: &SqlitePool, id: &str) -> Result<(), AppError> {
    let _ = get_project(pool, id).await?;
    let mut tx = pool.begin().await?;
    let session_ids: Vec<(String,)> =
        sqlx::query_as("SELECT id FROM sessions WHERE project_id = ?")
            .bind(id)
            .fetch_all(&mut *tx)
            .await?;
    for (sid,) in &session_ids {
        sqlx::query("DELETE FROM file_artifacts WHERE session_id = ?")
            .bind(sid)
            .execute(&mut *tx)
            .await?;
        sqlx::query("DELETE FROM process_steps WHERE session_id = ?")
            .bind(sid)
            .execute(&mut *tx)
            .await?;
        sqlx::query("DELETE FROM tasks WHERE session_id = ?")
            .bind(sid)
            .execute(&mut *tx)
            .await?;
        sqlx::query("DELETE FROM messages WHERE session_id = ?")
            .bind(sid)
            .execute(&mut *tx)
            .await?;
    }
    sqlx::query("DELETE FROM sessions WHERE project_id = ?")
        .bind(id)
        .execute(&mut *tx)
        .await?;
    sqlx::query("DELETE FROM projects WHERE id = ?")
        .bind(id)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    Ok(())
}
