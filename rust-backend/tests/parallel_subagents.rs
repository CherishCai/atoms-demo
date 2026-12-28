//! 首轮子 Agent 并行执行测试：
//! - 真实模型模式按 `MAX_PARALLEL_SUBAGENTS` 有界并行调用（确定性计数证明同时在途调用数）；
//! - 演示模式并行输出时消息 / 事件生命周期自洽、最终排序稳定、文件按计划顺序创建；
//! - 取消并行中的首轮任务不会把任务 / 指派卡片标为 done，也不残留 streaming 消息；
//! - 并发事务下消息 seq 分配保持唯一。

mod common;

use std::str::FromStr;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

use adk_rust::prelude::{Content, Llm, LlmRequest, LlmResponse};
use axum::http::{Method, StatusCode};
use common::*;
use multiagent_backend::build_app;
use multiagent_backend::models::Message as DbMessage;
use multiagent_backend::repo;
use multiagent_backend::sandbox::Runtime;
use multiagent_backend::state::AppState;
use serde_json::{Value, json};
use sqlx::sqlite::{SqliteConnectOptions, SqlitePoolOptions};

fn join_text(content: &Content) -> String {
    content
        .parts
        .iter()
        .filter_map(|p| p.text())
        .collect::<Vec<_>>()
        .join("\n")
}

fn request_text(req: &LlmRequest, role: &str) -> String {
    req.contents
        .iter()
        .filter(|c| c.role == role)
        .map(join_text)
        .collect::<Vec<_>>()
        .join("\n")
}

fn text_response(text: &str) -> LlmResponse {
    LlmResponse {
        content: Some(Content::new("model").with_text(text)),
        partial: false,
        turn_complete: true,
        ..Default::default()
    }
}

fn stream_of(responses: Vec<LlmResponse>) -> adk_rust::LlmResponseStream {
    Box::pin(futures_util::stream::iter(responses.into_iter().map(Ok)))
}

fn plan_json() -> String {
    json!({
        "tasks": [
            {
                "agent": "research",
                "title": "调研需求",
                "description": "梳理目标与约束",
                "deliverable": { "path": "docs/research.md", "summary": "调研结论" }
            },
            {
                "agent": "writer",
                "title": "编写文档",
                "description": "整理使用说明",
                "deliverable": { "path": "docs/usage.md", "summary": "使用文档" }
            },
            {
                "agent": "coder",
                "title": "实现脚本",
                "description": "实现核心逻辑",
                "deliverable": { "path": "scripts/app.py", "summary": "核心脚本" }
            },
            {
                "agent": "reviewer",
                "title": "评审产出",
                "description": "核对质量与风险",
                "deliverable": { "path": "docs/review.md", "summary": "评审意见" }
            }
        ]
    })
    .to_string()
}

/// 可探测首轮子 Agent 同时在途模型调用数的 FakeLlm：
/// 首轮阶段调用先记录并自增计数，随后 `sleep` 让出执行权，确保并行调度时多个任务真正同时在途。
struct ProbeLlm {
    in_flight: AtomicUsize,
    max_in_flight: AtomicUsize,
    first_round_entered: AtomicUsize,
    block_forever: bool,
    stage_delay: Duration,
}

impl ProbeLlm {
    fn new(block_forever: bool) -> Self {
        Self {
            in_flight: AtomicUsize::new(0),
            max_in_flight: AtomicUsize::new(0),
            first_round_entered: AtomicUsize::new(0),
            block_forever,
            stage_delay: Duration::from_millis(30),
        }
    }

    fn max_in_flight(&self) -> usize {
        self.max_in_flight.load(Ordering::SeqCst)
    }

    fn entered(&self) -> usize {
        self.first_round_entered.load(Ordering::SeqCst)
    }
}

#[adk_rust::async_trait]
impl Llm for ProbeLlm {
    fn name(&self) -> &str {
        "probe-llm"
    }

