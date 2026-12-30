//! 运行事件日志（run journal）：把广播路径上的 `EngineEvent` 按会话顺序落库（最近一轮运行），
//! 供刷新 / 进程重启后 attach 重放；启动时修剪超量事件并识别可重放的未完成运行。

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};

use async_stream::stream;
use futures_util::Stream;
use sqlx::SqlitePool;
use tokio::sync::{mpsc, oneshot};

use crate::models::EngineEvent;
use crate::repo::now_iso;

/// 每个会话在 `run_events` 中保留的最近事件数上限（写入与启动时修剪）。
pub(super) const MAX_RUN_JOURNAL_EVENTS: i64 = 2000;

/// 每个会话在 `run_events` 中保留事件的近似字节预算（16 MiB，与事件中心窗口预算一致）。
pub(super) const MAX_RUN_JOURNAL_BYTES: i64 = 16 * 1024 * 1024;

/// 单次事务批量写入的最大事件条数，避免高速事件流无限拉长单批事务与 flush 延迟。
const MAX_JOURNAL_BATCH: usize = 256;

/// 日志写入队列容量上限：磁盘慢 / 事件密集时通过有界队列约束内存占用，
/// 队列满时丢弃非终止事件（限频 warn），终止事件（`session_done` / `error`）异步等待空间确保不丢。
const JOURNAL_QUEUE_CAPACITY: usize = 2048;

/// 重放读取的分页大小：按 seq 顺序分批查询，避免一次性 `fetch_all` 全部事件。
const REPLAY_PAGE_SIZE: i64 = 500;

/// 单条待落库事件（`seq` 与事件中心绝对序号一致，1 起递增）。
struct JournalRecord {
    seq: i64,
    event_json: String,
    created_at: String,
}

/// 运行日志写入队列消息：普通事件记录，或等待此前记录全部落库完成的 flush 屏障。
enum JournalQueueItem {
    Record(JournalRecord),
    Flush(oneshot::Sender<()>),
}

/// 新一轮运行开始前清空该会话上一轮事件并移除旧的可重放标记（由运行登记成功后的启动路径调用）。
pub(super) async fn reset_session_journal(pool: &SqlitePool, session_id: &str) {
    clear_replay_candidate(session_id);
    if let Err(err) = sqlx::query("DELETE FROM run_events WHERE session_id = ?")
        .bind(session_id)
        .execute(pool)
        .await
    {
        tracing::warn!("清理会话旧运行事件失败（{session_id}）：{err}");
    }
}

/// 在事务连接内按条数上限与近似字节预算裁剪指定会话的旧事件（始终保留最新 1 条）。
async fn trim_session_events(
    conn: &mut sqlx::SqliteConnection,
    session_id: &str,
    max_events: i64,
    max_bytes: i64,
) -> Result<(), sqlx::Error> {
    // 按 seq 降序窗口精确裁剪，不依赖 seq 连续（队列满丢弃事件会造成 seq 空洞）。
    sqlx::query(
        "DELETE FROM run_events \
         WHERE session_id = ? \
           AND seq IN ( \
             SELECT seq FROM ( \
               SELECT seq, ROW_NUMBER() OVER (PARTITION BY session_id ORDER BY seq DESC) AS rn \
               FROM run_events WHERE session_id = ? \
             ) WHERE rn > ? \
           )",
    )
    .bind(session_id)
    .bind(session_id)
    .bind(max_events.max(1))
    .execute(&mut *conn)
    .await?;
    sqlx::query(
        "DELETE FROM run_events \
         WHERE session_id = ? \
           AND seq <= ( \
             SELECT seq FROM ( \
               SELECT seq, \
                      ROW_NUMBER() OVER (ORDER BY seq DESC) AS rn, \
                      SUM(length(CAST(event_json AS BLOB))) OVER ( \
                        ORDER BY seq DESC ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW \
                      ) AS running_bytes \
               FROM run_events WHERE session_id = ? \
             ) \
             WHERE rn > 1 AND running_bytes > ? \
             ORDER BY seq DESC LIMIT 1 \
           )",
    )
    .bind(session_id)
    .bind(session_id)
    .bind(max_bytes)
    .execute(&mut *conn)
    .await?;
    Ok(())
}

/// 读取会话当前保留的事件条数与近似字节占用（仅启动 / 触发裁剪后调用，避免每批查询）。
async fn load_journal_retention(
    pool: &SqlitePool,
    session_id: &str,
) -> Result<(i64, i64), sqlx::Error> {
    sqlx::query_as(
        "SELECT COUNT(*), CAST(COALESCE(SUM(length(CAST(event_json AS BLOB))), 0) AS INTEGER) \
         FROM run_events WHERE session_id = ?",
    )
    .bind(session_id)
    .fetch_one(pool)
    .await
}

/// 事务写入一批事件；仅当调用方判断超出条数 / 字节阈值时在批末执行一次窗口函数裁剪。
async fn persist_batch(
    pool: &SqlitePool,
    session_id: &str,
    run_id: &str,
    batch: &[JournalRecord],
    trim: bool,
) -> Result<(), sqlx::Error> {
    let mut tx = pool.begin().await?;
    for record in batch {
        sqlx::query(
            "INSERT OR REPLACE INTO run_events (session_id, seq, run_id, event_json, created_at) \
             VALUES (?, ?, ?, ?, ?)",
        )
        .bind(session_id)
        .bind(record.seq)
        .bind(run_id)
        .bind(&record.event_json)
        .bind(&record.created_at)
        .execute(&mut *tx)
        .await?;
    }
    if trim {
        trim_session_events(
            &mut tx,
            session_id,
            MAX_RUN_JOURNAL_EVENTS,
            MAX_RUN_JOURNAL_BYTES,
        )
        .await?;
    }
    tx.commit().await?;
    Ok(())
}

