//! 文本与模型流式输出：分块节奏控制、模型请求、工具循环与阶段 / 追问输出。

use std::collections::HashMap;
use std::sync::Arc;
use std::sync::atomic::Ordering;
use std::time::Duration;

use adk_rust::ToolDeclarations;
use adk_rust::prelude::{Content, Llm, LlmRequest, Part};
use futures_util::StreamExt;

use crate::agent_tools;
use crate::agents;
use crate::mock;
use crate::models::{EngineEvent, Message};
use crate::repo::{self, new_id, now_iso};

use super::context::ProgressTracker;
use super::hub::wait_cancel;
use super::{RunContext, TextBackend, agent_label, chunk_delay, split_chunks, stage_label};

#[path = "stream_tools.rs"]
mod stream_tools;
use stream_tools::{FOLLOW_UP_LEAD_SYSTEM_SUFFIX, build_stage_user_prompt};

/// 工具循环退出原因：区分正常完成、工具上限与模型调用中断，避免中断时误写轮数耗尽提示。
#[derive(Clone, Copy)]
enum ToolLoopStop {
    Finished,
    HitToolLimit,
    MaxRounds,
    ModelCallFailed,
}

/// 带工具调用循环的跨轮次可变状态。
struct ToolLoopState {
    contents: Vec<Content>,
    tools_list: Vec<serde_json::Value>,
    acc: String,
    active_msg: Option<Message>,
    previous_acc: String,
    tool_rounds: usize,
    chunk_step: usize,
    need_separator: bool,
    final_msg: Option<Message>,
    final_acc: String,
    trackers: HashMap<String, ProgressTracker>,
}

/// 模型单轮回复中解析出的待执行工具调用。
struct PendingToolCall {
    call_id: String,
    name: String,
    args: serde_json::Value,
}

/// 打开模型流的结果。
enum OpenRoundStream {
    Ready {
        stream: adk_rust::LlmResponseStream,
        deadline: tokio::time::Instant,
        cancel: tokio::sync::watch::Receiver<bool>,
    },
    Cancelled,
    /// 打开阶段超时（不继承剩余窗口，也不重试）。
    Timeout(String),
    Failed(String),
}

/// 把角色历史工作渲染为提示词附加块（历史为空时返回空串，保持原提示词不变）。
pub(super) fn history_block(history: &str) -> String {
    if history.trim().is_empty() {
        String::new()
    } else {
        format!("\n\n【你的历史工作】\n{history}")
    }
}

/// 读取一轮模型流的结果。
enum RoundConsume {
    Cancelled,
    Failed(String),
    Done {
        content_parts: Vec<Part>,
        calls: Vec<PendingToolCall>,
        round_text: String,
        usage: Option<crate::models::LlmUsage>,
    },
}

/// 本轮流读取中途超时 / 出错的统一收尾结果。
enum TruncationOutcome {
    Continue,
    Cancelled,
    Failed(String),
}

/// 一轮工具调用执行结果。
enum ToolCallsRun {
    Continue,
    Cancelled,
    Failed(String),
}

impl RunContext {
    /// 把一段正文追加到消息累积内容：记录分段 / 节流落库并广播增量（不做分块与节奏控制）。
    async fn emit_text_delta(
        &self,
        msg_id: &str,
        acc: &mut String,
        delta: String,
        tracker: &mut ProgressTracker,
    ) {
        acc.push_str(&delta);
        self.record_text_delta(msg_id, "message", &delta, acc, tracker)
            .await;
        self.emit(EngineEvent::MessageDelta {
            message_id: msg_id.to_string(),
            delta,
        })
        .await;
    }

    /// 推送单个分块：追加正文、广播增量并按节流 / 抖动节奏休眠。
    async fn emit_text_chunk(
        &self,
        msg_id: &str,
        acc: &mut String,
        chunk: String,
        step: usize,
        tracker: &mut ProgressTracker,
    ) {
        self.emit_text_delta(msg_id, acc, chunk, tracker).await;
        #[cfg(test)]
        if step == 0
            && let Some(gate) = &self.stream_gate
        {
            gate.wait().await;
        }
        let d = chunk_delay(self.delay_ms, step);
        if d > 0 {
            self.sleep_or_cancel(Duration::from_millis(d)).await;
        }
    }

    /// 逐块广播已有文本，同时按节流策略保存进度；结束后落库完整内容与状态。
    pub(super) async fn stream_text(
        &self,
        msg: &Message,
        text: &str,
        kind: Option<&str>,
    ) -> String {
        let mut acc = String::new();
        let mut tracker = ProgressTracker::default();
        for (i, chunk) in split_chunks(text, 4).into_iter().enumerate() {
            if self.is_cancelled() {
                self.persist_message_progress(&msg.id, &acc).await;
                return acc;
            }
            self.emit_text_chunk(&msg.id, &mut acc, chunk, i, &mut tracker)
                .await;
        }
        self.persist_message_progress(&msg.id, &acc).await;
        let _ = repo::finish_message(&self.pool, &msg.id, &acc, "done", kind).await;
        self.emit(EngineEvent::MessageEnd {
            message_id: msg.id.clone(),
            kind: kind.map(str::to_string),
        })
        .await;
        acc
    }

