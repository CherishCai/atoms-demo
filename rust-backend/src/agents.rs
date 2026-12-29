use std::sync::Arc;
use std::time::Duration;

use adk_rust::prelude::*;
use futures_util::StreamExt;
use sqlx::SqlitePool;

use crate::models::{AgentRole, LlmUsage};
use crate::repo;

/// 非流式模型调用完成后落库用量所需的上下文（模型名取自 `LlmRequest.model`）。
#[derive(Debug, Clone, Copy)]
pub struct UsageContext<'a> {
    pub pool: &'a SqlitePool,
    pub session_id: &'a str,
    pub role: &'a str,
}

/// 模型调用用量收集器：一次流式调用可能收到多条 `LlmResponse`，
/// 取最后一次非 `None` 的 `usage_metadata`（部分服务只在末尾汇总块返回用量）。
#[derive(Debug, Default, Clone)]
pub struct UsageTracker {
    last: Option<LlmUsage>,
}

impl UsageTracker {
    /// 观察一条响应携带的用量元数据；负数字段按 0 处理，total 缺失时由 prompt + candidates 计算。
    pub fn observe(&mut self, metadata: Option<&adk_rust::UsageMetadata>) {
        let Some(meta) = metadata else {
            return;
        };
        let prompt = meta.prompt_token_count.max(0);
        let candidates = meta.candidates_token_count.max(0);
        let total = if meta.total_token_count > 0 {
            meta.total_token_count
        } else {
            prompt.saturating_add(candidates)
        };
        self.last = Some(LlmUsage {
            prompt_tokens: i64::from(prompt),
            candidates_tokens: i64::from(candidates),
            total_tokens: i64::from(total),
            cost: meta.cost,
        });
    }

    /// 取出最后观察到的用量（无任何 `usage_metadata` 时返回 `None`）。
    pub fn take(&mut self) -> Option<LlmUsage> {
        self.last.take()
    }
}

/// 单次模型调用超时（含流式读取总时长）；超时后按阶段回退或重试，避免上游挂起长期占用运行。
pub const LLM_REQUEST_TIMEOUT: Duration = Duration::from_secs(120);

pub fn llm_timeout_message() -> String {
    timeout_message(LLM_REQUEST_TIMEOUT)
}

fn timeout_message(timeout: Duration) -> String {
    format!("模型调用超时（超过 {} 秒）", timeout.as_secs())
}

/// 非流式模型调用的结果：区分完整输出与中途失败后保留下来的部分内容。
#[derive(Debug, Clone, PartialEq)]
pub struct CollectedText {
    pub text: String,
    /// 模型调用在输出完成前超时 / 中断，`text` 只是已生成的部分内容。
    pub truncated: bool,
    /// 截断原因（仅 `truncated` 为 `true` 时有值）。
    pub error: Option<String>,
    /// 本次模型调用返回的用量元数据（模型未提供时为 `None`，不落库）。
    pub usage: Option<LlmUsage>,
}

impl CollectedText {
    /// 输出被截断时返回统一告警文案；完整输出返回 `None`。
    pub fn truncation_reason(&self) -> Option<String> {
        self.truncated.then(|| {
            let reason = self.error.as_deref().unwrap_or("未知原因");
            format!("模型输出中断/超时，已保留部分内容，结果可能不完整：{reason}")
        })
    }
}

/// 非流式模型调用：单次超时 + 失败时最多重试一次（仅在尚未取得内容时）。
///
/// 中途超时 / 出错但已取得部分内容时返回 `Ok(CollectedText { truncated: true, .. })`，
/// 由调用方决定告警后回退还是保留部分内容，避免把半截结果当作完整输出。
pub async fn collect_text_with_retry(
    client: &Arc<dyn Llm>,
    request: LlmRequest,
) -> std::result::Result<CollectedText, String> {
    collect_text_with_retry_and_usage(client, request, None).await
}