/// 队列满时对非终止事件的丢弃做限频告警（进程内 1 秒最多 1 条），避免日志洪泛。
fn warn_journal_queue_full(session_id: &str) {
    static LAST_WARN_MS: AtomicU64 = AtomicU64::new(0);
    let now_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as u64)
        .unwrap_or(0);
    let last = LAST_WARN_MS.load(Ordering::Relaxed);
    if now_ms.saturating_sub(last) >= 1000
        && LAST_WARN_MS
            .compare_exchange(last, now_ms, Ordering::Relaxed, Ordering::Relaxed)
            .is_ok()
    {
        tracing::warn!(
            "运行事件日志队列已满（容量 {JOURNAL_QUEUE_CAPACITY}），已丢弃非终止事件（会话 {session_id}）"
        );
    }
}

/// 会话事件日志句柄：持有连接池、会话 / 运行标识与有界有序落库队列。
pub(super) struct RunJournal {
    pool: SqlitePool,
    session_id: String,
    run_id: String,
    tx: mpsc::Sender<JournalQueueItem>,
    /// 队列满时为终止事件 spawn 的异步 `send().await` 任务，`flush` 前先等待它们入队以保证顺序。
    pending_sends: Arc<Mutex<Vec<tokio::task::JoinHandle<()>>>>,
}

impl RunJournal {
    /// 启动一轮运行的日志写入任务：按入队顺序串行写入，仅当超过条数 / 字节阈值时增量裁剪。
    pub(super) fn start(pool: SqlitePool, session_id: String, run_id: String) -> Self {
        Self::start_with_capacity(pool, session_id, run_id, JOURNAL_QUEUE_CAPACITY)
    }

    /// 可指定队列容量的构造器（单测用于验证小容量下不阻塞、终止事件不丢与 Flush 屏障顺序）。
    pub(super) fn start_with_capacity(
        pool: SqlitePool,
        session_id: String,
        run_id: String,
        capacity: usize,
    ) -> Self {
        let (tx, mut rx) = mpsc::channel::<JournalQueueItem>(capacity.max(1));
        let writer_pool = pool.clone();
        let writer_session = session_id.clone();
        let writer_run_id = run_id.clone();
        tokio::spawn(async move {
            let (mut retained_events, mut retained_bytes) =
                match load_journal_retention(&writer_pool, &writer_session).await {
                    Ok((events, bytes)) => (events, bytes),
                    Err(err) => {
                        tracing::warn!(
                            "读取会话 {writer_session} 运行事件保留量失败，按空日志处理：{err}"
                        );
                        (0, 0)
                    }
                };
            while let Some(message) = rx.recv().await {
                let first = match message {
                    JournalQueueItem::Record(record) => record,
                    JournalQueueItem::Flush(ack) => {
                        // 队列有序：收到 Flush 时此前所有记录均已落库，直接回执。
                        let _ = ack.send(());
                        continue;
                    }
                };
                // 批量消费队列中可立即取出的连续事件（遇到 Flush 屏障即停），一次事务写入保持 FIFO。
                let mut batch = vec![first];
                let mut flush_ack = None;
                while batch.len() < MAX_JOURNAL_BATCH {
                    match rx.try_recv() {
                        Ok(JournalQueueItem::Record(record)) => batch.push(record),
                        Ok(JournalQueueItem::Flush(ack)) => {
                            flush_ack = Some(ack);
                            break;
                        }
                        Err(_) => break,
                    }
                }
                let batch_events = batch.len() as i64;
                let batch_bytes: i64 = batch
                    .iter()
                    .map(|record| record.event_json.len() as i64)
                    .sum();
                // 按阈值触发增量裁剪：只有预计超出条数上限或字节预算时才执行窗口函数 trim。
                let needs_trim = retained_events + batch_events > MAX_RUN_JOURNAL_EVENTS
                    || retained_bytes + batch_bytes > MAX_RUN_JOURNAL_BYTES;
                match persist_batch(
                    &writer_pool,
                    &writer_session,
                    &writer_run_id,
                    &batch,
                    needs_trim,
                )
                .await
                {
                    Ok(()) => {
                        retained_events += batch_events;
                        retained_bytes += batch_bytes;
                        if needs_trim {
                            match load_journal_retention(&writer_pool, &writer_session).await {
                                Ok((events, bytes)) => {
                                    retained_events = events;
                                    retained_bytes = bytes;
                                }
                                Err(err) => tracing::warn!(
                                    "裁剪后读取会话 {writer_session} 运行事件保留量失败：{err}"
                                ),
                            }
                        }
                    }
                    Err(err) => {
                        let first_seq = batch.first().map(|record| record.seq).unwrap_or_default();
                        let last_seq = batch.last().map(|record| record.seq).unwrap_or_default();
                        tracing::warn!(
                            "运行事件批量落库失败（会话 {writer_session}，seq {first_seq}..={last_seq}，{} 条）：{err}",
                            batch.len()
                        );
                    }
                }
                if let Some(ack) = flush_ack {
                    let _ = ack.send(());
                }
            }
        });
        Self {
            pool,
            session_id,
            run_id,
            tx,
            pending_sends: Arc::new(Mutex::new(Vec::new())),
        }
    }

    /// 非阻塞地入队一条已序列化事件（事件中心一次序列化后复用，避免重复序列化）。
    /// 有界队列满时丢弃非终止事件（限频 warn）；终止事件异步等待空间入队，确保不丢且排在已排队事件之后。
    pub(super) fn enqueue(&self, seq: i64, event_json: String, terminal: bool) {
        let item = JournalQueueItem::Record(JournalRecord {
            seq,
            event_json,
            created_at: now_iso(),
        });
        match self.tx.try_send(item) {
            Ok(()) => {}
            Err(mpsc::error::TrySendError::Full(item)) => {
                if terminal {
                    let tx = self.tx.clone();
                    let session_id = self.session_id.clone();
                    match tokio::runtime::Handle::try_current() {
                        Ok(handle) => {
                            let pending = Arc::clone(&self.pending_sends);
                            let join = handle.spawn(async move {
                                if tx.send(item).await.is_err() {
                                    tracing::warn!(
                                        "运行事件日志队列已关闭，终止事件未能落库（会话 {session_id}）"
                                    );
                                }
                            });
                            pending.lock().unwrap_or_else(|e| e.into_inner()).push(join);
                        }
                        Err(_) => {
                            tracing::error!(
                                "运行事件日志队列已满且无 Tokio 运行时，终止事件被丢弃（会话 {session_id}）"
                            );
                        }
                    }
                } else {
                    warn_journal_queue_full(&self.session_id);
                }
            }
            Err(mpsc::error::TrySendError::Closed(_)) => {}
        }
    }

