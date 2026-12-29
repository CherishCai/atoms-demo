//! 文本与模型流式输出：分块节奏控制、模型请求、工具循环与阶段 / 追问输出。

use std::collections::HashMap;
use std::sync::Arc;
use std::sync::atomic::Ordering;
use std::time::Duration;

use adk_rust::prelude::{Content, Llm, LlmRequest, Part};
use adk_rust::{FunctionResponseData, ToolDeclarations};
use futures_util::StreamExt;

use crate::agent_tools;
use crate::agents;
use crate::mock;
use crate::models::{EngineEvent, Message};
use crate::repo::{self, new_id, now_iso};

use super::context::ProgressTracker;
use super::hub::wait_cancel;
use super::{RunContext, TextBackend, agent_label, chunk_delay, split_chunks, stage_label};

impl RunContext {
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
            acc.push_str(&chunk);
            self.record_text_delta(&msg.id, "message", &chunk, &acc, &mut tracker)
                .await;
            self.emit(EngineEvent::MessageDelta {
                message_id: msg.id.clone(),
                delta: chunk,
            })
            .await;
            let d = chunk_delay(self.delay_ms, i);
            if d > 0 {
                self.sleep_or_cancel(Duration::from_millis(d)).await;
            }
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
            acc.push_str(&chunk);
            self.record_text_delta(msg_id, "message", &chunk, acc, tracker)
                .await;
            self.emit(EngineEvent::MessageDelta {
                message_id: msg_id.to_string(),
                delta: chunk,
            })
            .await;
            let d = chunk_delay(self.delay_ms, *chunk_step);
            *chunk_step += 1;
            if d > 0 {
                self.sleep_or_cancel(Duration::from_millis(d)).await;
            }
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
            acc.push_str("\n\n");
            self.record_text_delta(msg_id, "message", "\n\n", acc, tracker)
                .await;
            self.emit(EngineEvent::MessageDelta {
                message_id: msg_id.to_string(),
                delta: "\n\n".to_string(),
            })
            .await;
            *need_separator = false;
        }
        self.stream_text_chunks(msg_id, acc, text, chunk_step, tracker)
            .await
    }

    /// 取消 / 提前返回前刷出当前轮缓冲文本（`round_text`）与活跃消息进度，避免丢弃已生成内容。
    #[allow(clippy::too_many_arguments)]
    async fn flush_round_on_cancel(
        &self,
        active_msg: &mut Option<Message>,
        acc: &mut String,
        template: &Message,
        kind: Option<&str>,
        round_text: &mut String,
        need_separator: &mut bool,
        chunk_step: &mut usize,
        trackers: &mut HashMap<String, ProgressTracker>,
    ) -> Result<(), String> {
        if !round_text.trim().is_empty() {
            let active = self
                .ensure_active_message(active_msg, template, kind)
                .await?;
            let tracker = trackers.entry(active.id.clone()).or_default();
            let _ = self
                .flush_round_text(
                    &active.id,
                    acc,
                    round_text,
                    need_separator,
                    chunk_step,
                    tracker,
                )
                .await;
            round_text.clear();
        }
        self.flush_active_progress(active_msg, acc, trackers).await;
        Ok(())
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
        let history = self.agent_history(role_id).await;
        let history_block = if history.trim().is_empty() {
            String::new()
        } else {
            format!("\n\n【你的历史工作】\n{history}")
        };
        let prompt_with_attachments = self.prompt_with_attachments();
        let user_prompt = if extra_context.trim().is_empty() {
            format!(
                "用户需求：{}\n\n请以「{}」角色完成「{}」阶段，直接用简洁的中文输出结果（不超过 260 字），不要复述指令。{}",
                prompt_with_attachments,
                agent_label(role_id),
                stage_label(stage),
                history_block
            )
        } else {
            format!(
                "用户需求：{}\n\n前序产出摘要：\n{}\n\n请以「{}」角色完成「{}」阶段，直接用简洁的中文输出结果（不超过 260 字），不要复述指令。{}",
                prompt_with_attachments,
                extra_context,
                agent_label(role_id),
                stage_label(stage),
                history_block
            )
        };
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
        let mut deadline = tokio::time::Instant::now() + timeout;
        let mut cancel = self.cancel.clone();
        let mut stream = {
            let mut last_err = String::new();
            let mut opened = None;
            for attempt in 0..2 {
                // 每次尝试重新计算完整超时窗口：首次尝试失败 / 超时后重试不继承剩余时间。
                deadline = tokio::time::Instant::now() + timeout;
                let generated = tokio::select! {
                    res = tokio::time::timeout_at(deadline, client.generate_content(request.clone(), true)) => match res {
                        Ok(Ok(stream)) => Ok(stream),
                        Ok(Err(err)) => Err(err.to_string()),
                        Err(_) => return Err(agents::llm_timeout_message()),
                    },
                    _ = wait_cancel(&mut cancel) => return Err("cancelled".to_string()),
                };
                match generated {
                    Ok(stream) => {
                        opened = Some(stream);
                        break;
                    }
                    Err(err) => {
                        last_err = err;
                        if attempt == 0 {
                            tracing::warn!("模型调用失败，重试一次：{last_err}");
                        }
                    }
                }
            }
            match opened {
                Some(stream) => stream,
                None => return Err(last_err),
            }
        };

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
                        for chunk in split_chunks(text, 4) {
                            if self.is_cancelled() {
                                self.persist_message_progress(&msg.id, &acc).await;
                                return Err("cancelled".to_string());
                            }
                            acc.push_str(&chunk);
                            self.record_text_delta(&msg.id, "message", &chunk, &acc, &mut tracker)
                                .await;
                            self.emit(EngineEvent::MessageDelta {
                                message_id: msg.id.clone(),
                                delta: chunk,
                            })
                            .await;
                            let d = chunk_delay(self.delay_ms, chunk_step);
                            chunk_step += 1;
                            if d > 0 {
                                self.sleep_or_cancel(Duration::from_millis(d)).await;
                            }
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
        Box::pin(async move {
            let mut contents: Vec<Content> = vec![
                Content::new("system").with_text(system),
                Content::new("user").with_text(user_prompt),
            ];
            let mut tools_list: Vec<serde_json::Value> = Vec::new();
            let mut acc = String::new();
            // 当前活跃消息：AskUserQuestion 创建提问卡片后，后续输出会新建消息承载（active 置空后按需创建）。
            let mut active_msg: Option<Message> = Some(msg.clone());
            // 提问卡片之前那条消息的正文（若模型在提问后不再输出，用于返回已有内容）。
            let mut previous_acc = String::new();
            let mut tool_rounds = 0usize;
            let mut chunk_step = 0usize;
            let mut finished = false;
            let mut need_separator = false;
            let mut hit_tool_limit = false;
            // 本轮发起生成请求就中断并已发送截断告警时，避免收尾的「工具调用已终止」再重复告警一次。
            let mut truncation_warned_before_finish = false;
            // 工具执行受本次请求声明的工具集约束：只有声明过的工具才允许真正执行。
            // - 分派只有一层：仅当本次请求的工具集包含 `dispatch_agent`（主控追问）时才允许执行分派。
            //   子 Agent 的请求只声明 6 个会话工具，即使模型幻觉 / 被文件内容注入出同名 FunctionCall，
            //   也只能收到错误结果而不会递归分派。
            // - `AskUserQuestion` 同样只允许声明了该工具的主控请求调用。
            // - 其余会话工具（list_files / read_file / write_file / run_command）只允许声明过它们的请求执行；
            //   未声明的调用不执行、不生成工具卡片，只回错误 FunctionResponse（澄清阶段仅声明 `AskUserQuestion`，依赖此约束）。
            let can_dispatch = tools.contains_key("dispatch_agent");
            let can_ask_user = tools.contains_key("AskUserQuestion");
            // 分派后新建的主控汇总消息及其累积正文（仅 split_after_dispatch 且确实发生分派时使用）。
            let mut final_msg: Option<Message> = None;
            let mut final_acc = String::new();
            // 按消息 id 维护流式落库节流状态（活跃消息、分派后汇总消息各自独立）。
            let mut trackers: HashMap<String, ProgressTracker> = HashMap::new();

            for _round in 0..agent_tools::MAX_TOOL_ROUNDS {
                if self.is_cancelled() {
                    self.flush_active_progress(&active_msg, &acc, &mut trackers)
                        .await;
                    return Ok(acc);
                }
                let mut request = LlmRequest::new(model.to_string(), contents.clone());
                request.tools = tools.clone();
                let deadline = tokio::time::Instant::now() + agents::LLM_REQUEST_TIMEOUT;
                let mut cancel = self.cancel.clone();
                let generated = tokio::select! {
                    res = tokio::time::timeout_at(deadline, client.generate_content(request, true)) => match res {
                        Ok(Ok(stream)) => Ok(stream),
                        Ok(Err(err)) => Err(err.to_string()),
                        Err(_) => Err(agents::llm_timeout_message()),
                    },
                    _ = wait_cancel(&mut cancel) => {
                        self.flush_active_progress(&active_msg, &acc, &mut trackers).await;
                        return Ok(acc);
                    }
                };
                let mut stream = match generated {
                    Ok(stream) => stream,
                    Err(err) => {
                        if acc.trim().is_empty() && tools_list.is_empty() {
                            self.flush_active_progress(&active_msg, &acc, &mut trackers)
                                .await;
                            return Err(err);
                        }
                        let active = self
                            .ensure_active_message(&mut active_msg, msg, kind)
                            .await?;
                        let tracker = trackers.entry(active.id.clone()).or_default();
                        self.append_message_note(
                            &active.id,
                            &mut acc,
                            "\n\n（模型调用中断，已保留已生成内容）",
                            tracker,
                        )
                        .await;
                        self.emit_truncation_warning(&err).await;
                        truncation_warned_before_finish = true;
                        break;
                    }
                };
                let mut content_parts: Vec<Part> = Vec::new();
                let mut usage_tracker = agents::UsageTracker::default();
                let mut calls: Vec<(String, String, serde_json::Value, Option<String>)> =
                    Vec::new();
                let mut pending_text = String::new();
                // split_after_dispatch 模式下本轮文本先缓冲，待本轮是否发起工具调用确定后再决定写入哪条消息。
                let mut round_text = String::new();
                loop {
                    if self.is_cancelled() {
                        self.flush_round_on_cancel(
                            &mut active_msg,
                            &mut acc,
                            msg,
                            kind,
                            &mut round_text,
                            &mut need_separator,
                            &mut chunk_step,
                            &mut trackers,
                        )
                        .await?;
                        return Ok(acc);
                    }
                    let next = tokio::select! {
                        res = tokio::time::timeout_at(deadline, stream.next()) => Some(res),
                        _ = wait_cancel(&mut cancel) => None,
                    };
                    let Some(next) = next else {
                        self.flush_round_on_cancel(
                            &mut active_msg,
                            &mut acc,
                            msg,
                            kind,
                            &mut round_text,
                            &mut need_separator,
                            &mut chunk_step,
                            &mut trackers,
                        )
                        .await?;
                        return Ok(acc);
                    };
                    let item = match next {
                        Ok(Some(item)) => item,
                        Ok(None) => break,
                        Err(_) => {
                            let timeout_msg = agents::llm_timeout_message();
                            if acc.trim().is_empty()
                                && tools_list.is_empty()
                                && pending_text.is_empty()
                            {
                                self.flush_active_progress(&active_msg, &acc, &mut trackers)
                                    .await;
                                return Err(timeout_msg);
                            }
                            if split_after_dispatch && !round_text.is_empty() {
                                let active = self
                                    .ensure_active_message(&mut active_msg, msg, kind)
                                    .await?;
                                let tracker = trackers.entry(active.id.clone()).or_default();
                                if self
                                    .flush_round_text(
                                        &active.id,
                                        &mut acc,
                                        &round_text,
                                        &mut need_separator,
                                        &mut chunk_step,
                                        tracker,
                                    )
                                    .await
                                {
                                    self.flush_active_progress(&active_msg, &acc, &mut trackers)
                                        .await;
                                    return Ok(acc);
                                }
                                round_text.clear();
                            }
                            let active = self
                                .ensure_active_message(&mut active_msg, msg, kind)
                                .await?;
                            let tracker = trackers.entry(active.id.clone()).or_default();
                            self.append_message_note(
                                &active.id,
                                &mut acc,
                                &format!("\n\n（{timeout_msg}，已保留已生成内容）"),
                                tracker,
                            )
                            .await;
                            self.emit_truncation_warning(&timeout_msg).await;
                            break;
                        }
                    };
                    let response = match item {
                        Ok(response) => response,
                        Err(err) => {
                            if acc.trim().is_empty()
                                && tools_list.is_empty()
                                && pending_text.is_empty()
                            {
                                self.flush_active_progress(&active_msg, &acc, &mut trackers)
                                    .await;
                                return Err(err.to_string());
                            }
                            if split_after_dispatch && !round_text.is_empty() {
                                // 先把已缓冲的本轮文本写入工作消息，避免中断时丢失正文。
                                let active = self
                                    .ensure_active_message(&mut active_msg, msg, kind)
                                    .await?;
                                let tracker = trackers.entry(active.id.clone()).or_default();
                                if self
                                    .flush_round_text(
                                        &active.id,
                                        &mut acc,
                                        &round_text,
                                        &mut need_separator,
                                        &mut chunk_step,
                                        tracker,
                                    )
                                    .await
                                {
                                    self.flush_active_progress(&active_msg, &acc, &mut trackers)
                                        .await;
                                    return Ok(acc);
                                }
                                round_text.clear();
                            }
                            let active = self
                                .ensure_active_message(&mut active_msg, msg, kind)
                                .await?;
                            let tracker = trackers.entry(active.id.clone()).or_default();
                            let err_msg = err.to_string();
                            self.append_message_note(
                                &active.id,
                                &mut acc,
                                "\n\n（模型输出中断，已保留已生成内容）",
                                tracker,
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
                            Part::Text { text } => {
                                if text.is_empty() {
                                    continue;
                                }
                                pending_text.push_str(text);
                                if split_after_dispatch {
                                    // 缓冲本轮文本，轮次结束后再决定写入工作消息还是新建的汇总消息。
                                    round_text.push_str(text);
                                } else {
                                    let active = self
                                        .ensure_active_message(&mut active_msg, msg, kind)
                                        .await?;
                                    let tracker = trackers.entry(active.id.clone()).or_default();
                                    if need_separator && !acc.is_empty() {
                                        acc.push_str("\n\n");
                                        self.record_text_delta(
                                            &active.id, "message", "\n\n", &acc, tracker,
                                        )
                                        .await;
                                        self.emit(EngineEvent::MessageDelta {
                                            message_id: active.id.clone(),
                                            delta: "\n\n".to_string(),
                                        })
                                        .await;
                                        need_separator = false;
                                    }
                                    if self
                                        .stream_text_chunks(
                                            &active.id,
                                            &mut acc,
                                            text,
                                            &mut chunk_step,
                                            tracker,
                                        )
                                        .await
                                    {
                                        return Ok(acc);
                                    }
                                }
                                content_parts.push(part);
                            }
                            Part::Thinking { thinking, .. } => {
                                if thinking.is_empty() {
                                    continue;
                                }
                                let active = self
                                    .ensure_active_message(&mut active_msg, msg, kind)
                                    .await?;
                                let tracker = trackers.entry(active.id.clone()).or_default();
                                self.record_text_delta(
                                    &active.id, "thinking", thinking, &acc, tracker,
                                )
                                .await;
                                self.emit(EngineEvent::ThinkingDelta {
                                    message_id: active.id.clone(),
                                    delta: thinking.clone(),
                                })
                                .await;
                                content_parts.push(part);
                            }
                            Part::FunctionCall {
                                name,
                                args,
                                id,
                                thought_signature,
                            } => {
                                let call_id = id.clone().unwrap_or_else(|| new_id("call"));
                                calls.push((
                                    call_id,
                                    name.clone(),
                                    args.clone(),
                                    thought_signature.clone(),
                                ));
                                content_parts.push(part);
                            }
                            _ => {}
                        }
                    }
                }
                // 本轮模型调用已读完流：尽力落库最后一次非 None 的用量（无 usage_metadata 时不记录）。
                self.record_usage(agent_id, model, usage_tracker.take())
                    .await;
                if calls.is_empty() {
                    if split_after_dispatch {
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
                            let summary_tracker =
                                trackers.entry(summary_msg.id.clone()).or_default();
                            if self
                                .stream_text_chunks(
                                    &summary_msg.id,
                                    &mut final_acc,
                                    &round_text,
                                    &mut chunk_step,
                                    summary_tracker,
                                )
                                .await
                            {
                                self.flush_active_progress(&active_msg, &acc, &mut trackers)
                                    .await;
                                return Ok(acc);
                            }
                            self.persist_message_progress(&summary_msg.id, &final_acc)
                                .await;
                            let _ = repo::finish_message(
                                &self.pool,
                                &summary_msg.id,
                                &final_acc,
                                "done",
                                Some("normal"),
                            )
                            .await;
                            self.emit(EngineEvent::MessageEnd {
                                message_id: summary_msg.id.clone(),
                                kind: Some("normal".to_string()),
                            })
                            .await;
                            final_msg = Some(summary_msg);
                        } else if !round_text.is_empty() {
                            // 未发生分派：正文写入当前活跃消息（AskUserQuestion 之后为新消息）。
                            let active = self
                                .ensure_active_message(&mut active_msg, msg, kind)
                                .await?;
                            let tracker = trackers.entry(active.id.clone()).or_default();
                            if self
                                .flush_round_text(
                                    &active.id,
                                    &mut acc,
                                    &round_text,
                                    &mut need_separator,
                                    &mut chunk_step,
                                    tracker,
                                )
                                .await
                            {
                                self.flush_active_progress(&active_msg, &acc, &mut trackers)
                                    .await;
                                return Ok(acc);
                            }
                        }
                    }
                    finished = true;
                    break;
                }
                if split_after_dispatch && !round_text.is_empty() {
                    // 本轮发起了工具调用：先把叙述文本写入当前活跃消息（工具卡片保持同消息），再执行工具调用。
                    let active = self
                        .ensure_active_message(&mut active_msg, msg, kind)
                        .await?;
                    let tracker = trackers.entry(active.id.clone()).or_default();
                    if self
                        .flush_round_text(
                            &active.id,
                            &mut acc,
                            &round_text,
                            &mut need_separator,
                            &mut chunk_step,
                            tracker,
                        )
                        .await
                    {
                        self.flush_active_progress(&active_msg, &acc, &mut trackers)
                            .await;
                        return Ok(acc);
                    }
                }
                contents.push(Content {
                    role: "model".to_string(),
                    parts: content_parts,
                });
                for (call_id, name, args, _) in calls {
                    if self.is_cancelled() {
                        self.flush_active_progress(&active_msg, &acc, &mut trackers)
                            .await;
                        return Ok(acc);
                    }
                    if tool_rounds >= agent_tools::MAX_TOOL_CALLS {
                        // 超出总次数上限：不再执行，直接结束工具循环并给出明确终止提示。
                        hit_tool_limit = true;
                        break;
                    }
                    tool_rounds += 1;
                    // `AskUserQuestion` 以独立提问卡片呈现，不写入主控消息的工具卡片 / 分段，也不发 tool_update。
                    let is_ask_user = name == "AskUserQuestion";
                    let declared = tools.contains_key(&name);
                    // 只有声明过的工具才生成工具卡片；未声明的调用（包括子 Agent / 澄清阶段幻觉的
                    // dispatch_agent）不执行、不生成任何工具卡片，只回错误结果。
                    let has_card = !is_ask_user && declared;
                    let mut tool = serde_json::Value::Null;
                    if has_card {
                        let active = self
                            .ensure_active_message(&mut active_msg, msg, kind)
                            .await?;
                        let action = agent_tools::action_label(&name);
                        let target = agent_tools::target_for(&name, &args);
                        let input = agent_tools::input_preview(&name, &args);
                        tool = serde_json::json!({
                            "id": new_id("tool"),
                            "name": name.clone(),
                            "action": action,
                            "target": target,
                            "input": input,
                            "status": "running",
                            "started_at": now_iso(),
                        });
                        tools_list.push(tool.clone());
                        let _ = repo::save_message_tools(
                            &self.pool,
                            &active.id,
                            &serde_json::Value::Array(tools_list.clone()),
                        )
                        .await;
                        self.record_tool_segment(&active.id, &tool).await;
                        self.emit(EngineEvent::ToolUpdate {
                            message_id: active.id.clone(),
                            tool: tool.clone(),
                        })
                        .await;
                        self.pause(8).await;
                    }
                    let result = if name == "dispatch_agent" {
                        if can_dispatch {
                            self.dispatch_follow_up_agent(&args).await
                        } else {
                            agent_tools::ToolResult {
                            ok: false,
                            events: vec![],
                            output: "只有主控可以在追问阶段调用 dispatch_agent；子 Agent 不能再次分派，请直接完成任务并输出结果".into(),
                        }
                        }
                    } else if is_ask_user {
                        if can_ask_user {
                            self.ask_user_question(&args, &self.run_id).await
                        } else {
                            agent_tools::ToolResult {
                            ok: false,
                            events: vec![],
                            output: "只有主控可以调用 AskUserQuestion；当前请求未声明该工具，请直接完成任务并输出结果".into(),
                        }
                        }
                    } else if declared {
                        let policy =
                            match repo::get_write_policy(&self.pool, &self.session_id).await {
                                Ok(policy) => policy,
                                Err(err) => {
                                    tracing::warn!(
                                        "读取会话 {} 写文件审批策略失败，按 auto 处理：{err}",
                                        self.session_id
                                    );
                                    repo::DEFAULT_WRITE_POLICY.to_string()
                                }
                            };
                        // 命令执行审批策略只在真正调用 run_command 时读取，auto 模式保持原有直接执行行为。
                        let exec_policy = if name == "run_command" {
                            self.exec_policy().await
                        } else {
                            String::new()
                        };
                        if policy == "ask" && agent_tools::is_write_tool(&name) {
                            match self
                                .execute_write_tool_with_approval(
                                    agent_id,
                                    task_id,
                                    &name,
                                    &args,
                                    &mut tool,
                                    has_card,
                                    &mut active_msg,
                                    msg,
                                    kind,
                                    &mut tools_list,
                                )
                                .await
                            {
                                Some(res) => res,
                                None => {
                                    self.flush_active_progress(&active_msg, &acc, &mut trackers)
                                        .await;
                                    return Ok(acc);
                                }
                            }
                        } else if name == "run_command" && exec_policy == "ask" {
                            match self
                                .execute_command_with_approval(
                                    agent_id,
                                    task_id,
                                    &args,
                                    &mut tool,
                                    has_card,
                                    &mut active_msg,
                                    msg,
                                    kind,
                                    &mut tools_list,
                                )
                                .await
                            {
                                Some(res) => res,
                                None => {
                                    self.flush_active_progress(&active_msg, &acc, &mut trackers)
                                        .await;
                                    return Ok(acc);
                                }
                            }
                        } else {
                            let mut cancel = self.cancel.clone();
                            let exec = async {
                                // 写文件工具串行执行 prepare + apply，避免并行子 Agent 同时写同一路径产生重复文件。
                                let _write_guard = if agent_tools::is_write_tool(&name) {
                                    Some(self.write_lock.lock().await)
                                } else {
                                    None
                                };
                                agent_tools::execute(
                                    &self.pool,
                                    &self.config,
                                    self.runtime,
                                    &self.session_id,
                                    agent_id,
                                    task_id,
                                    &name,
                                    &args,
                                )
                                .await
                            };
                            tokio::select! {
                                res = exec => res,
                                _ = wait_cancel(&mut cancel) => {
                                    if has_card {
                                        tool["status"] = serde_json::json!("error");
                                        tool["output"] = serde_json::json!("已取消");
                                        tool["finished_at"] = serde_json::json!(now_iso());
                                        if let Some(last) = tools_list.last_mut() {
                                            *last = tool.clone();
                                        }
                                        let active = self
                                            .ensure_active_message(&mut active_msg, msg, kind)
                                            .await?;
                                        let _ = repo::save_message_tools(
                                            &self.pool,
                                            &active.id,
                                            &serde_json::Value::Array(tools_list.clone()),
                                        )
                                        .await;
                                        self.record_tool_segment(&active.id, &tool).await;
                                        self.emit(EngineEvent::ToolUpdate {
                                            message_id: active.id.clone(),
                                            tool,
                                        })
                                        .await;
                                    }
                                    self.flush_active_progress(&active_msg, &acc, &mut trackers)
                                        .await;
                                    return Ok(acc);
                                }
                            }
                        }
                    } else {
                        agent_tools::ToolResult {
                            ok: false,
                            events: vec![],
                            output: format!("当前请求未声明工具 {name}，请只使用已声明的工具"),
                        }
                    };
                    if self.is_cancelled() {
                        self.flush_active_progress(&active_msg, &acc, &mut trackers)
                            .await;
                        return Ok(acc);
                    }
                    for event in result.events {
                        self.emit(event).await;
                    }
                    if is_ask_user && result.ok {
                        // 提问卡片是独立消息：结束当前消息，后续输出由新消息承载（排在提问卡片之后）。
                        let old = self
                            .finish_active_message(&mut active_msg, &mut acc, kind)
                            .await;
                        if !old.is_empty() {
                            previous_acc = old;
                        }
                        tools_list.clear();
                        chunk_step = 0;
                    }
                    if has_card {
                        let active = self
                            .ensure_active_message(&mut active_msg, msg, kind)
                            .await?;
                        tool["status"] =
                            serde_json::json!(if result.ok { "done" } else { "error" });
                        tool["output"] = serde_json::json!(result.output);
                        tool["finished_at"] = serde_json::json!(now_iso());
                        if let Some(last) = tools_list.last_mut() {
                            *last = tool.clone();
                        }
                        let _ = repo::save_message_tools(
                            &self.pool,
                            &active.id,
                            &serde_json::Value::Array(tools_list.clone()),
                        )
                        .await;
                        self.record_tool_segment(&active.id, &tool).await;
                        self.emit(EngineEvent::ToolUpdate {
                            message_id: active.id.clone(),
                            tool,
                        })
                        .await;
                    }
                    contents.push(Content {
                        role: "function".to_string(),
                        parts: vec![Part::FunctionResponse {
                            function_response: FunctionResponseData::new(
                                name,
                                serde_json::json!({ "ok": result.ok, "output": result.output }),
                            ),
                            id: Some(call_id),
                            annotations: None,
                        }],
                    });
                }
                if tool_rounds >= agent_tools::MAX_TOOL_CALLS {
                    hit_tool_limit = true;
                }
                if hit_tool_limit {
                    break;
                }
                need_separator = true;
            }
            if self.is_cancelled() {
                self.flush_active_progress(&active_msg, &acc, &mut trackers)
                    .await;
                return Ok(acc);
            }
            if !finished {
                let reason = if hit_tool_limit {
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
                if !truncation_warned_before_finish {
                    let _ = self
                        .emit(EngineEvent::Warning {
                            message: format!("工具调用已终止：{reason}，已输出当前结果"),
                        })
                        .await;
                }
                if !acc.trim().is_empty() && !acc.ends_with('\n') {
                    acc.push('\n');
                }
                let note = format!("\n\n> 工具调用已终止：{reason}。以上为已完成的工具调用结果。");
                acc.push_str(&note);
                let active = self
                    .ensure_active_message(&mut active_msg, msg, kind)
                    .await?;
                let tracker = trackers.entry(active.id.clone()).or_default();
                self.record_text_delta(&active.id, "message", &note, &acc, tracker)
                    .await;
                self.emit(EngineEvent::MessageDelta {
                    message_id: active.id.clone(),
                    delta: note,
                })
                .await;
            }
            // 分派后最终答复在新建汇总消息里；工作消息可能只有工具卡片（正文为空）。
            let answer_is_empty = match &final_msg {
                Some(_) => final_acc.trim().is_empty(),
                None => {
                    active_msg.is_some() && acc.trim().is_empty() && previous_acc.trim().is_empty()
                }
            };
            if answer_is_empty {
                self.flush_active_progress(&active_msg, &acc, &mut trackers)
                    .await;
                return Err("模型返回了空内容".to_string());
            }
            let kind_owned = kind.map(str::to_string);
            if let Some(active) = active_msg.take() {
                self.persist_message_progress(&active.id, &acc).await;
                let _ = repo::finish_message(
                    &self.pool,
                    &active.id,
                    &acc,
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
            if final_msg.is_some() {
                return Ok(final_acc);
            }
            Ok(if acc.trim().is_empty() {
                previous_acc
            } else {
                acc
            })
        })
    }

    /// 多轮追问：结合历史对话与已产出文件，由主控直接回答；简单问题直接回复，
    /// 需要子 Agent 参与时可按需调用 `dispatch_agent` 分派（不重跑整套提问 / 拆解流程）。
    pub(super) async fn stream_follow_up(&self, msg: &Message, history: &str) -> String {
        let backend = self.backend_for_role("lead");
        match &backend {
            TextBackend::Llm { client, model } => {
                let system = format!(
                    "{}\n\n这是同一会话中的后续追问。请结合历史对话与已产出文件直接回答用户，不要重新执行整套提问确认与任务拆解流程；简单问题直接回复即可，如果用户需要修改代码、运行验证、写文档或需要评审，请按需调用 dispatch_agent 把任务分派给对应的子 Agent（每次追问最多分派 3 次），等子 Agent 返回结果后再向用户汇总最终答复；如果缺少确实影响答复的关键信息，可以调用 AskUserQuestion 向用户确认（每次追问最多 2 次），不要为了确认而确认。\n你可以使用工具完成用户请求：list_files / read_file 查看工作区文件，write_file 创建或修改文件，run_command 在会话沙箱容器中执行命令（受终端白名单限制）。修改文件后请用 run_command 验证，并在最终回复中说明改动与结果。",
                    self.instruction_for("lead").await
                );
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
mod tests {
    use std::collections::{HashMap, VecDeque};
    use std::str::FromStr;
    use std::sync::atomic::AtomicUsize;
    use std::sync::{Arc, Mutex};
    use std::time::Duration;

    use adk_rust::LlmResponseStream;
    use adk_rust::ToolDeclarations;
    use adk_rust::prelude::{Content, LlmResponse};
    use sqlx::SqlitePool;
    use sqlx::sqlite::{SqliteConnectOptions, SqlitePoolOptions};
    use tokio::sync::{Notify, watch};

    use super::*;
    use crate::config::Config;
    use crate::models::EngineEvent;
    use crate::orchestrator::hub::EventHub;
    use crate::sandbox::Runtime;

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
        RunContext {
            pool,
            hub: EventHub::new(),
            delay_ms: 0,
            session_id: "ses_t".to_string(),
            prompt: String::new(),
            steps: Mutex::new(Vec::new()),
            tasks: Mutex::new(Vec::new()),
            backend: TextBackend::Mock,
            config: Config::from_lookup(|_| None),
            runtime: Runtime::Simulated,
            cancel,
            segments: Mutex::new(HashMap::new()),
            run_id: "run_t".to_string(),
            dispatches: AtomicUsize::new(0),
            asks: AtomicUsize::new(0),
            ask_limit: crate::agent_tools::MAX_ASK_USER.into(),
            asked_outputs: Mutex::new(Vec::new()),
            write_lock: tokio::sync::Mutex::new(()),
            attachments: Vec::new(),
        }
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
            warnings[0].contains("结果可能不完整")
                && warnings[0].contains("fake tool stream failure"),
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

    #[tokio::test]
    async fn stream_llm_request_retry_gets_fresh_timeout_window() {
        let pool = stream_test_pool().await;
        let (_tx, rx) = watch::channel(false);
        let ctx = test_context(pool, rx);
        let msg = start_test_message(&ctx).await;
        let slow = Arc::new(SlowRetryLlm {
            calls: AtomicUsize::new(0),
            first_delay: Duration::from_millis(800),
            second_delay: Duration::from_millis(600),
        });
        let client: Arc<dyn Llm> = slow.clone();

        // 单次超时 1200ms：首次尝试在 800ms 后失败，第二次尝试耗时 600ms；
        // 若两次共享同一 deadline（剩余约 400ms），第二次必然超时失败。
        let result = tokio::time::timeout(
            Duration::from_secs(6),
            ctx.stream_llm_request_with_timeout(
                &client,
                "fake-model",
                &msg,
                "lead",
                "system",
                "user",
                Some("normal"),
                Duration::from_millis(1200),
            ),
        )
        .await
        .expect("retry should finish promptly")
        .expect("second attempt must receive a full timeout window");

        assert_eq!(result, "重试成功");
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
}
