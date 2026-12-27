use axum::extract::{Path, Query, State};
use axum::response::sse::{KeepAlive, Sse};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, patch, post};
use axum::{Json, Router};
use serde::Deserialize;
use serde_json::{Value, json};
use std::convert::Infallible;
use std::time::Duration;

use ag_ui::axum::{AgUiInput, SseResponse};

use crate::agui;
use crate::error::AppError;
use crate::models::{
    AgentRole, CreateFile, CreateMessage, CreateProject, CreateSession, CreateTask, FileArtifact,
    FileVersion, FileVersionMeta, Message, ProcessStep, Project, RollbackFileRequest,
    RollbackFileResponse, RunCommandRequest, RunRecord, RunSessionRequest, Session, Task,
    TerminalRequest, TitleRequest, UpdateMessage, UpdateProject, UpdateSession, UpdateTask,
};
use crate::orchestrator;
use crate::preview::{self, PreviewStatus};
use crate::questions::{self, Answer, AnswerKind};
use crate::repo;
use crate::sandbox;
use crate::state::AppState;

/// `/api` 下的全部路由。
pub fn api_router() -> Router<AppState> {
    Router::new()
        .route("/health", get(health))
        .route("/agents", get(list_agents))
        // 运行时配置：前端启动时读取（AGUI_ENDPOINT 留空表示使用本地 mock 数据源）
        .route("/config", get(runtime_config))
        // Projects
        .route("/projects", get(list_projects).post(create_project))
        .route(
            "/projects/{id}",
            get(get_project)
                .patch(update_project)
                .delete(delete_project),
        )
        .route("/projects/{id}/sessions", get(list_project_sessions))
        // Sessions
        .route("/sessions", get(list_sessions).post(create_session))
        .route(
            "/sessions/{id}",
            get(get_session)
                .patch(update_session)
                .delete(delete_session),
        )
        // 会话标题生成（首条用户消息：≤10 词直接取消息，>10 词调用模型总结，失败回退本地规则）
        .route("/sessions/{id}/title", post(generate_session_title))
        // 中断正在进行的运行并立即回收会话状态（允许随后立即发送新消息）
        .route("/sessions/{id}/interrupt", post(interrupt_session))
        // Streaming run (SSE): POST with JSON body, or GET with ?prompt=
        .route(
            "/sessions/{id}/stream",
            post(stream_session).get(stream_session_get),
        )
        // AG-UI 协议端点（SSE）：POST 发起一轮协作；GET 重连到进行中的运行并重放 / 续听事件流
        .route(
            "/ag-ui/sessions/{id}/stream",
            post(agui_stream_session).get(agui_attach_session),
        )
        // Messages
        .route(
            "/sessions/{id}/messages",
            get(list_messages).post(create_message),
        )
        .route(
            "/messages/{id}",
            patch(update_message).delete(delete_message),
        )
        // 回答提问卡片（等待中的 kind=question 消息）
        .route("/messages/{id}/answer", post(answer_question))
        // Tasks
        .route("/sessions/{id}/tasks", get(list_tasks).post(create_task))
        .route("/tasks/{id}", patch(update_task).delete(delete_task))
        // Files
        .route("/sessions/{id}/files", get(list_files).post(create_file))
        .route("/files/{id}", get(get_file).delete(delete_file))
        // 文件版本历史：列表 / 指定版本正文 / 回滚（回滚会追加新版本，非破坏性）
        .route("/files/{id}/versions", get(list_file_versions))
        .route("/files/{id}/versions/{version}", get(get_file_version))
        .route("/files/{id}/rollback", post(rollback_file))
        // Process steps
        .route("/sessions/{id}/steps", get(list_steps))
        .route("/steps/{id}", axum::routing::delete(delete_step))
        // Sandbox runs (SSE streaming) + run history
        .route("/sessions/{id}/runs", get(list_runs))
        .route("/sessions/{id}/run", post(run_session_artifact))
        // Interactive terminal (SSE streaming; POST a command and read output frames)
        .route("/sessions/{id}/terminal", post(terminal_command))
        // Static preview (route A): build / status / cleanup + same-origin static hosting
        .route(
            "/sessions/{id}/preview",
            get(get_preview).post(start_preview).delete(delete_preview),
        )
        .route("/sessions/{id}/preview/", get(preview_index))
        .route("/sessions/{id}/preview/{*path}", get(preview_file))
}

// ===================== SSE 流式协作 =====================

async fn sse_response(
    st: &AppState,
    session_id: String,
    prompt: String,
) -> Result<Response, AppError> {
    let stream = orchestrator::run_session_stream(
        st.pool.clone(),
        session_id,
        prompt,
        st.config.demo_delay_ms,
        st.llm.clone(),
        st.config.llm_model.clone(),
        st.config.as_ref().clone(),
        st.runtime,
    )
    .await
    .map_err(|_| AppError::Conflict("session is already running".into()))?;
    Ok(Sse::new(stream)
        .keep_alive(
            KeepAlive::new()
                .interval(Duration::from_secs(15))
                .text("keep-alive"),
        )
        .into_response())
}

/// `POST /api/sessions/{id}/stream`，请求体 `{"prompt": "..."}`，响应 `text/event-stream`。
async fn stream_session(
    State(st): State<AppState>,
    Path(id): Path<String>,
    Json(body): Json<RunSessionRequest>,
) -> Result<Response, AppError> {
    let session = repo::get_session(&st.pool, &id).await?;
    let prompt = body.prompt.trim().to_string();
    if prompt.is_empty() {
        return Err(AppError::BadRequest("prompt is required".into()));
    }
    if session.status == "running" {
        return Err(AppError::Conflict("session is already running".into()));
    }
    sse_response(&st, id, prompt).await
}

#[derive(Debug, Deserialize)]
struct StreamQuery {
    prompt: String,
}

/// `GET /api/sessions/{id}/stream?prompt=...`，便于 `EventSource` 或 curl 直接订阅。
async fn stream_session_get(
    State(st): State<AppState>,
    Path(id): Path<String>,
    Query(q): Query<StreamQuery>,
) -> Result<Response, AppError> {
    let session = repo::get_session(&st.pool, &id).await?;
    let prompt = q.prompt.trim().to_string();
    if prompt.is_empty() {
        return Err(AppError::BadRequest("prompt is required".into()));
    }
    if session.status == "running" {
        return Err(AppError::Conflict("session is already running".into()));
    }
    sse_response(&st, id, prompt).await
}