    /// 等待此前入队的全部事件落库完成（屏障）：先等待因队列满而异步补发的终止事件入队，
    /// 再在队列尾部插入 Flush（`send().await` 保证排在其之前的所有记录之后）；
    /// writer 已退出时直接返回，避免调用方悬挂。
    pub(super) async fn flush(&self) {
        let pending = {
            let mut pending = self.pending_sends.lock().unwrap_or_else(|e| e.into_inner());
            std::mem::take(&mut *pending)
        };
        for join in pending {
            let _ = join.await;
        }
        let (ack_tx, ack_rx) = oneshot::channel();
        if self.tx.send(JournalQueueItem::Flush(ack_tx)).await.is_err() {
            return;
        }
        let _ = ack_rx.await;
    }

    /// 事件流正常收到终止事件后调用：该会话最近一轮已完成，不再参与重启重放。
    pub(super) fn clear_replay_candidate(&self) {
        clear_replay_candidate(&self.session_id);
    }

    /// 事件流未收到终止事件即结束（取消 / 异常）：标记为可重放，供随后 attach 读取日志。
    pub(super) fn mark_replay_candidate(&self) {
        register_replay_target(
            &self.session_id,
            ReplayTarget {
                pool: self.pool.clone(),
                run_id: self.run_id.clone(),
            },
        );
    }
}

/// 可重放会话 -> 连接池 / 运行标识 的进程内索引（重启后由启动恢复从数据库重新装载）。
#[derive(Clone)]
struct ReplayTarget {
    pool: SqlitePool,
    run_id: String,
}

fn replay_targets() -> &'static Mutex<HashMap<String, ReplayTarget>> {
    static TARGETS: OnceLock<Mutex<HashMap<String, ReplayTarget>>> = OnceLock::new();
    TARGETS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn register_replay_target(session_id: &str, target: ReplayTarget) {
    let mut map = replay_targets().lock().unwrap_or_else(|e| e.into_inner());
    map.insert(session_id.to_string(), target);
}

fn clear_replay_candidate(session_id: &str) {
    let mut map = replay_targets().lock().unwrap_or_else(|e| e.into_inner());
    map.remove(session_id);
}

/// 仅当会话当前重放目标仍指向指定 run 时清理，避免清理旧重放流时误删新一轮运行的目标。
fn clear_replay_candidate_if_run(session_id: &str, run_id: &str) {
    let mut map = replay_targets().lock().unwrap_or_else(|e| e.into_inner());
    if map
        .get(session_id)
        .is_some_and(|target| target.run_id == run_id)
    {
        map.remove(session_id);
    }
}

/// 清理会话在进程内的重放索引（会话 / 项目删除后调用，避免残留指向已删除会话的条目）。
pub(super) fn forget_session_journal_state(session_id: &str) {
    clear_replay_candidate(session_id);
}

fn replay_target(session_id: &str) -> Option<ReplayTarget> {
    let map = replay_targets().lock().unwrap_or_else(|e| e.into_inner());
    map.get(session_id).cloned()
}

/// 判断事件 JSON 是否为终止事件（`session_done` / `error`）。
fn event_json_is_terminal(event_json: &str) -> bool {
    serde_json::from_str::<serde_json::Value>(event_json)
        .ok()
        .and_then(|value| {
            value
                .get("type")
                .and_then(serde_json::Value::as_str)
                .map(str::to_string)
        })
        .map(|kind| kind == "session_done" || kind == "error")
        .unwrap_or(false)
}

