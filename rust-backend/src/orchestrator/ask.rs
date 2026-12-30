//! 提问与澄清：提问卡片等待、AskUserQuestion 工具执行、规划前澄清与评审后决策。

use std::sync::Arc;
use std::sync::atomic::Ordering;
use std::time::Duration;

use adk_rust::FunctionResponseData;
use adk_rust::prelude::{Content, Llm, LlmRequest, Part};
use futures_util::StreamExt;

use crate::agent_tools;
use crate::agents;
use crate::error::AppError;
use crate::mock;
use crate::models::{EngineEvent, Message};
use crate::planner;
use crate::questions::{self, Answer, AnswerKind};
use crate::repo::{self, new_id};
use crate::text::truncate_chars;

use super::hub::wait_cancel;
use super::{QuestionOutcome, RunContext};

impl RunContext {
    /// 发布一张提问卡片并等待用户作答（最长等待 60 秒，超时按默认选项继续）。
    /// `delay_ms == 0` 的全速演示 / 测试模式不等待交互，立即按默认选项继续。
    pub(super) async fn ask_question_wait(
        &self,
        question: serde_json::Value,
        default_option_id: &str,
        intro: &str,
        run_ref: &str,
    ) -> Result<(Message, QuestionOutcome), AppError> {
        let msg = self
            .start_message_full(
                "agent",
                Some("lead"),
                Some("question"),
                None,
                Some(run_ref),
                Some(question.clone()),
                None,
                None,
                intro,
                "done",
            )
            .await?;
        // 先注册等待通道再广播 MessageEnd，避免客户端秒答命中 404。
        let pending = (self.delay_ms != 0)
            .then(|| questions::register_for_session(&self.session_id, &msg.id));
        self.end_message(&msg, "question").await;
        let outcome = self
            .wait_for_question_answer(&msg, &question, default_option_id, pending)
            .await;
        Ok((msg, outcome))
    }

