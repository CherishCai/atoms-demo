//! 多智能体编排：主控拆解 → 分派子 Agent → 子 Agent 执行 → 评审 → 汇总回复。
//!
//! 演示编排与真实模型（adk-rust OpenAI 兼容客户端）共用同一套编排流程、事件协议与落库逻辑：
//! - `LLM_ENABLED=false`（默认）：文案由 `mock.rs` 根据用户输入动态生成，不发起任何外部请求；
//! - `LLM_ENABLED=true`：每个阶段通过 `adk_rust::prelude::Llm::generate_content` 流式调用模型，
//!   收到的增量再按小块节奏推给 SSE，失败时自动回退到演示文案。

mod approval;
mod ask;
mod context;
mod flow;
mod hub;
mod journal;
mod run;
mod stream;
mod tools;

use flow::execute_run;
use hub::EventHub;
#[cfg(test)]
use hub::{MAX_HUB_EVENTS, subscribe_hub, subscribe_hub_with_warmup};
pub use hub::{
    RunStartError, acquire_session_op_lock, active_run_count, attach_session_events_with_warmup,
    cancel_all_active_runs, has_active_run, is_shutting_down, request_cancel,
    wait_for_all_active_runs, wait_for_run_exit,
};

/// 清理会话在进程内的运行日志重放索引（删除会话 / 项目后调用）。
pub fn forget_session_journal_state(session_id: &str) {
    journal::forget_session_journal_state(session_id);
}
pub use run::{
    recover_after_failure, recover_stale_running_sessions, run_session_events,
    run_session_events_with_attachments, run_session_stream, run_session_stream_with_attachments,
};

use std::collections::HashMap;
use std::sync::atomic::AtomicUsize;
use std::sync::{Arc, Mutex};

use adk_rust::prelude::Llm;
use axum::response::sse::Event;
#[cfg(test)]
use futures_util::StreamExt;
use sqlx::SqlitePool;
use tokio::sync::watch;

use crate::config::Config;
use crate::models::{AttachmentMeta, EngineEvent, ProcessStep, Task};
use crate::repo::now_iso;
use crate::sandbox::Runtime;

/// 将内部事件转为 SSE 帧：`event: <type>` + JSON data。
pub fn to_sse(event: &EngineEvent) -> Event {
    let name = event.event_name();
    let data = serde_json::to_string(event)
        .unwrap_or_else(|_| "{\"type\":\"error\",\"message\":\"serialize failed\"}".to_string());
    Event::default().event(name).data(data)
}

/// 把文本按字符切分为大小不等的分块，让流式输出更接近真实打字节奏。
fn split_chunks(text: &str, base: usize) -> Vec<String> {
    const PATTERN: [usize; 5] = [3, 5, 2, 6, 4];
    let base = base.max(1);
    let chars: Vec<char> = text.chars().collect();
    let mut chunks = Vec::new();
    let mut idx = 0;
    let mut step = 0;
    while idx < chars.len() {
        let size = (PATTERN[step % PATTERN.len()] * base / 4).max(1);
        let end = (idx + size).min(chars.len());
        chunks.push(chars[idx..end].iter().collect());
        idx = end;
        step += 1;
    }
    chunks
}

/// 单个分块之间的抖动间隔：基准值上下浮动，避免机械式的等间隔输出。
fn chunk_delay(delay_ms: u64, step: usize) -> u64 {
    let jitter = [100u64, 60, 130, 80, 50][step % 5];
    delay_ms * jitter / 100
}

fn agent_label(id: &str) -> &'static str {
    match id {
        "lead" => "主控调度",
        "research" => "调研 Agent",
        "writer" => "写作 Agent",
        "coder" => "编码 Agent",
        "reviewer" => "评审 Agent",
        _ => "Agent",
    }
}

fn stage_label(stage: &str) -> &'static str {
    match stage {
        "decompose" => "拆解任务",
        "dispatch" => "分派任务",
        "research" => "调研背景与约束",
        "writer" => "撰写说明文档",
        "coder" => "实现核心模块",
        "review" => "评审产出",
        "fix" => "修复评审问题",
        "recheck" => "复检修复结果",
        "summary" => "汇总回复",
        _ => "处理任务",
    }
}