/// `POST /api/ag-ui/sessions/{id}/stream`：AG-UI 协议端点。
///
/// 请求体为标准 `RunAgentInput`（`threadId` / `runId` / `messages` / …），
/// 提示词取自最后一条 `user` 消息（或 `forwardedProps.prompt`）。
/// 响应为 `text/event-stream`，逐帧输出 AG-UI 1.0 事件，由 `ag-ui` crate 的 `SseResponse` 编码。
async fn agui_stream_session(
    State(st): State<AppState>,
    Path(id): Path<String>,
    headers: axum::http::HeaderMap,
    AgUiInput(input): AgUiInput,
) -> Result<Response, AppError> {
    let session = repo::get_session(&st.pool, &id).await?;
    let prompt = input
        .messages
        .iter()
        .rev()
        .find_map(|m| match m {
            ag_ui::Message::User(user) => Some(user.content.to_text()),
            _ => None,
        })
        .filter(|text| !text.trim().is_empty())
        .or_else(|| {
            input
                .forwarded_props
                .get("prompt")
                .and_then(Value::as_str)
                .map(str::to_string)
        })
        .unwrap_or_default();
    let prompt = prompt.trim().to_string();
    if prompt.is_empty() {
        return Err(AppError::BadRequest("prompt is required".into()));
    }
    if session.status == "running" {
        return Err(AppError::Conflict("session is already running".into()));
    }

    let accept = headers
        .get(axum::http::header::ACCEPT)
        .map(|v| String::from_utf8_lossy(v.as_bytes()).to_string());
    let response = SseResponse::negotiate(accept.as_deref())
        .map_err(|err| AppError::BadRequest(err.to_string()))?;

    let thread_id = if input.thread_id.as_str().is_empty() {
        id.clone()
    } else {
        input.thread_id.as_str().to_string()
    };
    let run_id = if input.run_id.as_str().is_empty() {
        crate::repo::new_id("run")
    } else {
        input.run_id.as_str().to_string()
    };

    let events = orchestrator::run_session_events(
        st.pool.clone(),
        id,
        prompt,
        st.config.demo_delay_ms,
        st.llm.clone(),
        st.config.llm_model.clone(),
        st.config.as_ref().clone(),
        st.runtime,
    )
    .await
    .map_err(|_| AppError::Conflict("session is already running".into()))?;
    let agui_stream = agui::map_stream(events, thread_id, run_id);
    Ok(response
        .keep_alive(Duration::from_secs(15))
        .stream(agui_stream))
}

/// `GET /api/ag-ui/sessions/{id}/stream`：重连到进行中的运行。
///
/// 响应先重放当前运行已产生的全部事件，再持续推送后续事件，直到运行结束；连接断开不会取消后台运行。
/// 没有活动运行时返回 204，前端据此回退到快照状态。
#[derive(serde::Deserialize)]
struct AttachQuery {
    /// 上次已收到的绝对事件游标（下一条期望序号）；缺省从重放窗口起点开始。
    after: Option<u64>,
    /// 游标所属的运行 id；与当前活动运行不一致时忽略 after，从头重放。
    run: Option<String>,
}

async fn agui_attach_session(
    State(st): State<AppState>,
    Path(id): Path<String>,
    Query(q): Query<AttachQuery>,
    headers: axum::http::HeaderMap,
) -> Result<Response, AppError> {
    let _ = repo::get_session(&st.pool, &id).await?;
    let Some((events, run_id)) =
        orchestrator::attach_session_events(&id, q.after, q.run.as_deref())
    else {
        return Ok(axum::http::StatusCode::NO_CONTENT.into_response());
    };
    let accept = headers
        .get(axum::http::header::ACCEPT)
        .map(|v| String::from_utf8_lossy(v.as_bytes()).to_string());
    let response = SseResponse::negotiate(accept.as_deref())
        .map_err(|err| AppError::BadRequest(err.to_string()))?;
    let agui_stream = agui::map_stream(events, id, run_id);
    Ok(response
        .keep_alive(Duration::from_secs(15))
        .stream(agui_stream))
}

/// `POST /api/sessions/{id}/interrupt`：取消正在运行的协作，等待 worker 退出并回收会话状态（idle / 清理流式中间态）。
async fn interrupt_session(
    State(st): State<AppState>,
    Path(id): Path<String>,
) -> Result<axum::http::StatusCode, AppError> {
    let _ = repo::get_session(&st.pool, &id).await?;
    let signalled = orchestrator::request_cancel(&id);
    if signalled {
        // 等待旧 worker 响应取消并退出（最多 5 秒）；worker 取消分支会自行回收状态，路由不再重复回收以免误伤新运行。
        if !orchestrator::wait_for_run_exit(&id, Duration::from_secs(5)).await {
            tracing::warn!("会话 {id} 的运行尚未在 5 秒内退出，等待其自行收尾");
        }
    } else if !orchestrator::has_active_run(&id) {
        // 没有活动运行但会话可能残留在 running（例如上次异常退出）：仅在没有新运行并发注册时兜底回收。
        orchestrator::recover_after_failure(&st.pool, &id).await;
    }
    tracing::info!("会话 {id} 已请求中断（active_run={signalled}）");
    Ok(axum::http::StatusCode::NO_CONTENT)
}

// ===================== 提问卡片应答 =====================

#[derive(Debug, Deserialize)]
struct AnswerQuestionRequest {
    #[serde(default, alias = "optionId")]
    option_id: Option<String>,
    #[serde(default, alias = "customText")]
    custom_text: Option<String>,
    #[serde(default)]
    skip: Option<bool>,
    #[serde(default)]
    expired: Option<bool>,
    #[serde(default)]
    answers: Option<Vec<crate::ask_user::AnswerItem>>,
}

