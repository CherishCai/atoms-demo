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
    ActiveRun, EventHub, acquire_session_op_lock, active_runs, is_active_run, is_shutting_down,
    subscribe_hub, unregister_active_run,
};
use super::{RunStartError, TextBackend, execute_run, to_sse};

/// 运行出现致命错误后回收会话状态：把会话从 `running` 回写为 `idle`，
/// 并把仍在进行中的任务 / 步骤回落为 `pending`、流式消息标为 `error`、流式文件归位为 `done`，
/// 避免会话永久停在 `running` 导致后续流式请求全部返回 409。
///
/// 同时与取消分派（`abort_dispatched_task`）的回收约定保持一致：
/// - 追问分派任务（id 含 `_fu`）回落 `pending` 且 `result = "已取消"`；
/// - 未完成的指派卡片（`pending` / `accepted`，且关联任务非 `done` 或不存在）标记为 `cancelled`；
/// - 等待中的多问题卡片置为 `skipped` 且 `answers = []`。
pub async fn recover_after_failure(pool: &SqlitePool, session_id: &str) {
    // 仅在会话确实处于 running 时回收；done / idle 会话保持原状态，避免中断已完成会话倒退状态。
    match repo::get_session(pool, session_id).await {
        Ok(session) if session.status == "running" => {}
        Ok(_) => return,
        Err(err) => {
            tracing::warn!("读取会话状态失败，跳过状态回收（{session_id}）：{err}");
            return;
        }
    }
    if let Err(err) = repo::set_session_status(pool, session_id, "idle").await {
        tracing::warn!("会话状态回收失败（{session_id}）：{err}");
    }
    recover_session_approvals(pool, session_id).await;
    let messages = recover_message_tools(pool, session_id).await;
    recover_session_files(pool, session_id).await;
    let task_statuses = recover_session_tasks(pool, session_id).await;
    recover_session_steps(pool, session_id).await;
    if let Some(messages) = messages {
        recover_finalize_messages(pool, &messages, &task_statuses).await;
    }
}

/// 回收残留的等待中写文件审批与内存等待提问注册项。
async fn recover_session_approvals(pool: &SqlitePool, session_id: &str) {
    if let Err(err) = repo::cancel_pending_approvals_for_session(
        pool,
        session_id,
        "运行中断或服务恢复，审批已失效",
    )
    .await
    {
        tracing::warn!("收束等待中写文件审批失败（{session_id}）：{err}");
    }
    let released_questions = crate::questions::cancel_session(session_id);
    if released_questions > 0 {
        tracing::warn!("会话恢复释放了 {released_questions} 条内存等待提问注册项（{session_id}）");
    }
}

/// 把仍在等待审批的工具卡片标记为 error，返回本次读取到的消息列表供后续收尾。
async fn recover_message_tools(
    pool: &SqlitePool,
    session_id: &str,
) -> Option<Vec<crate::models::Message>> {
    match repo::list_messages(pool, session_id).await {
        Ok(messages) => {
            let now = repo::now_iso();
            for message in &messages {
                let Some(serde_json::Value::Array(items)) = message.tools.clone() else {
                    continue;
                };
                let mut changed = false;
                let next: Vec<serde_json::Value> = items
                    .into_iter()
                    .map(|mut tool| {
                        if tool.get("status").and_then(serde_json::Value::as_str)
                            == Some("awaiting_approval")
                        {
                            tool["status"] = serde_json::json!("error");
                            tool["output"] = serde_json::json!("审批已取消");
                            tool["finished_at"] = serde_json::json!(now);
                            changed = true;
                        }
                        tool
                    })
                    .collect();
                if changed {
                    let _ = repo::save_message_tools(
                        pool,
                        &message.id,
                        &serde_json::Value::Array(next),
                    )
                    .await;
                }
            }
            Some(messages)
        }
        Err(err) => {
            tracing::warn!("读取消息失败（{session_id}）：{err}");
            None
        }
    }
}

