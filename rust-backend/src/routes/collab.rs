use axum::Json;
use axum::extract::{Path, Query, State};
use axum::response::sse::{KeepAlive, Sse};
use axum::response::{IntoResponse, Response};
use serde::Deserialize;
use serde_json::{Value, json};
use std::time::Duration;

use ag_ui::axum::{AgUiInput, SseResponse};

use crate::agui;
use crate::error::AppError;
use crate::models::RunSessionRequest;
use crate::orchestrator;
use crate::questions::{self, Answer, AnswerKind};
use crate::repo;
use crate::state::AppState;

// ===================== SSE 流式协作 =====================

/// 把编排启动失败原因映射为 HTTP 错误：同会话冲突 409，全局并发上限 429，优雅退出 503。
fn map_run_start_error(err: orchestrator::RunStartError) -> AppError {
    match err {
        orchestrator::RunStartError::AlreadyActive => {
            AppError::Conflict("session is already running".into())
        }
        orchestrator::RunStartError::TooManyActive => {
            AppError::TooManyRequests("当前活跃协作会话数已达上限，请稍后重试".into())
        }
        orchestrator::RunStartError::ShuttingDown => {
            AppError::Unavailable("服务正在关闭，无法启动新的协作运行".into())
        }
        orchestrator::RunStartError::BudgetExceeded(message) => AppError::TooManyRequests(message),
        orchestrator::RunStartError::Internal(message) => AppError::Internal(message),
    }
}

fn ensure_not_shutting_down() -> Result<(), AppError> {
    if orchestrator::is_shutting_down() {
        return Err(AppError::Unavailable(
            "服务正在关闭，无法启动新的协作运行".into(),
        ));
    }
    Ok(())
}

async fn sse_response(
    st: &AppState,
    session_id: String,
    prompt: String,
    attachment_ids: Vec<String>,
) -> Result<Response, AppError> {
    ensure_not_shutting_down()?;
    let stream = orchestrator::run_session_stream_with_attachments(
        st.pool.clone(),
        session_id,
        prompt,
        attachment_ids,
        st.config.demo_delay_ms,
        st.llm.clone(),
        st.config.llm_model.clone(),
        st.config.as_ref().clone(),
        st.runtime,
    )
    .await
    .map_err(map_run_start_error)?;
    Ok(Sse::new(stream)
        .keep_alive(
            KeepAlive::new()
                .interval(Duration::from_secs(15))
                .text("keep-alive"),
        )
        .into_response())
}

/// `POST /api/sessions/{id}/stream`，请求体 `{"prompt": "..."}`，响应 `text/event-stream`。
pub(super) async fn stream_session(
    State(st): State<AppState>,
    Path(id): Path<String>,
    Json(body): Json<RunSessionRequest>,
) -> Result<Response, AppError> {
    ensure_not_shutting_down()?;
    let session = repo::get_session(&st.pool, &id).await?;
    let prompt = body.prompt.trim().to_string();
    if prompt.is_empty() {
        return Err(AppError::BadRequest("prompt is required".into()));
    }
    if session.status == "running" {
        return Err(AppError::Conflict("session is already running".into()));
    }
    sse_response(&st, id, prompt, body.attachment_ids).await
}

#[derive(Debug, Deserialize)]
pub(super) struct StreamQuery {
    prompt: String,
}

/// `GET /api/sessions/{id}/stream?prompt=...`，便于 `EventSource` 或 curl 直接订阅。
pub(super) async fn stream_session_get(
    State(st): State<AppState>,
    Path(id): Path<String>,
    Query(q): Query<StreamQuery>,
) -> Result<Response, AppError> {
    ensure_not_shutting_down()?;
    let session = repo::get_session(&st.pool, &id).await?;
    let prompt = q.prompt.trim().to_string();
    if prompt.is_empty() {
        return Err(AppError::BadRequest("prompt is required".into()));
    }
    if session.status == "running" {
        return Err(AppError::Conflict("session is already running".into()));
    }
    sse_response(&st, id, prompt, Vec::new()).await
}

/// 从 `RunAgentInput.forwardedProps` 提取附件 id 列表：支持 `attachmentIds` / `attachment_ids` / `attachments`
/// （字符串数组；`attachments` 也兼容 `{id: "..."}` 对象数组）。
pub(crate) fn extract_attachment_ids(props: &Value) -> Vec<String> {
    let raw = props
        .get("attachmentIds")
        .or_else(|| props.get("attachment_ids"))
        .or_else(|| props.get("attachments"));
    let Some(items) = raw.and_then(Value::as_array) else {
        return Vec::new();
    };
    let mut ids = Vec::new();
    for item in items {
        let id = item
            .as_str()
            .or_else(|| item.get("id").and_then(Value::as_str))
            .map(str::trim)
            .filter(|id| !id.is_empty());
        if let Some(id) = id
            && !ids.iter().any(|existing: &String| existing == id)
        {
            ids.push(id.to_string());
        }
    }
    ids
}