/// `POST /api/messages/{id}/answer`：回答等待中的提问卡片，唤醒对应的流式协作请求。
///
/// 优先级：`expired > skip > answers > custom_text > option_id`。
/// `answers` 分支先按消息已落库的 `question` 载荷校验，不合法返回 400 且不唤醒等待方。
async fn answer_question(
    State(st): State<AppState>,
    Path(id): Path<String>,
    Json(body): Json<AnswerQuestionRequest>,
) -> Result<Json<Value>, AppError> {
    let kind = if body.expired == Some(true) {
        AnswerKind::Expired
    } else if body.skip == Some(true) {
        AnswerKind::Skip
    } else if let Some(answers) = body.answers {
        // 非等待中的提问沿用旧行为直接返回 404（不校验载荷）。
        if !questions::is_waiting(&id) {
            return Err(AppError::NotFound(format!(
                "question {id} is not waiting for an answer"
            )));
        }
        let message = repo::get_message(&st.pool, &id).await?;
        let question = message
            .question
            .as_ref()
            .ok_or_else(|| AppError::BadRequest(format!("message {id} has no question payload")))?;
        crate::ask_user::validate_answers(question, &answers).map_err(AppError::BadRequest)?;
        AnswerKind::Answers(answers)
    } else if let Some(text) = body
        .custom_text
        .as_deref()
        .map(str::trim)
        .filter(|t| !t.is_empty())
    {
        AnswerKind::Custom(text.to_string())
    } else if let Some(option_id) = body
        .option_id
        .as_deref()
        .map(str::trim)
        .filter(|t| !t.is_empty())
    {
        AnswerKind::Option(option_id.to_string())
    } else {
        return Err(AppError::BadRequest(
            "answer must include answers, option_id, custom_text, skip or expired".into(),
        ));
    };
    if questions::answer(&id, Answer { kind }) {
        Ok(Json(json!({ "ok": true })))
    } else {
        Err(AppError::NotFound(format!(
            "question {id} is not waiting for an answer"
        )))
    }
}

// ===================== Agents =====================

async fn list_agents() -> Json<Vec<AgentRole>> {
    Json(crate::agents::agent_roles())
}

// ===================== Projects =====================

async fn list_projects(State(st): State<AppState>) -> Result<Json<Vec<Project>>, AppError> {
    Ok(Json(repo::list_projects(&st.pool).await?))
}

async fn create_project(
    State(st): State<AppState>,
    Json(body): Json<CreateProject>,
) -> Result<(axum::http::StatusCode, Json<Project>), AppError> {
    let project = repo::create_project(&st.pool, body).await?;
    Ok((axum::http::StatusCode::CREATED, Json(project)))
}

async fn get_project(
    State(st): State<AppState>,
    Path(id): Path<String>,
) -> Result<Json<Project>, AppError> {
    Ok(Json(repo::get_project(&st.pool, &id).await?))
}

async fn update_project(
    State(st): State<AppState>,
    Path(id): Path<String>,
    Json(body): Json<UpdateProject>,
) -> Result<Json<Project>, AppError> {
    Ok(Json(repo::update_project(&st.pool, &id, body).await?))
}

async fn delete_project(
    State(st): State<AppState>,
    Path(id): Path<String>,
) -> Result<axum::http::StatusCode, AppError> {
    // 先取会话列表用于回收沙箱容器，再级联删除数据。
    let sessions = repo::list_sessions(&st.pool, Some(&id))
        .await
        .unwrap_or_default();
    if let Ok(map) = st.previews.lock()
        && sessions.iter().any(|session| {
            map.get(&session.id)
                .map(|p| p.status == "building")
                .unwrap_or(false)
        })
    {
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
        sandbox::remove_container(st.runtime, &session.id).await;
        sandbox::remove_session_workdir(&st.config, &session.id);
        if let Ok(mut previews) = st.previews.lock() {
            previews.remove(&session.id);
        }
    }
    Ok(axum::http::StatusCode::NO_CONTENT)
}

async fn list_project_sessions(
    State(st): State<AppState>,
    Path(id): Path<String>,
) -> Result<Json<Vec<Session>>, AppError> {
    let _ = repo::get_project(&st.pool, &id).await?;
    Ok(Json(repo::list_sessions(&st.pool, Some(&id)).await?))
}

// ===================== Sessions =====================

async fn list_sessions(
    State(st): State<AppState>,
    Query(q): Query<SessionQuery>,
) -> Result<Json<Vec<Session>>, AppError> {
    Ok(Json(
        repo::list_sessions(&st.pool, q.project_id.as_deref()).await?,
    ))
}

#[derive(Debug, Deserialize)]
struct SessionQuery {
    project_id: Option<String>,
}

async fn create_session(
    State(st): State<AppState>,
    Json(body): Json<CreateSession>,
) -> Result<(axum::http::StatusCode, Json<Session>), AppError> {
    let session = repo::create_session(&st.pool, body).await?;
    Ok((axum::http::StatusCode::CREATED, Json(session)))
}

async fn get_session(
    State(st): State<AppState>,
    Path(id): Path<String>,
) -> Result<Json<Session>, AppError> {
    Ok(Json(repo::get_session(&st.pool, &id).await?))
}

async fn update_session(
    State(st): State<AppState>,
    Path(id): Path<String>,
    Json(body): Json<UpdateSession>,
) -> Result<Json<Session>, AppError> {
    Ok(Json(repo::update_session(&st.pool, &id, body).await?))
}