fn step_defs(run_id: &str, session_id: &str) -> Vec<ProcessStep> {
    let now = now_iso();
    let defs: [(&str, &str, &str, &str); 5] = [
        (
            "decompose",
            "主控拆解",
            "理解需求并拆解为可执行任务",
            "lead",
        ),
        (
            "dispatch",
            "分派子 Agent",
            "按任务类型分派给调研、写作、编码与评审",
            "lead",
        ),
        (
            "execute",
            "子 Agent 执行",
            "各子 Agent 并行产出并流式回传",
            "coder",
        ),
        (
            "review",
            "评审",
            "核对一致性、完整性与风险，并复检修复结果",
            "reviewer",
        ),
        (
            "summarize",
            "汇总回复",
            "主控整合各子 Agent 结果并交付",
            "lead",
        ),
    ];
    defs.iter()
        .enumerate()
        .map(|(i, (key, title, detail, agent))| ProcessStep {
            id: format!("stp_{run_id}_{key}"),
            session_id: session_id.to_string(),
            seq: (i + 1) as i64,
            key: (*key).to_string(),
            title: (*title).to_string(),
            detail: (*detail).to_string(),
            agent_id: (*agent).to_string(),
            status: "pending".to_string(),
            created_at: now.clone(),
            updated_at: now.clone(),
        })
        .collect()
}

/// 文本来源：内置演示文案，或 adk-rust OpenAI 兼容客户端。
#[derive(Clone)]
pub enum TextBackend {
    Mock,
    Llm { client: Arc<dyn Llm>, model: String },
}

/// 编排器的执行上下文：持有连接池、事件中心、分块间隔与文本来源。
struct RunContext {
    pool: SqlitePool,
    hub: Arc<EventHub>,
    delay_ms: u64,
    session_id: String,
    prompt: String,
    /// 过程步骤与任务列表改为内部可变，支持首轮子 Agent 并行更新（只短暂持锁，不跨 await）。
    steps: Mutex<Vec<ProcessStep>>,
    tasks: Mutex<Vec<Task>>,
    backend: TextBackend,
    config: Config,
    runtime: Runtime,
    cancel: watch::Receiver<bool>,
    /// 每条消息已记录的有序过程分段（thinking / message / tool），用于持久化。
    segments: Mutex<HashMap<String, Vec<serde_json::Value>>>,
    /// 本次运行 id，用于生成追问分派任务 id。
    run_id: String,
    /// 本次追问中主控已发起的 `dispatch_agent` 分派次数。
    dispatches: AtomicUsize,
    /// 本次追问中主控已发起的 `AskUserQuestion` 提问次数。
    asks: AtomicUsize,
    /// 当前工具循环允许的 `AskUserQuestion` 次数（默认 `MAX_ASK_USER`，评审后循环收紧为 1）。
    ask_limit: AtomicUsize,
    /// 澄清阶段主控通过 `AskUserQuestion` 收集到的格式化答案（用于生成确认方向）。
    asked_outputs: Mutex<Vec<String>>,
    /// 会话内写文件工具串行锁：避免并行子 Agent 同时准备 / 写入同一路径产生重复文件或版本竞态。
    write_lock: tokio::sync::Mutex<()>,
    /// 本轮用户消息绑定的附件元数据（首轮 / 追问上下文注入清单）。
    attachments: Vec<AttachmentMeta>,
    /// 单测专用：首个文本分块发出后的同步栅栏，用于确定性验证并行任务交错输出。
    #[cfg(test)]
    stream_gate: Option<Arc<tokio::sync::Barrier>>,
}

impl RunContext {
    /// 构造运行上下文：集中维护全部字段的初始状态，供 `execute_run` 与单测共用。
    #[allow(clippy::too_many_arguments)]
    pub(super) fn new(
        pool: SqlitePool,
        hub: Arc<EventHub>,
        delay_ms: u64,
        session_id: String,
        prompt: String,
        run_id: String,
        steps: Vec<ProcessStep>,
        backend: TextBackend,
        config: Config,
        runtime: Runtime,
        cancel: watch::Receiver<bool>,
    ) -> Self {
        Self {
            pool,
            hub,
            delay_ms,
            session_id,
            prompt,
            steps: Mutex::new(steps),
            tasks: Mutex::new(Vec::new()),
            backend,
            config,
            runtime,
            cancel,
            segments: Mutex::new(HashMap::new()),
            run_id,
            dispatches: AtomicUsize::new(0),
            asks: AtomicUsize::new(0),
            ask_limit: AtomicUsize::new(crate::agent_tools::MAX_ASK_USER),
            asked_outputs: Mutex::new(Vec::new()),
            write_lock: tokio::sync::Mutex::new(()),
            attachments: Vec::new(),
            #[cfg(test)]
            stream_gate: None,
        }
    }