    pub(super) async fn wait_for_question_answer(
        &self,
        msg: &Message,
        question: &serde_json::Value,
        default_option_id: &str,
        pending: Option<tokio::sync::oneshot::Receiver<Answer>>,
    ) -> QuestionOutcome {
        // 多问题卡片以 `questions` 数组为准，旧单问题卡片使用顶层 `options`。
        let is_multi = question.get("questions").is_some();
        let label_for = |option_id: &str| -> Option<String> {
            question
                .get("options")
                .and_then(|o| o.as_array())
                .and_then(|options| {
                    options
                        .iter()
                        .find(|opt| opt.get("id").and_then(|v| v.as_str()) == Some(option_id))
                })
                .and_then(|opt| opt.get("label").and_then(|v| v.as_str()))
                .map(str::to_string)
        };
        let default_label =
            label_for(default_option_id).unwrap_or_else(|| mock::DEFAULT_OPTION_LABEL.to_string());

        let mut updated = question.clone();
        let outcome = if self.delay_ms == 0 {
            // 全速演示 / 测试模式：立即按默认选项继续。
            updated["status"] = serde_json::json!("answered");
            if is_multi {
                // 多问题卡片：每题取第一个选项自动回答。
                let items = first_option_answers(question);
                updated["answers"] =
                    serde_json::to_value(&items).unwrap_or(serde_json::Value::Null);
                QuestionOutcome {
                    status: "answered".to_string(),
                    option_id: None,
                    label: default_label,
                    answers: items,
                }
            } else {
                // 旧单问题卡片保持原有行为。
                updated["selected_option_id"] = serde_json::json!(default_option_id);
                QuestionOutcome {
                    status: "answered".to_string(),
                    option_id: Some(default_option_id.to_string()),
                    label: default_label,
                    answers: Vec::new(),
                }
            }
        } else {
            let rx = match pending {
                Some(rx) => rx,
                None => questions::register_for_session(&self.session_id, &msg.id),
            };
            let _pending_guard = PendingQuestionGuard(&msg.id);
            let mut cancel = self.cancel.clone();
            let answer = tokio::select! {
                res = tokio::time::timeout(Duration::from_secs(60), rx) => match res {
                    Ok(Ok(answer)) => answer,
                    _ => Answer { kind: AnswerKind::Expired },
                },
                _ = wait_cancel(&mut cancel) => Answer { kind: AnswerKind::Skip },
            };
            match answer.kind {
                AnswerKind::Option(_) if is_multi => {
                    // 旧应答类型对多问题卡片非法：路由已按结构校验，这里兜底按跳过处理。
                    tracing::warn!("多问题卡片收到旧单问题选项应答，按跳过处理");
                    updated["status"] = serde_json::json!("skipped");
                    updated["answers"] = serde_json::json!([]);
                    QuestionOutcome {
                        status: "skipped".to_string(),
                        option_id: None,
                        label: default_label,
                        answers: Vec::new(),
                    }
                }
                AnswerKind::Custom(_) if is_multi => {
                    tracing::warn!("多问题卡片收到旧单问题自定义文本应答，按跳过处理");
                    updated["status"] = serde_json::json!("skipped");
                    updated["answers"] = serde_json::json!([]);
                    QuestionOutcome {
                        status: "skipped".to_string(),
                        option_id: None,
                        label: default_label,
                        answers: Vec::new(),
                    }
                }
                AnswerKind::Option(option_id) => {
                    let label = label_for(&option_id).unwrap_or_else(|| option_id.clone());
                    updated["status"] = serde_json::json!("answered");
                    updated["selected_option_id"] = serde_json::json!(option_id);
                    QuestionOutcome {
                        status: "answered".to_string(),
                        option_id: Some(option_id),
                        label,
                        answers: Vec::new(),
                    }
                }
                AnswerKind::Custom(text) => {
                    updated["status"] = serde_json::json!("answered");
                    updated["custom_text"] = serde_json::json!(text);
                    QuestionOutcome {
                        status: "answered".to_string(),
                        option_id: None,
                        label: text,
                        answers: Vec::new(),
                    }
                }
                AnswerKind::Answers(items) => {
                    if !is_multi {
                        // 旧单问题卡片收到多问题 answers 载荷：兜底按跳过处理并记录告警。
                        tracing::warn!("旧单问题卡片收到多问题 answers 载荷，按跳过处理");
                        updated["status"] = serde_json::json!("skipped");
                        QuestionOutcome {
                            status: "skipped".to_string(),
                            option_id: None,
                            label: default_label,
                            answers: Vec::new(),
                        }
                    } else {
                        // 多问题卡片逐题答案：再做一次兜底校验，防止绕过路由提交非法答案。
                        match crate::ask_user::validate_answers(question, &items) {
                            Ok(()) => {
                                updated["status"] = serde_json::json!("answered");
                                updated["answers"] =
                                    serde_json::to_value(&items).unwrap_or(serde_json::Value::Null);
                                QuestionOutcome {
                                    status: "answered".to_string(),
                                    option_id: None,
                                    label: default_label,
                                    answers: items,
                                }
                            }
                            Err(err) => {
                                tracing::warn!("多问题卡片应答校验失败，按跳过处理：{err}");
                                updated["status"] = serde_json::json!("skipped");
                                updated["answers"] = serde_json::json!([]);
                                QuestionOutcome {
                                    status: "skipped".to_string(),
                                    option_id: None,
                                    label: default_label,
                                    answers: Vec::new(),
                                }
                            }
                        }
                    }
                }
                AnswerKind::Skip => {
                    updated["status"] = serde_json::json!("skipped");
                    if is_multi {
                        updated["answers"] = serde_json::json!([]);
                    }
                    QuestionOutcome {
                        status: "skipped".to_string(),
                        option_id: None,
                        label: default_label,
                        answers: Vec::new(),
                    }
                }
                AnswerKind::Expired => {
                    updated["status"] = serde_json::json!("expired");
                    if is_multi {
                        updated["answers"] = serde_json::json!([]);
                    }
                    QuestionOutcome {
                        status: "expired".to_string(),
                        option_id: None,
                        label: default_label,
                        answers: Vec::new(),
                    }
                }
            }
        };
        let _ = repo::save_message_question(&self.pool, &msg.id, &updated).await;
        self.emit(EngineEvent::QuestionUpdate {
            message_id: msg.id.clone(),
            question: updated,
        })
        .await;
        outcome
    }