async fn delete_session(
    State(st): State<AppState>,
    Path(id): Path<String>,
) -> Result<axum::http::StatusCode, AppError> {
    if let Ok(map) = st.previews.lock()
        && map
            .get(&id)
            .map(|p| p.status == "building")
            .unwrap_or(false)
    {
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
    sandbox::remove_container(st.runtime, &id).await;
    sandbox::remove_session_workdir(&st.config, &id);
    if let Ok(mut previews) = st.previews.lock() {
        previews.remove(&id);
    }
    Ok(axum::http::StatusCode::NO_CONTENT)
}

/// `POST /api/sessions/{id}/title`：按首条用户消息生成会话标题。
///
/// 请求体 `{"prompt": "..."}`（缺省时取会话的第一条用户消息）。
/// 响应 `{"session_id", "title", "source"}`，`source` 为 `message`（≤10 词直接取消息）/
/// `llm`（模型总结）/ `fallback`（本地规则回退）；标题同步持久化到会话记录。
async fn generate_session_title(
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
        None => repo::list_messages(&st.pool, &id)
            .await?
            .into_iter()
            .find(|m| m.role == "user")
            .map(|m| m.content)
            .unwrap_or_default(),
    };
    if prompt.is_empty() {
        return Err(AppError::BadRequest(
            "prompt is required (or add a user message first)".into(),
        ));
    }
    let result = crate::title::generate_title(&prompt, st.llm.as_ref(), &st.config.llm_model).await;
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

// ===================== Messages =====================

async fn list_messages(
    State(st): State<AppState>,
    Path(id): Path<String>,
) -> Result<Json<Vec<Message>>, AppError> {
    let _ = repo::get_session(&st.pool, &id).await?;
    Ok(Json(repo::list_messages(&st.pool, &id).await?))
}

async fn create_message(
    State(st): State<AppState>,
    Path(id): Path<String>,
    Json(body): Json<CreateMessage>,
) -> Result<(axum::http::StatusCode, Json<Message>), AppError> {
    let message = repo::create_message(&st.pool, &id, body).await?;
    Ok((axum::http::StatusCode::CREATED, Json(message)))
}

async fn update_message(
    State(st): State<AppState>,
    Path(id): Path<String>,
    Json(body): Json<UpdateMessage>,
) -> Result<Json<Message>, AppError> {
    Ok(Json(repo::update_message(&st.pool, &id, body).await?))
}

async fn delete_message(
    State(st): State<AppState>,
    Path(id): Path<String>,
) -> Result<axum::http::StatusCode, AppError> {
    repo::delete_message(&st.pool, &id).await?;
    Ok(axum::http::StatusCode::NO_CONTENT)
}

// ===================== Tasks =====================

async fn list_tasks(
    State(st): State<AppState>,
    Path(id): Path<String>,
) -> Result<Json<Vec<Task>>, AppError> {
    let _ = repo::get_session(&st.pool, &id).await?;
    Ok(Json(repo::list_tasks(&st.pool, &id).await?))
}

async fn create_task(
    State(st): State<AppState>,
    Path(id): Path<String>,
    Json(body): Json<CreateTask>,
) -> Result<(axum::http::StatusCode, Json<Task>), AppError> {
    let task = repo::create_task(&st.pool, &id, body).await?;
    Ok((axum::http::StatusCode::CREATED, Json(task)))
}

async fn update_task(
    State(st): State<AppState>,
    Path(id): Path<String>,
    Json(body): Json<UpdateTask>,
) -> Result<Json<Task>, AppError> {
    Ok(Json(repo::update_task(&st.pool, &id, body).await?))
}

async fn delete_task(
    State(st): State<AppState>,
    Path(id): Path<String>,
) -> Result<axum::http::StatusCode, AppError> {
    repo::delete_task(&st.pool, &id).await?;
    Ok(axum::http::StatusCode::NO_CONTENT)
}

// ===================== Files =====================

async fn list_files(
    State(st): State<AppState>,
    Path(id): Path<String>,
) -> Result<Json<Vec<FileArtifact>>, AppError> {
    let _ = repo::get_session(&st.pool, &id).await?;
    Ok(Json(repo::list_files(&st.pool, &id).await?))
}

async fn create_file(
    State(st): State<AppState>,
    Path(id): Path<String>,
    Json(body): Json<CreateFile>,
) -> Result<(axum::http::StatusCode, Json<FileArtifact>), AppError> {
    let file = repo::create_file(&st.pool, &id, body).await?;
    Ok((axum::http::StatusCode::CREATED, Json(file)))
}

async fn get_file(
    State(st): State<AppState>,
    Path(id): Path<String>,
) -> Result<Json<FileArtifact>, AppError> {
    Ok(Json(repo::get_file(&st.pool, &id).await?))
}

async fn delete_file(
    State(st): State<AppState>,
    Path(id): Path<String>,
) -> Result<axum::http::StatusCode, AppError> {
    repo::delete_file(&st.pool, &id).await?;
    Ok(axum::http::StatusCode::NO_CONTENT)
}

/// `GET /api/files/{id}/versions`：文件版本列表（按版本号倒序，不含正文）。
async fn list_file_versions(
    State(st): State<AppState>,
    Path(id): Path<String>,
) -> Result<Json<Vec<FileVersionMeta>>, AppError> {
    let _ = repo::get_file(&st.pool, &id).await?;
    Ok(Json(repo::list_file_versions(&st.pool, &id).await?))
}

/// `GET /api/files/{id}/versions/{version}`：读取指定版本的完整内容（用于 Diff / 预览）。
async fn get_file_version(
    State(st): State<AppState>,
    Path((id, version)): Path<(String, i64)>,
) -> Result<Json<FileVersion>, AppError> {
    let _ = repo::get_file(&st.pool, &id).await?;
    if version <= 0 {
        return Err(AppError::BadRequest("version must be positive".into()));
    }
    Ok(Json(repo::get_file_version(&st.pool, &id, version).await?))
}

/// `POST /api/files/{id}/rollback`：回滚到指定版本（恢复正文并追加一条 rollback 版本）。
async fn rollback_file(
    State(st): State<AppState>,
    Path(id): Path<String>,
    Json(body): Json<RollbackFileRequest>,
) -> Result<Json<RollbackFileResponse>, AppError> {
    let (file, version) = repo::rollback_file_version(&st.pool, &id, body.version).await?;
    Ok(Json(RollbackFileResponse { file, version }))
}

// ===================== Process steps =====================

async fn list_steps(
    State(st): State<AppState>,
    Path(id): Path<String>,
) -> Result<Json<Vec<ProcessStep>>, AppError> {
    let _ = repo::get_session(&st.pool, &id).await?;
    Ok(Json(repo::list_steps(&st.pool, &id).await?))
}

async fn delete_step(
    State(st): State<AppState>,
    Path(id): Path<String>,
) -> Result<axum::http::StatusCode, AppError> {
    repo::delete_step(&st.pool, &id).await?;
    Ok(axum::http::StatusCode::NO_CONTENT)
}

/// 从请求头推导浏览器访问来源（`scheme://host`），供后端托管前端时生成同源端点。
fn request_origin(headers: &axum::http::HeaderMap) -> Option<String> {
    let host = headers
        .get("x-forwarded-host")
        .or_else(|| headers.get(axum::http::header::HOST))
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.split(',').next())
        .map(str::trim)
        .filter(|value| !value.is_empty())?;
    let proto = headers
        .get("x-forwarded-proto")
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.split(',').next())
        .map(str::trim)
        .filter(|value| matches!(*value, "http" | "https"))
        .unwrap_or("http");
    Some(format!("{proto}://{host}"))
}

