use std::str::FromStr;
use std::sync::{Arc, Mutex};

use sqlx::SqlitePool;
use sqlx::sqlite::{SqliteConnectOptions, SqlitePoolOptions};

use super::*;
use crate::orchestrator::RunContext;

async fn streaming_test_pool() -> SqlitePool {
    streaming_test_pool_with_url("sqlite::memory:", 1).await
}

/// 并发测试使用共享缓存内存库与多连接，贴近生产连接池，避免单连接轮询造成偶发非交错。
async fn streaming_test_pool_shared() -> SqlitePool {
    streaming_test_pool_with_url(
        "sqlite:file:flow_parallel_interleaved?mode=memory&cache=shared",
        4,
    )
    .await
}

async fn streaming_test_pool_with_url(url: &str, max_connections: u32) -> SqlitePool {
    let options = SqliteConnectOptions::from_str(url)
        .expect("valid sqlite url")
        .create_if_missing(true)
        .foreign_keys(true);
    let pool = SqlitePoolOptions::new()
        .max_connections(max_connections)
        .connect_with(options)
        .await
        .expect("connect in-memory sqlite");
    sqlx::migrate!("./migrations")
        .run(&pool)
        .await
        .expect("run migrations");
    sqlx::query(
        "INSERT INTO projects (id, name, description, created_at, updated_at) VALUES ('prj_t', 't', '', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')",
    )
    .execute(&pool)
    .await
    .expect("insert project");
    sqlx::query(
        "INSERT INTO sessions (id, project_id, title, status, created_at, updated_at) VALUES ('ses_t', 'prj_t', 't', 'idle', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')",
    )
    .execute(&pool)
    .await
    .expect("insert session");
    sqlx::query(
        "INSERT INTO tasks (id, session_id, seq, title, description, assignee_agent_id, status, created_at, updated_at) VALUES ('tsk_t', 'ses_t', 1, 't', 't', 'writer', 'pending', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')",
    )
    .execute(&pool)
    .await
    .expect("insert task");
    pool
}

fn test_context(pool: SqlitePool, cancel: watch::Receiver<bool>, delay_ms: u64) -> RunContext {
    RunContext::test_context(pool, delay_ms, cancel)
}