    /// 执行主控发起的 `AskUserQuestion`：发布多问题卡片、等待应答并把逐题答案格式化为回填模型的文本。
    pub(super) async fn ask_user_question(
        &self,
        args: &serde_json::Value,
        run_ref: &str,
    ) -> agent_tools::ToolResult {
        let questions = match crate::ask_user::parse_questions(args) {
            Ok(q) => q,
            Err(err) => {
                return agent_tools::ToolResult {
                    ok: false,
                    events: vec![],
                    output: err,
                };
            }
        };
        let limit = self.ask_limit.load(Ordering::SeqCst);
        let n = self.asks.fetch_add(1, Ordering::SeqCst) + 1;
        if n > limit {
            return agent_tools::ToolResult {
                ok: false,
                events: vec![],
                output: format!("本次工具循环最多调用 AskUserQuestion {limit} 次"),
            };
        }
        let auto_continue_at = (chrono::Utc::now() + chrono::Duration::seconds(60))
            .to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
        let payload = crate::ask_user::build_question_payload(&questions, &auto_continue_at);
        let msg = match self
            .start_message_full(
                "agent",
                Some("lead"),
                Some("question"),
                None,
                Some(run_ref),
                Some(payload.clone()),
                None,
                None,
                "",
                "done",
            )
            .await
        {
            Ok(m) => m,
            Err(err) => {
                return agent_tools::ToolResult {
                    ok: false,
                    events: vec![],
                    output: format!("创建提问卡片失败：{err}"),
                };
            }
        };
        // 先注册等待通道再广播 MessageEnd，避免客户端秒答命中 404。
        let pending = (self.delay_ms != 0)
            .then(|| questions::register_for_session(&self.session_id, &msg.id));
        self.end_message(&msg, "question").await;
        let outcome = self
            .wait_for_question_answer(&msg, &payload, "", pending)
            .await;
        let output =
            crate::ask_user::format_answers_for_model(&payload, &outcome.answers, &outcome.status);
        // 成功提问的格式化答案汇总到 asked_outputs，供首轮澄清生成确认方向。
        self.asked_outputs
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .push(output.clone());
        agent_tools::ToolResult {
            ok: true,
            events: vec![],
            output,
        }
    }

    /// 真实模型首轮规划前的按需澄清：主控仅在需求存在关键歧义时调用 `AskUserQuestion`，
    /// 把收集到的逐题答案汇总为确认方向文本（未提问时返回空串）。
    pub(super) async fn clarify_before_plan(&self, client: &Arc<dyn Llm>, model: &str) -> String {
        self.asked_outputs
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clear();
        self.asks.store(0, Ordering::SeqCst);
        self.ask_limit
            .store(agent_tools::MAX_ASK_USER, Ordering::SeqCst);
        let system = format!(
            "{}\n\n【需求澄清阶段】在拆解任务前，如果需求存在确实影响方案的关键歧义，可调用 AskUserQuestion（每次 1-4 个问题，最多 2 次提问）；如果信息足够明确，不要提问，直接回复“可以开始拆解”。不要为了确认而确认。",
            self.instruction_for("lead").await
        );
        let user = format!("用户需求：{}", self.prompt_with_attachments());
        let msg = match self
            .start_message(
                "agent",
                Some("lead"),
                Some("normal"),
                None,
                Some(&self.run_id),
                None,
                "",
                "streaming",
            )
            .await
        {
            Ok(m) => m,
            Err(err) => {
                tracing::warn!("创建需求澄清消息失败，直接开始拆解：{err}");
                return String::new();
            }
        };
        let tools = agent_tools::clarify_lead_declarations();
        if let Err(err) = self
            .stream_llm_with_tools(
                client,
                model,
                &msg,
                &system,
                &user,
                Some("normal"),
                "lead",
                None,
                tools,
                false,
            )
            .await
        {
            // 澄清调用失败不阻塞后续规划：收尾消息避免停留在 streaming，并按未提问继续。
            if self.is_cancelled() {
                return String::new();
            }
            tracing::warn!("需求澄清阶段模型调用失败，直接开始拆解：{err}");
            let _ = repo::finish_message(&self.pool, &msg.id, "", "done", Some("normal")).await;
            self.emit(EngineEvent::MessageEnd {
                message_id: msg.id.clone(),
                kind: Some("normal".to_string()),
            })
            .await;
        }
        let outputs = self
            .asked_outputs
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
        outputs.join("\n")
    }