    /// 把一段文本按现有分块节奏写入指定消息的累积内容并广播增量；返回是否因取消而中断。
    pub(super) async fn stream_text_chunks(
        &self,
        msg_id: &str,
        acc: &mut String,
        text: &str,
        chunk_step: &mut usize,
        tracker: &mut ProgressTracker,
    ) -> bool {
        for chunk in split_chunks(text, 4) {
            if self.is_cancelled() {
                self.persist_message_progress(msg_id, acc).await;
                return true;
            }
            let step = *chunk_step;
            *chunk_step += 1;
            self.emit_text_chunk(msg_id, acc, chunk, step, tracker)
                .await;
        }
        false
    }

    /// 把一轮缓冲文本写入工作消息（必要时补轮次分隔空行）；返回是否因取消而中断。
    pub(super) async fn flush_round_text(
        &self,
        msg_id: &str,
        acc: &mut String,
        text: &str,
        need_separator: &mut bool,
        chunk_step: &mut usize,
        tracker: &mut ProgressTracker,
    ) -> bool {
        if text.is_empty() {
            return false;
        }
        if *need_separator && !acc.is_empty() {
            self.emit_text_delta(msg_id, acc, "\n\n".to_string(), tracker)
                .await;
            *need_separator = false;
        }
        self.stream_text_chunks(msg_id, acc, text, chunk_step, tracker)
            .await
    }

    /// 调用真实模型并按其输出增量流式推送；出错时返回错误信息，由调用方决定回退。
    #[allow(clippy::too_many_arguments)]
    pub(super) async fn stream_from_llm(
        &self,
        client: &Arc<dyn Llm>,
        model: &str,
        msg: &Message,
        role_id: &str,
        stage: &str,
        kind: Option<&str>,
        extra_context: &str,
    ) -> Result<String, String> {
        let system = self.instruction_for(role_id).await;
        // 注入该角色自身的历史工作轨迹（历史为空时保持原提示词不变）。
        let history_block = history_block(&self.agent_history(role_id).await);
        let prompt_with_attachments = self.prompt_with_attachments();
        let user_prompt = build_stage_user_prompt(
            &prompt_with_attachments,
            role_id,
            stage,
            extra_context,
            &history_block,
        );
        self.stream_llm_request(client, model, msg, role_id, &system, &user_prompt, kind)
            .await
    }

    /// 模型输出中途超时 / 中断但保留了已生成内容时，向事件流发送一次明确告警。
    async fn emit_truncation_warning(&self, detail: &str) {
        tracing::warn!("模型输出中断/超时，已保留部分内容，结果可能不完整：{detail}");
        self.emit(EngineEvent::Warning {
            message: format!("模型输出中断/超时，已保留部分内容，结果可能不完整：{detail}"),
        })
        .await;
    }

    /// 把一条系统提示词 + 用户提示词发给模型，流式推送增量并落库；`role_id` 用于用量统计归属。
    #[allow(clippy::too_many_arguments)]
    pub(super) async fn stream_llm_request(
        &self,
        client: &Arc<dyn Llm>,
        model: &str,
        msg: &Message,
        role_id: &str,
        system: &str,
        user_prompt: &str,
        kind: Option<&str>,
    ) -> Result<String, String> {
        self.stream_llm_request_with_timeout(
            client,
            model,
            msg,
            role_id,
            system,
            user_prompt,
            kind,
            agents::LLM_REQUEST_TIMEOUT,
        )
        .await
    }

    /// 同 [`Self::stream_llm_request`]，但允许指定单次尝试的超时窗口（单测用于验证重试预算）。
    #[allow(clippy::too_many_arguments)]
    async fn stream_llm_request_with_timeout(
        &self,
        client: &Arc<dyn Llm>,
        model: &str,
        msg: &Message,
        role_id: &str,
        system: &str,
        user_prompt: &str,
        kind: Option<&str>,
        timeout: Duration,
    ) -> Result<String, String> {
        let request = LlmRequest::new(
            model.to_string(),
            vec![
                Content::new("system").with_text(system),
                Content::new("user").with_text(user_prompt),
            ],
        );
        let (mut stream, deadline, mut cancel) = self
            .open_stream_with_retry(client, &request, timeout)
            .await?;

        let mut acc = String::new();
        let mut chunk_step = 0usize;
        let mut tracker = ProgressTracker::default();
        let mut usage_tracker = agents::UsageTracker::default();
        loop {
            let next = tokio::select! {
                res = tokio::time::timeout_at(deadline, stream.next()) => Some(res),
                _ = wait_cancel(&mut cancel) => None,
            };
            let Some(next) = next else {
                self.persist_message_progress(&msg.id, &acc).await;
                return Err("cancelled".to_string());
            };
            let item = match next {
                Ok(Some(item)) => item,
                Ok(None) => break,
                Err(_) => {
                    let timeout_msg = agents::llm_timeout_message();
                    if acc.is_empty() {
                        self.persist_message_progress(&msg.id, &acc).await;
                        return Err(timeout_msg);
                    }
                    self.append_message_note(
                        &msg.id,
                        &mut acc,
                        &format!("\n\n（{timeout_msg}，已保留已生成内容）"),
                        &mut tracker,
                    )
                    .await;
                    self.emit_truncation_warning(&timeout_msg).await;
                    break;
                }
            };
            if self.is_cancelled() {
                self.persist_message_progress(&msg.id, &acc).await;
                return Err("cancelled".to_string());
            }
            let response = match item {
                Ok(r) => r,
                Err(err) => {
                    let err_msg = err.to_string();
                    if acc.is_empty() {
                        self.persist_message_progress(&msg.id, &acc).await;
                        return Err(err_msg);
                    }
                    self.append_message_note(
                        &msg.id,
                        &mut acc,
                        "\n\n（模型输出中断，已保留已生成内容）",
                        &mut tracker,
                    )
                    .await;
                    self.emit_truncation_warning(&err_msg).await;
                    break;
                }
            };
            usage_tracker.observe(response.usage_metadata.as_ref());
            let Some(content) = response.content else {
                continue;
            };
            for part in content.parts {
                match &part {
                    Part::Thinking { thinking, .. } => {
                        if thinking.is_empty() {
                            continue;
                        }
                        self.record_text_delta(&msg.id, "thinking", thinking, &acc, &mut tracker)
                            .await;
                        self.emit(EngineEvent::ThinkingDelta {
                            message_id: msg.id.clone(),
                            delta: thinking.clone(),
                        })
                        .await;
                    }
                    Part::Text { text } => {
                        if text.is_empty() {
                            continue;
                        }
                        // 模型分片通常较长，这里再切成小块推送，保持与演示模式一致的流式观感。
                        if self
                            .stream_text_chunks(
                                &msg.id,
                                &mut acc,
                                text,
                                &mut chunk_step,
                                &mut tracker,
                            )
                            .await
                        {
                            return Err("cancelled".to_string());
                        }
                    }
                    _ => {}
                }
            }
        }
        self.persist_message_progress(&msg.id, &acc).await;
        self.record_usage(role_id, model, usage_tracker.take())
            .await;
        if acc.trim().is_empty() {
            return Err("模型返回了空内容".to_string());
        }
        let kind = kind.map(str::to_string);
        let _ = repo::finish_message(&self.pool, &msg.id, &acc, "done", kind.as_deref()).await;
        self.emit(EngineEvent::MessageEnd {
            message_id: msg.id.clone(),
            kind,
        })
        .await;
        Ok(acc)
    }