    /// 单测共用构造器：固定测试会话 `ses_t` / 运行 `run_t` 与演示后端。
    #[cfg(test)]
    pub(super) fn test_context(
        pool: SqlitePool,
        delay_ms: u64,
        cancel: watch::Receiver<bool>,
    ) -> Self {
        Self::new(
            pool,
            EventHub::new(),
            delay_ms,
            "ses_t".to_string(),
            String::new(),
            "run_t".to_string(),
            Vec::new(),
            TextBackend::Mock,
            Config::from_lookup(|_| None),
            Runtime::Simulated,
            cancel,
        )
    }

    /// 解析角色系统提示词，并在项目规范非空时追加 `\n\n【项目规范】\n{instructions}`。
    pub(super) async fn instruction_for(&self, role_id: &str) -> String {
        let base = crate::agents::resolve_instruction(&self.pool, role_id).await;
        match crate::repo::get_project_instructions(&self.pool, &self.session_id).await {
            Ok(instructions) if !instructions.trim().is_empty() => {
                format!("{base}\n\n【项目规范】\n{}", instructions.trim())
            }
            Ok(_) => base,
            Err(err) => {
                tracing::warn!("读取项目规范失败，跳过注入（{role_id}）：{err}");
                base
            }
        }
    }

    /// 按角色返回模型后端：克隆同一个客户端，仅替换请求 model（未配置角色模型时回退主模型）。
    pub(super) fn backend_for_role(&self, role_id: &str) -> TextBackend {
        match &self.backend {
            TextBackend::Llm { client, .. } => TextBackend::Llm {
                client: client.clone(),
                model: self.config.model_for_role(role_id),
            },
            TextBackend::Mock => TextBackend::Mock,
        }
    }

    /// 尽力落库一次真实模型调用的用量：模型未返回 `usage_metadata` 时不记录，落库失败仅 warn。
    pub(super) async fn record_usage(
        &self,
        role: &str,
        model: &str,
        usage: Option<crate::models::LlmUsage>,
    ) {
        let Some(usage) = usage else {
            return;
        };
        crate::repo::record_llm_usage(&self.pool, &self.session_id, role, model, &usage).await;
    }

    /// 读取会话命令执行审批策略；读取失败按默认 `auto` 处理并记录 warn，不阻塞工具执行。
    pub(super) async fn exec_policy(&self) -> String {
        match crate::repo::get_exec_policy(&self.pool, &self.session_id).await {
            Ok(policy) => policy,
            Err(err) => {
                tracing::warn!(
                    "读取会话 {} 命令执行审批策略失败，按 auto 处理：{err}",
                    self.session_id
                );
                crate::repo::DEFAULT_EXEC_POLICY.to_string()
            }
        }
    }
}

/// 提问卡片的最终结果（用于编排上下文与展示）。
#[derive(Debug, Clone)]
struct QuestionOutcome {
    /// answered | skipped | expired
    status: String,
    option_id: Option<String>,
    /// 选项标签 / 自定义内容 / 默认选项标签
    label: String,
    /// 多问题卡片的逐题答案（旧单问题卡片 / 跳过 / 超时为空）。
    pub answers: Vec<crate::ask_user::AnswerItem>,
}

#[cfg(test)]
mod tests {
    use std::convert::Infallible;

    use super::*;

    #[test]
    fn split_chunks_round_trips_text_and_respects_base() {
        let text = "多智能体协作工作台：主控拆解 → 分派 → 执行 → 评审 → 汇总。";
        let chunks = split_chunks(text, 4);
        assert!(chunks.len() > 1);
        assert_eq!(chunks.concat(), text);
        assert!(chunks.iter().all(|c| !c.is_empty()));

        // 基准为 4 时，块大小为 PATTERN 原值（3,5,2,6,4 循环）。
        let ascii = "abcdefghijklmnopqrstuvwxyz";
        let sizes: Vec<usize> = split_chunks(ascii, 4)
            .iter()
            .map(|c| c.chars().count())
            .collect();
        assert_eq!(sizes, vec![3, 5, 2, 6, 4, 3, 3]);
        assert_eq!(split_chunks(ascii, 4).concat(), ascii);
    }

    #[test]
    fn split_chunks_handles_empty_and_tiny_inputs() {
        assert!(split_chunks("", 4).is_empty());
        assert_eq!(split_chunks("a", 4), vec!["a"]);
        assert_eq!(split_chunks("ab", 0), vec!["a", "b"]);
        assert_eq!(split_chunks("abcd", 0), vec!["a", "b", "c", "d"]);
    }

    #[test]
    fn split_chunks_preserves_unicode_boundaries() {
        let text = "调研报告：目标用户、核心场景与约束条件";
        let chunks = split_chunks(text, 4);
        for chunk in &chunks {
            assert!(text.contains(chunk.as_str()));
        }
        assert_eq!(chunks.concat(), text);
    }