/// `GET /api/config`：前端运行时配置（与 `app/frontend/src/lib/config.ts` 对齐）。
///
/// `AGUI_ENDPOINT` 优先级：
/// 1. 环境变量 `AGUI_ENDPOINT` 显式配置（如 `http://127.0.0.1:8080/api/ag-ui`）；
/// 2. 后端托管前端产物且未显式配置时，按请求 Host / X-Forwarded-Proto 自动推导同源端点
///    （`<origin>/api/ag-ui`，公网反代场景可直接使用）；
/// 3. 否则留空，前端继续使用「本地 mock AG-UI 事件流」。
async fn runtime_config(State(st): State<AppState>, headers: axum::http::HeaderMap) -> Json<Value> {
    let host = if st.config.host.trim().is_empty() || st.config.host == "0.0.0.0" {
        "127.0.0.1"
    } else {
        st.config.host.as_str()
    };
    let api_base = format!("http://{}:{}", host, st.config.port);
    let explicit = st.config.agui_endpoint.trim().trim_end_matches('/');
    let agui_endpoint = if !explicit.is_empty() {
        explicit.to_string()
    } else if st.config.frontend_dist_dir().is_some() {
        request_origin(&headers)
            .map(|origin| format!("{origin}/api/ag-ui"))
            .unwrap_or_default()
    } else {
        String::new()
    };
    Json(json!({
        "API_BASE_URL": api_base,
        "AGUI_ENDPOINT": agui_endpoint,
    }))
}

async fn health(State(st): State<AppState>) -> (axum::http::StatusCode, Json<Value>) {
    // 深健康检查：带超时执行 SQLite 文件完整性快速检查（PRAGMA quick_check），避免仅验证连接可用。
    let db_ok = matches!(
        tokio::time::timeout(
            std::time::Duration::from_secs(2),
            sqlx::query_scalar::<_, String>("PRAGMA quick_check").fetch_one(&st.pool),
        )
        .await,
        Ok(Ok(check)) if check == "ok"
    );
    let status = if db_ok { "ok" } else { "degraded" };
    let code = if db_ok {
        axum::http::StatusCode::OK
    } else {
        axum::http::StatusCode::SERVICE_UNAVAILABLE
    };
    (
        code,
        Json(json!({
            "status": status,
            "db_ok": db_ok,
            "service": "multiagent-backend",
            "llm_enabled": st.config.llm_enabled,
            "llm_mode": if st.llm.is_some() { "llm" } else { "mock" },
            "llm_model": if st.llm.is_some() { Some(st.config.llm_model.clone()) } else { None },
            "sandbox_runtime": st.runtime.as_str(),
            "sandbox_image": st.config.sandbox_image,
            "sandbox_enabled": st.config.sandbox_enabled,
            "sandbox_network_enabled": st.config.sandbox_network_enabled,
        })),
    )
}

// ===================== Sandbox runs / terminal =====================

/// 运行 / 终端接口同样使用 AG-UI 的 `CUSTOM` 帧（`data:` 单行 JSON），前端复用同一个 `AgUiDecoder`。
fn agui_custom(name: &str, value: Value) -> axum::response::sse::Event {
    let payload = json!({ "type": "CUSTOM", "name": name, "value": value });
    axum::response::sse::Event::default().data(payload.to_string())
}

async fn list_runs(
    State(st): State<AppState>,
    Path(id): Path<String>,
) -> Result<Json<Vec<RunRecord>>, AppError> {
    let _ = repo::get_session(&st.pool, &id).await?;
    Ok(Json(repo::list_runs(&st.pool, &id).await?))
}