    /// 带工具的模型调用循环：执行模型发起的 FunctionCall（list_files / read_file / write_file / run_command，
    /// 以及主控可用的 dispatch_agent 等），把结果以 FunctionResponse 回传模型继续推理，
    /// 直到模型不再调用工具或达到轮数上限。
    ///
    /// `split_after_dispatch` 仅追问阶段的主控调用传 `true`：当本轮确实发生过分派时，
    /// 最终无工具调用的答复写入新建的 lead 汇总消息（排在子 Agent 消息之后），工作消息只保留叙述与工具卡片；
    /// 未发生分派时行为与此前完全一致。
    ///
    /// 该函数会被 `dispatch_follow_up_agent` 递归调用（主控 → 子 Agent），因此装箱为 `Pin<Box<dyn Future>>` 打破 async 递归。
    #[allow(clippy::too_many_arguments)]
    pub(super) fn stream_llm_with_tools<'a>(
        &'a self,
        client: &'a Arc<dyn Llm>,
        model: &'a str,
        msg: &'a Message,
        system: &'a str,
        user_prompt: &'a str,
        kind: Option<&'a str>,
        agent_id: &'a str,
        task_id: Option<&'a str>,
        tools: ToolDeclarations,
        split_after_dispatch: bool,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<String, String>> + Send + 'a>>
    {
        Box::pin(self.run_tool_loop(
            client,
            model,
            msg,
            system,
            user_prompt,
            kind,
            agent_id,
            task_id,
            tools,
            split_after_dispatch,
        ))
    }