    #[test]
    fn chunk_delay_follows_jitter_pattern_and_zero_base() {
        assert_eq!(chunk_delay(0, 0), 0);
        assert_eq!(chunk_delay(100, 0), 100);
        assert_eq!(chunk_delay(100, 1), 60);
        assert_eq!(chunk_delay(100, 2), 130);
        assert_eq!(chunk_delay(100, 3), 80);
        assert_eq!(chunk_delay(100, 4), 50);
        assert_eq!(chunk_delay(100, 5), 100);
        assert_eq!(chunk_delay(30, 2), 39);
    }

    #[test]
    fn agent_and_stage_labels_cover_known_and_unknown_ids() {
        assert_eq!(agent_label("lead"), "主控调度");
        assert_eq!(agent_label("research"), "调研 Agent");
        assert_eq!(agent_label("writer"), "写作 Agent");
        assert_eq!(agent_label("coder"), "编码 Agent");
        assert_eq!(agent_label("reviewer"), "评审 Agent");
        assert_eq!(agent_label("unknown"), "Agent");

        assert_eq!(stage_label("decompose"), "拆解任务");
        assert_eq!(stage_label("dispatch"), "分派任务");
        assert_eq!(stage_label("research"), "调研背景与约束");
        assert_eq!(stage_label("writer"), "撰写说明文档");
        assert_eq!(stage_label("coder"), "实现核心模块");
        assert_eq!(stage_label("review"), "评审产出");
        assert_eq!(stage_label("fix"), "修复评审问题");
        assert_eq!(stage_label("recheck"), "复检修复结果");
        assert_eq!(stage_label("summary"), "汇总回复");
        assert_eq!(stage_label("other"), "处理任务");
    }

    #[test]
    fn step_defs_build_five_ordered_pending_steps() {
        let steps = step_defs("run_x", "ses_x");
        assert_eq!(steps.len(), 5);
        let keys: Vec<&str> = steps.iter().map(|s| s.key.as_str()).collect();
        assert_eq!(
            keys,
            vec!["decompose", "dispatch", "execute", "review", "summarize"]
        );
        let agents: Vec<&str> = steps.iter().map(|s| s.agent_id.as_str()).collect();
        assert_eq!(agents, vec!["lead", "lead", "coder", "reviewer", "lead"]);
        for (i, step) in steps.iter().enumerate() {
            assert_eq!(step.id, format!("stp_run_x_{}", keys[i]));
            assert_eq!(step.session_id, "ses_x");
            assert_eq!(step.seq, (i + 1) as i64);
            assert_eq!(step.status, "pending");
            assert!(!step.title.is_empty());
            assert!(!step.detail.is_empty());
            assert_eq!(step.created_at, steps[0].created_at);
            assert_eq!(step.updated_at, steps[0].created_at);
        }
        assert_eq!(steps[0].title, "主控拆解");
        assert_eq!(steps[1].title, "分派子 Agent");
        assert_eq!(steps[2].title, "子 Agent 执行");
        assert_eq!(steps[3].title, "评审");
        assert_eq!(steps[4].title, "汇总回复");
    }

    #[tokio::test]
    async fn to_sse_frames_event_name_and_json_payload() {
        use axum::response::IntoResponse;
        let event = EngineEvent::MessageDelta {
            message_id: "msg_1".into(),
            delta: "你好".into(),
        };
        let frame = to_sse(&event);
        let sse =
            axum::response::Sse::new(futures_util::stream::iter(vec![Ok::<Event, Infallible>(
                frame,
            )]));
        let resp = sse.into_response();
        let body = axum::body::to_bytes(resp.into_body(), usize::MAX)
            .await
            .unwrap();
        let text = String::from_utf8_lossy(&body);
        assert!(text.contains("event: message_delta"), "frame: {text}");
        assert!(text.contains("\"type\":\"message_delta\""), "frame: {text}");
        assert!(text.contains("msg_1"), "frame: {text}");
        assert!(text.contains("你好"), "frame: {text}");
    }

    #[test]
    fn to_sse_event_name_matches_event_variant() {
        assert_eq!(
            EngineEvent::SessionStatus {
                session_id: "ses".into(),
                status: "running".into()
            }
            .event_name(),
            "session_status"
        );
        assert_eq!(
            EngineEvent::SessionDone {
                session_id: "ses".into()
            }
            .event_name(),
            "session_done"
        );
        assert_eq!(
            EngineEvent::Error {
                message: "x".into(),
                session_id: None
            }
            .event_name(),
            "error"
        );
    }