/// 启动恢复：修剪各会话超量事件，并把最近一轮未收到终止事件的会话登记为可重放。
///
/// 以每会话最后写入的一行为准确定最新 run_id，只按该 run_id 的事件判断是否终止，
/// 并清理同一会话中其它旧 run 的残留事件，避免旧 run 残留行干扰重放。
pub(super) async fn recover_startup(pool: &SqlitePool) {
    // 修剪：一次聚合仅找出超过条数或字节预算的会话，避免对所有会话逐行调用窗口裁剪。
    match sqlx::query_scalar::<_, String>(
        "SELECT session_id FROM run_events GROUP BY session_id \
         HAVING COUNT(*) > ? OR SUM(length(CAST(event_json AS BLOB))) > ?",
    )
    .bind(MAX_RUN_JOURNAL_EVENTS)
    .bind(MAX_RUN_JOURNAL_BYTES)
    .fetch_all(pool)
    .await
    {
        Ok(sessions) => {
            for session_id in sessions {
                let result: Result<(), sqlx::Error> = async {
                    let mut tx = pool.begin().await?;
                    trim_session_events(
                        &mut tx,
                        &session_id,
                        MAX_RUN_JOURNAL_EVENTS,
                        MAX_RUN_JOURNAL_BYTES,
                    )
                    .await?;
                    tx.commit().await?;
                    Ok(())
                }
                .await;
                if let Err(err) = result {
                    tracing::warn!("启动时修剪会话 {session_id} 运行事件失败：{err}");
                }
            }
        }
        Err(err) => tracing::warn!("启动时读取会话运行事件失败：{err}"),
    }

    // 单次 CTE 找出各会话最新 run（按最后写入行 rowid 聚合），并集合式清理其它旧 run 的行。
    if let Err(err) = sqlx::query(
        "WITH latest_run AS ( \
            SELECT session_id, run_id FROM ( \
                SELECT session_id, run_id, \
                       ROW_NUMBER() OVER (PARTITION BY session_id ORDER BY rowid DESC) AS rn \
                FROM run_events \
            ) WHERE rn = 1 \
         ) \
         DELETE FROM run_events \
         WHERE NOT EXISTS ( \
            SELECT 1 FROM latest_run \
            WHERE latest_run.session_id = run_events.session_id \
              AND latest_run.run_id = run_events.run_id \
         )",
    )
    .execute(pool)
    .await
    {
        tracing::warn!("启动时清理旧 run 残留事件失败：{err}");
    }

    // 一次聚合取每个会话最新 run 的最新事件，避免相关子查询逐行 MAX(rowid) 造成 O(N²)。
    let rows = match sqlx::query_as::<_, (String, String, Option<String>)>(
        "WITH latest_run AS ( \
            SELECT session_id, run_id FROM ( \
                SELECT session_id, run_id, \
                       ROW_NUMBER() OVER (PARTITION BY session_id ORDER BY rowid DESC) AS rn \
                FROM run_events \
            ) WHERE rn = 1 \
         ), \
         latest_event AS ( \
            SELECT r.session_id, r.run_id, r.event_json, \
                   ROW_NUMBER() OVER (PARTITION BY r.session_id ORDER BY r.seq DESC) AS event_rn \
            FROM run_events r \
            JOIN latest_run lr \
              ON lr.session_id = r.session_id AND lr.run_id = r.run_id \
         ) \
         SELECT session_id, run_id, event_json \
         FROM latest_event WHERE event_rn = 1",
    )
    .fetch_all(pool)
    .await
    {
        Ok(rows) => rows,
        Err(err) => {
            tracing::warn!("启动时读取运行事件失败：{err}");
            return;
        }
    };
    for (session_id, run_id, latest_event) in rows {
        let is_terminal = latest_event
            .as_deref()
            .map(event_json_is_terminal)
            .unwrap_or(false);
        if latest_event.is_none() || is_terminal {
            clear_replay_candidate(&session_id);
        } else {
            register_replay_target(
                &session_id,
                ReplayTarget {
                    pool: pool.clone(),
                    run_id,
                },
            );
        }
    }
}

/// 日志重放流类型：装箱事件流，便于 async 查询后返回。
pub(super) type JournalReplayStream =
    std::pin::Pin<Box<dyn Stream<Item = EngineEvent> + Send + 'static>>;

/// 分页读取指定 run 在 `after_seq` 之后的一批事件（按 seq 升序）。
async fn fetch_journal_page(
    pool: &SqlitePool,
    session_id: &str,
    run_id: &str,
    after_seq: i64,
    limit: i64,
) -> Result<Vec<(i64, String)>, sqlx::Error> {
    sqlx::query_as(
        "SELECT seq, event_json FROM run_events \
         WHERE session_id = ? AND run_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?",
    )
    .bind(session_id)
    .bind(run_id)
    .bind(after_seq)
    .bind(limit)
    .fetch_all(pool)
    .await
}

/// 在 attach 路径尝试返回内存事件中心之外的日志重放流（仅当存在未完成运行的可重放日志时）。
///
/// 按 seq 分页读取 `run_events`（按该会话最新 run 过滤），按游标（仅当客户端 `run` 与
/// `stored_run_id` 一致且提供 `after` 时）把 `seq <= after` 的解码事件作为 warmup 返回，
/// 其余事件带 `StreamCursor` 作为重放流，最后发 `ReplayComplete`。
/// 若目标存在但没有任何可解码事件，返回 `None`（路由回退 204），避免客户端收到空流。
pub(super) async fn attach_journal_replay(
    session_id: &str,
    after: Option<u64>,
    client_run_id: Option<&str>,
) -> Option<(Vec<EngineEvent>, JournalReplayStream, String)> {
    let target = replay_target(session_id)?;
    let stored_run_id = target.run_id.clone();
    // 游标只在同一 run 内有效：客户端 run 与 stored_run_id 不一致时忽略 after 从头重放。
    let skip_after = match (client_run_id, after) {
        (Some(client), Some(after)) if client == stored_run_id.as_str() => Some(after),
        _ => None,
    };
    let pool = target.pool.clone();
    let mut last_seq = i64::MIN;
    let mut warmup = Vec::new();
    let mut buffered: Vec<(u64, Option<EngineEvent>)> = Vec::new();
    let mut saw_valid = false;
    let mut warmup_complete = skip_after.is_none();
    // 扫描分页直到读完游标前的全部 warmup 并至少读到一条可解码事件（或全部扫描完毕），
    // 从而在无有效事件时返回 None，同时避免一次性加载全部重放事件。
    loop {
        let rows = match fetch_journal_page(
            &pool,
            session_id,
            &stored_run_id,
            last_seq,
            REPLAY_PAGE_SIZE,
        )
        .await
        {
            Ok(rows) => rows,
            Err(err) => {
                tracing::warn!("读取会话 {session_id} 运行事件失败：{err}");
                break;
            }
        };
        let page_len = rows.len();
        if page_len == 0 {
            break;
        }
        for (seq, event_json) in rows {
            last_seq = last_seq.max(seq);
            let seq_u64 = seq.max(0) as u64;
            let decoded = match decode_journal_event(&event_json) {
                Ok(event) => {
                    saw_valid = true;
                    Some(event)
                }
                Err(err) => {
                    tracing::warn!("跳过无法解析的运行事件（会话 {session_id}，seq {seq}）：{err}");
                    None
                }
            };
            if let Some(after) = skip_after {
                if seq_u64 <= after {
                    if let Some(event) = decoded {
                        warmup.push(event);
                    }
                    continue;
                }
                warmup_complete = true;
            }
            buffered.push((seq_u64, decoded));
        }
        if page_len < REPLAY_PAGE_SIZE as usize || (saw_valid && warmup_complete) {
            break;
        }
    }
    if !saw_valid {
        tracing::warn!("会话 {session_id} 存在可重放目标但没有任何有效运行事件，跳过重放");
        return None;
    }
    let replay_session = session_id.to_string();
    let replay_run_id = stored_run_id.clone();
    let stream: JournalReplayStream = Box::pin(stream! {
        for (seq_u64, event) in buffered {
            if let Some(event) = event {
                yield event;
            }
            yield EngineEvent::StreamCursor {
                index: seq_u64,
                run_id: replay_run_id.clone(),
            };
        }
        loop {
            let rows = match fetch_journal_page(
                &pool,
                &replay_session,
                &replay_run_id,
                last_seq,
                REPLAY_PAGE_SIZE,
            )
            .await
            {
                Ok(rows) => rows,
                Err(err) => {
                    tracing::warn!("读取会话 {replay_session} 运行事件失败：{err}");
                    break;
                }
            };
            let page_len = rows.len();
            if page_len == 0 {
                break;
            }
            for (seq, event_json) in rows {
                last_seq = last_seq.max(seq);
                let seq_u64 = seq.max(0) as u64;
                match decode_journal_event(&event_json) {
                    Ok(event) => yield event,
                    Err(err) => {
                        tracing::warn!("跳过无法解析的运行事件（会话 {replay_session}，seq {seq}）：{err}");
                    }
                }
                yield EngineEvent::StreamCursor {
                    index: seq_u64,
                    run_id: replay_run_id.clone(),
                };
            }
            if page_len < REPLAY_PAGE_SIZE as usize {
                break;
            }
        }
        // 重放完成：清理该会话的重放目标（仅当仍指向本次 run），保留 run_events 供排查 /
        // 新 run reset 清理；完成后二次 attach 在无活动运行时回退 204。
        clear_replay_candidate_if_run(&replay_session, &replay_run_id);
        yield EngineEvent::ReplayComplete;
    });
    Some((warmup, stream, stored_run_id))
}