    /// 评审后的修复决策：主控在需要时通过 `AskUserQuestion` 向用户确认是否立即修复，
    /// 最终输出 `{"action":"fix"|"skip","note":"..."}`；返回 `skip_fix`
    /// （`true` 跳过修复复检，`false` 走原有 coder 修复 + reviewer 复检）。
    ///
    /// 该阶段不创建可见消息、不流式输出决策文本（避免原始决策 JSON 进入时间线 / 导出 / 追问历史），
    /// 直接运行无副作用的工具循环：仅声明 `AskUserQuestion`（最多 1 次，由 `ask_user_question`
    /// 自行发布提问卡片），其余工具调用只向模型返回错误结果。模型调用或解析失败时广播 warning
    /// 并按默认修复继续。
    pub(super) async fn decide_after_review(
        &self,
        client: &Arc<dyn Llm>,
        model: &str,
        review_result: &str,
        review_context: &str,
    ) -> bool {
        let system = format!(
            "{}\n\n【评审后的修复决策】评审已完成。如果存在需要用户取舍的待改进项，可调用一次 AskUserQuestion 向用户确认是否立即修复；确认后（或不提问）最终只输出一个 JSON 对象：{{\"action\":\"fix\"|\"skip\",\"note\":\"...\"}}。action=fix 表示安排编码 Agent 修复并复检，skip 表示暂不修复。",
            self.instruction_for("lead").await
        );
        let user = format!(
            "用户需求：{}\n\n评审结论：\n{}\n\n前序产出摘要：\n{}",
            self.prompt_with_attachments(),
            truncate_chars(review_result, 1200, true),
            truncate_chars(review_context, 800, true)
        );
        self.asks.store(0, Ordering::SeqCst);
        // 评审后决策循环最多只允许 1 次提问。
        self.ask_limit.store(1, Ordering::SeqCst);
        self.asked_outputs
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clear();
        let tools = agent_tools::clarify_lead_declarations();
        let mut contents: Vec<Content> = vec![
            Content::new("system").with_text(system),
            Content::new("user").with_text(user),
        ];
        let mut text_acc = String::new();
        let decision = async {
            for _round in 0..agent_tools::MAX_TOOL_ROUNDS {
                if self.is_cancelled() {
                    return Err("已取消".to_string());
                }
                let mut usage_tracker = agents::UsageTracker::default();
                let round = async {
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
                        _ = wait_cancel(&mut cancel) => return Err("已取消".to_string()),
                    };
                    let mut stream = generated?;
                    let mut content_parts: Vec<Part> = Vec::new();
                    let mut calls: Vec<(String, String, serde_json::Value)> = Vec::new();
                    loop {
                        if self.is_cancelled() {
                            return Err("已取消".to_string());
                        }
                        let next = tokio::select! {
                            res = tokio::time::timeout_at(deadline, stream.next()) => Some(res),
                            _ = wait_cancel(&mut cancel) => None,
                        };
                        let Some(next) = next else {
                            return Err("已取消".to_string());
                        };
                        let item = match next {
                            Ok(Some(item)) => item,
                            Ok(None) => break,
                            Err(_) => return Err(agents::llm_timeout_message()),
                        };
                        let response = item.map_err(|e| e.to_string())?;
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
                                    text_acc.push_str(text);
                                    content_parts.push(part);
                                }
                                Part::FunctionCall { name, args, id, .. } => {
                                    let call_id = id.clone().unwrap_or_else(|| new_id("call"));
                                    calls.push((call_id, name.clone(), args.clone()));
                                    content_parts.push(part);
                                }
                                _ => {}
                            }
                        }
                    }
                    Ok::<_, String>((content_parts, calls))
                }
                .await;
                // 每轮模型调用结束后尽力落库用量（流结束、超时或中断早退均记录已观察到的用量）。
                self.record_usage("lead", model, usage_tracker.take())
                    .await;
                let (content_parts, calls) = round?;
                if calls.is_empty() {
                    return Ok(text_acc);
                }
                contents.push(Content {
                    role: "model".to_string(),
                    parts: content_parts,
                });
                for (call_id, name, args) in calls {
                    if self.is_cancelled() {
                        return Err("已取消".to_string());
                    }
                    let result = if name == "AskUserQuestion" {
                        self.ask_user_question(&args, &self.run_id).await
                    } else {
                        agent_tools::ToolResult {
                            ok: false,
                            events: vec![],
                            output: format!(
                                "当前阶段只允许调用 AskUserQuestion，请勿调用未声明的工具 {name}"
                            ),
                        }
                    };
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
            }
            Err(format!(
                "已达到最大工具调用轮数（{} 轮）",
                agent_tools::MAX_TOOL_ROUNDS
            ))
        }
        .await;
        let text = match decision {
            Ok(text) => text,
            Err(err) => {
                if self.is_cancelled() {
                    return false;
                }
                tracing::warn!("评审后修复决策失败，按默认修复继续：{err}");
                let _ = self
                    .emit(EngineEvent::Warning {
                        message: format!("评审后修复决策失败，已按默认修复继续：{err}"),
                    })
                    .await;
                return false;
            }
        };
        let Some(json) = planner::extract_json_object(&text) else {
            tracing::warn!("评审后修复决策不是 JSON，按默认修复继续");
            let _ = self
                .emit(EngineEvent::Warning {
                    message: "评审后修复决策解析失败，已按默认修复继续".into(),
                })
                .await;
            return false;
        };
        #[derive(serde::Deserialize)]
        struct Decision {
            action: String,
        }
        match serde_json::from_str::<Decision>(json) {
            Ok(d) if d.action.trim().eq_ignore_ascii_case("skip") => true,
            Ok(d) if d.action.trim().eq_ignore_ascii_case("fix") => false,
            _ => {
                let _ = self
                    .emit(EngineEvent::Warning {
                        message: "评审后修复决策无效，已按默认修复继续".into(),
                    })
                    .await;
                false
            }
        }
    }
}

/// 等待期间注册表项的清理守卫：future 被 drop / panic 时也会撤销注册。
struct PendingQuestionGuard<'a>(&'a str);

impl Drop for PendingQuestionGuard<'_> {
    fn drop(&mut self) {
        questions::cancel(self.0);
    }
}

/// 多问题卡片的默认应答：每题取第一个选项。
fn first_option_answers(question: &serde_json::Value) -> Vec<crate::ask_user::AnswerItem> {
    question
        .get("questions")
        .and_then(serde_json::Value::as_array)
        .map(|questions| {
            questions
                .iter()
                .filter_map(|q| {
                    let question_id = q.get("id").and_then(serde_json::Value::as_str)?.to_string();
                    let first_option_id = q
                        .get("options")
                        .and_then(serde_json::Value::as_array)?
                        .first()?
                        .get("id")
                        .and_then(serde_json::Value::as_str)?
                        .to_string();
                    Some(crate::ask_user::AnswerItem {
                        question_id,
                        selected_option_ids: vec![first_option_id],
                        custom_text: None,
                    })
                })
                .collect()
        })
        .unwrap_or_default()
}