    async fn generate_content(
        &self,
        req: LlmRequest,
        _stream: bool,
    ) -> adk_rust::Result<adk_rust::LlmResponseStream> {
        let system = request_text(&req, "system");
        let user = request_text(&req, "user");
        if system.contains("会话标题生成器") {
            return Ok(stream_of(vec![text_response("并行测试")]));
        }
        if system.contains("【需求澄清阶段】") {
            return Ok(stream_of(vec![text_response("可以开始拆解。")]));
        }
        if system.contains("【评审后的修复决策】") {
            return Ok(stream_of(vec![text_response(
                r#"{"action":"skip","note":"跳过修复"}"#,
            )]));
        }
        if system.contains("只输出一个 JSON 对象") {
            return Ok(stream_of(vec![text_response(&plan_json())]));
        }
        // 仅统计首轮调研 / 写作 / 编码任务（评审阶段不计入并行探测）。
        let is_first_round_exec =
            system.contains("你在首轮协作中负责") && !user.contains("请以「评审 Agent」");
        if is_first_round_exec {
            let current = self.in_flight.fetch_add(1, Ordering::SeqCst) + 1;
            self.max_in_flight.fetch_max(current, Ordering::SeqCst);
            self.first_round_entered.fetch_add(1, Ordering::SeqCst);
            if self.block_forever {
                std::future::pending::<()>().await;
                unreachable!("pending never resolves");
            }
            tokio::time::sleep(self.stage_delay).await;
            self.in_flight.fetch_sub(1, Ordering::SeqCst);
            return Ok(stream_of(vec![text_response("（并行阶段）已完成。")]));
        }
        if system.contains("你在首轮协作中负责") || system.contains("修复评审提出的问题")
        {
            return Ok(stream_of(vec![text_response("阶段完成。")]));
        }
        if system.contains("复检编码 Agent") {
            return Ok(stream_of(vec![text_response("复检通过。")]));
        }
        if system.contains("你当前负责产出文件") {
            let text = if system.contains("scripts/app.py") {
                "print('ok')\n".to_string()
            } else {
                "# 模型生成文档\n".to_string()
            };
            return Ok(stream_of(vec![text_response(&text)]));
        }
        Ok(stream_of(vec![text_response("完成。")]))
    }
}

async fn new_probe_app(limit: usize, block_forever: bool) -> (TestApp, Arc<ProbeLlm>) {
    let pool = test_pool().await;
    let mut config = test_config();
    config.llm_enabled = true;
    config.llm_model = "probe-model".to_string();
    config.max_parallel_subagents = limit;
    let llm = Arc::new(ProbeLlm::new(block_forever));
    let trait_llm: Arc<dyn Llm> = llm.clone();
    let state = AppState::new(pool.clone(), config, Some(trait_llm), Runtime::Simulated);
    (
        TestApp {
            app: build_app(state),
            pool,
        },
        llm,
    )
}

