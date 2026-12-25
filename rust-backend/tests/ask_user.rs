//! 多问题提问卡片应答接口集成测试。
//!
//! 覆盖：
//! - 等待中的多问题卡片收到合法 `answers` → 200 并唤醒等待方，卡片外字段保持兼容；
//! - 非法选项 / 漏答 / 单选多选 → 400 且不唤醒等待方；
//! - `skip` / `expired` 对多问题卡片仍生效且优先级为 `expired > skip > answers`；
//! - 旧单问题字段 `option_id` / `custom_text` 仍兼容；
//! - 未知消息返回 404；camelCase 别名载荷可被接受。

mod common;

use std::sync::{Arc, Mutex};
use std::time::Duration;

use adk_rust::prelude::{Content, Llm, LlmRequest, LlmResponse};
use axum::http::{Method, StatusCode};
use common::*;
use multiagent_backend::build_app;
use multiagent_backend::questions::{self, AnswerKind};
use multiagent_backend::sandbox::Runtime;
use multiagent_backend::state::AppState;
use serde_json::{Value, json};
use tokio::sync::oneshot;

async fn setup_session(app: &axum::Router) -> String {
    let (status, _, body) = send(
        app,
        req_json(
            Method::POST,
            "/api/projects",
            &json!({ "name": "多问题测试项目" }),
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
            &json!({ "project_id": pid, "title": "多问题测试" }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    str_field(&parse_json(&body), "id")
}

fn multi_question() -> Value {
    json!({
        "questions": [
            {
                "id": "q1",
                "prompt": "初版希望优先交付什么？",
                "header": "交付重点",
                "multi_select": false,
                "options": [
                    { "id": "opt_1", "label": "前端原型", "description": "先出可交互原型" },
                    { "id": "opt_2", "label": "后端接口", "description": "先定义接口契约" }
                ]
            },
            {
                "id": "q2",
                "prompt": "需要哪些配套产出？",
                "header": "配套产出",
                "multi_select": true,
                "options": [
                    { "id": "opt_1", "label": "设计文档", "description": "架构与接口说明" },
                    { "id": "opt_2", "label": "测试用例", "description": "核心流程测试" }
                ]
            }
        ],
        "allow_custom": true,
        "status": "waiting",
        "auto_continue_at": "2026-01-01T00:00:00.000Z"
    })
}

fn legacy_question() -> Value {
    json!({
        "prompt": "初版希望优先交付什么？",
        "options": [
            { "id": "opt_runnable", "label": "先做可运行版本" },
            { "id": "opt_prototype", "label": "前端原型 + 后端代码" }
        ],
        "allow_custom": true,
        "status": "waiting",
        "auto_continue_at": "2026-01-01T00:00:00.000Z"
    })
}

/// 通过 REST 落库一条等待中的 `kind=question` 消息并注册等待通道。
async fn insert_waiting_card(
    app: &axum::Router,
    sid: &str,
    question: Value,
) -> (String, oneshot::Receiver<questions::Answer>) {
    let (status, _, body) = send(
        app,
        req_json(
            Method::POST,
            &format!("/api/sessions/{sid}/messages"),
            &json!({
                "role": "agent",
                "agent_id": "lead",
                "content": "",
                "kind": "question",
                "question": question
            }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let id = str_field(&parse_json(&body), "id");
    let rx = questions::register(&id);
    (id, rx)
}

async fn post_answer(app: &axum::Router, message_id: &str, body: Value) -> StatusCode {
    let (status, _, _) = send(
        app,
        req_json(
            Method::POST,
            &format!("/api/messages/{message_id}/answer"),
            &body,
        ),
    )
    .await;
    status
}

#[tokio::test]
async fn answer_multi_question_with_answers_wakes_and_persists_shape() {
    let t = new_app().await;
    let sid = setup_session(&t.app).await;
    let (mid, rx) = insert_waiting_card(&t.app, &sid, multi_question()).await;

    assert_eq!(
        post_answer(
            &t.app,
            &mid,
            json!({
                "answers": [
                    { "question_id": "q1", "selected_option_ids": ["opt_1"], "custom_text": "再补充一点" },
                    { "question_id": "q2", "selected_option_ids": ["opt_1", "opt_2"] }
                ]
            }),
        )
        .await,
        StatusCode::OK
    );

    let answer = rx.await.expect("waiting channel should receive answer");
    match answer.kind {
        AnswerKind::Answers(items) => {
            assert_eq!(items.len(), 2);
            assert_eq!(items[0].question_id, "q1");
            assert_eq!(items[0].selected_option_ids, vec!["opt_1".to_string()]);
            assert_eq!(items[0].custom_text.as_deref(), Some("再补充一点"));
            assert_eq!(
                items[1].selected_option_ids,
                vec!["opt_1".to_string(), "opt_2".to_string()]
            );
            assert!(items[1].custom_text.is_none());
        }
        other => panic!("unexpected answer kind: {other:?}"),
    }

    // 已处理的卡片不再等待 → 404。
    assert_eq!(
        post_answer(
            &t.app,
            &mid,
            json!({ "answers": [
                { "question_id": "q1", "selected_option_ids": ["opt_1"] },
                { "question_id": "q2", "selected_option_ids": ["opt_1"] }
            ] }),
        )
        .await,
        StatusCode::NOT_FOUND
    );
}

#[tokio::test]
async fn answer_multi_question_accepts_camel_case_aliases() {
    let t = new_app().await;
    let sid = setup_session(&t.app).await;
    let (mid, rx) = insert_waiting_card(&t.app, &sid, multi_question()).await;

    assert_eq!(
        post_answer(
            &t.app,
            &mid,
            json!({
                "answers": [
                    { "questionId": "q1", "selectedOptionIds": ["opt_2"] },
                    { "questionId": "q2", "optionIds": ["opt_2"], "customText": "加个监控" }
                ]
            }),
        )
        .await,
        StatusCode::OK
    );
    let answer = rx.await.expect("woken");
    match answer.kind {
        AnswerKind::Answers(items) => {
            assert_eq!(items[0].selected_option_ids, vec!["opt_2".to_string()]);
            assert_eq!(items[1].selected_option_ids, vec!["opt_2".to_string()]);
            assert_eq!(items[1].custom_text.as_deref(), Some("加个监控"));
        }
        other => panic!("unexpected answer kind: {other:?}"),
    }
}

#[tokio::test]
async fn answer_multi_question_rejects_invalid_answers_without_waking() {
    let t = new_app().await;
    let sid = setup_session(&t.app).await;
    let (mid, mut rx) = insert_waiting_card(&t.app, &sid, multi_question()).await;

    let invalid_bodies = [
        // 漏答第 2 题
        json!({ "answers": [{ "question_id": "q1", "selected_option_ids": ["opt_1"] }] }),
        // 未知选项
        json!({ "answers": [
            { "question_id": "q1", "selected_option_ids": ["opt_99"] },
            { "question_id": "q2", "selected_option_ids": ["opt_1"] }
        ] }),
        // 单选给 2 个
        json!({ "answers": [
            { "question_id": "q1", "selected_option_ids": ["opt_1", "opt_2"] },
            { "question_id": "q2", "selected_option_ids": ["opt_1"] }
        ] }),
        // 未知 question_id
        json!({ "answers": [
            { "question_id": "q1", "selected_option_ids": ["opt_1"] },
            { "question_id": "q2", "selected_option_ids": ["opt_1"] },
            { "question_id": "q9", "selected_option_ids": ["opt_1"] }
        ] }),
    ];
    for body in invalid_bodies {
        let (status, _, resp) = send(
            &t.app,
            req_json(Method::POST, &format!("/api/messages/{mid}/answer"), &body),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "body={body}");
        assert_eq!(parse_json(&resp)["error"]["code"], "bad_request");
        assert!(
            rx.try_recv().is_err(),
            "invalid answer must not wake waiter"
        );
    }

    // 等待通道仍然有效：随后提交合法答案可正常唤醒。
    assert_eq!(
        post_answer(
            &t.app,
            &mid,
            json!({ "answers": [
                { "question_id": "q1", "selected_option_ids": ["opt_1"] },
                { "question_id": "q2", "selected_option_ids": ["opt_1", "opt_2"] }
            ] }),
        )
        .await,
        StatusCode::OK
    );
    assert!(rx.await.is_ok());
}

#[tokio::test]
async fn answer_multi_question_keeps_skip_expired_and_priority() {
    let t = new_app().await;
    let sid = setup_session(&t.app).await;

    // skip 对多问题卡片仍生效。
    let (mid, rx) = insert_waiting_card(&t.app, &sid, multi_question()).await;
    assert_eq!(
        post_answer(&t.app, &mid, json!({ "skip": true })).await,
        StatusCode::OK
    );
    assert_eq!(rx.await.expect("skip woken").kind, AnswerKind::Skip);

    // expired 优先级高于 skip 与 answers（即使 answers 非法也不校验）。
    let (mid2, rx2) = insert_waiting_card(&t.app, &sid, multi_question()).await;
    assert_eq!(
        post_answer(
            &t.app,
            &mid2,
            json!({
                "expired": true,
                "skip": true,
                "answers": [{ "question_id": "q1", "selected_option_ids": ["opt_missing"] }]
            }),
        )
        .await,
        StatusCode::OK
    );
    assert_eq!(rx2.await.expect("expired woken").kind, AnswerKind::Expired);
}

#[tokio::test]
async fn legacy_single_question_answer_fields_remain_compatible() {
    let t = new_app().await;
    let sid = setup_session(&t.app).await;

    let (mid, rx) = insert_waiting_card(&t.app, &sid, legacy_question()).await;
    assert_eq!(
        post_answer(&t.app, &mid, json!({ "option_id": "opt_prototype" })).await,
        StatusCode::OK
    );
    assert_eq!(
        rx.await.expect("option woken").kind,
        AnswerKind::Option("opt_prototype".to_string())
    );

    let (mid2, rx2) = insert_waiting_card(&t.app, &sid, legacy_question()).await;
    assert_eq!(
        post_answer(&t.app, &mid2, json!({ "customText": "只做演示脚本" })).await,
        StatusCode::OK
    );
    assert_eq!(
        rx2.await.expect("custom woken").kind,
        AnswerKind::Custom("只做演示脚本".to_string())
    );
}

#[tokio::test]
async fn answer_unknown_message_returns_not_found() {
    let t = new_app().await;
    assert_eq!(
        post_answer(
            &t.app,
            "msg_missing",
            json!({ "answers": [{ "question_id": "q1", "selected_option_ids": ["opt_1"] }] }),
        )
        .await,
        StatusCode::NOT_FOUND
    );
}

// ---------------------------------------------------------------------------
// 真实模型工具循环执行 AskUserQuestion 的集成测试。
// ---------------------------------------------------------------------------

type ScriptFn = Box<dyn Fn(&LlmRequest) -> Vec<LlmResponse> + Send + Sync>;

/// 单次模型请求快照：工具声明名与已回传的 FunctionResponse。
#[derive(Debug, Clone)]
struct CapturedRequest {
    tool_names: Vec<String>,
    function_responses: Vec<(String, Value)>,
}

struct ScriptedLlm {
    script: ScriptFn,
    requests: Mutex<Vec<CapturedRequest>>,
    call_count: Mutex<usize>,
}

impl ScriptedLlm {
    fn new(script: ScriptFn) -> Self {
        Self {
            script,
            requests: Mutex::new(Vec::new()),
            call_count: Mutex::new(0),
        }
    }

    fn requests(&self) -> Vec<CapturedRequest> {
        self.requests
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    fn calls(&self) -> usize {
        *self.call_count.lock().unwrap_or_else(|e| e.into_inner())
    }
}

fn has_function_response(req: &LlmRequest) -> bool {
    req.contents.iter().any(|c| {
        c.parts
            .iter()
            .any(|p| matches!(p, adk_rust::Part::FunctionResponse { .. }))
    })
}

fn capture_request(req: &LlmRequest) -> CapturedRequest {
    let tool_names = req.tools.keys().cloned().collect();
    let function_responses = req
        .contents
        .iter()
        .flat_map(|c| c.parts.iter())
        .filter_map(|p| match p {
            adk_rust::Part::FunctionResponse {
                function_response, ..
            } => Some((
                function_response.name.clone(),
                function_response.response.clone(),
            )),
            _ => None,
        })
        .collect();
    CapturedRequest {
        tool_names,
        function_responses,
    }
}

fn text_response(text: &str) -> LlmResponse {
    LlmResponse {
        content: Some(Content::new("model").with_text(text)),
        partial: false,
        turn_complete: true,
        ..Default::default()
    }
}

fn tool_call_response(calls: Vec<(impl Into<String>, &str, Value)>) -> LlmResponse {
    let parts = calls
        .into_iter()
        .map(|(id, name, args)| adk_rust::Part::FunctionCall {
            name: name.to_string(),
            args,
            id: Some(id.into()),
            thought_signature: None,
        })
        .collect();
    LlmResponse {
        content: Some(Content {
            role: "model".to_string(),
            parts,
        }),
        partial: false,
        turn_complete: false,
        ..Default::default()
    }
}

#[adk_rust::async_trait]
impl Llm for ScriptedLlm {
    fn name(&self) -> &str {
        "scripted-llm"
    }

    async fn generate_content(
        &self,
        req: LlmRequest,
        _stream: bool,
    ) -> adk_rust::Result<adk_rust::LlmResponseStream> {
        {
            let mut count = self.call_count.lock().unwrap_or_else(|e| e.into_inner());
            *count += 1;
        }
        self.requests
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .push(capture_request(&req));
        let responses = (self.script)(&req);
        let stream: adk_rust::LlmResponseStream =
            Box::pin(futures_util::stream::iter(responses.into_iter().map(Ok)));
        Ok(stream)
    }
}

async fn new_scripted_app(script: ScriptFn) -> (TestApp, Arc<ScriptedLlm>) {
    new_scripted_app_with_delay(script, 0).await
}

async fn new_scripted_app_with_delay(
    script: ScriptFn,
    delay_ms: u64,
) -> (TestApp, Arc<ScriptedLlm>) {
    let pool = test_pool().await;
    let mut config = test_config();
    config.llm_enabled = true;
    config.llm_model = "scripted-model".to_string();
    config.demo_delay_ms = delay_ms;
    let llm = Arc::new(ScriptedLlm::new(script));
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

async fn setup_session_with_prior_user(app: &axum::Router) -> String {
    let (status, _, body) = send(
        app,
        req_json(
            Method::POST,
            "/api/projects",
            &json!({ "name": "提问工具测试项目" }),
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
            &json!({ "project_id": pid, "title": "提问工具测试" }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let sid = str_field(&parse_json(&body), "id");
    let (status, _, _) = send(
        app,
        req_json(
            Method::POST,
            &format!("/api/sessions/{sid}/messages"),
            &json!({ "role": "user", "content": "先做一版演示" }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    sid
}

async fn stream_follow_up(app: &axum::Router, sid: &str, prompt: &str) -> Vec<SseFrame> {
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

fn two_question_args() -> Value {
    json!({
        "questions": [
            {
                "question": "初版希望优先交付什么？",
                "header": "交付重点",
                "multiSelect": false,
                "options": [
                    { "label": "前端原型", "description": "先出可交互原型" },
                    { "label": "后端接口", "description": "先定义接口契约" }
                ]
            },
            {
                "question": "需要哪些配套产出？",
                "header": "配套产出",
                "multiSelect": true,
                "options": [
                    { "label": "设计文档", "description": "架构与接口说明" },
                    { "label": "测试用例", "description": "核心流程测试" }
                ]
            }
        ]
    })
}

#[tokio::test]
async fn tool_loop_ask_user_question_creates_multi_question_card_and_auto_answers() {
    let args = two_question_args();
    let (t, llm) = new_scripted_app(Box::new(move |req| {
        if has_function_response(req) {
            return vec![text_response("已按你的选择继续实现。")];
        }
        vec![tool_call_response(vec![(
            "call_ask",
            "AskUserQuestion",
            args.clone(),
        )])]
    }))
    .await;
    let sid = setup_session_with_prior_user(&t.app).await;
    let frames = stream_follow_up(&t.app, &sid, "请先确认交付重点").await;

    // 第一轮请求声明了 AskUserQuestion。
    assert_eq!(llm.calls(), 2, "应当两轮模型调用：调用工具 + 最终答复");
    let requests = llm.requests();
    assert_eq!(requests.len(), 2);
    assert!(
        requests[0]
            .tool_names
            .iter()
            .any(|n| n == "AskUserQuestion"),
        "lead request must declare AskUserQuestion: {:?}",
        requests[0].tool_names
    );

    // 第二轮请求的 FunctionResponse 携带首选项的 label / description。
    let responses = &requests[1].function_responses;
    assert_eq!(responses.len(), 1);
    assert_eq!(responses[0].0, "AskUserQuestion");
    assert_eq!(responses[0].1["ok"], true);
    let output = responses[0].1["output"].as_str().expect("tool output text");
    assert!(output.contains("前端原型"), "missing first label: {output}");
    assert!(
        output.contains("先出可交互原型"),
        "missing first description: {output}"
    );
    assert!(
        output.contains("设计文档"),
        "missing second label: {output}"
    );
    assert!(
        output.contains("架构与接口说明"),
        "missing second description: {output}"
    );

    // SSE：question_update 携带自动按首选项回答的结果；不产生工具卡片事件。
    let names: Vec<String> = frames
        .iter()
        .map(|f| f.event.clone().unwrap_or_default())
        .collect();
    assert_eq!(names.last().map(String::as_str), Some("session_done"));
    assert!(
        !contains(&names, "tool_update"),
        "AskUserQuestion must not emit tool cards: {names:?}"
    );
    let updates: Vec<&SseFrame> = frames
        .iter()
        .filter(|f| f.event.as_deref() == Some("question_update"))
        .collect();
    assert_eq!(updates.len(), 1);
    let updated = &updates[0].data["question"];
    assert_eq!(updated["status"], "answered");
    assert_eq!(updated["answers"][0]["question_id"], "q1");
    assert_eq!(updated["answers"][0]["selected_option_ids"][0], "opt_1");
    assert_eq!(updated["answers"][1]["question_id"], "q2");
    assert_eq!(updated["answers"][1]["selected_option_ids"][0], "opt_1");

    // 卡片消息落库为 kind=question，含多问题载荷与答案。
    let (_, _, body) = send(&t.app, req_get(&format!("/api/sessions/{sid}/messages"))).await;
    let messages = parse_json(&body);
    let cards: Vec<&Value> = messages
        .as_array()
        .unwrap()
        .iter()
        .filter(|m| m["kind"] == "question")
        .collect();
    assert_eq!(cards.len(), 1, "should persist exactly one question card");
    let card = cards[0];
    assert_eq!(card["role"], "agent");
    assert_eq!(card["agent_id"], "lead");
    let q = &card["question"];
    assert_eq!(
        q["questions"][0]["options"][0]["description"],
        "先出可交互原型"
    );
    assert_eq!(q["questions"][1]["multi_select"], true);
    assert_eq!(q["status"], "answered");
    assert_eq!(q["answers"][0]["selected_option_ids"][0], "opt_1");
    assert_eq!(q["answers"][1]["selected_option_ids"][0], "opt_1");

    // 主控最终答复落库且不产生 AskUserQuestion 工具卡片。
    let reply = messages
        .as_array()
        .unwrap()
        .iter()
        .find(|m| m["content"] == "已按你的选择继续实现。")
        .expect("final lead reply persisted")
        .clone();
    assert_eq!(reply["role"], "agent");
    assert_eq!(reply["content"], "已按你的选择继续实现。");
    let tools_len = reply["tools"].as_array().map(|a| a.len()).unwrap_or(0);
    assert_eq!(tools_len, 0, "AskUserQuestion must not persist tool cards");
    assert!(
        reply["seq"].as_i64().unwrap() > card["seq"].as_i64().unwrap(),
        "后续输出应写入提问卡片之后的新消息: card={card}, reply={reply}"
    );
    assert_ne!(reply["id"], card["id"]);
}

#[tokio::test]
async fn invalid_ask_user_question_args_return_error_without_card() {
    let (t, llm) = new_scripted_app(Box::new(|req| {
        if has_function_response(req) {
            return vec![text_response("提问参数有误，未创建卡片。")];
        }
        vec![tool_call_response(vec![(
            "call_bad_ask",
            "AskUserQuestion",
            json!({ "questions": [] }),
        )])]
    }))
    .await;
    let sid = setup_session_with_prior_user(&t.app).await;
    let frames = stream_follow_up(&t.app, &sid, "参数非法时不要弹卡片").await;

    let names: Vec<String> = frames
        .iter()
        .map(|f| f.event.clone().unwrap_or_default())
        .collect();
    assert_eq!(names.last().map(String::as_str), Some("session_done"));
    assert!(
        !contains(&names, "question_update"),
        "invalid args must not emit question_update: {names:?}"
    );

    assert_eq!(llm.calls(), 2);
    let requests = llm.requests();
    assert_eq!(requests.len(), 2);
    let resp = &requests[1].function_responses[0].1;
    assert_eq!(resp["ok"], false);
    assert!(resp["output"].as_str().unwrap().contains("questions"));

    let (_, _, body) = send(&t.app, req_get(&format!("/api/sessions/{sid}/messages"))).await;
    let messages = parse_json(&body);
    let cards = messages
        .as_array()
        .unwrap()
        .iter()
        .filter(|m| m["kind"] == "question")
        .count();
    assert_eq!(cards, 0, "invalid args must not create a question card");
}

#[tokio::test]
async fn ask_user_question_is_rejected_after_max_asks_per_tool_loop() {
    let args = json!({
        "questions": [{
            "question": "继续吗？",
            "header": "确认",
            "options": [
                { "label": "继续", "description": "按当前方案继续" },
                { "label": "暂停", "description": "先暂停" }
            ]
        }]
    });
    let (t, llm) = new_scripted_app(Box::new(move |req| {
        if has_function_response(req) {
            return vec![text_response("已收到两次提问结果。")];
        }
        let args = args.clone();
        vec![tool_call_response(vec![
            ("call_ask_1", "AskUserQuestion", args.clone()),
            ("call_ask_2", "AskUserQuestion", args.clone()),
            ("call_ask_3", "AskUserQuestion", args),
        ])]
    }))
    .await;
    let sid = setup_session_with_prior_user(&t.app).await;
    let frames = stream_follow_up(&t.app, &sid, "连续问三次").await;

    assert_eq!(llm.calls(), 2);
    let requests = llm.requests();
    assert_eq!(requests.len(), 2);
    let responses = &requests[1].function_responses;
    assert_eq!(responses.len(), 3);
    assert_eq!(responses[0].1["ok"], true);
    assert_eq!(responses[1].1["ok"], true);
    assert_eq!(responses[2].1["ok"], false);
    assert!(
        responses[2].1["output"]
            .as_str()
            .unwrap()
            .contains("最多调用 AskUserQuestion 2 次"),
        "unexpected limit message: {}",
        responses[2].1["output"]
    );

    let names: Vec<String> = frames
        .iter()
        .map(|f| f.event.clone().unwrap_or_default())
        .collect();
    assert_eq!(names.last().map(String::as_str), Some("session_done"));
    let updates = frames
        .iter()
        .filter(|f| f.event.as_deref() == Some("question_update"))
        .count();
    assert_eq!(updates, 2, "前两次提问应各产生一次 question_update");

    let (_, _, body) = send(&t.app, req_get(&format!("/api/sessions/{sid}/messages"))).await;
    let messages = parse_json(&body);
    let cards = messages
        .as_array()
        .unwrap()
        .iter()
        .filter(|m| m["kind"] == "question")
        .count();
    assert_eq!(cards, 2, "第三次调用被拒绝，不应创建第三张卡片");
}

/// 轮询等待会话中出现一张 `status=waiting` 的多问题卡片，返回其 message_id。
async fn wait_waiting_multi_question_card(app: &axum::Router, sid: &str) -> String {
    for _ in 0..300 {
        let (_, _, body) = send(app, req_get(&format!("/api/sessions/{sid}/messages"))).await;
        let messages = parse_json(&body);
        if let Some(card) = messages.as_array().unwrap().iter().rev().find(|m| {
            m["kind"] == "question"
                && m["question"]["status"] == "waiting"
                && m["question"].get("questions").is_some()
        }) {
            return str_field(card, "id");
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    panic!("timed out waiting for a waiting multi-question card in session {sid}");
}

#[tokio::test]
async fn ask_user_question_waits_for_answers_and_feeds_them_back_to_model() {
    let args = two_question_args();
    let (t, llm) = new_scripted_app_with_delay(
        Box::new(move |req| {
            if has_function_response(req) {
                return vec![text_response("已按用户回答继续实现。")];
            }
            vec![tool_call_response(vec![(
                "call_ask",
                "AskUserQuestion",
                args.clone(),
            )])]
        }),
        1,
    )
    .await;
    let sid = setup_session_with_prior_user(&t.app).await;
    let app_for_stream = t.app.clone();
    let sid_for_stream = sid.clone();
    let handle = tokio::spawn(async move {
        send(
            &app_for_stream,
            req_json(
                Method::POST,
                &format!("/api/sessions/{sid_for_stream}/stream"),
                &json!({ "prompt": "请确认关键选项" }),
            ),
        )
        .await
    });

    let card_id = wait_waiting_multi_question_card(&t.app, &sid).await;
    assert!(!handle.is_finished(), "run must wait for user answers");
    assert_eq!(
        post_answer(
            &t.app,
            &card_id,
            json!({
                "answers": [
                    { "question_id": "q1", "selected_option_ids": ["opt_2"] },
                    { "question_id": "q2", "selected_option_ids": ["opt_1", "opt_2"], "custom_text": "再加 CI" }
                ]
            }),
        )
        .await,
        StatusCode::OK
    );

    let (status, _, body) = handle.await.expect("stream task join");
    assert_eq!(status, StatusCode::OK);
    let frames = parse_sse(core::str::from_utf8(&body).unwrap());
    let names: Vec<String> = frames
        .iter()
        .map(|f| f.event.clone().unwrap_or_default())
        .collect();
    assert_eq!(names.last().map(String::as_str), Some("session_done"));

    let updates: Vec<&SseFrame> = frames
        .iter()
        .filter(|f| f.event.as_deref() == Some("question_update"))
        .collect();
    assert_eq!(updates.len(), 1);
    let updated = &updates[0].data["question"];
    assert_eq!(updates[0].data["message_id"], card_id);
    assert_eq!(updated["status"], "answered");
    assert_eq!(updated["answers"][0]["selected_option_ids"][0], "opt_2");
    assert_eq!(
        updated["answers"][1]["selected_option_ids"],
        json!(["opt_1", "opt_2"])
    );
    assert_eq!(updated["answers"][1]["custom_text"], "再加 CI");

    // 第二轮模型请求的 FunctionResponse 包含用户实际选择的 label / description 与自定义文本。
    let requests = llm.requests();
    assert_eq!(requests.len(), 2);
    let output = requests[1].function_responses[0].1["output"]
        .as_str()
        .expect("tool output text");
    assert!(output.contains("后端接口"), "{output}");
    assert!(output.contains("先定义接口契约"), "{output}");
    assert!(output.contains("设计文档"), "{output}");
    assert!(output.contains("测试用例"), "{output}");
    assert!(output.contains("其他：再加 CI"), "{output}");
}

#[tokio::test]
async fn ask_user_question_skip_marks_card_skipped_and_tells_model() {
    let args = two_question_args();
    let (t, llm) = new_scripted_app_with_delay(
        Box::new(move |req| {
            if has_function_response(req) {
                return vec![text_response("用户跳过提问，先按默认方案继续。")];
            }
            vec![tool_call_response(vec![(
                "call_ask",
                "AskUserQuestion",
                args.clone(),
            )])]
        }),
        1,
    )
    .await;
    let sid = setup_session_with_prior_user(&t.app).await;
    let app_for_stream = t.app.clone();
    let sid_for_stream = sid.clone();
    let handle = tokio::spawn(async move {
        send(
            &app_for_stream,
            req_json(
                Method::POST,
                &format!("/api/sessions/{sid_for_stream}/stream"),
                &json!({ "prompt": "可以跳过提问" }),
            ),
        )
        .await
    });

    let card_id = wait_waiting_multi_question_card(&t.app, &sid).await;
    assert_eq!(
        post_answer(&t.app, &card_id, json!({ "skip": true })).await,
        StatusCode::OK
    );
    let (status, _, _body) = handle.await.expect("stream task join");
    assert_eq!(status, StatusCode::OK);

    let requests = llm.requests();
    assert_eq!(requests.len(), 2);
    let output = requests[1].function_responses[0].1["output"]
        .as_str()
        .expect("tool output text");
    assert_eq!(output.matches("已跳过").count(), 2, "{output}");

    let (_, _, body) = send(&t.app, req_get(&format!("/api/sessions/{sid}/messages"))).await;
    let messages = parse_json(&body);
    let card = messages
        .as_array()
        .unwrap()
        .iter()
        .find(|m| m["kind"] == "question")
        .expect("question card persisted");
    assert_eq!(card["question"]["status"], "skipped");
    assert_eq!(card["question"]["answers"], json!([]));
}

#[tokio::test]
async fn ask_user_question_is_gated_to_requests_declaring_the_tool() {
    let args = two_question_args();
    let (t, llm) = new_scripted_app(Box::new(move |req| {
        let has_dispatch = req.tools.contains_key("dispatch_agent");
        if has_dispatch {
            // 主控：先分派子 Agent，再汇总最终答复。
            if has_function_response(req) {
                return vec![text_response("已安排子 Agent 处理并汇总结果。")];
            }
            return vec![tool_call_response(vec![(
                "call_dispatch",
                "dispatch_agent",
                json!({
                    "agent": "coder",
                    "title": "处理追加任务",
                    "description": "完成一个追加任务"
                }),
            )])];
        }
        // 子 Agent（仅 4 个会话工具，未声明 AskUserQuestion）却尝试调用提问工具。
        if has_function_response(req) {
            return vec![text_response("子 Agent 已完成任务。")];
        }
        vec![tool_call_response(vec![(
            "call_sneaky_ask",
            "AskUserQuestion",
            args.clone(),
        )])]
    }))
    .await;
    let sid = setup_session_with_prior_user(&t.app).await;
    let frames = stream_follow_up(&t.app, &sid, "分派任务并验证提问工具门禁").await;
    let names: Vec<String> = frames
        .iter()
        .map(|f| f.event.clone().unwrap_or_default())
        .collect();
    assert_eq!(names.last().map(String::as_str), Some("session_done"));
    assert!(
        !contains(&names, "question_update"),
        "gated AskUserQuestion must not emit question_update: {names:?}"
    );
    assert!(
        !frames.iter().any(|f| {
            f.event.as_deref() == Some("tool_update") && f.data["tool"]["name"] == "AskUserQuestion"
        }),
        "AskUserQuestion must not emit tool cards even when rejected"
    );

    let requests = llm.requests();
    let sneaky = requests
        .iter()
        .find_map(|r| {
            r.function_responses
                .iter()
                .find(|(name, _)| name == "AskUserQuestion")
        })
        .expect("sub agent AskUserQuestion response");
    assert_eq!(sneaky.1["ok"], false);
    assert!(
        sneaky.1["output"]
            .as_str()
            .unwrap()
            .contains("只有主控可以调用 AskUserQuestion"),
        "unexpected gate message: {}",
        sneaky.1["output"]
    );

    let (_, _, body) = send(&t.app, req_get(&format!("/api/sessions/{sid}/messages"))).await;
    let messages = parse_json(&body);
    let cards = messages
        .as_array()
        .unwrap()
        .iter()
        .filter(|m| m["kind"] == "question")
        .count();
    assert_eq!(
        cards, 0,
        "gated AskUserQuestion must not create question cards"
    );
}
