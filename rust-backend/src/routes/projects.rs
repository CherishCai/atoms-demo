use axum::Json;
use axum::extract::{Path, Query, State};
use serde::Deserialize;
use serde_json::{Value, json};
use std::time::Duration;

use crate::error::AppError;
use crate::models::{
    AgentRole, CreateProject, CreateSession, ForkSessionRequest, Project, Session, TitleRequest,
    UpdateProject, UpdateSession,
};
use crate::orchestrator;
use crate::repo;
use crate::sandbox;
use crate::state::AppState;

// ===================== Agents =====================

pub(super) async fn list_agents() -> Json<Vec<AgentRole>> {
    Json(crate::agents::agent_roles())
}

// ===================== Projects =====================

pub(super) async fn list_projects(
    State(st): State<AppState>,
) -> Result<Json<Vec<Project>>, AppError> {
    Ok(Json(repo::list_projects(&st.pool).await?))
}

pub(super) async fn create_project(
    State(st): State<AppState>,
    Json(body): Json<CreateProject>,
) -> Result<(axum::http::StatusCode, Json<Project>), AppError> {
    let project = repo::create_project(&st.pool, body).await?;
    Ok((axum::http::StatusCode::CREATED, Json(project)))
}

pub(super) async fn get_project(
    State(st): State<AppState>,
    Path(id): Path<String>,
) -> Result<Json<Project>, AppError> {
    Ok(Json(repo::get_project(&st.pool, &id).await?))
}

pub(super) async fn update_project(
    State(st): State<AppState>,
    Path(id): Path<String>,
    Json(body): Json<UpdateProject>,
) -> Result<Json<Project>, AppError> {
    Ok(Json(repo::update_project(&st.pool, &id, body).await?))
}

pub(super) async fn delete_project(
    State(st): State<AppState>,
    Path(id): Path<String>,
) -> Result<axum::http::StatusCode, AppError> {
    // 先取会话列表用于回收沙箱容器，再级联删除数据。
    let sessions = repo::list_sessions(&st.pool, Some(&id)).await?;
    let has_building = {
        let previews = st.previews.lock().unwrap_or_else(|e| e.into_inner());
        sessions.iter().any(|session| {
            previews
                .get(&session.id)
                .map(|p| p.status == "building")
                .unwrap_or(false)
        })
    };
    if has_building {
        return Err(AppError::Conflict(
            "项目内有会话正在构建预览，请稍后重试".into(),
        ));
    }
    for session in &sessions {
        if orchestrator::request_cancel(&session.id)
            && !orchestrator::wait_for_run_exit(&session.id, Duration::from_secs(5)).await
        {
            return Err(AppError::Conflict(
                "项目内有协作运行正在停止，请稍后重试".into(),
            ));
        }
    }
    let mut session_guards = Vec::new();
    for session in &sessions {
        let Some(guard) =
            sandbox::try_acquire_session_lock(&session.id, Duration::from_secs(2)).await
        else {
            return Err(AppError::Conflict(
                "项目内有会话正在执行命令或预览构建，请稍后重试".into(),
            ));
        };
        session_guards.push(guard);
    }
    repo::delete_project(&st.pool, &id).await?;
    for session in sessions {
        if let Err(err) = sandbox::remove_container(st.runtime, &session.id).await {
            tracing::warn!("删除项目 {id} 时清理会话 {} 容器失败：{err}", session.id);
        }
        if let Err(err) = sandbox::remove_session_workdir_async(&st.config, &session.id).await {
            tracing::warn!(
                "删除项目 {id} 时清理会话 {} 工作目录失败：{err}",
                session.id
            );
        }
        st.previews
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&session.id);
    }
    Ok(axum::http::StatusCode::NO_CONTENT)
}

pub(super) async fn list_project_sessions(
    State(st): State<AppState>,
    Path(id): Path<String>,
) -> Result<Json<Vec<Session>>, AppError> {
    let _ = repo::get_project(&st.pool, &id).await?;
    Ok(Json(repo::list_sessions(&st.pool, Some(&id)).await?))
}

// ===================== Sessions =====================

pub(super) async fn list_sessions(
    State(st): State<AppState>,
    Query(q): Query<SessionQuery>,
) -> Result<Json<Vec<Session>>, AppError> {
    Ok(Json(
        repo::list_sessions(&st.pool, q.project_id.as_deref()).await?,
    ))
}

#[derive(Debug, Deserialize)]
pub(super) struct SessionQuery {
    project_id: Option<String>,
}

