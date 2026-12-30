use sqlx::SqlitePool;

use crate::error::AppError;
use crate::models::{CreateProject, Project, UpdateProject};

use super::sessions::delete_session_rows;
use super::{new_id, now_iso, validate_custom_id};

// ===================== Projects =====================

/// 项目规范最大字符数（按 Unicode 字符计）。
pub const MAX_PROJECT_INSTRUCTIONS_CHARS: usize = 8000;

/// 规范化并校验项目规范：trim 后检查最大长度。
pub fn normalize_project_instructions(raw: &str) -> Result<String, AppError> {
    let trimmed = raw.trim();
    if trimmed.chars().count() > MAX_PROJECT_INSTRUCTIONS_CHARS {
        return Err(AppError::BadRequest(format!(
            "项目规范内容过长（最多 {MAX_PROJECT_INSTRUCTIONS_CHARS} 字符）"
        )));
    }
    Ok(trimmed.to_string())
}

pub async fn list_projects(pool: &SqlitePool) -> Result<Vec<Project>, AppError> {
    let rows = sqlx::query_as::<_, Project>(
        "SELECT id, name, description, instructions, created_at, updated_at FROM projects ORDER BY updated_at DESC",
    )
    .fetch_all(pool)
    .await?;
    Ok(rows)
}

pub async fn get_project(pool: &SqlitePool, id: &str) -> Result<Project, AppError> {
    sqlx::query_as::<_, Project>(
        "SELECT id, name, description, instructions, created_at, updated_at FROM projects WHERE id = ?",
    )
    .bind(id)
    .fetch_optional(pool)
    .await?
    .ok_or_else(|| AppError::NotFound(format!("project {id} not found")))
}

/// 按会话 id 读取所属项目的规范文本（会话或项目不存在时返回空串）。
pub async fn get_project_instructions(
    pool: &SqlitePool,
    session_id: &str,
) -> Result<String, AppError> {
    let row: Option<(String,)> = sqlx::query_as(
        "SELECT p.instructions FROM projects p JOIN sessions s ON s.project_id = p.id WHERE s.id = ?",
    )
    .bind(session_id)
    .fetch_optional(pool)
    .await?;
    Ok(row.map(|(instructions,)| instructions).unwrap_or_default())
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
    let instructions = match input.instructions {
        Some(raw) => normalize_project_instructions(&raw)?,
        None => String::new(),
    };
    let now = now_iso();
    let project = Project {
        id: custom_id.unwrap_or_else(|| new_id("prj")),
        name: name.to_string(),
        description: input.description.trim().to_string(),
        instructions,
        created_at: now.clone(),
        updated_at: now,
    };
    sqlx::query(
        "INSERT INTO projects (id, name, description, instructions, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
    )
    .bind(&project.id)
    .bind(&project.name)
    .bind(&project.description)
    .bind(&project.instructions)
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
    let instructions = match input.instructions {
        Some(raw) => normalize_project_instructions(&raw)?,
        None => current.instructions,
    };
    let updated_at = now_iso();
    sqlx::query(
        "UPDATE projects SET name = ?, description = ?, instructions = ?, updated_at = ? WHERE id = ?",
    )
    .bind(&name)
    .bind(&description)
    .bind(&instructions)
    .bind(&updated_at)
    .bind(id)
    .execute(pool)
    .await?;
    Ok(Project {
        name,
        description,
        instructions,
        updated_at,
        ..current
    })
}

/// 删除项目，并级联删除其会话、消息、任务、文件与步骤。
pub async fn delete_project(pool: &SqlitePool, id: &str) -> Result<(), AppError> {
    let _ = delete_project_returning_sessions(pool, id).await?;
    Ok(())
}

/// 删除项目并返回事务内实际级联删除的全部会话 id，供调用方回收容器 / 工作目录 / 内存态；
/// 在写事务内重查会话列表，避免调用方快照后新建的会话漏清理。
pub async fn delete_project_returning_sessions(
    pool: &SqlitePool,
    id: &str,
) -> Result<Vec<String>, AppError> {
    let _ = get_project(pool, id).await?;
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    let session_ids: Vec<(String,)> =
        sqlx::query_as("SELECT id FROM sessions WHERE project_id = ?")
            .bind(id)
            .fetch_all(&mut *tx)
            .await?;
    for (sid,) in &session_ids {
        delete_session_rows(&mut tx, sid).await?;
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
    Ok(session_ids.into_iter().map(|(sid,)| sid).collect())
}