/// 把仍在 streaming 的文件归位为 done（保留已写入内容），写入 recovery 版本。
async fn recover_session_files(pool: &SqlitePool, session_id: &str) {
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
}

/// 把进行中的任务回落为 pending，返回回收前的任务状态快照（供指派卡片判断关联任务是否已完成）。
async fn recover_session_tasks(pool: &SqlitePool, session_id: &str) -> HashMap<String, String> {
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
    task_statuses
}

/// 把进行中的步骤回落为 pending。
async fn recover_session_steps(pool: &SqlitePool, session_id: &str) {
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
}

/// 收尾流式消息状态、归一化等待中的提问卡片并取消未完成指派卡片。
async fn recover_finalize_messages(
    pool: &SqlitePool,
    messages: &[crate::models::Message],
    task_statuses: &HashMap<String, String>,
) {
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
            && crate::models::normalize_waiting_question(&mut question)
        {
            // 所有等待中的提问卡片统一归一化为 skipped 并补 answers: []（与启动恢复 / 分叉一致）。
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

/// 启动恢复：把残留的 pending 写文件 / 命令审批收束为 cancelled，并释放进程内待审批注册表。
async fn recover_pending_approvals(pool: &SqlitePool) {
    let now = repo::now_iso();
    match sqlx::query(
        "UPDATE write_approvals SET status = 'cancelled', reason = ?, decided_by = 'system', decided_at = ? \
         WHERE status = 'pending'",
    )
    .bind("服务重启恢复，审批已失效")
    .bind(&now)
    .execute(pool)
    .await
    {
        Ok(result) => {
            let changed = result.rows_affected() as usize;
            if changed > 0 {
                tracing::warn!("启动恢复收束了 {changed} 条残留 pending 审批");
            }
        }
        Err(err) => tracing::warn!("启动恢复收束 pending 审批失败：{err}"),
    }
    let released = crate::approvals::cancel_all();
    if released > 0 {
        tracing::warn!("启动恢复释放了 {released} 条内存待审批注册项");
    }
}

/// 启动恢复：把所有等待中的提问卡片（kind=question、status=waiting）归一化为 skipped 并补 answers: []，
/// 同时按会话释放进程内残留的等待提问注册项。
async fn recover_waiting_questions(pool: &SqlitePool) {
    let rows = match sqlx::query_as::<_, (String, String, String)>(
        "SELECT id, session_id, question FROM messages \
         WHERE kind = 'question' AND question IS NOT NULL AND json_valid(question) \
           AND CASE WHEN json_valid(question) THEN json_extract(question, '$.status') END = 'waiting'",
    )
    .fetch_all(pool)
    .await
    {
        Ok(rows) => rows,
        Err(err) => {
            tracing::warn!("启动恢复读取提问卡片失败：{err}");
            return;
        }
    };
    let mut changed = 0usize;
    let mut released = 0usize;
    for (message_id, session_id, raw) in rows {
        let Ok(mut question) = serde_json::from_str::<serde_json::Value>(&raw) else {
            continue;
        };
        if !crate::models::normalize_waiting_question(&mut question) {
            continue;
        }
        released += crate::questions::cancel_session(&session_id);
        let serialized = match serde_json::to_string(&question) {
            Ok(serialized) => serialized,
            Err(err) => {
                tracing::warn!("启动恢复序列化提问卡片失败（{message_id}）：{err}");
                continue;
            }
        };
        if let Err(err) = sqlx::query("UPDATE messages SET question = ? WHERE id = ?")
            .bind(&serialized)
            .bind(&message_id)
            .execute(pool)
            .await
        {
            tracing::warn!("启动恢复归一化提问卡片失败（{message_id}）：{err}");
            continue;
        }
        changed += 1;
    }
    if released > 0 {
        tracing::warn!("启动恢复释放了 {released} 条内存等待提问注册项");
    }
    if changed > 0 {
        tracing::warn!("启动恢复归一化了 {changed} 张等待中的提问卡片");
    }
}

/// 服务启动时回收上次进程残留的 running 会话（运行中被重启 / 崩溃导致无法收尾），
/// 同时收束残留待审批记录、归一化等待中的提问卡片，并装载可重放的运行事件日志。
pub async fn recover_stale_running_sessions(pool: &SqlitePool) -> usize {
    super::journal::recover_startup(pool).await;
    recover_pending_approvals(pool).await;
    recover_waiting_questions(pool).await;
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

/// 后台运行收尾时需要执行的会话恢复策略。
#[derive(Clone, Copy, PartialEq, Eq)]
enum RecoveryMode {
    None,
    /// 仅当该运行仍是当前活动运行时回收（避免覆盖新接管的运行）。
    IfActive,
    /// 无条件回收（致命错误路径保持原有语义）。
    Always,
}

/// 后台运行收尾守卫：无论正常结束、取消还是收尾步骤 panic，
/// 都保证按需执行会话恢复、结束事件流、注销活动运行并通知 done 等待方。
struct WorkerExitGuard {
    pool: SqlitePool,
    session_id: String,
    run_id: String,
    hub: Arc<EventHub>,
    done_tx: watch::Sender<bool>,
    recovery_mode: RecoveryMode,
    recovery_attempted: bool,
    finalized: bool,
}

impl WorkerExitGuard {
    fn new(
        pool: SqlitePool,
        session_id: String,
        run_id: String,
        hub: Arc<EventHub>,
        done_tx: watch::Sender<bool>,
    ) -> Self {
        Self {
            pool,
            session_id,
            run_id,
            hub,
            done_tx,
            recovery_mode: RecoveryMode::None,
            recovery_attempted: false,
            finalized: false,
        }
    }

    fn require_recovery(&mut self, mode: RecoveryMode) {
        self.recovery_mode = mode;
    }

    /// 主流程是否已经成功把会话置为 done（用于避免取消覆盖完成态）。
    async fn session_is_done(&self) -> bool {
        repo::get_session(&self.pool, &self.session_id)
            .await
            .map(|session| session.status == "done")
            .unwrap_or(false)
    }

    /// 按需执行会话恢复；内部捕获回收过程中的 panic，避免阻断后续收尾。
    /// 仅在恢复实际完成后才标记 `recovery_attempted`，避免任务被 abort 时漏掉恢复。
    async fn run_recovery(&mut self) {
        if self.recovery_attempted || self.recovery_mode == RecoveryMode::None {
            return;
        }
        let should_recover = match self.recovery_mode {
            RecoveryMode::None => false,
            RecoveryMode::IfActive => is_active_run(&self.session_id, &self.run_id),
            RecoveryMode::Always => true,
        };
        if should_recover {
            let pool = self.pool.clone();
            let session_id = self.session_id.clone();
            let outcome = std::panic::AssertUnwindSafe(recover_after_failure(&pool, &session_id))
                .catch_unwind()
                .await;
            if outcome.is_err() {
                tracing::error!("会话状态回收异常终止（会话 {session_id}）");
            }
        }
        self.recovery_attempted = true;
    }

    fn publish_error(&self, message: String) {
        let sid = self.session_id.clone();
        let outcome = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            self.hub.publish(EngineEvent::Error {
                message,
                session_id: Some(sid),
            });
        }));
        if outcome.is_err() {
            tracing::error!("发布错误事件异常终止（会话 {}）", self.session_id);
        }
    }

    /// 同步完成关键收尾：每一步独立捕获 panic，确保后续步骤仍会执行。
    fn finalize(&mut self) {
        if self.finalized {
            return;
        }
        self.finalized = true;
        finalize_run(&self.session_id, &self.run_id, &self.hub, &self.done_tx);
    }

    async fn finish(&mut self) {
        self.run_recovery().await;
        // 先等待异步事件日志 writer 排空，再结束事件流并通知等待方：
        // 确保 finish 后立即 attach 能读到全部事件，且下一轮运行 reset 不会与旧 writer 交错。
        self.hub.flush_journal().await;
        self.finalize();
    }
}