/// `POST /api/ag-ui/sessions/{id}/stream`：AG-UI 协议端点。
///
/// 请求体为标准 `RunAgentInput`（`threadId` / `runId` / `messages` / …），
/// 提示词取自最后一条 `user` 消息（或 `forwardedProps.prompt`）。
/// 响应为 `text/event-stream`，逐帧输出 AG-UI 1.0 事件，由 `ag-ui` crate 的 `SseResponse` 编码。
pub(super) async fn agui_stream_session(
    State(st): State<AppState>,
    Path(id): Path<String>,
    headers: axum::http::HeaderMap,
    AgUiInput(input): AgUiInput,
) -> Result<Response, AppError> {
    ensure_not_shutting_down()?;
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
    // forwardedProps.attachmentIds（兼容 attachment_ids / attachments）指定本次消息携带的附件。
    let attachment_ids = extract_attachment_ids(&input.forwarded_props);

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

    let events = orchestrator::run_session_events_with_attachments(
        st.pool.clone(),
        id,
        prompt,
        attachment_ids,
        st.config.demo_delay_ms,
        st.llm.clone(),
        st.config.llm_model.clone(),
        st.config.as_ref().clone(),
        st.runtime,
    )
    .await
    .map_err(map_run_start_error)?;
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
pub(super) struct AttachQuery {
    /// 上次已收到的绝对事件游标（下一条期望序号）；缺省从重放窗口起点开始。
    after: Option<u64>,
    /// 游标所属的运行 id；与当前活动运行不一致时忽略 after，从头重放。
    run: Option<String>,
}

pub(super) async fn agui_attach_session(
    State(st): State<AppState>,
    Path(id): Path<String>,
    Query(q): Query<AttachQuery>,
    headers: axum::http::HeaderMap,
) -> Result<Response, AppError> {
    let _ = repo::get_session(&st.pool, &id).await?;
    let Some((warmup, events, run_id)) =
        orchestrator::attach_session_events_with_warmup(&id, q.after, q.run.as_deref()).await
    else {
        return Ok(axum::http::StatusCode::NO_CONTENT.into_response());
    };
    let accept = headers
        .get(axum::http::header::ACCEPT)
        .map(|v| String::from_utf8_lossy(v.as_bytes()).to_string());
    let response = SseResponse::negotiate(accept.as_deref())
        .map_err(|err| AppError::BadRequest(err.to_string()))?;
    let agui_stream = agui::map_stream_with_warmup(events, warmup, id, run_id);
    Ok(response
        .keep_alive(Duration::from_secs(15))
        .stream(agui_stream))
}

/// `POST /api/sessions/{id}/interrupt`：取消正在运行的协作，等待 worker 退出并回收会话状态（idle / 清理流式中间态）。
pub(super) async fn interrupt_session(
    State(st): State<AppState>,
    Path(id): Path<String>,
) -> Result<axum::http::StatusCode, AppError> {
    let _ = repo::get_session(&st.pool, &id).await?;
    // 与运行启动登记共享会话操作锁：先持锁再访问 active_runs，避免兜底回收与并发新运行交错；
    // 运行启动在登记后即释放该锁，等待旧 worker 退出期间不会与其形成死锁。
    let _session_op_guard = orchestrator::acquire_session_op_lock(&id).await;
    let signalled = orchestrator::request_cancel(&id);
    if signalled {
        // 等待旧 worker 响应取消并退出（最多 5 秒）；worker 取消分支会自行回收状态，路由不再重复回收以免误伤新运行。
        if !orchestrator::wait_for_run_exit(&id, Duration::from_secs(5)).await {
            tracing::warn!("会话 {id} 的运行尚未在 5 秒内退出，等待其自行收尾");
        }
    } else if !orchestrator::has_active_run(&id) {
        // 没有活动运行但会话可能残留在 running（例如上次异常退出）：持锁回收期间不会有新运行并发注册。
        // 仅当会话当前确实处于 running 时回收，避免对已完成（done）或空闲（idle）会话误置回 idle。
        let current = repo::get_session(&st.pool, &id).await?;
        if current.status == "running" {
            orchestrator::recover_after_failure(&st.pool, &id).await;
        }
    }
    tracing::info!("会话 {id} 已请求中断（active_run={signalled}）");
    Ok(axum::http::StatusCode::NO_CONTENT)
}

// ===================== 提问卡片应答 =====================

#[derive(Debug, Deserialize)]
pub(super) struct AnswerQuestionRequest {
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
pub(super) async fn answer_question(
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
