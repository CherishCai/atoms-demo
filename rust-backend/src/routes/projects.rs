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
    const MAX_ATTEMPTS: usize = 8;
    // 与 create_session 共享项目级操作锁，串行化「项目内新建会话」与「删除项目」，
    // 避免删除事务快照后仍插入孤儿会话；锁顺序固定为先项目锁、再会话操作锁。
    let _project_guard = orchestrator::acquire_session_op_lock(&format!("project:{id}")).await;
    let _ = repo::get_project(&st.pool, &id).await?;
    let mut attempt = 0;
    loop {
        attempt += 1;
        // 取会话快照并对每个会话持有操作锁：与运行启动登记互斥，取消后不会再有新运行插入。
        let sessions = repo::list_sessions(&st.pool, Some(&id)).await?;
        let mut ids: Vec<String> = sessions.iter().map(|session| session.id.clone()).collect();
        ids.sort();
        ids.dedup();
        let mut op_guards = Vec::with_capacity(ids.len());
        for session_id in &ids {
            // 按 id 排序获取，避免并发删除项目时交叉加锁产生死锁。
            op_guards.push(orchestrator::acquire_session_op_lock(session_id).await);
        }
        // 持锁后重查会话列表：若有并发新建的会话，释放锁并重试直到快照稳定。
        let sessions = repo::list_sessions(&st.pool, Some(&id)).await?;
        let mut recheck_ids: Vec<String> =
            sessions.iter().map(|session| session.id.clone()).collect();
        recheck_ids.sort();
        if recheck_ids != ids {
            drop(op_guards);
            if attempt >= MAX_ATTEMPTS {
                return Err(AppError::Conflict(
                    "项目内会话列表持续变化，请稍后重试".into(),
                ));
            }
            continue;
        }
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
        // 先完成全部沙箱锁校验再取消运行：锁冲突时直接返回 409，避免已取消前序会话的运行。
        let mut session_guards = Vec::with_capacity(sessions.len());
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
        for session in &sessions {
            if orchestrator::request_cancel(&session.id)
                && !orchestrator::wait_for_run_exit(&session.id, Duration::from_secs(5)).await
            {
                return Err(AppError::Conflict(
                    "项目内有协作运行正在停止，请稍后重试".into(),
                ));
            }
        }
        // 删除前最后确认一次会话列表稳定（覆盖取消 / 加锁期间并发新建的会话）。
        let latest = repo::list_sessions(&st.pool, Some(&id)).await?;
        let mut latest_ids: Vec<String> = latest.iter().map(|session| session.id.clone()).collect();
        latest_ids.sort();
        if latest_ids != ids {
            drop(session_guards);
            drop(op_guards);
            if attempt >= MAX_ATTEMPTS {
                return Err(AppError::Conflict(
                    "项目内会话列表持续变化，请稍后重试".into(),
                ));
            }
            continue;
        }
        let deleted_sessions = repo::delete_project_returning_sessions(&st.pool, &id).await?;
        let mut cleanup_ids = ids;
        for session_id in deleted_sessions {
            if !cleanup_ids.contains(&session_id) {
                cleanup_ids.push(session_id);
            }
        }
        for session_id in cleanup_ids {
            // 数据库已删除会话：清理内存重放索引，避免残留指向已删除会话的条目。
            orchestrator::forget_session_journal_state(&session_id);
            if let Err(err) = sandbox::remove_container(st.runtime, &session_id).await {
                tracing::warn!("删除项目 {id} 时清理会话 {session_id} 容器失败：{err}");
            }
            if let Err(err) = sandbox::remove_session_workdir_async(&st.config, &session_id).await {
                tracing::warn!("删除项目 {id} 时清理会话 {session_id} 工作目录失败：{err}");
            }
            st.previews
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .remove(&session_id);
        }
        return Ok(axum::http::StatusCode::NO_CONTENT);
    }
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
    // 先校验项目存在（不存在直接 404），再持项目级操作锁创建会话，与 delete_project 串行化。
    let _ = repo::get_project(&st.pool, &body.project_id).await?;
    let project_lock_key = format!("project:{}", body.project_id);
    let _project_guard = orchestrator::acquire_session_op_lock(&project_lock_key).await;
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
    let _ = repo::get_session(&st.pool, &id).await?;
    // 与运行启动登记共享会话操作锁：取消 / 等待 / 删除全过程持锁，确保取消后不会又有新运行插入。
    let _session_op_guard = orchestrator::acquire_session_op_lock(&id).await;
    // 持锁后复查会话仍存在（可能已被并发删除）。
    let _ = repo::get_session(&st.pool, &id).await?;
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
    orchestrator::forget_session_journal_state(&id);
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
