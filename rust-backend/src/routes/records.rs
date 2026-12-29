use axum::Json;
use axum::extract::{Path, Query, State};
use serde::Deserialize;

use crate::error::AppError;
use crate::models::{
    CreateFile, CreateMessage, CreateTask, FileArtifact, FileVersion, FileVersionMeta, Message,
    ProcessStep, RenameFileRequest, RollbackFileRequest, RollbackFileResponse, SearchResponse,
    Task, UpdateFileRequest, UpdateFileResponse, UpdateMessage, UpdateTask,
};
use crate::repo;
use crate::state::AppState;

// ===================== Messages =====================

pub(super) async fn list_messages(
    State(st): State<AppState>,
    Path(id): Path<String>,
) -> Result<Json<Vec<Message>>, AppError> {
    let _ = repo::get_session(&st.pool, &id).await?;
    Ok(Json(repo::list_messages(&st.pool, &id).await?))
}

pub(super) async fn create_message(
    State(st): State<AppState>,
    Path(id): Path<String>,
    Json(body): Json<CreateMessage>,
) -> Result<(axum::http::StatusCode, Json<Message>), AppError> {
    let message = repo::create_message(&st.pool, &id, body).await?;
    Ok((axum::http::StatusCode::CREATED, Json(message)))
}

pub(super) async fn update_message(
    State(st): State<AppState>,
    Path(id): Path<String>,
    Json(body): Json<UpdateMessage>,
) -> Result<Json<Message>, AppError> {
    Ok(Json(repo::update_message(&st.pool, &id, body).await?))
}

pub(super) async fn delete_message(
    State(st): State<AppState>,
    Path(id): Path<String>,
) -> Result<axum::http::StatusCode, AppError> {
    repo::delete_message(&st.pool, &id).await?;
    Ok(axum::http::StatusCode::NO_CONTENT)
}

// ===================== Tasks =====================

pub(super) async fn list_tasks(
    State(st): State<AppState>,
    Path(id): Path<String>,
) -> Result<Json<Vec<Task>>, AppError> {
    let _ = repo::get_session(&st.pool, &id).await?;
    Ok(Json(repo::list_tasks(&st.pool, &id).await?))
}

pub(super) async fn create_task(
    State(st): State<AppState>,
    Path(id): Path<String>,
    Json(body): Json<CreateTask>,
) -> Result<(axum::http::StatusCode, Json<Task>), AppError> {
    let task = repo::create_task(&st.pool, &id, body).await?;
    Ok((axum::http::StatusCode::CREATED, Json(task)))
}

pub(super) async fn update_task(
    State(st): State<AppState>,
    Path(id): Path<String>,
    Json(body): Json<UpdateTask>,
) -> Result<Json<Task>, AppError> {
    Ok(Json(repo::update_task(&st.pool, &id, body).await?))
}

pub(super) async fn delete_task(
    State(st): State<AppState>,
    Path(id): Path<String>,
) -> Result<axum::http::StatusCode, AppError> {
    repo::delete_task(&st.pool, &id).await?;
    Ok(axum::http::StatusCode::NO_CONTENT)
}

// ===================== Files =====================

/// `GET /api/sessions/{id}/files` 查询参数：`meta=1` / `meta=true`（大小写不敏感）时启用
/// 元数据模式（`content` 返回空串，避免首屏拉取大正文）；其他值或缺失均按默认完整模式处理。
#[derive(Debug, Default, Deserialize)]
pub struct FileListQuery {
    #[serde(default)]
    meta: Option<String>,
}

impl FileListQuery {
    fn wants_meta(&self) -> bool {
        self.meta
            .as_deref()
            .is_some_and(|v| v.eq_ignore_ascii_case("1") || v.eq_ignore_ascii_case("true"))
    }
}

pub(super) async fn list_files(
    State(st): State<AppState>,
    Path(id): Path<String>,
    Query(q): Query<FileListQuery>,
) -> Result<Json<Vec<FileArtifact>>, AppError> {
    let _ = repo::get_session(&st.pool, &id).await?;
    let files = if q.wants_meta() {
        repo::list_files_meta(&st.pool, &id).await?
    } else {
        repo::list_files(&st.pool, &id).await?
    };
    Ok(Json(files))
}

pub(super) async fn create_file(
    State(st): State<AppState>,
    Path(id): Path<String>,
    Json(body): Json<CreateFile>,
) -> Result<(axum::http::StatusCode, Json<FileArtifact>), AppError> {
    let file = repo::create_file(&st.pool, &id, body).await?;
    Ok((axum::http::StatusCode::CREATED, Json(file)))
}