/// `POST /api/sessions/{id}/run`：对会话产物在容器沙箱内执行构建 / 运行命令。
///
/// 请求体 `{file_id?, command?}`；命令与终端接口共用同一套白名单与黑名单校验。
/// 响应为 SSE：`run_started` → `run_output` × N → `run_finished`。
async fn run_session_artifact(
    State(st): State<AppState>,
    Path(id): Path<String>,
    Json(body): Json<RunCommandRequest>,
) -> Result<Response, AppError> {
    let _ = repo::get_session(&st.pool, &id).await?;
    let files = repo::list_files(&st.pool, &id).await?;
    let target = match body.file_id.as_deref() {
        Some(fid) => files
            .iter()
            .find(|f| f.id == fid)
            .cloned()
            .ok_or_else(|| AppError::NotFound(format!("file {fid} not found")))?,
        None => files
            .iter()
            .find(|f| f.language == "rust")
            .or_else(|| files.last())
            .cloned()
            .ok_or_else(|| AppError::BadRequest("session has no deliverable file to run".into()))?,
    };
    let raw_command = body
        .command
        .map(|c| c.trim().to_string())
        .filter(|c| !c.is_empty())
        .unwrap_or_else(|| sandbox::default_command_for(&target.path));
    let command = sandbox::validate_terminal_command(&raw_command).map_err(AppError::BadRequest)?;

    // 挂载该会话的全部文本产物（代码面板中的文件），让容器 /workspace 可见。
    let mounted: Vec<(String, String)> = files
        .iter()
        .map(|f| (f.path.clone(), f.content.clone()))
        .collect();
    let image = sandbox::resolve_session_image(&st.pool, &st.config, &id).await;
    let session_guard = if st.runtime == sandbox::Runtime::Simulated {
        None
    } else {
        Some(sandbox::acquire_session_lock(&id).await)
    };
    let container =
        match sandbox::ensure_container(&st.config, st.runtime, &id, &mounted, &image).await {
            Ok(c) => c,
            Err(msg) => {
                tracing::warn!("沙箱容器不可用，回退模拟运行：{msg}");
                None
            }
        };
    let runtime_used = if container.is_some() {
        st.runtime
    } else {
        sandbox::Runtime::Simulated
    };
    let now = repo::now_iso();
    let run = RunRecord {
        id: repo::new_id("run"),
        session_id: id.clone(),
        file_id: Some(target.id.clone()),
        command: command.clone(),
        status: "running".to_string(),
        output: String::new(),
        exit_code: None,
        container_id: container.clone(),
        runtime: runtime_used.as_str().to_string(),
        created_at: now.clone(),
        finished_at: None,
    };
    repo::insert_run(&st.pool, &run).await?;

    let pool = st.pool.clone();
    let config = st.config.clone();
    let session_id = id.clone();
    let run_id = run.id.clone();
    // 执行与落库放到独立后台任务中：SSE 客户端断开只丢弃输出订阅，`run_records` 仍会正常收尾。
    let (sse_tx, mut sse_rx) = tokio::sync::mpsc::channel::<axum::response::sse::Event>(128);
    tokio::spawn(async move {
        let _session_guard = session_guard;
        let _ = sse_tx
            .send(agui_custom("run_started", json!({ "run": run.clone() })))
            .await;
        let (tx, mut rx) = tokio::sync::mpsc::channel::<crate::models::EngineEvent>(64);
        let cfg = config.clone();
        let rt = runtime_used;
        let cont = container.clone();
        let sid = session_id.clone();
        let rid = run_id.clone();
        let cmd = command.clone();
        let exec_task = tokio::spawn(async move {
            sandbox::exec_stream(&cfg, rt, cont.as_deref(), &sid, &rid, &cmd, "run", tx).await
        });
        while let Some(ev) = rx.recv().await {
            if let crate::models::EngineEvent::RunOutput {
                run_id: rid,
                stream,
                delta,
            } = ev
            {
                let _ = sse_tx
                    .send(agui_custom(
                        "run_output",
                        json!({ "runId": rid, "stream": stream, "delta": delta }),
                    ))
                    .await;
            }
        }
        let (output, exit_code) = exec_task.await.unwrap_or((String::new(), 1));
        let status = if exit_code == 0 { "success" } else { "failed" };
        let finished_at = repo::now_iso();
        let _ = repo::update_run(
            &pool,
            &run_id,
            status,
            &output,
            Some(exit_code),
            container.as_deref(),
            Some(&finished_at),
        )
        .await;
        let done = RunRecord {
            status: status.to_string(),
            output,
            exit_code: Some(exit_code),
            finished_at: Some(finished_at),
            ..run
        };
        let _ = sse_tx
            .send(agui_custom("run_finished", json!({ "run": done })))
            .await;
    });
    let events = async_stream::stream! {
        while let Some(ev) = sse_rx.recv().await {
            yield Ok::<axum::response::sse::Event, Infallible>(ev);
        }
    };
    Ok(Sse::new(events)
        .keep_alive(
            KeepAlive::new()
                .interval(Duration::from_secs(15))
                .text("keep-alive"),
        )
        .into_response())
}

/// `POST /api/sessions/{id}/terminal`：在会话容器内执行一条命令（白名单校验、超时、会话隔离）。
///
/// 响应为 SSE：`terminal_output` × N → `terminal_done`。容器不存在时自动创建。
async fn terminal_command(
    State(st): State<AppState>,
    Path(id): Path<String>,
    Json(body): Json<TerminalRequest>,
) -> Result<Response, AppError> {
    let _ = repo::get_session(&st.pool, &id).await?;
    let command =
        sandbox::validate_terminal_command(&body.command).map_err(AppError::BadRequest)?;
    let files = repo::list_files(&st.pool, &id).await?;
    let mounted: Vec<(String, String)> = files
        .iter()
        .map(|f| (f.path.clone(), f.content.clone()))
        .collect();
    let image = sandbox::resolve_session_image(&st.pool, &st.config, &id).await;
    let session_guard = if st.runtime == sandbox::Runtime::Simulated {
        None
    } else {
        Some(sandbox::acquire_session_lock(&id).await)
    };
    let container =
        match sandbox::ensure_container(&st.config, st.runtime, &id, &mounted, &image).await {
            Ok(c) => c,
            Err(msg) => {
                tracing::warn!("终端容器不可用，回退模拟模式：{msg}");
                None
            }
        };
    let runtime_used = if container.is_some() {
        st.runtime
    } else {
        sandbox::Runtime::Simulated
    };
    let config = st.config.clone();
    let session_id = id.clone();
    let cmd = command.clone();
    let events = async_stream::stream! {
        let (tx, mut rx) = tokio::sync::mpsc::channel::<crate::models::EngineEvent>(64);
        let cfg = config.clone();
        let rt = runtime_used;
        let cont = container.clone();
        let sid = session_id.clone();
        let command2 = cmd.clone();
        let exec_task = tokio::spawn(async move {
            // 锁跟随实际执行任务：即使 SSE 客户端断开也保持到命令结束，避免并发重建容器。
            let _session_guard = session_guard;
            sandbox::exec_stream(&cfg, rt, cont.as_deref(), &sid, "terminal", &command2, "terminal", tx).await
        });
        while let Some(ev) = rx.recv().await {
            if let crate::models::EngineEvent::TerminalOutput { session_id: sid, stream, delta } = ev {
                yield Ok::<axum::response::sse::Event, Infallible>(agui_custom(
                    "terminal_output",
                    json!({ "sessionId": sid, "stream": stream, "delta": delta }),
                ));
            }
        }
        let (_output, exit_code) = exec_task.await.unwrap_or((String::new(), 1));
        yield Ok(agui_custom(
            "terminal_done",
            json!({ "sessionId": session_id, "command": cmd, "exitCode": exit_code, "runtime": runtime_used.as_str() }),
        ));
    };
    Ok(Sse::new(events)
        .keep_alive(
            KeepAlive::new()
                .interval(Duration::from_secs(15))
                .text("keep-alive"),
        )
        .into_response())
}

