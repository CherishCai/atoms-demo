//! 运行入口与失败恢复：启动/流式运行会话、异常后的会话状态回收与残留运行清理。

use std::collections::HashMap;
use std::convert::Infallible;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use adk_rust::prelude::Llm;
use async_stream::stream;
use axum::response::sse::Event;
use futures_util::{FutureExt, Stream, StreamExt};
use sqlx::SqlitePool;
use tokio::sync::watch;

use crate::config::Config;
use crate::models::{EngineEvent, UpdateTask};
use crate::repo::{self, new_id};
use crate::sandbox::Runtime;

use super::hub::{
    ActiveRun, EventHub, active_runs, is_active_run, is_shutting_down, subscribe_hub,
    unregister_active_run,
};
use super::{RunAlreadyActive, TextBackend, execute_run, to_sse};

/// 运行出现致命错误后回收会话状态：把会话从 `running` 回写为 `idle`，
/// 并把仍在进行中的任务 / 步骤回落为 `pending`、流式消息标为 `error`、流式文件归位为 `done`，
/// 避免会话永久停在 `running` 导致后续流式请求全部返回 409。
///
/// 同时与取消分派（`abort_dispatched_task`）的回收约定保持一致：
/// - 追问分派任务（id 含 `_fu`）回落 `pending` 且 `result = "已取消"`；
/// - 未完成的指派卡片（`pending` / `accepted`，且关联任务非 `done` 或不存在）标记为 `cancelled`；
/// - 等待中的多问题卡片置为 `skipped` 且 `answers = []`。
pub async fn recover_after_failure(pool: &SqlitePool, session_id: &str) {
    if let Err(err) = repo::set_session_status(pool, session_id, "idle").await {
        tracing::warn!("会话状态回收失败（{session_id}）：{err}");
    }
    match repo::list_files(pool, session_id).await {
        Ok(files) => {
            for file in files.into_iter().filter(|f| f.status == "streaming") {
                if let Err(err) = repo::update_file_content_versioned(
                    pool,
                    &file.id,
                    &file.content,
                    file.size_bytes,
                    "done",
                    "recovery",
                    "中断回收已写入内容",
                )
                .await
                {
                    tracing::warn!("文件状态回收失败（{}）：{err}", file.id);
                }
            }
        }
        Err(err) => tracing::warn!("读取文件失败（{session_id}）：{err}"),
    }
    let mut task_statuses: HashMap<String, String> = HashMap::new();
    match repo::list_tasks(pool, session_id).await {
        Ok(tasks) => {
            for task in tasks {
                task_statuses.insert(task.id.clone(), task.status.clone());
                if task.status == "in_progress" {
                    // 追问分派任务（tsk_<run>_fu<n>）记录取消原因；首轮任务保持原有 result=None 约定。
                    let result = if task.id.contains("_fu") {
                        Some("已取消".to_string())
                    } else {
                        None
                    };
                    let update = UpdateTask {
                        title: None,
                        description: None,
                        assignee_agent_id: None,
                        status: Some("pending".to_string()),
                        result,
                    };
                    if let Err(err) = repo::update_task(pool, &task.id, update).await {
                        tracing::warn!("任务状态回收失败（{}）：{err}", task.id);
                    }
                }
            }
        }
        Err(err) => tracing::warn!("读取任务失败（{session_id}）：{err}"),
    }
    match repo::list_steps(pool, session_id).await {
        Ok(steps) => {
            for step in steps.into_iter().filter(|s| s.status == "in_progress") {
                if let Err(err) = repo::update_step_status(pool, &step.id, "pending").await {
                    tracing::warn!("步骤状态回收失败（{}）：{err}", step.id);
                }
            }
        }
        Err(err) => tracing::warn!("读取步骤失败（{session_id}）：{err}"),
    }
    match repo::list_messages(pool, session_id).await {
        Ok(messages) => {
            for message in messages {
                if message.status == "streaming"
                    && let Err(err) = repo::finish_message(
                        pool,
                        &message.id,
                        &message.content,
                        "error",
                        message.kind.as_deref(),
                    )
                    .await
                {
                    tracing::warn!("消息状态回收失败（{}）：{err}", message.id);
                }
                if message.kind.as_deref() == Some("question")
                    && let Some(mut question) = message.question.clone()
                    && question.get("status").and_then(serde_json::Value::as_str) == Some("waiting")
                {
                    question["status"] = serde_json::json!("skipped");
                    // 多问题卡片按文档约定在 skipped 时落库空数组；旧单问题卡片保留旧字段不变。
                    if question.get("questions").is_some() {
                        question["answers"] = serde_json::json!([]);
                    }
                    let _ = repo::save_message_question(pool, &message.id, &question).await;
                }
                if message.kind.as_deref() == Some("assignment")
                    && let Some(mut assignment) = message.assignment.clone()
                {
                    let status = assignment
                        .get("status")
                        .and_then(serde_json::Value::as_str)
                        .unwrap_or("");
                    if status == "pending" || status == "accepted" {
                        // 关联任务已完成（done）时保留卡片；任务进行中 / 缺失 / 未关联任务都视为未完成并取消。
                        let backed_by_done_task = message
                            .task_ref
                            .as_deref()
                            .and_then(|task_id| task_statuses.get(task_id))
                            .map(|status| status == "done")
                            .unwrap_or(false);
                        if !backed_by_done_task {
                            assignment["status"] = serde_json::json!("cancelled");
                            if let Err(err) =
                                repo::save_message_assignment(pool, &message.id, &assignment).await
                            {
                                tracing::warn!("指派卡片状态回收失败（{}）：{err}", message.id);
                            }
                        }
                    }
                }
            }
        }
        Err(err) => tracing::warn!("读取消息失败（{session_id}）：{err}"),
    }
}

