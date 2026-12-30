use std::collections::VecDeque;
use std::str::FromStr;
use std::sync::atomic::AtomicUsize;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use adk_rust::LlmResponseStream;
use adk_rust::ToolDeclarations;
use adk_rust::prelude::{Content, LlmRequest, LlmResponse, Part};
use sqlx::SqlitePool;
use sqlx::sqlite::{SqliteConnectOptions, SqlitePoolOptions};
use tokio::sync::{Notify, watch};

use super::*;
use crate::models::EngineEvent;

enum FakeItem {
    Text(&'static str),
    ToolCall(&'static str),
    Error(&'static str),
    Hang(Arc<Notify>),
}

enum FakeTurn {
    Stream(Vec<FakeItem>),
    GenerateError(&'static str),
}

struct FakeStreamLlm {
    turns: Mutex<VecDeque<FakeTurn>>,
}

impl FakeStreamLlm {
    fn new(turns: Vec<FakeTurn>) -> Self {
        Self {
            turns: Mutex::new(turns.into()),
        }
    }
}

#[adk_rust::async_trait]
impl Llm for FakeStreamLlm {
    fn name(&self) -> &str {
        "fake-stream-llm"
    }

    async fn generate_content(
        &self,
        _req: LlmRequest,
        _stream: bool,
    ) -> adk_rust::Result<LlmResponseStream> {
        let turn = self
            .turns
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .pop_front()
            .unwrap_or(FakeTurn::GenerateError("fake turn queue exhausted"));
        match turn {
            FakeTurn::GenerateError(message) => Err(adk_rust::AdkError::model(message)),
            FakeTurn::Stream(items) => {
                let stream: LlmResponseStream = Box::pin(async_stream::stream! {
                    for item in items {
                        match item {
                            FakeItem::Text(text) => yield Ok(LlmResponse {
                                content: Some(Content::new("model").with_text(text)),
                                partial: false,
                                turn_complete: true,
                                ..Default::default()
                            }),
                            FakeItem::ToolCall(name) => yield Ok(LlmResponse {
                                content: Some(Content {
                                    role: "model".to_string(),
                                    parts: vec![Part::FunctionCall {
                                        name: name.to_string(),
                                        args: serde_json::json!({}),
                                        id: Some("call_1".to_string()),
                                        thought_signature: None,
                                    }],
                                }),
                                partial: false,
                                turn_complete: false,
                                ..Default::default()
                            }),
                            FakeItem::Error(message) => {
                                yield Err(adk_rust::AdkError::model(message));
                            }
                            FakeItem::Hang(notify) => {
                                notify.notify_one();
                                std::future::pending::<()>().await;
                            }
                        }
                    }
                });
                Ok(stream)
            }
        }
    }
}

/// 首次调用耗时较长后失败、第二次调用正常返回的假模型：用于验证重试获得独立超时窗口。
struct SlowRetryLlm {
    calls: AtomicUsize,
    first_delay: Duration,
    second_delay: Duration,
}

#[adk_rust::async_trait]
impl Llm for SlowRetryLlm {
    fn name(&self) -> &str {
        "slow-retry-llm"
    }

    async fn generate_content(
        &self,
        _req: LlmRequest,
        _stream: bool,
    ) -> adk_rust::Result<LlmResponseStream> {
        let call = self.calls.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        if call == 0 {
            tokio::time::sleep(self.first_delay).await;
            return Err(adk_rust::AdkError::model("first attempt failed"));
        }
        tokio::time::sleep(self.second_delay).await;
        let stream: LlmResponseStream =
            Box::pin(futures_util::stream::iter(vec![Ok(LlmResponse {
                content: Some(Content::new("model").with_text("重试成功")),
                partial: false,
                turn_complete: true,
                ..Default::default()
            })]));
        Ok(stream)
    }
}

async fn stream_test_pool() -> SqlitePool {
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
    pool
}

fn test_context(pool: SqlitePool, cancel: watch::Receiver<bool>) -> RunContext {
    RunContext::test_context(pool, 0, cancel)
}

fn warning_messages(ctx: &RunContext) -> Vec<String> {
    let (events, _, _, _) = ctx.hub.snapshot();
    events
        .into_iter()
        .filter_map(|event| match event {
            EngineEvent::Warning { message } => Some(message),
            _ => None,
        })
        .collect()
}

fn emitted_message_text(ctx: &RunContext) -> String {
    let (events, _, _, _) = ctx.hub.snapshot();
    events
        .into_iter()
        .filter_map(|event| match event {
            EngineEvent::MessageDelta { delta, .. } => Some(delta),
            _ => None,
        })
        .collect()
}

async fn start_test_message(ctx: &RunContext) -> Message {
    ctx.start_message(
        "agent",
        Some("lead"),
        Some("normal"),
        None,
        Some("run_t"),
        None,
        "",
        "streaming",
    )
    .await
    .expect("start test message")
}

#[tokio::test]
async fn stream_llm_request_warns_and_keeps_partial_content_on_stream_error() {
    let pool = stream_test_pool().await;
    let (_tx, rx) = watch::channel(false);
    let ctx = test_context(pool, rx);
    let msg = start_test_message(&ctx).await;
    let client: Arc<dyn Llm> = Arc::new(FakeStreamLlm::new(vec![FakeTurn::Stream(vec![
        FakeItem::Text("已生成部分内容"),
        FakeItem::Error("fake stream failure"),
    ])]));

    let result = ctx
        .stream_llm_request(
            &client,
            "fake-model",
            &msg,
            "lead",
            "system",
            "user",
            Some("normal"),
        )
        .await
        .expect("partial content should still be returned");

    assert!(result.contains("已生成部分内容"), "result: {result}");
    assert!(
        result.contains("（模型输出中断，已保留已生成内容）"),
        "interruption note must be kept: {result}"
    );
    let warnings = warning_messages(&ctx);
    assert_eq!(warnings.len(), 1, "warnings: {warnings:?}");
    assert!(
        warnings[0].contains("结果可能不完整") && warnings[0].contains("fake stream failure"),
        "warning should explain truncation: {}",
        warnings[0]
    );
    assert!(
        emitted_message_text(&ctx).contains("已生成部分内容"),
        "partial content must be emitted"
    );
}

#[tokio::test]
async fn stream_llm_request_complete_output_emits_no_warning() {
    let pool = stream_test_pool().await;
    let (_tx, rx) = watch::channel(false);
    let ctx = test_context(pool, rx);
    let msg = start_test_message(&ctx).await;
    let client: Arc<dyn Llm> = Arc::new(FakeStreamLlm::new(vec![FakeTurn::Stream(vec![
        FakeItem::Text("完整输出内容"),
    ])]));

    let result = ctx
        .stream_llm_request(
            &client,
            "fake-model",
            &msg,
            "lead",
            "system",
            "user",
            Some("normal"),
        )
        .await
        .expect("complete output should succeed");

    assert_eq!(result, "完整输出内容");
    assert!(
        warning_messages(&ctx).is_empty(),
        "complete output must not warn"
    );
}

#[tokio::test]
async fn stream_llm_request_cancellation_emits_no_truncation_warning() {
    let pool = stream_test_pool().await;
    let (cancel_tx, rx) = watch::channel(false);
    let ctx = test_context(pool, rx);
    let msg = start_test_message(&ctx).await;
    let notify = Arc::new(Notify::new());
    let client: Arc<dyn Llm> = Arc::new(FakeStreamLlm::new(vec![FakeTurn::Stream(vec![
        FakeItem::Text("部分正文"),
        FakeItem::Hang(notify.clone()),
    ])]));
    let cancel_after_partial = tokio::spawn(async move {
        notify.notified().await;
        let _ = cancel_tx.send(true);
    });

    let result = tokio::time::timeout(
        Duration::from_secs(2),
        ctx.stream_llm_request(
            &client,
            "fake-model",
            &msg,
            "lead",
            "system",
            "user",
            Some("normal"),
        ),
    )
    .await
    .expect("cancelled request must return promptly");

    assert_eq!(result, Err("cancelled".to_string()));
    cancel_after_partial.await.expect("cancel watcher");
    assert!(
        warning_messages(&ctx).is_empty(),
        "cancellation must not be reported as model truncation: {:?}",
        warning_messages(&ctx)
    );
}

#[tokio::test]
async fn stream_llm_with_tools_warns_and_keeps_partial_content_on_stream_error() {
    let pool = stream_test_pool().await;
    let (_tx, rx) = watch::channel(false);
    let ctx = test_context(pool, rx);
    let msg = start_test_message(&ctx).await;
    let client: Arc<dyn Llm> = Arc::new(FakeStreamLlm::new(vec![FakeTurn::Stream(vec![
        FakeItem::Text("工具循环已生成部分内容"),
        FakeItem::Error("fake tool stream failure"),
    ])]));

    let result = ctx
        .stream_llm_with_tools(
            &client,
            "fake-model",
            &msg,
            "system",
            "user",
            Some("normal"),
            "lead",
            None,
            ToolDeclarations::new(),
            false,
        )
        .await
        .expect("partial content should still be returned");

    assert!(
        result.contains("工具循环已生成部分内容"),
        "result: {result}"
    );
    assert!(
        result.contains("（模型输出中断，已保留已生成内容）"),
        "interruption note must be kept: {result}"
    );
    let warnings = warning_messages(&ctx);
    assert_eq!(warnings.len(), 1, "warnings: {warnings:?}");
    assert!(
        warnings[0].contains("结果可能不完整") && warnings[0].contains("fake tool stream failure"),
        "warning should explain truncation: {}",
        warnings[0]
    );
}

#[tokio::test]
async fn stream_llm_with_tools_complete_output_emits_no_warning() {
    let pool = stream_test_pool().await;
    let (_tx, rx) = watch::channel(false);
    let ctx = test_context(pool, rx);
    let msg = start_test_message(&ctx).await;
    let client: Arc<dyn Llm> = Arc::new(FakeStreamLlm::new(vec![FakeTurn::Stream(vec![
        FakeItem::Text("工具循环完整输出"),
    ])]));

    let result = ctx
        .stream_llm_with_tools(
            &client,
            "fake-model",
            &msg,
            "system",
            "user",
            Some("normal"),
            "lead",
            None,
            ToolDeclarations::new(),
            false,
        )
        .await
        .expect("complete output should succeed");

    assert_eq!(result, "工具循环完整输出");
    assert!(
        warning_messages(&ctx).is_empty(),
        "complete output must not warn"
    );
}

#[tokio::test]
async fn stream_llm_with_tools_generated_error_after_content_warns_once() {
    let pool = stream_test_pool().await;
    let (_tx, rx) = watch::channel(false);
    let ctx = test_context(pool, rx);
    let msg = start_test_message(&ctx).await;
    let client: Arc<dyn Llm> = Arc::new(FakeStreamLlm::new(vec![
        FakeTurn::Stream(vec![
            FakeItem::Text("第一轮已生成内容"),
            FakeItem::ToolCall("read_file"),
        ]),
        FakeTurn::GenerateError("fake generate failure"),
    ]));

    let result = ctx
        .stream_llm_with_tools(
            &client,
            "fake-model",
            &msg,
            "system",
            "user",
            Some("normal"),
            "lead",
            None,
            ToolDeclarations::new(),
            false,
        )
        .await
        .expect("accumulated content should still be returned");

    assert!(result.contains("第一轮已生成内容"), "result: {result}");
    assert!(
        !result.contains("最大工具调用轮数") && !result.contains("工具调用已终止"),
        "model call failure must not append misleading tool-limit note: {result}"
    );
    assert!(
        result.contains("模型调用中断"),
        "interruption note should explain partial content: {result}"
    );
    let warnings = warning_messages(&ctx);
    assert_eq!(
        warnings.len(),
        1,
        "same truncation should emit only one warning: {warnings:?}"
    );
    assert!(
        warnings[0].contains("结果可能不完整") && warnings[0].contains("fake generate failure"),
        "warning should explain truncation: {}",
        warnings[0]
    );
}

#[tokio::test(start_paused = true)]
async fn stream_llm_request_retry_gets_fresh_timeout_window() {
    // 仅验证重试超时预算分配，不触碰数据库：使用惰性连接池 + paused time 让 800ms/600ms/1200ms 窗口完全可控。
    let pool = SqlitePool::connect_lazy("sqlite::memory:").expect("lazy sqlite pool");
    let (_tx, rx) = watch::channel(false);
    let ctx = test_context(pool, rx);
    let slow = Arc::new(SlowRetryLlm {
        calls: AtomicUsize::new(0),
        first_delay: Duration::from_millis(800),
        second_delay: Duration::from_millis(600),
    });
    let client: Arc<dyn Llm> = slow.clone();
    let request = LlmRequest::new(
        "fake-model".to_string(),
        vec![Content::new("user").with_text("hi")],
    );

    // 单次超时 1200ms：首次尝试在 800ms 后失败，第二次尝试耗时 600ms；
    // 若两次共享同一 deadline（剩余约 400ms），第二次必然超时失败。
    let (mut stream, _deadline, _cancel) = tokio::time::timeout(
        Duration::from_secs(6),
        ctx.open_stream_with_retry(&client, &request, Duration::from_millis(1200)),
    )
    .await
    .expect("retry should finish promptly")
    .expect("second attempt must receive a full timeout window");
    let response = stream
        .next()
        .await
        .expect("stream item")
        .expect("stream response");
    let text: String = response
        .content
        .map(|content| {
            content
                .parts
                .into_iter()
                .filter_map(|part| match part {
                    Part::Text { text } => Some(text),
                    _ => None,
                })
                .collect()
        })
        .unwrap_or_default();
    assert_eq!(text, "重试成功");
    assert_eq!(
        slow.calls.load(std::sync::atomic::Ordering::SeqCst),
        2,
        "first attempt should fail then retry exactly once"
    );
}

/// 返回带 usage_metadata 响应的假模型，用于验证阶段流式调用落库。
struct UsageStreamLlm {
    usage: adk_rust::UsageMetadata,
}

#[adk_rust::async_trait]
impl Llm for UsageStreamLlm {
    fn name(&self) -> &str {
        "usage-stream-llm"
    }

    async fn generate_content(
        &self,
        _req: LlmRequest,
        _stream: bool,
    ) -> adk_rust::Result<LlmResponseStream> {
        let stream: LlmResponseStream = Box::pin(futures_util::stream::iter(vec![
            Ok(LlmResponse {
                content: Some(Content::new("model").with_text("阶段输出")),
                partial: false,
                turn_complete: true,
                usage_metadata: Some(self.usage.clone()),
                ..Default::default()
            }),
            // 末尾无用量分块：不得覆盖此前已记录的用量。
            Ok(LlmResponse {
                partial: true,
                turn_complete: true,
                ..Default::default()
            }),
        ]));
        Ok(stream)
    }
}

#[tokio::test]
async fn stream_llm_request_records_last_usage_metadata_for_role() {
    let pool = stream_test_pool().await;
    let (_tx, rx) = watch::channel(false);
    let ctx = test_context(pool.clone(), rx);
    let msg = start_test_message(&ctx).await;
    let client: Arc<dyn Llm> = Arc::new(UsageStreamLlm {
        usage: adk_rust::UsageMetadata {
            prompt_token_count: 7,
            candidates_token_count: 3,
            total_token_count: 10,
            cost: Some(0.25),
            ..Default::default()
        },
    });

    let text = ctx
        .stream_llm_request(
            &client,
            "fake-model",
            &msg,
            "research",
            "system",
            "user",
            Some("normal"),
        )
        .await
        .expect("stream request should succeed");
    assert_eq!(text, "阶段输出");

    let usage = crate::repo::summarize_session_usage(&pool, "ses_t")
        .await
        .expect("usage summary");
    assert_eq!(usage.calls, 1);
    assert_eq!(usage.prompt_tokens, 7);
    assert_eq!(usage.completion_tokens, 3);
    assert_eq!(usage.total_tokens, 10);
    assert!((usage.cost - 0.25).abs() < 1e-9);
    assert_eq!(usage.by_role.len(), 1);
    assert_eq!(usage.by_role[0].role, "research");
    assert_eq!(usage.by_role[0].model, "fake-model");
}

#[tokio::test]
async fn readonly_tool_card_is_published_without_write_approval_even_in_ask_mode() {
    let pool = stream_test_pool().await;
    let (_tx, rx) = watch::channel(false);
    let ctx = test_context(pool.clone(), rx);
    // 会话写策略为 ask：只读工具 list_files 不应触发审批，也不应等待审批。
    crate::repo::set_write_policy(&pool, "ses_t", "ask")
        .await
        .expect("set ask policy");
    let msg = start_test_message(&ctx).await;
    let client: Arc<dyn Llm> = Arc::new(FakeStreamLlm::new(vec![
        FakeTurn::Stream(vec![FakeItem::ToolCall("list_files")]),
        FakeTurn::Stream(vec![FakeItem::Text("完成")]),
    ]));

    let result = ctx
        .stream_llm_with_tools(
            &client,
            "fake-model",
            &msg,
            "system",
            "user",
            Some("normal"),
            "lead",
            None,
            crate::agent_tools::declarations(),
            false,
        )
        .await
        .expect("readonly tool loop should complete");
    assert_eq!(result, "完成");

    let approvals: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM write_approvals")
        .fetch_one(&pool)
        .await
        .expect("count approvals");
    assert_eq!(approvals, 0, "readonly tool must not create write approval");

    let messages = crate::repo::list_messages(&pool, "ses_t")
        .await
        .expect("list messages");
    let tools = messages
        .iter()
        .find_map(|message| message.tools.clone())
        .expect("tool card persisted");
    assert_eq!(tools[0]["name"], "list_files");
    assert_eq!(tools[0]["status"], "done");

    let (events, _, _, _) = ctx.hub.snapshot();
    assert!(
        events.iter().any(|event| matches!(
            event,
            EngineEvent::ToolUpdate { tool, .. }
                if tool["name"] == "list_files" && tool["status"] == "done"
        )),
        "tool card done update should be broadcast: {events:?}"
    );
}

#[tokio::test]
async fn cancelled_dispatch_summary_message_is_settled_as_error_not_streaming() {
    let pool = stream_test_pool().await;
    let (cancel_tx, rx) = watch::channel(false);
    let ctx = test_context(pool.clone(), rx);
    ctx.dispatches.store(1, std::sync::atomic::Ordering::SeqCst);
    let _ = cancel_tx.send(true);
    let template = Message {
        id: "msg_template".to_string(),
        session_id: "ses_t".to_string(),
        seq: 0,
        role: "agent".to_string(),
        agent_id: Some("lead".to_string()),
        content: String::new(),
        status: "streaming".to_string(),
        kind: Some("normal".to_string()),
        task_ref: None,
        run_ref: Some("run_t".to_string()),
        question: None,
        assignment: None,
        tools: None,
        segments: None,
        parent_ref: None,
        created_at: crate::repo::now_iso(),
        attachments: Vec::new(),
    };
    let mut state = ToolLoopState {
        contents: Vec::new(),
        tools_list: Vec::new(),
        acc: String::new(),
        active_msg: None,
        previous_acc: String::new(),
        tool_rounds: 0,
        chunk_step: 0,
        need_separator: false,
        final_msg: None,
        final_acc: String::new(),
        trackers: std::collections::HashMap::new(),
    };

    let result = ctx
        .finish_round_without_calls(
            &mut state,
            &template,
            Some("normal"),
            "分派后的汇总正文".to_string(),
            true,
        )
        .await
        .expect("cancelled summary round should return Ok(Some)");
    assert!(result.is_some());

    let messages = crate::repo::list_messages(&pool, "ses_t")
        .await
        .expect("list messages");
    assert_eq!(
        messages.len(),
        1,
        "summary message should be persisted: {messages:?}"
    );
    assert_eq!(
        messages[0].status, "error",
        "cancelled dispatch summary must be settled as error: {messages:?}"
    );
    assert!(
        messages.iter().all(|message| message.status != "streaming"),
        "no streaming message should be left after cancellation: {messages:?}"
    );
}