async fn setup_session(app: &axum::Router) -> String {
    let (status, _, body) = send(
        app,
        req_json(
            Method::POST,
            "/api/projects",
            &json!({ "name": "并行测试项目" }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let pid = str_field(&parse_json(&body), "id");
    let (status, _, body) = send(
        app,
        req_json(
            Method::POST,
            "/api/sessions",
            &json!({ "project_id": pid, "title": "并行测试" }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    str_field(&parse_json(&body), "id")
}

async fn run_first_turn(app: &axum::Router, sid: &str, prompt: &str) -> Vec<SseFrame> {
    let (status, _, body) = send(
        app,
        req_json(
            Method::POST,
            &format!("/api/sessions/{sid}/stream"),
            &json!({ "prompt": prompt }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    parse_sse(core::str::from_utf8(&body).unwrap())
}

#[tokio::test]
async fn llm_first_round_subagents_run_in_parallel_and_respect_concurrency_limit() {
    // 默认上限 4：3 个首轮任务应同时在途（确定性计数，不依赖脆弱耗时阈值）。
    let (t, llm) = new_probe_app(4, false).await;
    let sid = setup_session(&t.app).await;
    let frames = run_first_turn(&t.app, &sid, "帮我实现一个 Python 小工具").await;
    let names: Vec<String> = frames
        .iter()
        .map(|f| f.event.clone().unwrap_or_default())
        .collect();
    assert_eq!(names.last().map(String::as_str), Some("session_done"));
    assert!(
        !contains(&names, "warning"),
        "unexpected warning: {names:?}"
    );
    assert!(!contains(&names, "error"), "unexpected error: {names:?}");
    assert_eq!(
        llm.max_in_flight(),
        3,
        "all three independent first-round subagents should be in flight together"
    );
    assert_eq!(llm.entered(), 3);

    // 限制为 2：同时最多 2 个首轮任务在途，第三个等待前序完成。
    let (t2, llm2) = new_probe_app(2, false).await;
    let sid2 = setup_session(&t2.app).await;
    let frames2 = run_first_turn(&t2.app, &sid2, "帮我实现一个 Python 小工具").await;
    assert_eq!(
        frames2.last().and_then(|f| f.event.as_deref()),
        Some("session_done")
    );
    assert_eq!(
        llm2.max_in_flight(),
        2,
        "concurrency must be bounded by config"
    );

    // 限制为 1：保持串行。
    let (t3, llm3) = new_probe_app(1, false).await;
    let sid3 = setup_session(&t3.app).await;
    let frames3 = run_first_turn(&t3.app, &sid3, "帮我实现一个 Python 小工具").await;
    assert_eq!(
        frames3.last().and_then(|f| f.event.as_deref()),
        Some("session_done")
    );
    assert_eq!(llm3.max_in_flight(), 1, "limit=1 keeps sequential behavior");

    // 文件落库顺序按计划顺序稳定确定。
    let (_, _, body) = send(&t.app, req_get(&format!("/api/sessions/{sid}/files"))).await;
    let files = parse_json(&body);
    let paths: Vec<&str> = files
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|f| f["path"].as_str())
        .collect();
    assert_eq!(
        paths,
        vec![
            "docs/research.md",
            "docs/usage.md",
            "scripts/app.py",
            "docs/review.md"
        ]
    );
}

#[tokio::test]
async fn mock_parallel_first_round_keeps_event_lifecycles_and_order_consistent() {
    let pool = test_pool().await;
    let mut config = test_config();
    config.demo_delay_ms = 0;
    let state = AppState::new(pool.clone(), config, None, Runtime::Simulated);
    let app = build_app(state);
    let sid = setup_session(&app).await;
    let frames = run_first_turn(&app, &sid, "帮我做一个多智能体协作工作台").await;
    let names: Vec<String> = frames
        .iter()
        .map(|f| f.event.clone().unwrap_or_default())
        .collect();
    assert_eq!(names.last().map(String::as_str), Some("session_done"));
    assert!(
        !contains(&names, "warning"),
        "unexpected warning: {names:?}"
    );
    assert!(!contains(&names, "error"), "unexpected error: {names:?}");

    let (_, _, body) = send(&app, req_get(&format!("/api/sessions/{sid}/tasks"))).await;
    let tasks = parse_json(&body);
    let task_list = tasks.as_array().unwrap();
    assert_eq!(task_list.len(), 5);
    let first_round_tasks: Vec<&Value> = task_list.iter().take(3).collect();
    assert!(first_round_tasks.iter().all(|t| t["status"] == "done"));
    let task_ids: Vec<String> = first_round_tasks
        .iter()
        .map(|t| str_field(t, "id"))
        .collect();

    // 数据库消息：三个首轮子 Agent 消息按计划顺序分配连续 seq（先按序创建再并行执行）。
    let (_, _, body) = send(&app, req_get(&format!("/api/sessions/{sid}/messages"))).await;
    let messages = parse_json(&body);
    let msg_list = messages.as_array().unwrap();
    let mut sub_messages: Vec<(i64, &Value)> = msg_list
        .iter()
        .filter(|m| {
            m["role"] == "agent"
                && m["kind"] == "normal"
                && task_ids.iter().any(|id| m["task_ref"] == id.as_str())
        })
        .map(|m| (m["seq"].as_i64().unwrap(), m))
        .collect();
    sub_messages.sort_by_key(|(seq, _)| *seq);
    assert_eq!(sub_messages.len(), 3);
    let ordered_task_refs: Vec<&str> = sub_messages
        .iter()
        .map(|(_, m)| m["task_ref"].as_str().unwrap())
        .collect();
    assert_eq!(
        ordered_task_refs,
        task_ids.iter().map(String::as_str).collect::<Vec<_>>()
    );
    for (_, m) in &sub_messages {
        assert_eq!(m["status"], "done");
        assert!(!m["content"].as_str().unwrap_or("").is_empty());
    }

    // 流式事件生命周期自洽：每个子 Agent 消息 START 只出现一次、早于全部 DELTA、END 在最后且仅一次，
    // 消息与事件按 message_id 归属不串消息。
    for task_id in &task_ids {
        let msg = msg_list
            .iter()
            .find(|m| m["task_ref"] == task_id.as_str() && m["kind"] == "normal")
            .expect("sub agent message");
        let msg_id = str_field(msg, "id");
        let positions: Vec<usize> = frames
            .iter()
            .enumerate()
            .filter(|(_, f)| {
                matches!(
                    f.event.as_deref(),
                    Some("message_start" | "message_delta" | "message_end")
                ) && (f.data["message"]["id"] == msg_id.as_str()
                    || f.data["message_id"] == msg_id.as_str())
            })
            .map(|(i, _)| i)
            .collect();
        assert!(!positions.is_empty(), "missing events for message {msg_id}");
        let first = frames[positions[0]].event.as_deref();
        assert_eq!(
            first,
            Some("message_start"),
            "message {msg_id} must start first"
        );
        let last = frames[*positions.last().unwrap()].event.as_deref();
        assert_eq!(last, Some("message_end"), "message {msg_id} must end last");
        let start_count = positions
            .iter()
            .filter(|i| frames[**i].event.as_deref() == Some("message_start"))
            .count();
        let end_count = positions
            .iter()
            .filter(|i| frames[**i].event.as_deref() == Some("message_end"))
            .count();
        assert_eq!(start_count, 1, "message {msg_id} start must be unique");
        assert_eq!(end_count, 1, "message {msg_id} end must be unique");
        let deltas: String = positions
            .iter()
            .filter(|i| frames[**i].event.as_deref() == Some("message_delta"))
            .filter_map(|i| frames[*i].data["delta"].as_str())
            .collect();
        assert_eq!(
            deltas,
            msg["content"].as_str().unwrap_or(""),
            "persisted content must equal emitted deltas for {msg_id}"
        );
    }
    // 文件事件与落库顺序均按计划顺序稳定（research → writer → coder → reviewer）。
    let created_paths: Vec<String> = frames
        .iter()
        .filter(|f| f.event.as_deref() == Some("file_created"))
        .filter_map(|f| f.data["file"]["path"].as_str().map(str::to_string))
        .collect();
    assert_eq!(
        created_paths,
        vec![
            "docs/调研报告.md",
            "docs/协作方案说明.md",
            "rust-backend/src/models.rs",
            "docs/评审报告.md"
        ]
    );
    let (_, _, body) = send(&app, req_get(&format!("/api/sessions/{sid}/files"))).await;
    let files = parse_json(&body);
    let persisted_paths: Vec<&str> = files
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|f| f["path"].as_str())
        .collect();
    assert_eq!(
        persisted_paths,
        vec![
            "docs/调研报告.md",
            "docs/协作方案说明.md",
            "rust-backend/src/models.rs",
            "docs/评审报告.md"
        ]
    );
    assert!(
        files
            .as_array()
            .unwrap()
            .iter()
            .all(|f| f["status"] == "done" && !f["content"].as_str().unwrap_or("").is_empty())
    );
}

#[tokio::test]
async fn cancelling_parallel_first_round_tasks_does_not_mark_them_done() {
    let (t, llm) = new_probe_app(4, true).await;
    let sid = setup_session(&t.app).await;
    let app_for_stream = t.app.clone();
    let sid_for_stream = sid.clone();
    let handle = tokio::spawn(async move {
        send(
            &app_for_stream,
            req_json(
                Method::POST,
                &format!("/api/sessions/{sid_for_stream}/stream"),
                &json!({ "prompt": "帮我实现一个 Python 小工具" }),
            ),
        )
        .await
    });
    // 等待至少两个首轮子 Agent 已同时进入挂起的模型调用（确认确实在并行执行）。
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    while llm.entered() < 2 {
        assert!(
            tokio::time::Instant::now() < deadline,
            "expected parallel first-round model calls to start, got {}",
            llm.entered()
        );
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    let (status, _, _) = send(
        &t.app,
        req_json(
            Method::POST,
            &format!("/api/sessions/{sid}/interrupt"),
            &json!({}),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    let (status, _, body) = tokio::time::timeout(Duration::from_secs(5), handle)
        .await
        .expect("cancelled parallel run should stop promptly")
        .expect("stream task join");
    assert_eq!(status, StatusCode::OK);
    let frames = parse_sse(core::str::from_utf8(&body).unwrap());
    let names: Vec<String> = frames
        .iter()
        .map(|f| f.event.clone().unwrap_or_default())
        .collect();
    assert!(
        !contains(&names, "session_done"),
        "cancelled run must not finish"
    );
    assert!(
        !contains(&names, "file_created"),
        "cancelled before ensure deliverables must not create fallback files"
    );
    assert!(
        !frames.iter().any(|f| {
            f.event.as_deref() == Some("task_update") && f.data["task"]["status"] == "done"
        }),
        "cancelled parallel tasks must not emit done task_update: {names:?}"
    );
    assert!(
        !frames.iter().any(|f| {
            f.event.as_deref() == Some("assignment_update")
                && f.data["assignment"]["status"] == "done"
        }),
        "cancelled parallel assignments must not be closed as done: {names:?}"
    );

    let (_, _, body) = send(&t.app, req_get(&format!("/api/sessions/{sid}"))).await;
    assert_eq!(parse_json(&body)["status"], "idle");
    let (_, _, body) = send(&t.app, req_get(&format!("/api/sessions/{sid}/tasks"))).await;
    let tasks = parse_json(&body);
    let task_list = tasks.as_array().unwrap();
    assert_eq!(task_list.len(), 4);
    for task in task_list {
        assert_ne!(
            task["status"], "done",
            "cancelled first-round task must not be marked done: {tasks}"
        );
        assert!(
            task["result"].is_null(),
            "cancelled first-round task must not persist stale result: {tasks}"
        );
    }
    let (_, _, body) = send(&t.app, req_get(&format!("/api/sessions/{sid}/messages"))).await;
    let messages = parse_json(&body);
    let msg_list = messages.as_array().unwrap();
    let task_ids: std::collections::HashSet<String> =
        task_list.iter().map(|t| str_field(t, "id")).collect();
    let sub_messages: Vec<&Value> = msg_list
        .iter()
        .filter(|m| {
            m["task_ref"]
                .as_str()
                .map(|id| task_ids.contains(id))
                .unwrap_or(false)
                && m["kind"] == "normal"
        })
        .collect();
    assert_eq!(sub_messages.len(), 3);
    assert!(
        sub_messages.iter().all(|m| m["status"] == "error"),
        "cancelled subagent messages should be settled as error (not done): {messages}"
    );
    assert!(
        msg_list.iter().all(|m| m["status"] != "streaming"),
        "no streaming message left after cancellation: {messages}"
    );
    let assignments: Vec<&Value> = msg_list
        .iter()
        .filter(|m| m["kind"] == "assignment")
        .collect();
    assert_eq!(assignments.len(), 3);
    assert!(
        assignments
            .iter()
            .all(|m| m["assignment"]["status"] == "cancelled"),
        "cancelled assignments should be marked cancelled: {messages}"
    );
}

#[tokio::test]
async fn concurrent_message_seq_allocation_stays_unique_across_connections() {
    let unique = format!(
        "parallel_seq_test_{}_{}.db",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .expect("clock")
            .as_nanos()
    );
    let path = std::env::temp_dir().join(unique);
    let url = format!("sqlite://{}", path.display());
    let options = SqliteConnectOptions::from_str(&url)
        .expect("valid sqlite url")
        .create_if_missing(true)
        .foreign_keys(true)
        .journal_mode(sqlx::sqlite::SqliteJournalMode::Wal)
        .busy_timeout(Duration::from_secs(5));
    let pool = SqlitePoolOptions::new()
        .max_connections(6)
        .connect_with(options)
        .await
        .expect("connect file sqlite");
    sqlx::migrate!("./migrations")
        .run(&pool)
        .await
        .expect("run migrations");
    sqlx::query(
        "INSERT INTO projects (id, name, description, created_at, updated_at) VALUES ('prj_seq', 't', '', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')",
    )
    .execute(&pool)
    .await
    .expect("insert project");
    sqlx::query(
        "INSERT INTO sessions (id, project_id, title, status, created_at, updated_at) VALUES ('ses_seq', 'prj_seq', 't', 'idle', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')",
    )
    .execute(&pool)
    .await
    .expect("insert session");

    let mut handles = Vec::new();
    for i in 0..24 {
        let pool = pool.clone();
        handles.push(tokio::spawn(async move {
            let mut message = DbMessage {
                id: format!("msg_concurrent_{i}"),
                session_id: "ses_seq".to_string(),
                seq: 0,
                role: "agent".to_string(),
                agent_id: Some("coder".to_string()),
                content: format!("msg {i}"),
                status: "done".to_string(),
                kind: Some("normal".to_string()),
                task_ref: None,
                run_ref: None,
                question: None,
                assignment: None,
                tools: None,
                segments: None,
                parent_ref: None,
                attachments: Vec::new(),
                created_at: repo::now_iso(),
            };
            repo::insert_message_next_seq(&pool, &mut message)
                .await
                .expect("concurrent insert should not hit unique seq conflict");
            message.seq
        }));
    }
    let mut seqs = Vec::new();
    for handle in handles {
        seqs.push(handle.await.expect("task join"));
    }
    seqs.sort_unstable();
    assert_eq!(seqs, (1..=24).collect::<Vec<i64>>());
    let count = repo::list_messages(&pool, "ses_seq")
        .await
        .expect("list messages")
        .len();
    assert_eq!(count, 24);
    pool.close().await;
    let _ = std::fs::remove_file(&path);
    let _ = std::fs::remove_file(path.with_extension("db-wal"));
    let _ = std::fs::remove_file(path.with_extension("db-shm"));
}