/// 服务启动时回收上次进程残留的 running 会话（运行中被重启 / 崩溃导致无法收尾）。
pub async fn recover_stale_running_sessions(pool: &SqlitePool) -> usize {
    let ids =
        match sqlx::query_scalar::<_, String>("SELECT id FROM sessions WHERE status = 'running'")
            .fetch_all(pool)
            .await
        {
            Ok(ids) => ids,
            Err(err) => {
                tracing::warn!("查询残留 running 会话失败：{err}");
                return 0;
            }
        };
    for id in &ids {
        tracing::warn!("检测到上次运行残留的 running 会话，回收为 idle：{id}");
        recover_after_failure(pool, id).await;
    }
    ids.len()
}

/// 启动一次协作：后台任务写入 SQLite 并向事件中心发布，返回独立的 `EngineEvent` 流。
///
/// - `llm = None`：内置演示编排；`llm = Some(client)`：真实模型（adk-rust OpenAI 兼容客户端）。
/// - HTTP/SSE 连接断开只结束当前订阅，不会取消后台运行；刷新页面后可通过
///   `attach_session_events` 重放当前运行历史并继续监听，只有显式中断接口才取消运行。
#[allow(clippy::too_many_arguments)]
pub async fn run_session_events(
    pool: SqlitePool,
    session_id: String,
    prompt: String,
    delay_ms: u64,
    llm: Option<Arc<dyn Llm>>,
    model: String,
    config: Config,
    runtime: Runtime,
) -> Result<impl Stream<Item = EngineEvent> + Send + 'static, RunAlreadyActive> {
    if is_shutting_down() {
        return Err(RunAlreadyActive);
    }
    let backend = match llm {
        Some(client) => TextBackend::Llm { client, model },
        None => TextBackend::Mock,
    };
    let run_token = new_id("run");
    let (cancel_tx, cancel_rx) = watch::channel(false);
    let cancelled = Arc::new(AtomicBool::new(false));
    let (done_tx, done_rx) = watch::channel(false);
    let hub = EventHub::new();
    // 已取消的旧运行必须真正退出后才允许新运行接管；最多等待 5 秒，超时返回 409 让客户端稍后重试。
    let takeover_deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    loop {
        enum Step {
            Inserted,
            Wait(watch::Receiver<bool>, String),
        }
        let step = {
            let mut runs = active_runs().lock().unwrap_or_else(|e| e.into_inner());
            match runs.get(&session_id) {
                Some(existing) if !existing.cancelled.load(Ordering::SeqCst) => {
                    return Err(RunAlreadyActive);
                }
                Some(existing) if !*existing.done.borrow() => {
                    Step::Wait(existing.done.clone(), existing.run_id.clone())
                }
                _ => {
                    runs.insert(
                        session_id.clone(),
                        ActiveRun {
                            run_id: run_token.clone(),
                            cancel: cancel_tx.clone(),
                            cancelled: cancelled.clone(),
                            done: done_rx.clone(),
                            hub: hub.clone(),
                        },
                    );
                    Step::Inserted
                }
            }
        };
        match step {
            Step::Inserted => break,
            Step::Wait(mut done, expected_run_id) => {
                let remaining =
                    takeover_deadline.saturating_duration_since(tokio::time::Instant::now());
                if remaining.is_zero() {
                    return Err(RunAlreadyActive);
                }
                let wait_result =
                    tokio::time::timeout(remaining, done.wait_for(|finished| *finished)).await;
                if matches!(wait_result, Ok(Err(_))) {
                    // done sender 已 drop 但尚未完成 unregister：按异常退出处理并清理残留注册项。
                    let mut runs = active_runs().lock().unwrap_or_else(|e| e.into_inner());
                    if runs
                        .get(&session_id)
                        .map(|run| run.run_id == expected_run_id)
                        .unwrap_or(false)
                    {
                        runs.remove(&session_id);
                    }
                }
                // 循环重新检查：旧 worker 真正退出后才插入新运行，避免新旧运行同时写同一会话。
            }
        }
    }

    let worker_session = session_id.clone();
    let worker_pool = pool.clone();
    let worker_token = run_token.clone();
    let worker_cancel = cancel_rx.clone();
    let worker_hub = hub.clone();
    tokio::spawn(async move {
        async move {
            let outcome = std::panic::AssertUnwindSafe(execute_run(
                pool,
                session_id,
                prompt,
                delay_ms,
                backend,
                worker_hub.clone(),
                config,
                runtime,
                cancel_rx,
            ))
            .catch_unwind()
            .await;
            let result = match outcome {
                Ok(result) => result,
                Err(_) => {
                    tracing::error!("协作运行异常终止（会话 {worker_session}）");
                    if is_active_run(&worker_session, &worker_token) {
                        recover_after_failure(&worker_pool, &worker_session).await;
                    }
                    worker_hub.publish(EngineEvent::Error {
                        message: "协作运行异常终止".to_string(),
                        session_id: Some(worker_session.clone()),
                    });
                    worker_hub.finish();
                    unregister_active_run(&worker_session, &worker_token);
                    return;
                }
            };
            if *worker_cancel.borrow() {
                tracing::info!("会话 {worker_session} 已被中断，取消后台运行");
                if is_active_run(&worker_session, &worker_token) {
                    recover_after_failure(&worker_pool, &worker_session).await;
                }
                worker_hub.finish();
                unregister_active_run(&worker_session, &worker_token);
                return;
            }
            if let Err(err) = result {
                tracing::error!("协作运行失败（会话 {worker_session}）：{err}");
                // 致命错误：先把会话状态从 running 回收，避免后续请求全部 409，再通知客户端终止。
                recover_after_failure(&worker_pool, &worker_session).await;
                worker_hub.publish(EngineEvent::Error {
                    message: err.to_string(),
                    session_id: Some(worker_session.clone()),
                });
            }
            worker_hub.finish();
            unregister_active_run(&worker_session, &worker_token);
        }
        .await;
        let _ = done_tx.send(true);
    });

    Ok(subscribe_hub(hub, false, None, None))
}

/// 启动一次协作并把内部事件转成旧版 `event:` + JSON 的 SSE 帧（`/api/sessions/{id}/stream`）。
#[allow(clippy::too_many_arguments)]
pub async fn run_session_stream(
    pool: SqlitePool,
    session_id: String,
    prompt: String,
    delay_ms: u64,
    llm: Option<Arc<dyn Llm>>,
    model: String,
    config: Config,
    runtime: Runtime,
) -> Result<impl Stream<Item = Result<Event, Infallible>> + Send + 'static, RunAlreadyActive> {
    let events = run_session_events(
        pool, session_id, prompt, delay_ms, llm, model, config, runtime,
    )
    .await?;
    Ok(stream! {
        futures_util::pin_mut!(events);
        while let Some(event) = events.next().await {
            yield Ok::<Event, Infallible>(to_sse(&event));
        }
    })
}