/// 同步完成关键收尾：每一步独立捕获 panic，确保后续步骤仍会执行。
fn finalize_run(
    session_id: &str,
    run_id: &str,
    hub: &Arc<EventHub>,
    done_tx: &watch::Sender<bool>,
) {
    let hub_clone = Arc::clone(hub);
    if std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| hub_clone.finish())).is_err() {
        tracing::error!("结束事件流时发生异常（会话 {session_id}）");
    }
    if std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        unregister_active_run(session_id, run_id);
    }))
    .is_err()
    {
        tracing::error!("注销活动运行时发生异常（会话 {session_id}）");
    }
    let _ = done_tx.send(true);
}

impl Drop for WorkerExitGuard {
    fn drop(&mut self) {
        if self.finalized {
            return;
        }
        self.finalized = true;
        let should_recover = !self.recovery_attempted
            && self.recovery_mode != RecoveryMode::None
            && match self.recovery_mode {
                RecoveryMode::None => false,
                RecoveryMode::IfActive => is_active_run(&self.session_id, &self.run_id),
                RecoveryMode::Always => true,
            };
        if let Ok(handle) = tokio::runtime::Handle::try_current() {
            // 兜底：若 panic / abort 发生在正常收尾前，在异步恢复（按需）与日志排空完成后
            // 才注销运行并通知 done，避免新运行 reset 后旧 writer 仍回写旧事件或回收操作交错。
            let pool = self.pool.clone();
            let session_id = self.session_id.clone();
            let run_id = self.run_id.clone();
            let hub = Arc::clone(&self.hub);
            let done_tx = self.done_tx.clone();
            handle.spawn(async move {
                if should_recover {
                    let outcome =
                        std::panic::AssertUnwindSafe(recover_after_failure(&pool, &session_id))
                            .catch_unwind()
                            .await;
                    if outcome.is_err() {
                        tracing::error!("会话状态回收异常终止（会话 {session_id}）");
                    }
                }
                // 兜底异步路径同样先排空日志队列，再收尾 / 通知 done。
                hub.flush_journal().await;
                finalize_run(&session_id, &run_id, &hub, &done_tx);
            });
            return;
        }
        // 极端情况下 Drop 发生在无 Tokio 运行时的线程，无法等待异步 writer 排空：
        // 保留同步收尾回退，至少保证事件流结束与活动运行登记被注销，避免后续运行永久等待。
        finalize_run(&self.session_id, &self.run_id, &self.hub, &self.done_tx);
    }
}