// ===================== 静态预览（路线 A） =====================

/// `GET /api/sessions/{id}/preview`：读取预览状态（内存态优先，重启后回退磁盘元数据）。
async fn get_preview(
    State(st): State<AppState>,
    Path(id): Path<String>,
) -> Result<Json<PreviewStatus>, AppError> {
    let _ = repo::get_session(&st.pool, &id).await?;
    let cached = st
        .previews
        .lock()
        .ok()
        .and_then(|map| map.get(&id).cloned());
    Ok(Json(match cached {
        Some(status) => status,
        None => preview::status_from_disk(&st.config, &id),
    }))
}

/// 构建期间若请求被取消 / 提前返回，自动清理 `building` 状态，避免会话永久返回 409。
struct PreviewBuildGuard {
    previews: std::sync::Arc<std::sync::Mutex<std::collections::HashMap<String, PreviewStatus>>>,
    session_id: String,
    armed: bool,
}

impl Drop for PreviewBuildGuard {
    fn drop(&mut self) {
        if !self.armed {
            return;
        }
        if let Ok(mut map) = self.previews.lock()
            && map
                .get(&self.session_id)
                .map(|status| status.status == "building")
                .unwrap_or(false)
        {
            map.remove(&self.session_id);
        }
    }
}

/// `POST /api/sessions/{id}/preview`：原子占位 `building` 并启动后台构建任务，立即返回 building 状态；
/// 前端通过 `GET /api/sessions/{id}/preview` 轮询直至 `ready` / `failed`。
///
/// React 场景会以启用默认网络的容器执行 `npm install && npm run build`；
/// 静态 HTML 场景直接复制文件到宿主机预览目录，不依赖容器。
async fn start_preview(
    State(st): State<AppState>,
    Path(id): Path<String>,
) -> Result<Json<PreviewStatus>, AppError> {
    let _ = repo::get_session(&st.pool, &id).await?;
    // 原子检查并占位 building：并发预览请求立即得到 409，不会阻塞等待锁或重复构建。
    {
        let mut map = st
            .previews
            .lock()
            .map_err(|_| AppError::internal("preview state poisoned"))?;
        if map
            .get(&id)
            .map(|p| p.status == "building")
            .unwrap_or(false)
        {
            return Err(AppError::Conflict("preview is already building".into()));
        }
        map.insert(id.clone(), PreviewStatus::building(&id, st.runtime));
    }
    let guard = PreviewBuildGuard {
        previews: st.previews.clone(),
        session_id: id.clone(),
        armed: true,
    };
    let pool = st.pool.clone();
    let config = st.config.clone();
    let runtime = st.runtime;
    let previews = st.previews.clone();
    let session_id = id.clone();
    tokio::spawn(async move {
        // 整体移入 guard，保证任务结束（含 panic）时才由 Drop 回收 building 占位。
        let mut guard = guard;
        // 与同会话运行 / 终端互斥，避免彼此重建容器（模拟运行时无容器，无需等待）。
        let _session_guard = if runtime == sandbox::Runtime::Simulated {
            None
        } else {
            Some(sandbox::acquire_session_lock(&session_id).await)
        };
        // 任务真正开始前复核会话仍存在，避免删除会话与排队构建竞态时重建孤儿目录。
        if repo::get_session(&pool, &session_id).await.is_err() {
            if let Ok(mut map) = previews.lock() {
                map.remove(&session_id);
            }
            guard.armed = false;
            return;
        }
        let files = match repo::list_files(&pool, &session_id).await {
            Ok(files) => files,
            Err(err) => {
                let status = preview::failed_status(
                    &session_id,
                    runtime,
                    format!("读取会话文件失败：{err}"),
                    String::new(),
                );
                preview::persist_status(&config, &session_id, &status);
                if let Ok(mut map) = previews.lock() {
                    map.insert(session_id.clone(), status);
                    guard.armed = false;
                }
                return;
            }
        };
        let mounted: Vec<(String, String)> = files
            .iter()
            .map(|f| (f.path.clone(), f.content.clone()))
            .collect();
        let image = sandbox::resolve_session_image(&pool, &config, &session_id).await;
        let status = preview::build_preview(&config, runtime, &session_id, &mounted, &image).await;
        // 构建期间会话被删除时清理产物并丢弃结果，不再写入已删会话的预览状态。
        if repo::get_session(&pool, &session_id).await.is_err() {
            sandbox::remove_session_workdir(&config, &session_id);
            if let Ok(mut map) = previews.lock() {
                map.remove(&session_id);
            }
            guard.armed = false;
            return;
        }
        if status.status == "failed" {
            let error = status.error.as_deref().unwrap_or("未知错误");
            let summary: String = error.chars().take(500).collect();
            tracing::warn!("会话 {session_id} 预览构建失败：{summary}");
        } else {
            tracing::info!(
                "会话 {session_id} 预览构建完成：kind={} entry={}",
                status.kind,
                status.entry.as_deref().unwrap_or("")
            );
        }
        if let Ok(mut map) = previews.lock() {
            map.insert(session_id.clone(), status);
            guard.armed = false;
        }
    });
    Ok(Json(PreviewStatus::building(&id, st.runtime)))
}

/// `DELETE /api/sessions/{id}/preview`：清理预览产物与状态（不删除会话文件与容器）。
async fn delete_preview(
    State(st): State<AppState>,
    Path(id): Path<String>,
) -> Result<axum::http::StatusCode, AppError> {
    let _ = repo::get_session(&st.pool, &id).await?;
    {
        let map = st
            .previews
            .lock()
            .map_err(|_| AppError::internal("preview state poisoned"))?;
        if map
            .get(&id)
            .map(|p| p.status == "building")
            .unwrap_or(false)
        {
            return Err(AppError::Conflict("preview is still building".into()));
        }
    }
    let Some(_session_guard) = sandbox::try_acquire_session_lock(&id, Duration::from_secs(2)).await
    else {
        return Err(AppError::Conflict(
            "会话正在执行命令或预览构建，请稍后重试".into(),
        ));
    };
    {
        let map = st
            .previews
            .lock()
            .map_err(|_| AppError::internal("preview state poisoned"))?;
        if map
            .get(&id)
            .map(|p| p.status == "building")
            .unwrap_or(false)
        {
            return Err(AppError::Conflict("preview is still building".into()));
        }
    }
    let root = preview::preview_root(&st.config, &id);
    let _ = crate::safe_fs::remove_entry_no_follow(&root);
    if let Ok(mut map) = st.previews.lock() {
        map.remove(&id);
    }
    Ok(axum::http::StatusCode::NO_CONTENT)
}