#[tokio::test]
async fn stream_file_stops_on_cancel_and_leaves_streaming_file_without_done_event() {
    let pool = streaming_test_pool().await;
    let (cancel_tx, cancel_rx) = watch::channel(false);
    let ctx = test_context(pool.clone(), cancel_rx, 20);
    let deliverable = mock::Deliverable {
        name: "调研报告.md".to_string(),
        path: "docs/调研报告.md".to_string(),
        summary: "调研结论".to_string(),
        content: "多智能体协作调研报告正文-".repeat(40),
    };

    // 收到首个 file_delta 后立即请求取消，模拟运行中被中断。
    let hub = Arc::clone(&ctx.hub);
    let watcher = tokio::spawn(async move {
        loop {
            let (events, _, _, _) = hub.snapshot();
            if events
                .iter()
                .any(|event| matches!(event, EngineEvent::FileDelta { .. }))
            {
                let _ = cancel_tx.send(true);
                return;
            }
            tokio::time::sleep(Duration::from_millis(2)).await;
        }
    });

    tokio::time::timeout(
        Duration::from_secs(3),
        ctx.stream_file("tsk_t", "writer", &deliverable),
    )
    .await
    .expect("stream_file must stop promptly after cancellation")
    .expect("stream_file result");
    watcher.await.expect("cancel watcher");

    let (events, _, _, _) = ctx.hub.snapshot();
    assert!(
        !events
            .iter()
            .any(|event| matches!(event, EngineEvent::FileUpdate { .. })),
        "cancelled stream must not emit file_update: {events:?}"
    );
    let deltas: Vec<String> = events
        .iter()
        .filter_map(|event| match event {
            EngineEvent::FileDelta { delta, .. } => Some(delta.clone()),
            _ => None,
        })
        .collect();
    assert!(
        !deltas.is_empty(),
        "expected at least one delta before cancellation"
    );
    assert!(
        deltas.len() < 100,
        "streaming must stop after cancellation, got {} deltas",
        deltas.len()
    );

    let files = repo::list_files(&pool, "ses_t").await.expect("list files");
    assert_eq!(files.len(), 1);
    assert_eq!(
        files[0].status, "streaming",
        "cancelled stream must leave the file streaming for recovery"
    );
    assert_eq!(
        files[0].content,
        deltas.concat(),
        "persisted streaming content must match emitted deltas"
    );
    let versions = repo::list_file_versions(&pool, &files[0].id)
        .await
        .expect("list versions");
    assert!(
        versions.is_empty(),
        "cancelled stream must not persist a done version: {versions:?}"
    );
}
#[tokio::test]
async fn mock_group_runs_first_round_tasks_concurrently_with_interleaved_deltas() {
    let pool = streaming_test_pool_shared().await;
    let (_tx, rx) = watch::channel(false);
    let mut ctx = test_context(pool.clone(), rx, 0);
    ctx.prompt = "帮我做一个多智能体协作工作台".to_string();
    let plans = mock::plan_from_prompt(&ctx.prompt);
    let exec_count = plans.len() - 1;
    // 条件同步：每个并行任务发出首个增量后在同一栅栏等待，确保所有任务先产生交错增量再继续收尾。
    ctx.stream_gate = Some(Arc::new(tokio::sync::Barrier::new(exec_count)));
    let now = now_iso();
    let mut tasks = Vec::new();
    for (i, plan) in plans.iter().take(exec_count).enumerate() {
        let task = Task {
            id: format!("tsk_exec_{i}"),
            session_id: "ses_t".to_string(),
            seq: (i + 2) as i64,
            title: plan.title.clone(),
            description: plan.description.clone(),
            assignee_agent_id: plan.agent.clone(),
            status: "pending".to_string(),
            result: None,
            created_at: now.clone(),
            updated_at: now.clone(),
        };
        repo::insert_task(&pool, &task).await.expect("insert task");
        tasks.push(task);
    }
    ctx.tasks = Mutex::new(tasks);
    let group: Vec<usize> = (0..exec_count).collect();
    let assigns: Vec<Option<Message>> = vec![None; exec_count];
    let mut exec_results = Vec::new();
    let cancelled = tokio::time::timeout(
        Duration::from_secs(10),
        run_exec_group(&ctx, &plans, &group, &assigns, &mut exec_results),
    )
    .await
    .expect("mock parallel group should finish promptly")
    .expect("mock parallel group result");
    assert!(!cancelled);
    assert_eq!(exec_results.len(), exec_count);

    let sub_message_ids: Vec<String> = {
        let tasks = ctx.tasks.lock().unwrap_or_else(|e| e.into_inner());
        let event_tasks: Vec<String> = tasks
            .iter()
            .take(exec_count)
            .map(|t| t.id.clone())
            .collect();
        let (events, _, _, _) = ctx.hub.snapshot();
        events
            .into_iter()
            .filter_map(|event| match event {
                EngineEvent::MessageStart { message }
                    if message
                        .task_ref
                        .as_ref()
                        .map(|id| event_tasks.contains(id))
                        .unwrap_or(false) =>
                {
                    Some(message.id)
                }
                _ => None,
            })
            .collect()
    };
    assert_eq!(sub_message_ids.len(), exec_count);

    let (events, _, _, _) = ctx.hub.snapshot();
    let first_end = events
        .iter()
        .position(|event| {
            matches!(event, EngineEvent::MessageEnd { message_id, .. } if sub_message_ids.contains(message_id))
        })
        .expect("subagent message_end emitted");
    let interleaved: HashSet<String> = events[..first_end]
        .iter()
        .filter_map(|event| match event {
            EngineEvent::MessageDelta { message_id, .. }
                if sub_message_ids.contains(message_id) =>
            {
                Some(message_id.clone())
            }
            _ => None,
        })
        .collect();
    assert!(
        interleaved.len() >= 2,
        "mock parallel tasks should interleave message deltas before any ends: {interleaved:?}"
    );
    {
        let tasks = ctx.tasks.lock().unwrap_or_else(|e| e.into_inner());
        assert!(tasks.iter().take(exec_count).all(|t| t.status == "done"));
    }
    let files = repo::list_files(&pool, "ses_t").await.expect("list files");
    assert_eq!(files.len(), exec_count);
    assert_eq!(
        files.iter().map(|f| f.path.as_str()).collect::<Vec<_>>(),
        plans
            .iter()
            .take(exec_count)
            .flat_map(|p| p.deliverables.iter().map(|d| d.path.as_str()))
            .collect::<Vec<_>>()
    );
}