pub(super) async fn create_session(
    State(st): State<AppState>,
    Json(body): Json<CreateSession>,
) -> Result<(axum::http::StatusCode, Json<Session>), AppError> {
    let session = repo::create_session(&st.pool, body).await?;
    Ok((axum::http::StatusCode::CREATED, Json(session)))
}

pub(super) async fn get_session(
    State(st): State<AppState>,
    Path(id): Path<String>,
) -> Result<Json<Session>, AppError> {
    Ok(Json(repo::get_session(&st.pool, &id).await?))
}

pub(super) async fn update_session(
    State(st): State<AppState>,
    Path(id): Path<String>,
    Json(body): Json<UpdateSession>,
) -> Result<Json<Session>, AppError> {
    Ok(Json(repo::update_session(&st.pool, &id, body).await?))
}

/// `POST /api/sessions/{id}/fork`：分叉会话（可选按消息截断 / 按快照文件恢复）→ 201 新 Session。
pub(super) async fn fork_session(
    State(st): State<AppState>,
    Path(id): Path<String>,
    payload: Option<Json<ForkSessionRequest>>,
) -> Result<(axum::http::StatusCode, Json<Session>), AppError> {
    let input = payload.map(|Json(body)| body).unwrap_or_default();
    let session = repo::fork_session(&st.pool, &id, input).await?;
    Ok((axum::http::StatusCode::CREATED, Json(session)))
}

pub(super) async fn delete_session(
    State(st): State<AppState>,
    Path(id): Path<String>,
) -> Result<axum::http::StatusCode, AppError> {
    let building = {
        let previews = st.previews.lock().unwrap_or_else(|e| e.into_inner());
        previews
            .get(&id)
            .map(|p| p.status == "building")
            .unwrap_or(false)
    };
    if building {
        return Err(AppError::Conflict("preview is still building".into()));
    }
    if orchestrator::request_cancel(&id)
        && !orchestrator::wait_for_run_exit(&id, Duration::from_secs(5)).await
    {
        return Err(AppError::Conflict(
            "会话仍在停止协作运行，请稍后重试".into(),
        ));
    }
    let Some(_session_guard) = sandbox::try_acquire_session_lock(&id, Duration::from_secs(2)).await
    else {
        return Err(AppError::Conflict(
            "会话正在执行命令或预览构建，请稍后重试".into(),
        ));
    };
    repo::delete_session(&st.pool, &id).await?;
    // run_records 随会话 ON DELETE CASCADE 清理，这里回收对应的会话容器、宿主机沙箱 / 预览目录与内存态。
    // 清理失败只记录告警，不改变已完成的数据库删除结果。
    if let Err(err) = sandbox::remove_container(st.runtime, &id).await {
        tracing::warn!("删除会话 {id} 后清理容器失败：{err}");
    }
    if let Err(err) = sandbox::remove_session_workdir_async(&st.config, &id).await {
        tracing::warn!("删除会话 {id} 后清理工作目录失败：{err}");
    }
    st.previews
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .remove(&id);
    Ok(axum::http::StatusCode::NO_CONTENT)
}

/// `POST /api/sessions/{id}/title`：按首条用户消息生成会话标题。
///
/// 请求体 `{"prompt": "..."}`（缺省时取会话的第一条用户消息）。
/// 响应 `{"session_id", "title", "source"}`，`source` 为 `message`（≤10 词直接取消息）/
/// `llm`（模型总结）/ `fallback`（本地规则回退）；标题同步持久化到会话记录。
pub(super) async fn generate_session_title(
    State(st): State<AppState>,
    Path(id): Path<String>,
    Json(body): Json<TitleRequest>,
) -> Result<Json<Value>, AppError> {
    let session = repo::get_session(&st.pool, &id).await?;
    let prompt = match body
        .prompt
        .as_deref()
        .map(str::trim)
        .filter(|p| !p.is_empty())
    {
        Some(prompt) => prompt.to_string(),
        None => repo::first_user_message_content(&st.pool, &id)
            .await?
            .unwrap_or_default(),
    };
    if prompt.is_empty() {
        return Err(AppError::BadRequest(
            "prompt is required (or add a user message first)".into(),
        ));
    }
    let result = crate::title::generate_title_with_usage(
        &prompt,
        st.llm.as_ref(),
        &st.config.llm_model,
        Some(crate::agents::UsageContext {
            pool: &st.pool,
            session_id: &session.id,
            role: "title",
        }),
    )
    .await;
    let updated = repo::set_session_title(&st.pool, &session.id, &result.title).await?;
    tracing::info!(
        "会话标题接口：session={} source={} title={}",
        updated.id,
        result.source,
        result.title
    );
    Ok(Json(json!({
        "session_id": updated.id,
        "title": updated.title,
        "source": result.source,
    })))
}