    /// 工具循环主体：按轮发起模型请求、读取流、分派工具调用，并在结束时收尾消息。
    #[allow(clippy::too_many_arguments)]
    async fn run_tool_loop<'a>(
        &'a self,
        client: &'a Arc<dyn Llm>,
        model: &'a str,
        msg: &'a Message,
        system: &'a str,
        user_prompt: &'a str,
        kind: Option<&'a str>,
        agent_id: &'a str,
        task_id: Option<&'a str>,
        tools: ToolDeclarations,
        split_after_dispatch: bool,
    ) -> Result<String, String> {
        let mut state = ToolLoopState {
            contents: vec![
                Content::new("system").with_text(system),
                Content::new("user").with_text(user_prompt),
            ],
            tools_list: Vec::new(),
            acc: String::new(),
            // 当前活跃消息：AskUserQuestion 创建提问卡片后，后续输出会新建消息承载（active 置空后按需创建）。
            active_msg: Some(msg.clone()),
            // 提问卡片之前那条消息的正文（若模型在提问后不再输出，用于返回已有内容）。
            previous_acc: String::new(),
            tool_rounds: 0,
            chunk_step: 0,
            need_separator: false,
            final_msg: None,
            final_acc: String::new(),
            // 按消息 id 维护流式落库节流状态（活跃消息、分派后汇总消息各自独立）。
            trackers: HashMap::new(),
        };
        let mut finish_reason = ToolLoopStop::MaxRounds;
        let mut hit_tool_limit = false;
        // 工具执行受本次请求声明的工具集约束：只有声明过的工具才允许真正执行。
        // - 分派只有一层：仅当本次请求的工具集包含 `dispatch_agent`（主控追问）时才允许执行分派。
        //   子 Agent 的请求只声明 6 个会话工具，即使模型幻觉 / 被文件内容注入出同名 FunctionCall，
        //   也只能收到错误结果而不会递归分派。
        // - `AskUserQuestion` 同样只允许声明了该工具的主控请求调用。
        // - 其余会话工具（list_files / read_file / write_file / run_command）只允许声明过它们的请求执行；
        //   未声明的调用不执行、不生成工具卡片，只回错误 FunctionResponse（澄清阶段仅声明 `AskUserQuestion`，依赖此约束）。
        let can_dispatch = tools.contains_key("dispatch_agent");
        let can_ask_user = tools.contains_key("AskUserQuestion");

        for _round in 0..agent_tools::MAX_TOOL_ROUNDS {
            if self.is_cancelled() {
                self.flush_active_progress(&state.active_msg, &state.acc, &mut state.trackers)
                    .await;
                return Ok(state.acc);
            }
            let mut request = LlmRequest::new(model.to_string(), state.contents.clone());
            request.tools = tools.clone();
            let (mut stream, deadline, mut cancel) = match self
                .open_tool_round_stream(client, request)
                .await
            {
                OpenRoundStream::Ready {
                    stream,
                    deadline,
                    cancel,
                } => (stream, deadline, cancel),
                OpenRoundStream::Cancelled => {
                    self.flush_active_progress(&state.active_msg, &state.acc, &mut state.trackers)
                        .await;
                    return Ok(state.acc);
                }
                OpenRoundStream::Failed(err) | OpenRoundStream::Timeout(err) => {
                    if state.acc.trim().is_empty() && state.tools_list.is_empty() {
                        self.flush_active_progress(
                            &state.active_msg,
                            &state.acc,
                            &mut state.trackers,
                        )
                        .await;
                        return Err(err);
                    }
                    let active = self
                        .ensure_active_message(&mut state.active_msg, msg, kind)
                        .await?;
                    let tracker = state.trackers.entry(active.id.clone()).or_default();
                    self.append_message_note(
                        &active.id,
                        &mut state.acc,
                        "\n\n（模型调用中断，已保留已生成内容）",
                        tracker,
                    )
                    .await;
                    self.emit_truncation_warning(&err).await;
                    finish_reason = ToolLoopStop::ModelCallFailed;
                    break;
                }
            };

            let round = self
                .consume_tool_round(
                    &mut state,
                    &mut stream,
                    deadline,
                    &mut cancel,
                    msg,
                    kind,
                    split_after_dispatch,
                )
                .await;
            let (content_parts, calls, round_text, usage) = match round {
                RoundConsume::Cancelled => {
                    self.flush_active_progress(&state.active_msg, &state.acc, &mut state.trackers)
                        .await;
                    return Ok(state.acc);
                }
                RoundConsume::Failed(err) => {
                    self.flush_active_progress(&state.active_msg, &state.acc, &mut state.trackers)
                        .await;
                    return Err(err);
                }
                RoundConsume::Done {
                    content_parts,
                    calls,
                    round_text,
                    usage,
                } => (content_parts, calls, round_text, usage),
            };
            // 本轮模型调用已读完流：尽力落库最后一次非 None 的用量（无 usage_metadata 时不记录）。
            self.record_usage(agent_id, model, usage).await;
            if calls.is_empty() {
                if split_after_dispatch
                    && let Some(done) = self
                        .finish_round_without_calls(
                            &mut state,
                            msg,
                            kind,
                            round_text,
                            split_after_dispatch,
                        )
                        .await?
                {
                    return Ok(done);
                }
                finish_reason = ToolLoopStop::Finished;
                break;
            }
            if split_after_dispatch && !round_text.is_empty() {
                // 本轮发起了工具调用：先把叙述文本写入当前活跃消息（工具卡片保持同消息），再执行工具调用。
                if let Some(done) = self
                    .flush_round_to_active(&mut state, msg, kind, &round_text)
                    .await?
                {
                    return Ok(done);
                }
            }
            state.contents.push(Content {
                role: "model".to_string(),
                parts: content_parts,
            });
            match self
                .run_tool_calls(
                    &mut state,
                    calls,
                    msg,
                    kind,
                    agent_id,
                    task_id,
                    &tools,
                    can_dispatch,
                    can_ask_user,
                    &mut hit_tool_limit,
                )
                .await
            {
                ToolCallsRun::Continue => {}
                ToolCallsRun::Cancelled => {
                    self.flush_active_progress(&state.active_msg, &state.acc, &mut state.trackers)
                        .await;
                    return Ok(state.acc);
                }
                ToolCallsRun::Failed(err) => return Err(err),
            }
            if state.tool_rounds >= agent_tools::MAX_TOOL_CALLS {
                hit_tool_limit = true;
            }
            if hit_tool_limit {
                finish_reason = ToolLoopStop::HitToolLimit;
                break;
            }
            state.need_separator = true;
        }
        self.finalize_tool_loop(&mut state, msg, kind, finish_reason)
            .await
    }

    /// 在给定截止时间与取消信号下发起一次模型请求并打开响应流。
    /// 区分取消 / 超时 / 生成错误，具体重试与回退策略由调用方决定。
    async fn open_stream_once(
        &self,
        client: &Arc<dyn Llm>,
        request: LlmRequest,
        deadline: tokio::time::Instant,
    ) -> OpenRoundStream {
        let mut cancel = self.cancel.clone();
        let generated = tokio::select! {
            res = tokio::time::timeout_at(deadline, client.generate_content(request, true)) => match res {
                Ok(Ok(stream)) => Ok(stream),
                Ok(Err(err)) => Err(err.to_string()),
                Err(_) => return OpenRoundStream::Timeout(agents::llm_timeout_message()),
            },
            _ = wait_cancel(&mut cancel) => return OpenRoundStream::Cancelled,
        };
        match generated {
            Ok(stream) => OpenRoundStream::Ready {
                stream,
                deadline,
                cancel,
            },
            Err(err) => OpenRoundStream::Failed(err),
        }
    }

    /// 带一次重试地打开模型响应流：每次尝试都使用全新超时窗口，生成超时 / 取消立即返回不重试。
    async fn open_stream_with_retry(
        &self,
        client: &Arc<dyn Llm>,
        request: &LlmRequest,
        timeout: Duration,
    ) -> Result<
        (
            adk_rust::LlmResponseStream,
            tokio::time::Instant,
            tokio::sync::watch::Receiver<bool>,
        ),
        String,
    > {
        let mut last_err = String::new();
        for attempt in 0..2 {
            let deadline = tokio::time::Instant::now() + timeout;
            match self
                .open_stream_once(client, request.clone(), deadline)
                .await
            {
                OpenRoundStream::Ready {
                    stream,
                    deadline,
                    cancel,
                } => return Ok((stream, deadline, cancel)),
                OpenRoundStream::Cancelled => return Err("cancelled".to_string()),
                OpenRoundStream::Timeout(err) => return Err(err),
                OpenRoundStream::Failed(err) => {
                    last_err = err;
                    if attempt == 0 {
                        tracing::warn!("模型调用失败，重试一次：{last_err}");
                    }
                }
            }
        }
        Err(last_err)
    }

    /// 发起一轮模型请求并打开响应流（含超时与取消）。
    async fn open_tool_round_stream(
        &self,
        client: &Arc<dyn Llm>,
        request: LlmRequest,
    ) -> OpenRoundStream {
        let deadline = tokio::time::Instant::now() + agents::LLM_REQUEST_TIMEOUT;
        self.open_stream_once(client, request, deadline).await
    }

    /// 读取一轮模型响应流：流式输出文本 / 思考增量，收集工具调用；超时 / 中断保留已生成内容。
    #[allow(clippy::too_many_arguments)]
    async fn consume_tool_round(
        &self,
        state: &mut ToolLoopState,
        stream: &mut adk_rust::LlmResponseStream,
        deadline: tokio::time::Instant,
        cancel: &mut tokio::sync::watch::Receiver<bool>,
        msg: &Message,
        kind: Option<&str>,
        split_after_dispatch: bool,
    ) -> RoundConsume {
        let mut content_parts: Vec<Part> = Vec::new();
        let mut usage_tracker = agents::UsageTracker::default();
        let mut calls: Vec<PendingToolCall> = Vec::new();
        let mut pending_text = String::new();
        // split_after_dispatch 模式下本轮文本先缓冲，待本轮是否发起工具调用确定后再决定写入哪条消息。
        let mut round_text = String::new();
        loop {
            if self.is_cancelled() {
                if let Err(err) = self
                    .flush_round_on_cancel_state(state, msg, kind, &mut round_text)
                    .await
                {
                    return RoundConsume::Failed(err);
                }
                return RoundConsume::Cancelled;
            }
            let next = tokio::select! {
                res = tokio::time::timeout_at(deadline, stream.next()) => Some(res),
                _ = wait_cancel(cancel) => None,
            };
            let Some(next) = next else {
                if let Err(err) = self
                    .flush_round_on_cancel_state(state, msg, kind, &mut round_text)
                    .await
                {
                    return RoundConsume::Failed(err);
                }
                return RoundConsume::Cancelled;
            };
            let item = match next {
                Ok(Some(item)) => item,
                Ok(None) => break,
                Err(_) => {
                    let timeout_msg = agents::llm_timeout_message();
                    match self
                        .handle_truncated_round(
                            state,
                            &mut round_text,
                            msg,
                            kind,
                            split_after_dispatch,
                            pending_text.is_empty(),
                            timeout_msg.clone(),
                            format!("\n\n（{timeout_msg}，已保留已生成内容）"),
                            timeout_msg,
                        )
                        .await
                    {
                        TruncationOutcome::Continue => break,
                        TruncationOutcome::Cancelled => return RoundConsume::Cancelled,
                        TruncationOutcome::Failed(err) => return RoundConsume::Failed(err),
                    }
                }
            };
            let response = match item {
                Ok(response) => response,
                Err(err) => {
                    let err_msg = err.to_string();
                    match self
                        .handle_truncated_round(
                            state,
                            &mut round_text,
                            msg,
                            kind,
                            split_after_dispatch,
                            pending_text.is_empty(),
                            err_msg.clone(),
                            "\n\n（模型输出中断，已保留已生成内容）".to_string(),
                            err_msg,
                        )
                        .await
                    {
                        TruncationOutcome::Continue => break,
                        TruncationOutcome::Cancelled => return RoundConsume::Cancelled,
                        TruncationOutcome::Failed(err) => return RoundConsume::Failed(err),
                    }
                }
            };
            usage_tracker.observe(response.usage_metadata.as_ref());
            let Some(content) = response.content else {
                continue;
            };
            for part in content.parts {
                match &part {
                    Part::Text { text } => {
                        if text.is_empty() {
                            continue;
                        }
                        pending_text.push_str(text);
                        if split_after_dispatch {
                            // 缓冲本轮文本，轮次结束后再决定写入工作消息还是新建的汇总消息。
                            round_text.push_str(text);
                        } else {
                            let active = match self
                                .ensure_active_message(&mut state.active_msg, msg, kind)
                                .await
                            {
                                Ok(active) => active,
                                Err(err) => return RoundConsume::Failed(err),
                            };
                            let tracker = state.trackers.entry(active.id.clone()).or_default();
                            if state.need_separator && !state.acc.is_empty() {
                                state.acc.push_str("\n\n");
                                self.record_text_delta(
                                    &active.id, "message", "\n\n", &state.acc, tracker,
                                )
                                .await;
                                self.emit(EngineEvent::MessageDelta {
                                    message_id: active.id.clone(),
                                    delta: "\n\n".to_string(),
                                })
                                .await;
                                state.need_separator = false;
                            }
                            if self
                                .stream_text_chunks(
                                    &active.id,
                                    &mut state.acc,
                                    text,
                                    &mut state.chunk_step,
                                    tracker,
                                )
                                .await
                            {
                                return RoundConsume::Cancelled;
                            }
                        }
                        content_parts.push(part);
                    }
                    Part::Thinking { thinking, .. } => {
                        if thinking.is_empty() {
                            continue;
                        }
                        let active = match self
                            .ensure_active_message(&mut state.active_msg, msg, kind)
                            .await
                        {
                            Ok(active) => active,
                            Err(err) => return RoundConsume::Failed(err),
                        };
                        let tracker = state.trackers.entry(active.id.clone()).or_default();
                        self.record_text_delta(
                            &active.id, "thinking", thinking, &state.acc, tracker,
                        )
                        .await;
                        self.emit(EngineEvent::ThinkingDelta {
                            message_id: active.id.clone(),
                            delta: thinking.clone(),
                        })
                        .await;
                        content_parts.push(part);
                    }
                    Part::FunctionCall { name, args, id, .. } => {
                        let call_id = id.clone().unwrap_or_else(|| new_id("call"));
                        calls.push(PendingToolCall {
                            call_id,
                            name: name.clone(),
                            args: args.clone(),
                        });
                        content_parts.push(part);
                    }
                    _ => {}
                }
            }
        }
        RoundConsume::Done {
            content_parts,
            calls,
            round_text,
            usage: usage_tracker.take(),
        }
    }

    /// 流读取中途超时 / 出错的统一收尾：无任何内容时直接失败；否则先补存缓冲文本并追加中断说明与告警。
    #[allow(clippy::too_many_arguments)]
    async fn handle_truncated_round(
        &self,
        state: &mut ToolLoopState,
        round_text: &mut String,
        msg: &Message,
        kind: Option<&str>,
        split_after_dispatch: bool,
        pending_text_empty: bool,
        fail_message: String,
        note: String,
        warning_detail: String,
    ) -> TruncationOutcome {
        if state.acc.trim().is_empty() && state.tools_list.is_empty() && pending_text_empty {
            self.flush_active_progress(&state.active_msg, &state.acc, &mut state.trackers)
                .await;
            return TruncationOutcome::Failed(fail_message);
        }
        if split_after_dispatch && !round_text.is_empty() {
            let active = match self
                .ensure_active_message(&mut state.active_msg, msg, kind)
                .await
            {
                Ok(active) => active,
                Err(err) => return TruncationOutcome::Failed(err),
            };
            let tracker = state.trackers.entry(active.id.clone()).or_default();
            if self
                .flush_round_text(
                    &active.id,
                    &mut state.acc,
                    round_text,
                    &mut state.need_separator,
                    &mut state.chunk_step,
                    tracker,
                )
                .await
            {
                self.flush_active_progress(&state.active_msg, &state.acc, &mut state.trackers)
                    .await;
                return TruncationOutcome::Cancelled;
            }
            round_text.clear();
        }
        let active = match self
            .ensure_active_message(&mut state.active_msg, msg, kind)
            .await
        {
            Ok(active) => active,
            Err(err) => return TruncationOutcome::Failed(err),
        };
        let tracker = state.trackers.entry(active.id.clone()).or_default();
        self.append_message_note(&active.id, &mut state.acc, &note, tracker)
            .await;
        self.emit_truncation_warning(&warning_detail).await;
        TruncationOutcome::Continue
    }

    /// 取消 / 提前返回前刷出当前轮缓冲文本与活跃消息进度（使用工具循环状态）。
    async fn flush_round_on_cancel_state(
        &self,
        state: &mut ToolLoopState,
        msg: &Message,
        kind: Option<&str>,
        round_text: &mut String,
    ) -> Result<(), String> {
        if !round_text.trim().is_empty() {
            let active = self
                .ensure_active_message(&mut state.active_msg, msg, kind)
                .await?;
            let tracker = state.trackers.entry(active.id.clone()).or_default();
            let _ = self
                .flush_round_text(
                    &active.id,
                    &mut state.acc,
                    round_text,
                    &mut state.need_separator,
                    &mut state.chunk_step,
                    tracker,
                )
                .await;
            round_text.clear();
        }
        self.flush_active_progress(&state.active_msg, &state.acc, &mut state.trackers)
            .await;
        Ok(())
    }

    /// 把缓冲的本轮文本刷入当前活跃消息；返回 `Some(acc)` 表示期间被取消（调用方直接返回）。
    async fn flush_round_to_active(
        &self,
        state: &mut ToolLoopState,
        msg: &Message,
        kind: Option<&str>,
        round_text: &str,
    ) -> Result<Option<String>, String> {
        let active = self
            .ensure_active_message(&mut state.active_msg, msg, kind)
            .await?;
        let tracker = state.trackers.entry(active.id.clone()).or_default();
        if self
            .flush_round_text(
                &active.id,
                &mut state.acc,
                round_text,
                &mut state.need_separator,
                &mut state.chunk_step,
                tracker,
            )
            .await
        {
            self.flush_active_progress(&state.active_msg, &state.acc, &mut state.trackers)
                .await;
            return Ok(Some(state.acc.clone()));
        }
        Ok(None)
    }

    /// 本轮模型不再调用工具时的收尾：`split_after_dispatch` 下按是否发生分派决定写入汇总消息或活跃消息。
    /// 返回 `Some(acc)` 表示期间被取消。
    #[allow(clippy::too_many_arguments)]
    async fn finish_round_without_calls(
        &self,
        state: &mut ToolLoopState,
        msg: &Message,
        kind: Option<&str>,
        round_text: String,
        split_after_dispatch: bool,
    ) -> Result<Option<String>, String> {
        if !split_after_dispatch {
            return Ok(None);
        }
        let dispatched = self.dispatches.load(Ordering::SeqCst) > 0;
        if dispatched && !round_text.trim().is_empty() {
            // 已发生分派：最终答复写入新建的 lead 汇总消息（排在子 Agent 消息之后）。
            let summary_msg = self
                .start_message_full(
                    "agent",
                    Some("lead"),
                    Some("normal"),
                    None,
                    Some(&self.run_id),
                    None,
                    None,
                    None,
                    "",
                    "streaming",
                )
                .await
                .map_err(|e| e.to_string())?;
            let summary_tracker = state.trackers.entry(summary_msg.id.clone()).or_default();
            if self
                .stream_text_chunks(
                    &summary_msg.id,
                    &mut state.final_acc,
                    &round_text,
                    &mut state.chunk_step,
                    summary_tracker,
                )
                .await
            {
                // 取消路径与恢复语义一致：落库已生成内容并把分派汇总消息收尾为 error，不遗留 streaming。
                self.persist_message_progress(&summary_msg.id, &state.final_acc)
                    .await;
                let _ = repo::finish_message(
                    &self.pool,
                    &summary_msg.id,
                    &state.final_acc,
                    "error",
                    Some("normal"),
                )
                .await;
                self.flush_active_progress(&state.active_msg, &state.acc, &mut state.trackers)
                    .await;
                return Ok(Some(state.acc.clone()));
            }
            self.persist_message_progress(&summary_msg.id, &state.final_acc)
                .await;
            let _ = repo::finish_message(
                &self.pool,
                &summary_msg.id,
                &state.final_acc,
                "done",
                Some("normal"),
            )
            .await;
            self.emit(EngineEvent::MessageEnd {
                message_id: summary_msg.id.clone(),
                kind: Some("normal".to_string()),
            })
            .await;
            state.final_msg = Some(summary_msg);
        } else if !round_text.is_empty() {
            // 未发生分派：正文写入当前活跃消息（AskUserQuestion 之后为新消息）。
            if let Some(done) = self
                .flush_round_to_active(state, msg, kind, &round_text)
                .await?
            {
                return Ok(Some(done));
            }
        }
        Ok(None)
    }

    /// 工具循环结束后的收尾：未完成时补终止提示，校验空答复，落库并结束活跃消息。
    async fn finalize_tool_loop(
        &self,
        state: &mut ToolLoopState,
        msg: &Message,
        kind: Option<&str>,
        finish_reason: ToolLoopStop,
    ) -> Result<String, String> {
        if self.is_cancelled() {
            self.flush_active_progress(&state.active_msg, &state.acc, &mut state.trackers)
                .await;
            return Ok(state.acc.clone());
        }
        if matches!(
            finish_reason,
            ToolLoopStop::HitToolLimit | ToolLoopStop::MaxRounds
        ) {
            let reason = if matches!(finish_reason, ToolLoopStop::HitToolLimit) {
                format!(
                    "已达到工具调用次数上限（{} 次），已停止继续调用工具",
                    agent_tools::MAX_TOOL_CALLS
                )
            } else {
                format!(
                    "已达到最大工具调用轮数（{} 轮），已停止继续调用工具",
                    agent_tools::MAX_TOOL_ROUNDS
                )
            };
            tracing::warn!("{reason}");
            let _ = self
                .emit(EngineEvent::Warning {
                    message: format!("工具调用已终止：{reason}，已输出当前结果"),
                })
                .await;
            if !state.acc.trim().is_empty() && !state.acc.ends_with('\n') {
                state.acc.push('\n');
            }
            let note = format!("\n\n> 工具调用已终止：{reason}。以上为已完成的工具调用结果。");
            state.acc.push_str(&note);
            let active = self
                .ensure_active_message(&mut state.active_msg, msg, kind)
                .await?;
            let tracker = state.trackers.entry(active.id.clone()).or_default();
            self.record_text_delta(&active.id, "message", &note, &state.acc, tracker)
                .await;
            self.emit(EngineEvent::MessageDelta {
                message_id: active.id.clone(),
                delta: note,
            })
            .await;
        }
        // 分派后最终答复在新建汇总消息里；工作消息可能只有工具卡片（正文为空）。
        let answer_is_empty = match &state.final_msg {
            Some(_) => state.final_acc.trim().is_empty(),
            None => {
                state.active_msg.is_some()
                    && state.acc.trim().is_empty()
                    && state.previous_acc.trim().is_empty()
            }
        };
        if answer_is_empty {
            self.flush_active_progress(&state.active_msg, &state.acc, &mut state.trackers)
                .await;
            return Err("模型返回了空内容".to_string());
        }
        let kind_owned = kind.map(str::to_string);
        if let Some(active) = state.active_msg.take() {
            self.persist_message_progress(&active.id, &state.acc).await;
            let _ = repo::finish_message(
                &self.pool,
                &active.id,
                &state.acc,
                "done",
                kind_owned.as_deref(),
            )
            .await;
            self.emit(EngineEvent::MessageEnd {
                message_id: active.id,
                kind: kind_owned,
            })
            .await;
        }
        if state.final_msg.is_some() {
            return Ok(state.final_acc.clone());
        }
        Ok(if state.acc.trim().is_empty() {
            state.previous_acc.clone()
        } else {
            state.acc.clone()
        })
    }

    /// 多轮追问：结合历史对话与已产出文件，由主控直接回答；简单问题直接回复，
    /// 需要子 Agent 参与时可按需调用 `dispatch_agent` 分派（不重跑整套提问 / 拆解流程）。
    pub(super) async fn stream_follow_up(&self, msg: &Message, history: &str) -> String {
        let backend = self.backend_for_role("lead");
        match &backend {
            TextBackend::Llm { client, model } => {
                let system = self
                    .role_system_prompt("lead", FOLLOW_UP_LEAD_SYSTEM_SUFFIX)
                    .await;
                match self
                    .stream_llm_with_tools(
                        client,
                        model,
                        msg,
                        &system,
                        history,
                        Some("normal"),
                        "lead",
                        None,
                        agent_tools::follow_up_lead_declarations(),
                        true,
                    )
                    .await
                {
                    Ok(text) => text,
                    Err(err) => {
                        if self.is_cancelled() {
                            return String::new();
                        }
                        tracing::warn!("真实模型处理追问失败，回退演示文案：{err}");
                        let _ = self
                            .emit(EngineEvent::Warning {
                                message: format!("模型处理追问失败，已回退演示文案：{err}"),
                            })
                            .await;
                        let fallback = self.mock_follow_up_text();
                        self.stream_text(msg, &fallback, Some("normal")).await
                    }
                }
            }
            TextBackend::Mock => {
                let fallback = self.mock_follow_up_text();
                self.stream_text(msg, &fallback, Some("normal")).await
            }
        }
    }

    pub(super) fn mock_follow_up_text(&self) -> String {
        format!(
            "已收到你的后续消息：「{}」。我会沿用上一轮协作的上下文继续与你讨论，不会重新执行整套拆解与分派流程；你可以继续追问细节，或指出需要调整的方案与文件。",
            crate::text::truncate_collapsed(&self.prompt, 120)
        )
    }

    /// 阶段级 LLM 失败后的统一回退：输出该阶段演示文案并发送非终止 warning。
    /// `warning_first=true` 时先发 warning 再流式输出（修复 / 复检 / 追问分派路径保持原事件顺序）。
    #[allow(clippy::too_many_arguments)]
    pub(super) async fn fallback_stage_text(
        &self,
        msg: &Message,
        role_id: &str,
        stage: &str,
        kind: Option<&str>,
        extra_context: &str,
        warning: String,
        warning_first: bool,
    ) -> String {
        if warning_first {
            let _ = self
                .emit(EngineEvent::Warning {
                    message: warning.clone(),
                })
                .await;
        }
        let fallback = mock::stage_text(role_id, stage, &self.prompt, extra_context);
        let text = self.stream_text(msg, &fallback, kind).await;
        if !warning_first {
            let _ = self.emit(EngineEvent::Warning { message: warning }).await;
        }
        text
    }

    /// 生成并流式输出一个阶段的文本，返回最终完整内容（用于任务结果与汇总）。
    pub(super) async fn stream_stage(
        &self,
        msg: &Message,
        role_id: &str,
        stage: &str,
        kind: Option<&str>,
        extra_context: &str,
    ) -> String {
        let backend = self.backend_for_role(role_id);
        if let TextBackend::Llm { client, model } = &backend {
            match self
                .stream_from_llm(client, model, msg, role_id, stage, kind, extra_context)
                .await
            {
                Ok(text) => return text,
                Err(err) => {
                    if self.is_cancelled() {
                        return String::new();
                    }
                    tracing::warn!("真实模型调用失败（阶段 {stage}），回退到演示文案：{err}");
                    // 阶段级失败不是致命错误：发出非终止的 warning，并继续输出演示文案完成本轮。
                    return self
                        .fallback_stage_text(
                            msg,
                            role_id,
                            stage,
                            kind,
                            extra_context,
                            format!("模型调用失败，已回退到演示文案：{err}"),
                            true,
                        )
                        .await;
                }
            }
        }
        let text = mock::stage_text(role_id, stage, &self.prompt, extra_context);
        self.stream_text(msg, &text, kind).await
    }
}

#[cfg(test)]
#[path = "stream_tests.rs"]
mod tests;