    #[tokio::test]
    async fn event_hub_replay_window_is_bounded_and_keeps_streaming() {
        let hub = EventHub::new();
        for _ in 0..(MAX_HUB_EVENTS + 5) {
            hub.publish(EngineEvent::Warning {
                message: "bounded".into(),
            });
        }
        let (replay, next_index, finished, _) = hub.snapshot();
        assert_eq!(replay.len(), MAX_HUB_EVENTS);
        assert_eq!(next_index, (MAX_HUB_EVENTS + 5) as u64);
        assert!(!finished);

        let mut sub = Box::pin(subscribe_hub(
            hub.clone(),
            true,
            None,
            Some("run_test".into()),
        ));
        let mut replayed = 0usize;
        let mut last_cursor = 0u64;
        loop {
            match sub.next().await.expect("replay event") {
                EngineEvent::StreamCursor { index, .. } => last_cursor = index,
                EngineEvent::ReplayComplete => break,
                _ => replayed += 1,
            }
        }
        assert_eq!(replayed, MAX_HUB_EVENTS);
        assert_eq!(last_cursor, next_index);

        hub.publish(EngineEvent::SessionDone {
            session_id: "ses_bounded".into(),
        });
        let mut saw_done = false;
        while let Some(event) = sub.next().await {
            match event {
                EngineEvent::StreamCursor { .. } => {}
                EngineEvent::SessionDone { .. } => saw_done = true,
                other => panic!("unexpected live event after replay: {other:?}"),
            }
        }
        assert!(saw_done, "stream should deliver terminal event then end");
    }

    #[tokio::test]
    async fn event_hub_resumes_from_after_cursor_without_duplicates() {
        let hub = EventHub::new();
        for i in 0..5u64 {
            hub.publish(EngineEvent::Warning {
                message: format!("w{i}"),
            });
        }
        let mut sub = Box::pin(subscribe_hub(
            hub.clone(),
            true,
            Some(3),
            Some("run_test".into()),
        ));
        let mut texts = Vec::new();
        let mut cursors = Vec::new();
        loop {
            match sub.next().await.expect("resume event") {
                EngineEvent::StreamCursor { index, run_id } => {
                    assert_eq!(run_id, "run_test");
                    cursors.push(index);
                }
                EngineEvent::ReplayComplete => break,
                EngineEvent::Warning { message } => texts.push(message),
                other => panic!("unexpected event: {other:?}"),
            }
        }
        assert_eq!(texts, vec!["w3", "w4"]);
        assert_eq!(cursors, vec![4, 5]);
    }

    #[tokio::test]
    async fn event_hub_warmup_returns_events_before_cursor() {
        let hub = EventHub::new();
        for i in 0..5u64 {
            hub.publish(EngineEvent::Warning {
                message: format!("w{i}"),
            });
        }
        let (warmup, stream) =
            subscribe_hub_with_warmup(hub.clone(), true, Some(3), Some("run_test".into()));
        let warmup_messages: Vec<String> = warmup
            .into_iter()
            .map(|event| match event {
                EngineEvent::Warning { message } => message,
                other => panic!("unexpected warmup event: {other:?}"),
            })
            .collect();
        assert_eq!(warmup_messages, vec!["w0", "w1", "w2"]);

        let mut sub = Box::pin(stream);
        let mut texts = Vec::new();
        loop {
            match sub.next().await.expect("resume event") {
                EngineEvent::StreamCursor { index, run_id } => {
                    assert_eq!(run_id, "run_test");
                    assert!(index >= 4);
                }
                EngineEvent::ReplayComplete => break,
                EngineEvent::Warning { message } => texts.push(message),
                other => panic!("unexpected event: {other:?}"),
            }
        }
        assert_eq!(texts, vec!["w3", "w4"]);
    }

    #[tokio::test]
    async fn event_hub_warmup_is_empty_without_after_cursor() {
        let hub = EventHub::new();
        for i in 0..3u64 {
            hub.publish(EngineEvent::Warning {
                message: format!("w{i}"),
            });
        }
        let (warmup, stream) =
            subscribe_hub_with_warmup(hub.clone(), true, None, Some("run_test".into()));
        assert!(warmup.is_empty());

        let mut sub = Box::pin(stream);
        let mut texts = Vec::new();
        loop {
            match sub.next().await.expect("replay event") {
                EngineEvent::StreamCursor { .. } => {}
                EngineEvent::ReplayComplete => break,
                EngineEvent::Warning { message } => texts.push(message),
                other => panic!("unexpected event: {other:?}"),
            }
        }
        assert_eq!(texts, vec!["w0", "w1", "w2"]);
    }
}