/// 与 [`collect_text_with_retry`] 相同，并在提供用量上下文时尽力落库每次尝试的用量。
pub async fn collect_text_with_retry_and_usage(
    client: &Arc<dyn Llm>,
    request: LlmRequest,
    usage_ctx: Option<UsageContext<'_>>,
) -> std::result::Result<CollectedText, String> {
    collect_text_with_options_and_usage(client, request, LLM_REQUEST_TIMEOUT, 2, usage_ctx).await
}

/// 可指定单次超时与最多尝试次数的非流式模型调用（`max_attempts = 1` 表示失败不重试）。
///
/// 与 [`collect_text_with_retry`] 共享同一套流式收集与截断语义，供短超时场景（如会话标题总结）
/// 复用；每次尝试都重新计算完整的单次超时预算。
pub async fn collect_text_with_options(
    client: &Arc<dyn Llm>,
    request: LlmRequest,
    timeout: Duration,
    max_attempts: usize,
) -> std::result::Result<CollectedText, String> {
    collect_text_with_options_and_usage(client, request, timeout, max_attempts, None).await
}

/// 与 [`collect_text_with_options`] 相同，并在提供用量上下文时尽力落库每次尝试的用量
/// （模型未返回 `usage_metadata` 时不记录；落库失败仅 warn）。
pub async fn collect_text_with_options_and_usage(
    client: &Arc<dyn Llm>,
    request: LlmRequest,
    timeout: Duration,
    max_attempts: usize,
    usage_ctx: Option<UsageContext<'_>>,
) -> std::result::Result<CollectedText, String> {
    let attempts = max_attempts.max(1);
    let mut last_err = String::new();
    for attempt in 0..attempts {
        // 单次尝试的总截止时间覆盖「发起请求 + 读完整个流」；流中途超时也会保留已生成内容，与流式路径一致。
        let deadline = tokio::time::Instant::now() + timeout;
        let mut acc = String::new();
        let mut tracker = UsageTracker::default();
        let mut failed = false;
        match tokio::time::timeout_at(deadline, client.generate_content(request.clone(), false))
            .await
        {
            Ok(Ok(mut stream)) => loop {
                match tokio::time::timeout_at(deadline, stream.next()).await {
                    Ok(Some(Ok(response))) => {
                        tracker.observe(response.usage_metadata.as_ref());
                        if let Some(content) = response.content {
                            for part in content.parts.iter() {
                                if let Some(text) = part.text() {
                                    acc.push_str(text);
                                }
                            }
                        }
                    }
                    Ok(Some(Err(err))) => {
                        last_err = err.to_string();
                        failed = true;
                        break;
                    }
                    Ok(None) => break,
                    Err(_) => {
                        last_err = timeout_message(timeout);
                        failed = true;
                        break;
                    }
                }
            },
            Ok(Err(err)) => {
                last_err = err.to_string();
                failed = true;
            }
            Err(_) => {
                last_err = timeout_message(timeout);
                failed = true;
            }
        }
        let usage = tracker.take();
        if let (Some(ctx), Some(captured)) = (usage_ctx, usage.as_ref()) {
            repo::record_llm_usage(ctx.pool, ctx.session_id, ctx.role, &request.model, captured)
                .await;
        }
        if !failed {
            return Ok(CollectedText {
                text: acc,
                truncated: false,
                error: None,
                usage,
            });
        }
        if !acc.trim().is_empty() {
            tracing::warn!("非流式模型调用中断，已保留部分内容：{last_err}");
            return Ok(CollectedText {
                text: acc,
                truncated: true,
                error: Some(last_err),
                usage,
            });
        }
        if attempt + 1 < attempts {
            tracing::warn!("模型调用失败，重试一次：{last_err}");
        }
    }
    Err(last_err)
}