// ===== 事件 JSON 反序列化（直接使用 models::EngineEvent 的 Deserialize 派生） =====

fn decode_journal_event(event_json: &str) -> Result<EngineEvent, serde_json::Error> {
    serde_json::from_str(event_json)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::str::FromStr;

    use sqlx::sqlite::{SqliteConnectOptions, SqlitePoolOptions};

    use crate::models::{
        AttachmentMeta, EngineEvent, FileArtifact, Message, ProcessStep, RunRecord, Task,
        WriteApproval,
    };

    async fn journal_pool_for(session_id: &str) -> SqlitePool {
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
            "INSERT INTO projects (id, name, description, created_at, updated_at) VALUES ('prj_j', 'j', '', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')",
        )
        .execute(&pool)
        .await
        .expect("insert project");
        add_journal_session(&pool, session_id).await;
        pool
    }

    async fn add_journal_session(pool: &SqlitePool, session_id: &str) {
        sqlx::query(
            "INSERT INTO sessions (id, project_id, title, status, created_at, updated_at) VALUES (?, 'prj_j', 'j', 'idle', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')",
        )
        .bind(session_id)
        .execute(pool)
        .await
        .expect("insert session");
    }

    #[test]
    fn journal_event_round_trips_all_payload_variants() {
        let now = "2026-01-01T00:00:00Z".to_string();
        let events = vec![
            EngineEvent::SessionStatus {
                session_id: "ses_j".into(),
                status: "running".into(),
            },
            EngineEvent::SessionTitle {
                session_id: "ses_j".into(),
                title: "标题".into(),
                source: "mock".into(),
            },
            EngineEvent::MessageStart {
                message: Message {
                    id: "msg_1".into(),
                    session_id: "ses_j".into(),
                    seq: 1,
                    role: "agent".into(),
                    agent_id: Some("lead".into()),
                    content: "正文".into(),
                    status: "streaming".into(),
                    kind: Some("normal".into()),
                    task_ref: None,
                    run_ref: Some("run_1".into()),
                    question: Some(serde_json::json!({ "status": "waiting" })),
                    assignment: None,
                    tools: None,
                    segments: None,
                    parent_ref: None,
                    created_at: now.clone(),
                    attachments: vec![AttachmentMeta {
                        id: "att_1".into(),
                        session_id: "ses_j".into(),
                        message_id: Some("msg_1".into()),
                        filename: "a.txt".into(),
                        mime: "text/plain".into(),
                        size_bytes: 3,
                        materialized_path: None,
                        created_at: now.clone(),
                    }],
                },
            },
            EngineEvent::MessageDelta {
                message_id: "msg_1".into(),
                delta: "增量".into(),
            },
            EngineEvent::ThinkingDelta {
                message_id: "msg_1".into(),
                delta: "思考".into(),
            },
            EngineEvent::MessageEnd {
                message_id: "msg_1".into(),
                kind: Some("normal".into()),
            },
            EngineEvent::QuestionUpdate {
                message_id: "msg_1".into(),
                question: serde_json::json!({ "status": "answered" }),
            },
            EngineEvent::AssignmentUpdate {
                message_id: "msg_1".into(),
                assignment: serde_json::json!({ "status": "done" }),
            },
            EngineEvent::ToolUpdate {
                message_id: "msg_1".into(),
                tool: serde_json::json!({ "id": "tool_1" }),
            },
            EngineEvent::WriteApprovalUpdate {
                approval: WriteApproval {
                    id: "appr_1".into(),
                    session_id: "ses_j".into(),
                    message_id: Some("msg_1".into()),
                    tool_id: Some("tool_1".into()),
                    tool_name: "write_file".into(),
                    agent_id: "coder".into(),
                    path: "a.txt".into(),
                    change_type: "create".into(),
                    old_content: String::new(),
                    new_content: "abc".into(),
                    diff: "+abc".into(),
                    status: "pending".into(),
                    reason: String::new(),
                    requested_at: now.clone(),
                    decided_at: None,
                    decided_by: String::new(),
                },
            },
            EngineEvent::StepUpdate {
                step: ProcessStep {
                    id: "stp_1".into(),
                    session_id: "ses_j".into(),
                    seq: 1,
                    key: "decompose".into(),
                    title: "拆解".into(),
                    detail: "d".into(),
                    agent_id: "lead".into(),
                    status: "pending".into(),
                    created_at: now.clone(),
                    updated_at: now.clone(),
                },
            },
            EngineEvent::TaskUpdate {
                task: Task {
                    id: "tsk_1".into(),
                    session_id: "ses_j".into(),
                    seq: 1,
                    title: "任务".into(),
                    description: "d".into(),
                    assignee_agent_id: "coder".into(),
                    status: "pending".into(),
                    result: None,
                    created_at: now.clone(),
                    updated_at: now.clone(),
                },
            },
            EngineEvent::FileCreated {
                file: FileArtifact {
                    id: "fil_1".into(),
                    session_id: "ses_j".into(),
                    task_id: None,
                    agent_id: None,
                    name: "a.md".into(),
                    path: "a.md".into(),
                    language: "markdown".into(),
                    size_bytes: 0,
                    summary: String::new(),
                    content: String::new(),
                    status: "streaming".into(),
                    created_at: now.clone(),
                },
            },
            EngineEvent::FileDelta {
                file_id: "fil_1".into(),
                delta: "x".into(),
            },
            EngineEvent::FileUpdate {
                file: FileArtifact {
                    id: "fil_1".into(),
                    session_id: "ses_j".into(),
                    task_id: None,
                    agent_id: None,
                    name: "a.md".into(),
                    path: "a.md".into(),
                    language: "markdown".into(),
                    size_bytes: 1,
                    summary: String::new(),
                    content: "x".into(),
                    status: "done".into(),
                    created_at: now.clone(),
                },
            },
            EngineEvent::EditorOpen {
                session_id: "ses_j".into(),
                file_id: "fil_1".into(),
            },
            EngineEvent::RunStarted {
                run: RunRecord {
                    id: "run_1".into(),
                    session_id: "ses_j".into(),
                    file_id: None,
                    command: "echo".into(),
                    status: "running".into(),
                    output: String::new(),
                    exit_code: None,
                    container_id: None,
                    runtime: "simulated".into(),
                    created_at: now.clone(),
                    finished_at: None,
                },
            },
            EngineEvent::RunOutput {
                run_id: "run_1".into(),
                stream: "stdout".into(),
                delta: "hi".into(),
            },
            EngineEvent::RunFinished {
                run: RunRecord {
                    id: "run_1".into(),
                    session_id: "ses_j".into(),
                    file_id: None,
                    command: "echo".into(),
                    status: "success".into(),
                    output: "hi".into(),
                    exit_code: Some(0),
                    container_id: None,
                    runtime: "simulated".into(),
                    created_at: now.clone(),
                    finished_at: Some(now.clone()),
                },
            },
            EngineEvent::TerminalOutput {
                session_id: "ses_j".into(),
                stream: "stdout".into(),
                delta: "ok".into(),
            },
            EngineEvent::TerminalDone {
                session_id: "ses_j".into(),
                command: "echo".into(),
                exit_code: 0,
            },
            EngineEvent::Warning {
                message: "warn".into(),
            },
            EngineEvent::Error {
                message: "err".into(),
                session_id: Some("ses_j".into()),
            },
            EngineEvent::SessionDone {
                session_id: "ses_j".into(),
            },
        ];
        for event in events {
            let json = serde_json::to_string(&event).expect("serialize event");
            let decoded = decode_journal_event(&json).expect("decode event");
            let reencoded = serde_json::to_string(&decoded).expect("re-encode event");
            assert_eq!(
                reencoded,
                json,
                "round-trip mismatch for {}",
                event.event_name()
            );
        }
    }

    #[tokio::test]
    async fn journal_writer_persists_in_sequence_and_trims_to_limit() {
        let sid = "ses_j_writer_trim";
        let pool = journal_pool_for(sid).await;
        let journal = RunJournal::start(pool.clone(), sid.into(), "run_j".into());
        let total = MAX_RUN_JOURNAL_EVENTS + 12;
        for seq in 1..=total {
            let event_json = serde_json::to_string(&EngineEvent::Warning {
                message: format!("w{seq}"),
            })
            .expect("serialize event");
            journal.enqueue(seq, event_json, false);
        }
        drop(journal);

        let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(5);
        loop {
            let (count, max_seq, min_seq): (i64, i64, i64) = sqlx::query_as(
                "SELECT COUNT(*), COALESCE(MAX(seq), 0), COALESCE(MIN(seq), 0) FROM run_events WHERE session_id = ?",
            )
            .bind(sid)
            .fetch_one(&pool)
            .await
            .expect("query journal");
            if max_seq == total {
                assert_eq!(count, MAX_RUN_JOURNAL_EVENTS);
                assert_eq!(min_seq, total - MAX_RUN_JOURNAL_EVENTS + 1);
                let first: (String,) = sqlx::query_as(
                    "SELECT event_json FROM run_events WHERE session_id = ? AND seq = ?",
                )
                .bind(sid)
                .bind(min_seq)
                .fetch_one(&pool)
                .await
                .expect("query first retained");
                assert!(first.0.contains(&format!("w{min_seq}")));
                break;
            }
            assert!(
                tokio::time::Instant::now() < deadline,
                "journal writer did not finish in time"
            );
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
    }

    #[test]
    fn terminal_event_detection_matches_session_done_and_error() {
        assert!(event_json_is_terminal(
            r#"{"type":"session_done","session_id":"s"}"#
        ));
        assert!(event_json_is_terminal(r#"{"type":"error","message":"x"}"#));
        assert!(!event_json_is_terminal(
            r#"{"type":"warning","message":"x"}"#
        ));
        assert!(!event_json_is_terminal("not json"));
    }
    async fn insert_journal_row(
        pool: &SqlitePool,
        session_id: &str,
        seq: i64,
        run_id: &str,
        event_json: &str,
    ) {
        sqlx::query(
            "INSERT INTO run_events (session_id, seq, run_id, event_json, created_at) \
             VALUES (?, ?, ?, ?, '2026-01-01T00:00:00Z')",
        )
        .bind(session_id)
        .bind(seq)
        .bind(run_id)
        .bind(event_json)
        .execute(pool)
        .await
        .expect("insert run event");
    }

    #[tokio::test]
    async fn journal_trim_respects_byte_budget_and_keeps_latest_event() {
        let sid = "ses_j_trim_bytes";
        let pool = journal_pool_for(sid).await;
        let event_json = serde_json::to_string(&EngineEvent::Warning {
            message: "x".repeat(100),
        })
        .expect("serialize event");
        let row_bytes = event_json.len() as i64;
        for seq in 1..=5 {
            insert_journal_row(&pool, sid, seq, "run_bytes", &event_json).await;
        }

        // 字节预算只够保留最新 2 条：裁剪最旧 3 条。
        let mut tx = pool.begin().await.expect("begin tx");
        trim_session_events(&mut tx, sid, 1000, row_bytes * 2 + 1)
            .await
            .expect("trim by bytes");
        tx.commit().await.expect("commit trim");
        let seqs: Vec<i64> =
            sqlx::query_scalar("SELECT seq FROM run_events WHERE session_id = ? ORDER BY seq")
                .bind(sid)
                .fetch_all(&pool)
                .await
                .expect("query seqs");
        assert_eq!(seqs, vec![4, 5]);

        // 即使最新单条超过预算也至少保留最新 1 条。
        let mut tx = pool.begin().await.expect("begin tx");
        trim_session_events(&mut tx, sid, 1000, row_bytes / 2)
            .await
            .expect("trim to single latest");
        tx.commit().await.expect("commit trim");
        let seqs: Vec<i64> =
            sqlx::query_scalar("SELECT seq FROM run_events WHERE session_id = ? ORDER BY seq")
                .bind(sid)
                .fetch_all(&pool)
                .await
                .expect("query seqs");
        assert_eq!(seqs, vec![5]);
    }

    #[tokio::test]
    async fn journal_trim_by_count_keeps_latest_rows_when_seq_has_gaps() {
        let sid = "ses_j_trim_gaps";
        let pool = journal_pool_for(sid).await;
        // seq 存在空洞（如队列满丢弃事件）：旧实现按 MAX(seq)-max_events 会过度裁剪。
        let seqs = [1i64, 2, 3, 100, 101];
        for seq in seqs {
            let event_json = serde_json::to_string(&EngineEvent::Warning {
                message: format!("gap{seq}"),
            })
            .expect("serialize event");
            insert_journal_row(&pool, sid, seq, "run_gaps", &event_json).await;
        }
        let mut tx = pool.begin().await.expect("begin tx");
        trim_session_events(&mut tx, sid, 3, MAX_RUN_JOURNAL_BYTES)
            .await
            .expect("trim by count");
        tx.commit().await.expect("commit trim");
        let retained: Vec<i64> =
            sqlx::query_scalar("SELECT seq FROM run_events WHERE session_id = ? ORDER BY seq ASC")
                .bind(sid)
                .fetch_all(&pool)
                .await
                .expect("query seqs");
        assert_eq!(retained, vec![3, 100, 101]);
    }

    #[tokio::test]
    async fn replay_completion_clears_only_matching_run_target() {
        use futures_util::StreamExt;

        let sid = "ses_j_replay_clear_same_run";
        let pool = journal_pool_for(sid).await;
        for seq in 1..=2 {
            let event_json = serde_json::to_string(&EngineEvent::Warning {
                message: format!("c{seq}"),
            })
            .expect("serialize event");
            insert_journal_row(&pool, sid, seq, "run_old_target", &event_json).await;
        }
        register_replay_target(
            sid,
            ReplayTarget {
                pool: pool.clone(),
                run_id: "run_old_target".into(),
            },
        );
        let (_warmup, stream, _) = attach_journal_replay(sid, None, None)
            .await
            .expect("replay target present");
        // 重放流尚未消费完前，新一轮运行已登记同会话的新 run 目标。
        register_replay_target(
            sid,
            ReplayTarget {
                pool: pool.clone(),
                run_id: "run_new_target".into(),
            },
        );
        let mut stream = Box::pin(stream);
        while let Some(event) = stream.next().await {
            if matches!(event, EngineEvent::ReplayComplete) {
                break;
            }
        }
        // 旧重放流收尾只能清理自己对应的 run，不得误清新 run 的目标。
        let target = replay_target(sid).expect("new run target must be preserved");
        assert_eq!(target.run_id, "run_new_target");
        clear_replay_candidate(sid);
    }

    #[tokio::test]
    async fn journal_replay_pages_through_events_and_preserves_cursor_semantics() {
        use futures_util::StreamExt;

        let sid = "ses_j_replay_pages";
        let pool = journal_pool_for(sid).await;
        let total = REPLAY_PAGE_SIZE * 2 + 3;
        for seq in 1..=total {
            let event_json = serde_json::to_string(&EngineEvent::Warning {
                message: format!("p{seq}"),
            })
            .expect("serialize event");
            insert_journal_row(&pool, sid, seq, "run_paged", &event_json).await;
        }
        register_replay_target(
            sid,
            ReplayTarget {
                pool: pool.clone(),
                run_id: "run_paged".into(),
            },
        );

        // 带游标：seq <= after 进入 warmup，其余分页重放并依次附带 StreamCursor。
        let (warmup, stream, run_id) = attach_journal_replay(sid, Some(4), Some("run_paged"))
            .await
            .expect("replay target present");
        assert_eq!(run_id, "run_paged");
        assert_eq!(warmup.len(), 4);
        assert!(matches!(
            &warmup[0],
            EngineEvent::Warning { message } if message == "p1"
        ));
        let mut stream = Box::pin(stream);
        let mut messages = Vec::new();
        let mut cursors = Vec::new();
        loop {
            match stream.next().await.expect("replay event") {
                EngineEvent::Warning { message } => messages.push(message),
                EngineEvent::StreamCursor { index, run_id } => {
                    assert_eq!(run_id, "run_paged");
                    cursors.push(index);
                }
                EngineEvent::ReplayComplete => break,
                other => panic!("unexpected replay event: {other:?}"),
            }
        }
        assert_eq!(messages.len(), (total - 4) as usize);
        assert_eq!(messages.first().map(String::as_str), Some("p5"));
        assert_eq!(messages.last(), Some(&format!("p{total}")));
        assert_eq!(cursors.len(), (total - 4) as usize);
        assert_eq!(cursors.first().copied(), Some(5));
        assert_eq!(cursors.last().copied(), Some(total as u64));

        // 首次重放完成后清理该会话的重放目标：二次 attach 返回 None，但 run_events 行保留。
        assert!(
            attach_journal_replay(sid, None, None).await.is_none(),
            "completed replay must clear the replay target for subsequent attaches"
        );
        let retained: i64 =
            sqlx::query_scalar("SELECT COUNT(*) FROM run_events WHERE session_id = ?")
                .bind(sid)
                .fetch_one(&pool)
                .await
                .expect("count retained rows");
        assert_eq!(
            retained, total,
            "journal rows must be retained after replay"
        );

        // 重新登记目标验证：客户端 run 不一致时忽略 after，从头重放全部事件。
        register_replay_target(
            sid,
            ReplayTarget {
                pool: pool.clone(),
                run_id: "run_paged".into(),
            },
        );
        let (warmup, stream, _) = attach_journal_replay(sid, Some(4), Some("run_other"))
            .await
            .expect("replay target present");
        assert!(warmup.is_empty());
        let mut stream = Box::pin(stream);
        let mut replayed = 0usize;
        while let Some(event) = stream.next().await {
            match event {
                EngineEvent::Warning { .. } => replayed += 1,
                EngineEvent::StreamCursor { .. } => {}
                EngineEvent::ReplayComplete => break,
                other => panic!("unexpected replay event: {other:?}"),
            }
        }
        assert_eq!(replayed, total as usize);
        clear_replay_candidate(sid);
    }

    #[tokio::test]
    async fn attach_journal_replay_returns_none_when_target_has_no_valid_events() {
        let empty_sid = "ses_j_replay_empty";
        let invalid_sid = "ses_j_replay_invalid";
        let pool = journal_pool_for(empty_sid).await;
        add_journal_session(&pool, invalid_sid).await;
        // 目标存在但没有任何事件行。
        register_replay_target(
            empty_sid,
            ReplayTarget {
                pool: pool.clone(),
                run_id: "run_empty".into(),
            },
        );
        assert!(attach_journal_replay(empty_sid, None, None).await.is_none());
        clear_replay_candidate(empty_sid);

        // 目标存在但全部事件无法解码。
        for seq in 1..=3 {
            insert_journal_row(&pool, invalid_sid, seq, "run_invalid", "{not-json").await;
        }
        register_replay_target(
            invalid_sid,
            ReplayTarget {
                pool: pool.clone(),
                run_id: "run_invalid".into(),
            },
        );
        assert!(
            attach_journal_replay(invalid_sid, None, None)
                .await
                .is_none()
        );
        clear_replay_candidate(invalid_sid);
    }

    #[tokio::test]
    async fn journal_bounded_queue_drops_non_terminal_without_blocking_and_keeps_terminal() {
        let sid = "ses_j_bounded_queue";
        let pool = journal_pool_for(sid).await;
        // 占住唯一连接，阻塞 writer 的初始保留量查询与落库，从而确定性地填满小容量队列。
        let conn = pool.acquire().await.expect("hold sqlite connection");
        let journal = RunJournal::start_with_capacity(pool.clone(), sid.into(), "run_q".into(), 2);
        for seq in 1..=10 {
            let json = serde_json::to_string(&EngineEvent::Warning {
                message: format!("drop{seq}"),
            })
            .expect("serialize warning");
            journal.enqueue(seq, json, false);
        }
        let terminal_json = serde_json::to_string(&EngineEvent::SessionDone {
            session_id: sid.into(),
        })
        .expect("serialize terminal");
        journal.enqueue(11, terminal_json, true);
        // 释放连接后 Flush 必须等待队列排空及终止事件异步补发入队，且屏障返回时事件已落库。
        drop(conn);
        tokio::time::timeout(std::time::Duration::from_secs(5), journal.flush())
            .await
            .expect("flush must not hang with bounded queue");
        let rows: Vec<(i64, String)> = sqlx::query_as(
            "SELECT seq, event_json FROM run_events WHERE session_id = ? ORDER BY seq",
        )
        .bind(sid)
        .fetch_all(&pool)
        .await
        .expect("query journal rows");
        let last = rows.last().expect("journal should contain terminal event");
        assert_eq!(
            last.0, 11,
            "terminal event must be ordered after queued events"
        );
        assert!(
            last.1.contains("\"type\":\"session_done\""),
            "terminal event must not be dropped: {}",
            last.1
        );
        assert!(
            rows.len() <= 4,
            "bounded queue must cap in-flight records, got {}",
            rows.len()
        );
    }

    #[tokio::test]
    async fn journal_flush_barrier_persists_preceding_events_before_returning() {
        let sid = "ses_j_flush_barrier";
        let pool = journal_pool_for(sid).await;
        let journal = RunJournal::start(pool.clone(), sid.into(), "run_f".into());
        for seq in 1..=8 {
            let json = serde_json::to_string(&EngineEvent::Warning {
                message: format!("f{seq}"),
            })
            .expect("serialize warning");
            journal.enqueue(seq, json, false);
        }
        journal.flush().await;
        let (count, max_seq): (i64, i64) = sqlx::query_as(
            "SELECT COUNT(*), COALESCE(MAX(seq), 0) FROM run_events WHERE session_id = ?",
        )
        .bind(sid)
        .fetch_one(&pool)
        .await
        .expect("query journal");
        assert_eq!(count, 8, "flush must persist all preceding events");
        assert_eq!(max_seq, 8);
    }
}