/// 启动一次协作：后台任务写入 SQLite 并向事件中心发布，返回独立的 `EngineEvent` 流。
///
/// - `llm = None`：内置演示编排；`llm = Some(client)`：真实模型（adk-rust OpenAI 兼容客户端）。
/// - HTTP/SSE 连接断开只结束当前订阅，不会取消后台运行；刷新页面后可通过
///   `attach_session_events_with_warmup` 重放当前运行历史并继续监听，只有显式中断接口才取消运行。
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
) -> Result<impl Stream<Item = EngineEvent> + Send + 'static, RunStartError> {
    run_session_events_with_attachments(
        pool,
        session_id,
        prompt,
        Vec::new(),
        delay_ms,
        llm,
        model,
        config,
        runtime,
    )
    .await
}

/// 与 [`run_session_events`] 相同，但允许本次用户消息携带待绑定的附件 id
/// （运行启动时绑定到新建的用户消息并注入模型上下文清单）。
#[allow(clippy::too_many_arguments)]
pub async fn run_session_events_with_attachments(
    pool: SqlitePool,
    session_id: String,
    prompt: String,
    attachment_ids: Vec<String>,
    delay_ms: u64,
    llm: Option<Arc<dyn Llm>>,
    model: String,
    config: Config,
    runtime: Runtime,
) -> Result<impl Stream<Item = EngineEvent> + Send + 'static, RunStartError> {
    if is_shutting_down() {
        return Err(RunStartError::ShuttingDown);
    }
    // 预算熔断仅针对真实模型调用；演示模式不消耗模型预算，不受已超限预算限制。
    if llm.is_some() {
        match repo::ensure_usage_budget_available(&pool, &config).await {
            Ok(()) => {}
            Err(crate::error::AppError::TooManyRequests(message)) => {
                return Err(RunStartError::BudgetExceeded(message));
            }
            Err(err) => return Err(RunStartError::Internal(err.to_string())),
        }
    }
    let max_active_runs = config.max_active_runs;
    let backend = match llm {
        Some(client) => TextBackend::Llm { client, model },
        None => TextBackend::Mock,
    };
    let run_token = new_id("run");
    let (cancel_tx, cancel_rx) = watch::channel(false);
    let cancelled = Arc::new(AtomicBool::new(false));
    let (done_tx, done_rx) = watch::channel(false);
    let hub = EventHub::new();
    // 与快照恢复共享会话操作锁：先持锁再登记 active run，保证恢复重新检查 has_active_run 到
    // 落库恢复之间不会插入新运行，也避免运行登记与恢复交错执行。
    let session_op_guard = acquire_session_op_lock(&session_id).await;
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
                // 运行中且未取消 / 未结束：拒绝并发启动。
                Some(existing)
                    if !existing.cancelled.load(Ordering::SeqCst)
                        && !existing.hub.is_finished() =>
                {
                    return Err(RunStartError::AlreadyActive);
                }
                // 已取消或已发出终止事件但 worker 尚未完成收尾（含日志排空）：等待其真正退出后再接管。
                Some(existing) if !*existing.done.borrow() => {
                    Step::Wait(existing.done.clone(), existing.run_id.clone())
                }
                _ => {
                    // 关闭检查与登记同锁：避免关闭取消遍历完成后又插入未取消的新运行。
                    if is_shutting_down() {
                        return Err(RunStartError::ShuttingDown);
                    }
                    // 全局活跃会话上限判定与插入在同一临界区内完成，避免并发启动超卖。
                    if max_active_runs > 0 && runs.len() >= max_active_runs {
                        return Err(RunStartError::TooManyActive);
                    }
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
                    return Err(if is_shutting_down() {
                        RunStartError::ShuttingDown
                    } else {
                        RunStartError::AlreadyActive
                    });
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
    // 登记已完成：释放会话操作锁，恢复请求此后会通过 has_active_run 看到本次运行并拒绝恢复。
    drop(session_op_guard);
    // 仅在确认登记新运行后清理旧日志并启用日志写入，避免被拒绝的并发启动清掉活动运行的事件。
    super::journal::reset_session_journal(&pool, &session_id).await;
    hub.enable_journal(pool.clone(), session_id.clone(), run_token.clone());

    let worker_session = session_id.clone();
    let worker_token = run_token.clone();
    let worker_cancel = cancel_rx.clone();
    let worker_hub = hub.clone();
    tokio::spawn(async move {
        let mut guard = WorkerExitGuard::new(
            pool.clone(),
            worker_session.clone(),
            worker_token,
            worker_hub.clone(),
            done_tx,
        );
        let outcome = std::panic::AssertUnwindSafe(execute_run(
            pool,
            session_id,
            prompt,
            attachment_ids,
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
                guard.require_recovery(RecoveryMode::IfActive);
                guard.run_recovery().await;
                guard.publish_error("协作运行异常终止".to_string());
                guard.finish().await;
                return;
            }
        };
        if *worker_cancel.borrow() {
            tracing::info!("会话 {worker_session} 已被中断，取消后台运行");
            // 主流程可能已写入 done / SessionDone 后才收到取消：此时不能回收为 idle。
            if !guard.session_is_done().await {
                guard.require_recovery(RecoveryMode::IfActive);
            }
            guard.finish().await;
            return;
        }
        if let Err(err) = result {
            tracing::error!("协作运行失败（会话 {worker_session}）：{err}");
            // 致命错误：先把会话状态从 running 回收，避免后续请求全部 409，再通知客户端终止。
            guard.require_recovery(RecoveryMode::Always);
            guard.run_recovery().await;
            guard.publish_error(err.to_string());
        }
        guard.finish().await;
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
) -> Result<impl Stream<Item = Result<Event, Infallible>> + Send + 'static, RunStartError> {
    run_session_stream_with_attachments(
        pool,
        session_id,
        prompt,
        Vec::new(),
        delay_ms,
        llm,
        model,
        config,
        runtime,
    )
    .await
}

/// 与 [`run_session_stream`] 相同，但支持为本次用户消息携带附件 id。
#[allow(clippy::too_many_arguments)]
pub async fn run_session_stream_with_attachments(
    pool: SqlitePool,
    session_id: String,
    prompt: String,
    attachment_ids: Vec<String>,
    delay_ms: u64,
    llm: Option<Arc<dyn Llm>>,
    model: String,
    config: Config,
    runtime: Runtime,
) -> Result<impl Stream<Item = Result<Event, Infallible>> + Send + 'static, RunStartError> {
    let events = run_session_events_with_attachments(
        pool,
        session_id,
        prompt,
        attachment_ids,
        delay_ms,
        llm,
        model,
        config,
        runtime,
    )
    .await?;
    Ok(stream! {
        futures_util::pin_mut!(events);
        while let Some(event) = events.next().await {
            yield Ok::<Event, Infallible>(to_sse(&event));
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::str::FromStr;

    use sqlx::sqlite::{SqliteConnectOptions, SqlitePoolOptions};

    #[tokio::test]
    async fn worker_exit_guard_drop_flushes_journal_before_finalize() {
        let options = SqliteConnectOptions::from_str("sqlite::memory:")
            .expect("valid sqlite url")
            .create_if_missing(true)
            .foreign_keys(true);
        let pool = SqlitePoolOptions::new()
            .max_connections(1)
            .connect_with(options)
            .await
            .expect("connect in-memory sqlite");
        sqlx::migrate!("./migrations")
            .run(&pool)
            .await
            .expect("run migrations");
        sqlx::query(
            "INSERT INTO projects (id, name, description, created_at, updated_at) VALUES ('prj_drop', 'd', '', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')",
        )
        .execute(&pool)
        .await
        .expect("insert project");
        sqlx::query(
            "INSERT INTO sessions (id, project_id, title, status, created_at, updated_at) VALUES ('ses_drop', 'prj_drop', 'd', 'idle', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')",
        )
        .execute(&pool)
        .await
        .expect("insert session");

        let hub = EventHub::new();
        hub.enable_journal(pool.clone(), "ses_drop".into(), "run_drop".into());
        hub.publish(EngineEvent::Warning {
            message: "drop-flush-marker".into(),
        });
        let (done_tx, mut done_rx) = watch::channel(false);
        {
            let guard = WorkerExitGuard::new(
                pool.clone(),
                "ses_drop".into(),
                "run_drop".into(),
                hub.clone(),
                done_tx,
            );
            // 不调用 finish 直接 drop，模拟 worker 被 abort / panic 绕过正常收尾。
            drop(guard);
        }
        tokio::time::timeout(Duration::from_secs(5), done_rx.wait_for(|done| *done))
            .await
            .expect("guard drop should finalize promptly")
            .expect("done channel stays open");

        let rows: Vec<(String,)> =
            sqlx::query_as("SELECT event_json FROM run_events WHERE session_id = 'ses_drop'")
                .fetch_all(&pool)
                .await
                .expect("query run_events");
        assert_eq!(rows.len(), 1, "drop 兜底路径必须先排空日志再通知 done");
        assert!(rows[0].0.contains("drop-flush-marker"));
    }
}