pub(super) async fn get_file(
    State(st): State<AppState>,
    Path(id): Path<String>,
) -> Result<Json<FileArtifact>, AppError> {
    Ok(Json(repo::get_file(&st.pool, &id).await?))
}

/// `PATCH /api/files/{id}`：代码面板手动编辑保存（替换正文并追加 `user` 版本快照）。
pub(super) async fn update_file(
    State(st): State<AppState>,
    Path(id): Path<String>,
    Json(body): Json<UpdateFileRequest>,
) -> Result<Json<UpdateFileResponse>, AppError> {
    let (file, version) =
        repo::update_file_content_by_user(&st.pool, &id, &body.content, body.summary.as_deref())
            .await?;
    Ok(Json(UpdateFileResponse { file, version }))
}

pub(super) async fn delete_file(
    State(st): State<AppState>,
    Path(id): Path<String>,
) -> Result<axum::http::StatusCode, AppError> {
    repo::delete_file(&st.pool, &id).await?;
    Ok(axum::http::StatusCode::NO_CONTENT)
}

/// `POST /api/files/{id}/rename`：重命名文件（仅更新 name / path / language，不改正文与版本）。
pub(super) async fn rename_file(
    State(st): State<AppState>,
    Path(id): Path<String>,
    Json(body): Json<RenameFileRequest>,
) -> Result<Json<FileArtifact>, AppError> {
    let file = repo::rename_file(&st.pool, &id, body.name.as_deref(), body.path.as_deref()).await?;
    Ok(Json(file))
}

/// `GET /api/files/{id}/versions`：文件版本列表（按版本号倒序，不含正文）。
pub(super) async fn list_file_versions(
    State(st): State<AppState>,
    Path(id): Path<String>,
) -> Result<Json<Vec<FileVersionMeta>>, AppError> {
    let _ = repo::get_file_any(&st.pool, &id).await?;
    Ok(Json(repo::list_file_versions(&st.pool, &id).await?))
}

/// `GET /api/files/{id}/versions/{version}`：读取指定版本的完整内容（用于 Diff / 预览）。
pub(super) async fn get_file_version(
    State(st): State<AppState>,
    Path((id, version)): Path<(String, i64)>,
) -> Result<Json<FileVersion>, AppError> {
    let _ = repo::get_file_any(&st.pool, &id).await?;
    if version <= 0 {
        return Err(AppError::BadRequest("version must be positive".into()));
    }
    Ok(Json(repo::get_file_version(&st.pool, &id, version).await?))
}

/// `POST /api/files/{id}/rollback`：回滚到指定版本（恢复正文并追加一条 rollback 版本）。
pub(super) async fn rollback_file(
    State(st): State<AppState>,
    Path(id): Path<String>,
    Json(body): Json<RollbackFileRequest>,
) -> Result<Json<RollbackFileResponse>, AppError> {
    let (file, version) = repo::rollback_file_version(&st.pool, &id, body.version).await?;
    Ok(Json(RollbackFileResponse { file, version }))
}

// ===================== Process steps =====================

pub(super) async fn list_steps(
    State(st): State<AppState>,
    Path(id): Path<String>,
) -> Result<Json<Vec<ProcessStep>>, AppError> {
    let _ = repo::get_session(&st.pool, &id).await?;
    Ok(Json(repo::list_steps(&st.pool, &id).await?))
}

pub(super) async fn delete_step(
    State(st): State<AppState>,
    Path(id): Path<String>,
) -> Result<axum::http::StatusCode, AppError> {
    repo::delete_step(&st.pool, &id).await?;
    Ok(axum::http::StatusCode::NO_CONTENT)
}

// ===================== 跨会话搜索 =====================

/// `GET /api/search?q=<keyword>&limit=<1..=50>` 查询参数。
#[derive(Debug, Deserialize)]
pub struct SearchQuery {
    #[serde(default)]
    q: Option<String>,
    /// 兼容数字或字符串形式的 limit；缺失 / 非数字按默认 10 处理。
    #[serde(default)]
    limit: Option<String>,
}

/// `GET /api/search`：跨会话搜索消息与工作区文件正文；`q` 去空白为空返回 400，
/// `limit` 默认 10 并 clamp 到 1..=50。受鉴权保护（不在公开白名单）。
pub(super) async fn search(
    State(st): State<AppState>,
    Query(query): Query<SearchQuery>,
) -> Result<Json<SearchResponse>, AppError> {
    let keyword = query.q.unwrap_or_default();
    let limit = query
        .limit
        .as_deref()
        .and_then(|raw| raw.trim().parse::<i64>().ok())
        .unwrap_or(10)
        .clamp(1, 50);
    Ok(Json(repo::search_all(&st.pool, &keyword, limit).await?))
}