/// 预置的 5 个 Agent 角色，与前端 `src/lib/agents.ts` 保持一致。
pub fn agent_roles() -> Vec<AgentRole> {
    vec![
        AgentRole {
            id: "lead".into(),
            name: "主控调度".into(),
            person_name: Some("Mike".into()),
            role: "Lead Orchestrator".into(),
            description: "理解需求、拆解任务并分派给子 Agent，最后汇总结果回复用户。".into(),
            accent: "#C8322B".into(),
            status: "idle".into(),
        },
        AgentRole {
            id: "research".into(),
            name: "调研".into(),
            person_name: None,
            role: "Researcher".into(),
            description: "收集背景信息、梳理约束与风险，为方案提供依据。".into(),
            accent: "#2563A8".into(),
            status: "idle".into(),
        },
        AgentRole {
            id: "writer".into(),
            name: "写作".into(),
            person_name: None,
            role: "Writer".into(),
            description: "撰写文档、方案与说明，保证结构清晰、表达准确。".into(),
            accent: "#8A5A2B".into(),
            status: "idle".into(),
        },
        AgentRole {
            id: "coder".into(),
            name: "编码".into(),
            person_name: Some("Alex".into()),
            role: "Engineer".into(),
            description: "产出工程代码、配置与脚本，落实可执行的实现。".into(),
            accent: "#2F7D5B".into(),
            status: "idle".into(),
        },
        AgentRole {
            id: "reviewer".into(),
            name: "评审".into(),
            person_name: None,
            role: "Reviewer".into(),
            description: "检查产出质量、一致性与风险，给出改进意见。".into(),
            accent: "#6B4FA3".into(),
            status: "idle".into(),
        },
    ]
}

/// 角色系统提示词：真实模型模式下作为 system 消息，也是演示编排的文案依据。
pub fn instructions() -> Vec<(&'static str, &'static str, &'static str)> {
    vec![
        (
            "lead",
            "主控调度",
            "你是主控调度 Agent。理解用户需求，将其拆解为 3-5 个可执行任务并分派给调研、写作、编码、评审子 Agent；待子 Agent 返回结果后整合为简洁的汇总回复。",
        ),
        (
            "research",
            "调研",
            "你是调研 Agent。围绕任务梳理背景、目标用户、约束条件与潜在风险，输出要点清晰的调研结论。",
        ),
        (
            "writer",
            "写作",
            "你是写作 Agent。将调研与方案整理成结构清晰、可直接查阅的中文文档，避免空话。",
        ),
        (
            "coder",
            "编码",
            "你是编码 Agent。根据任务产出可执行的代码、配置或数据模型定义，并说明关键设计取舍。",
        ),
        (
            "reviewer",
            "评审",
            "你是评审 Agent。核对交付的一致性、完整性与风险，给出明确结论和可执行的改进建议。",
        ),
    ]
}

/// 按角色 id 取内置系统提示词（平台未自定义时使用）。
pub fn instruction_for(role_id: &str) -> &'static str {
    instructions()
        .into_iter()
        .find(|(id, _, _)| *id == role_id)
        .map(|(_, _, instruction)| instruction)
        .unwrap_or("你是多智能体工作台中的协作 Agent，请用简洁的中文回复。")
}

/// 平台系统配置允许编辑的系统提示词最大字符数（按 Unicode 字符计）。
pub const MAX_INSTRUCTION_CHARS: usize = 8000;

/// 按角色 id 解析当前生效的系统提示词：优先平台系统配置中的自定义值，未配置或读取失败时回退内置默认值。
pub async fn resolve_instruction(pool: &sqlx::SqlitePool, role_id: &str) -> String {
    match crate::repo::get_agent_prompt(pool, role_id).await {
        Ok(Some(prompt)) if !prompt.trim().is_empty() => prompt,
        Ok(_) => instruction_for(role_id).to_string(),
        Err(err) => {
            tracing::warn!("读取 Agent 系统提示词失败，回退内置默认提示词（{role_id}）：{err}");
            instruction_for(role_id).to_string()
        }
    }
}

/// 真实模型启用时构建 adk-rust 的 OpenAI 兼容客户端（`LLM_ENABLED=true` 且提供 `LLM_API_KEY`）。
///
/// 使用 `OpenAICompatibleConfig::new(api_key, model)` + `with_base_url` / `with_provider_name`
/// 指向任意 OpenAI 兼容的 Chat Completions 服务（OpenAI、DeepSeek、通义、vLLM、Ollama 等）。
pub fn build_llm_client(
    api_key: &str,
    model: &str,
    base_url: &str,
    provider_name: &str,
) -> std::result::Result<Arc<dyn Llm>, String> {
    let config = OpenAICompatibleConfig::new(api_key, model)
        .with_provider_name(provider_name)
        .with_base_url(base_url);
    let client = OpenAICompatible::new(config).map_err(|e| e.to_string())?;
    Ok(Arc::new(client))
}