/// `GET /api/sessions/{id}/preview/`：iframe 入口（等价于请求空路径）。
async fn preview_index(State(st): State<AppState>, Path(id): Path<String>) -> Response {
    preview_response(&st, &id, "").await
}

/// `GET /api/sessions/{id}/preview/{*path}`：托管构建后的静态资源（SPA 回退、路径穿越防护）。
async fn preview_file(
    State(st): State<AppState>,
    Path((id, path)): Path<(String, String)>,
) -> Response {
    preview_response(&st, &id, &path).await
}

async fn preview_response(st: &AppState, id: &str, requested: &str) -> Response {
    if repo::get_session(&st.pool, id).await.is_err() {
        return plain_text(axum::http::StatusCode::NOT_FOUND, "session not found");
    }
    let Some(asset) = preview::asset_for(&st.config, id) else {
        return plain_text(axum::http::StatusCode::NOT_FOUND, "preview not built");
    };
    let csp = preview::preview_csp(&st.config.cors_origin);
    let rel = requested.trim_start_matches('/');
    if rel.is_empty() {
        if asset.entry == "index.html" {
            return serve_preview_file(&asset.root, &asset.root.join("index.html"), &csp).await;
        }
        let location = format!(
            "/api/sessions/{id}/preview/{}",
            preview::encode_path_for_url(&asset.entry)
        );
        return (
            axum::http::StatusCode::FOUND,
            [(axum::http::header::LOCATION, location)],
        )
            .into_response();
    }
    if rel
        .split('/')
        .any(|segment| segment == ".." || segment == ".")
        || rel.contains('\\')
    {
        return plain_text(axum::http::StatusCode::BAD_REQUEST, "invalid preview path");
    }
    let Some(target) = preview::resolve_relative_path(&asset.root, rel) else {
        return plain_text(axum::http::StatusCode::NOT_FOUND, "not found");
    };
    if target.is_file() {
        return serve_preview_file(&asset.root, &target, &csp).await;
    }
    if target.is_dir() {
        let index = target.join("index.html");
        if index.is_file() {
            return serve_preview_file(&asset.root, &index, &csp).await;
        }
    }
    // SPA 回退：无扩展名的前端路由回退到入口 HTML；静态资源缺失返回 404。
    let last = rel.rsplit('/').next().unwrap_or(rel);
    if !last.contains('.') {
        let entry = preview::resolve_relative_path(&asset.root, &asset.entry)
            .unwrap_or_else(|| asset.root.join("index.html"));
        if entry.is_file() {
            return serve_preview_file(&asset.root, &entry, &csp).await;
        }
    }
    plain_text(axum::http::StatusCode::NOT_FOUND, "not found")
}

async fn serve_preview_file(
    root: &std::path::Path,
    target: &std::path::Path,
    csp: &str,
) -> Response {
    let (Ok(root_canon), Ok(target_canon)) = (
        tokio::fs::canonicalize(root).await,
        tokio::fs::canonicalize(target).await,
    ) else {
        return plain_text(axum::http::StatusCode::NOT_FOUND, "not found");
    };
    if !target_canon.starts_with(&root_canon) {
        return plain_text(axum::http::StatusCode::BAD_REQUEST, "invalid preview path");
    }
    match tokio::fs::read(&target_canon).await {
        Ok(bytes) => {
            let mime = preview::mime_for(&target_canon.to_string_lossy());
            // HTML 入口注入存储兜底脚本：响应 CSP 以 opaque origin 沙箱运行，localStorage 需内存版实现。
            let body: Vec<u8> = if mime.starts_with("text/html") {
                match String::from_utf8(bytes) {
                    Ok(html) => preview::inject_preview_shim(&html).into_bytes(),
                    Err(err) => err.into_bytes(),
                }
            } else {
                bytes
            };
            let mut response = ([(axum::http::header::CONTENT_TYPE, mime)], body).into_response();
            let headers = response.headers_mut();
            headers.insert(
                axum::http::header::CACHE_CONTROL,
                axum::http::HeaderValue::from_static("no-store"),
            );
            headers.insert(
                axum::http::header::X_CONTENT_TYPE_OPTIONS,
                axum::http::HeaderValue::from_static("nosniff"),
            );
            if mime.starts_with("text/html") {
                let csp_value = axum::http::HeaderValue::from_str(csp).unwrap_or_else(|_| {
                    axum::http::HeaderValue::from_static(
                        "sandbox allow-scripts allow-forms allow-modals; frame-ancestors 'self'",
                    )
                });
                headers.insert(axum::http::header::CONTENT_SECURITY_POLICY, csp_value);
                headers.insert(
                    axum::http::header::REFERRER_POLICY,
                    axum::http::HeaderValue::from_static("no-referrer"),
                );
            } else {
                // 预览页运行在 opaque origin：Vite 的 module script 以 CORS 模式加载，静态资源需允许跨源读取；
                // HTML 文档本身不放开 ACAO，避免被跨源页面 fetch 读取。
                headers.insert(
                    axum::http::header::ACCESS_CONTROL_ALLOW_ORIGIN,
                    axum::http::HeaderValue::from_static("*"),
                );
                headers.insert(
                    axum::http::header::HeaderName::from_static("cross-origin-resource-policy"),
                    axum::http::HeaderValue::from_static("cross-origin"),
                );
            }
            response
        }
        Err(_) => plain_text(axum::http::StatusCode::NOT_FOUND, "not found"),
    }
}

fn plain_text(status: axum::http::StatusCode, message: &'static str) -> Response {
    (
        status,
        [(
            axum::http::header::CONTENT_TYPE,
            "text/plain; charset=utf-8",
        )],
        message,
    )
        .into_response()
}