#[cfg(test)]
mod tests {
    use super::*;
    use adk_rust::prelude::{Content, LlmResponse};
    use std::collections::VecDeque;
    use std::sync::Mutex;
    use std::sync::atomic::{AtomicUsize, Ordering};

    enum FakeItem {
        Text(&'static str),
        Error(&'static str),
    }

    enum FakeCall {
        Stream(Vec<FakeItem>),
        Fail(&'static str),
    }

    struct FakeNonStreamLlm {
        calls: Mutex<VecDeque<FakeCall>>,
        count: AtomicUsize,
    }

    impl FakeNonStreamLlm {
        fn new(calls: Vec<FakeCall>) -> Self {
            Self {
                calls: Mutex::new(calls.into()),
                count: AtomicUsize::new(0),
            }
        }

        fn call_count(&self) -> usize {
            self.count.load(Ordering::SeqCst)
        }
    }

    #[adk_rust::async_trait]
    impl Llm for FakeNonStreamLlm {
        fn name(&self) -> &str {
            "fake-non-stream-llm"
        }

        async fn generate_content(
            &self,
            _req: LlmRequest,
            _stream: bool,
        ) -> adk_rust::Result<adk_rust::LlmResponseStream> {
            self.count.fetch_add(1, Ordering::SeqCst);
            let call = self
                .calls
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .pop_front()
                .unwrap_or(FakeCall::Fail("fake call queue exhausted"));
            match call {
                FakeCall::Fail(message) => Err(adk_rust::AdkError::model(message)),
                FakeCall::Stream(items) => {
                    let stream =
                        futures_util::stream::iter(items.into_iter().map(|item| match item {
                            FakeItem::Text(text) => Ok(LlmResponse {
                                content: Some(Content::new("model").with_text(text)),
                                partial: false,
                                turn_complete: true,
                                ..Default::default()
                            }),
                            FakeItem::Error(message) => Err(adk_rust::AdkError::model(message)),
                        }));
                    Ok(Box::pin(stream))
                }
            }
        }
    }

    fn test_request() -> LlmRequest {
        LlmRequest::new(
            "fake-model".to_string(),
            vec![Content::new("user").with_text("测试")],
        )
    }

    /// 永不返回的假模型，用于验证超时与尝试次数控制。
    struct FakeHangingLlm {
        count: AtomicUsize,
    }

    impl FakeHangingLlm {
        fn new() -> Self {
            Self {
                count: AtomicUsize::new(0),
            }
        }

        fn call_count(&self) -> usize {
            self.count.load(Ordering::SeqCst)
        }
    }

    #[adk_rust::async_trait]
    impl Llm for FakeHangingLlm {
        fn name(&self) -> &str {
            "fake-hanging-llm"
        }

        async fn generate_content(
            &self,
            _req: LlmRequest,
            _stream: bool,
        ) -> adk_rust::Result<adk_rust::LlmResponseStream> {
            self.count.fetch_add(1, Ordering::SeqCst);
            std::future::pending::<adk_rust::Result<adk_rust::LlmResponseStream>>().await
        }
    }

    #[tokio::test]
    async fn collect_text_marks_partial_output_truncated_and_preserves_content() {
        let fake = FakeNonStreamLlm::new(vec![FakeCall::Stream(vec![
            FakeItem::Text("已生成部分内容"),
            FakeItem::Error("fake mid-stream failure"),
        ])]);
        let client: Arc<dyn Llm> = Arc::new(fake);

        let collected = collect_text_with_retry(&client, test_request())
            .await
            .expect("partial content should be returned");

        assert_eq!(collected.text, "已生成部分内容");
        assert!(
            collected.truncated,
            "mid-stream failure must mark truncated"
        );
        assert!(
            collected
                .error
                .as_deref()
                .unwrap_or("")
                .contains("fake mid-stream failure"),
            "truncation reason should preserve stream error: {:?}",
            collected.error
        );
        let reason = collected
            .truncation_reason()
            .expect("truncated output must have warning reason");
        assert!(reason.contains("结果可能不完整"), "reason: {reason}");
    }

    #[tokio::test]
    async fn collect_text_keeps_complete_output_without_truncation_flag() {
        let fake = FakeNonStreamLlm::new(vec![FakeCall::Stream(vec![
            FakeItem::Text("完整"),
            FakeItem::Text("输出"),
        ])]);
        let client: Arc<dyn Llm> = Arc::new(fake);

        let collected = collect_text_with_retry(&client, test_request())
            .await
            .expect("complete output should succeed");

        assert_eq!(collected.text, "完整输出");
        assert!(!collected.truncated);
        assert!(collected.error.is_none());
        assert!(collected.truncation_reason().is_none());
    }

    #[tokio::test]
    async fn collect_text_retries_only_when_no_content_was_generated() {
        let fake = FakeNonStreamLlm::new(vec![
            FakeCall::Fail("fake first failure"),
            FakeCall::Stream(vec![FakeItem::Text("重试成功")]),
        ]);
        let llm = Arc::new(fake);
        let client: Arc<dyn Llm> = llm.clone();

        let collected = collect_text_with_retry(&client, test_request())
            .await
            .expect("retry should succeed");

        assert_eq!(collected.text, "重试成功");
        assert!(!collected.truncated);
        assert_eq!(llm.call_count(), 2);
    }

    #[tokio::test]
    async fn collect_text_errors_when_failed_without_content_after_retry() {
        let fake = FakeNonStreamLlm::new(vec![
            FakeCall::Fail("fake first failure"),
            FakeCall::Stream(vec![FakeItem::Error("fake second failure")]),
        ]);
        let llm = Arc::new(fake);
        let client: Arc<dyn Llm> = llm.clone();

        let err = collect_text_with_retry(&client, test_request())
            .await
            .expect_err("empty output must fail");

        assert!(err.contains("fake second failure"), "err: {err}");
        assert_eq!(llm.call_count(), 2);
    }

    #[tokio::test]
    async fn collect_text_with_options_honors_custom_timeout_and_attempts() {
        let fake = Arc::new(FakeHangingLlm::new());
        let client: Arc<dyn Llm> = fake.clone();
        let err = collect_text_with_options(&client, test_request(), Duration::from_millis(40), 1)
            .await
            .expect_err("hanging model should time out");
        assert!(err.contains("模型调用超时"), "err: {err}");
        assert_eq!(fake.call_count(), 1, "single attempt must not retry");

        let fake = Arc::new(FakeHangingLlm::new());
        let client: Arc<dyn Llm> = fake.clone();
        let err = collect_text_with_options(&client, test_request(), Duration::from_millis(20), 0)
            .await
            .expect_err("attempts are clamped to at least one");
        assert!(err.contains("模型调用超时"), "err: {err}");
        assert_eq!(fake.call_count(), 1, "zero attempts should clamp to one");

        let fake = Arc::new(FakeHangingLlm::new());
        let client: Arc<dyn Llm> = fake.clone();
        let err = collect_text_with_options(&client, test_request(), Duration::from_millis(20), 2)
            .await
            .expect_err("hanging model should fail after retry");
        assert!(err.contains("模型调用超时"), "err: {err}");
        assert_eq!(fake.call_count(), 2, "two attempts should retry once");
    }

    #[tokio::test]
    async fn collect_text_with_options_single_attempt_does_not_retry_failures() {
        let fake = Arc::new(FakeNonStreamLlm::new(vec![
            FakeCall::Fail("fake single failure"),
            FakeCall::Stream(vec![FakeItem::Text("不应到达")]),
        ]));
        let client: Arc<dyn Llm> = fake.clone();
        let err = collect_text_with_options(&client, test_request(), Duration::from_secs(1), 1)
            .await
            .expect_err("single attempt must fail");
        assert!(err.contains("fake single failure"), "err: {err}");
        assert_eq!(fake.call_count(), 1);
    }
}
