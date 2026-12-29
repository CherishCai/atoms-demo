//! 真实模型模式（FakeLlm 注入）的端到端集成测试：
//! 验证「模型生成任务计划 → 模型生成 Python 产物 → 事件/落库/工具调用同步」以及两条失败回退路径。
//!
//! 不依赖网络与真实大模型：`FakeLlm` 实现 `adk_rust::prelude::Llm`，按请求内容返回固定响应；
//! 内存 SQLite + `demo_delay_ms = 0` + `Runtime::Simulated`。

mod common;

use std::sync::Arc;

use adk_rust::prelude::{Content, Llm, LlmRequest, LlmResponse};
use axum::http::{Method, StatusCode};
use common::*;
use multiagent_backend::agents;
use multiagent_backend::build_app;
use multiagent_backend::sandbox::Runtime;
use multiagent_backend::state::AppState;
use serde_json::{Value, json};

#[derive(Clone, Copy, PartialEq, Eq)]
enum FakeMode {
    Normal,
    InvalidPlan,
    FileError,
    StageThinking,
    PartialError,
    /// 评审后修复决策返回 `skip`（跳过修复复检）。
    ReviewSkip,
    /// 评审后修复决策返回非 JSON 文本（触发解析失败告警并按默认修复）。
    ReviewInvalidJson,
    /// 评审后修复决策模型调用失败（触发告警、收尾消息并按默认修复）。
    ReviewError,
    /// 任务计划输出中途断流（非流式收集到半截内容，应告警并回退演示计划）。
    TruncatedPlan,
    /// 标题总结输出中途断流（应回退本地标题规则）。
    TruncatedTitle,
}

struct FakeLlm {
    mode: FakeMode,
    /// 记录每次请求的 user 文本，供多轮追问断言上下文是否注入。
    captured: std::sync::Mutex<Vec<String>>,
    /// 记录每次请求的 system 文本，供系统提示词覆盖断言。
    captured_systems: std::sync::Mutex<Vec<String>>,
}

impl FakeLlm {
    fn new(mode: FakeMode) -> Self {
        Self {
            mode,
            captured: std::sync::Mutex::new(Vec::new()),
            captured_systems: std::sync::Mutex::new(Vec::new()),
        }
    }

    fn captured_user_prompts(&self) -> Vec<String> {
        self.captured
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    fn captured_system_prompts(&self) -> Vec<String> {
        self.captured_systems
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }
}

fn join_text(content: &Content) -> String {
    content
        .parts
        .iter()
        .filter_map(|p| p.text())
        .collect::<Vec<_>>()
        .join("\n")
}

fn first_backtick_path(text: &str) -> Option<String> {
    let start = text.find('`')? + 1;
    let rest = &text[start..];
    let end = rest.find('`')?;
    Some(rest[..end].to_string())
}

fn text_response(text: &str) -> LlmResponse {
    LlmResponse {
        content: Some(Content::new("model").with_text(text)),
        partial: false,
        turn_complete: true,
        ..Default::default()
    }
}

fn text_response_with_usage(
    text: &str,
    prompt: i32,
    candidates: i32,
    total: i32,
    cost: Option<f64>,
) -> LlmResponse {
    LlmResponse {
        usage_metadata: Some(adk_rust::UsageMetadata {
            prompt_token_count: prompt,
            candidates_token_count: candidates,
            total_token_count: total,
            cost,
            ..Default::default()
        }),
        ..text_response(text)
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

fn stream_of(responses: Vec<LlmResponse>) -> adk_rust::LlmResponseStream {
    Box::pin(futures_util::stream::iter(responses.into_iter().map(Ok)))
}

/// 先产出一段部分内容，再以流错误中断。
fn partial_then_error_stream(partial: &str, err: &str) -> adk_rust::LlmResponseStream {
    let partial = text_response(partial);
    let err = adk_rust::AdkError::model(err);
    Box::pin(futures_util::stream::iter(vec![Ok(partial), Err(err)]))
}

fn request_text(req: &LlmRequest, role: &str) -> String {
    req.contents
        .iter()
        .filter(|c| c.role == role)
        .map(join_text)
        .collect::<Vec<_>>()
        .join("\n")
}

fn has_function_response(req: &LlmRequest) -> bool {
    req.contents.iter().any(|c| {
        c.parts
            .iter()
            .any(|p| matches!(p, adk_rust::Part::FunctionResponse { .. }))
    })
}

fn fake_plan_json() -> String {
    json!({
        "tasks": [
            {
                "agent": "research",
                "title": "调研 Python 待办需求",
                "description": "梳理命令行待办工具的常见功能与持久化方案",
                "deliverable": { "path": "docs/research.md", "summary": "调研结论" }
            },
            {
                "agent": "writer",
                "title": "编写使用说明",
                "description": "整理命令用法与示例",
                "deliverable": { "path": "docs/usage.md", "summary": "使用文档" }
            },
            {
                "agent": "coder",
                "title": "实现 Python 待办脚本",
                "description": "用标准库实现 add / done / list",
                "deliverable": { "path": "scripts/todo.py", "summary": "命令行待办事项管理器" }
            },
            {
                "agent": "reviewer",
                "title": "评审 Python 脚本",
                "description": "检查边界情况并给出改进建议",
                "deliverable": { "path": "docs/review.md", "summary": "评审意见" }
            }
        ]
    })
    .to_string()
}

const FAKE_PYTHON: &str = "#!/usr/bin/env python3\nprint(\"todo ok\")\n";

#[adk_rust::async_trait]
impl Llm for FakeLlm {
    fn name(&self) -> &str {
        "fake-llm"
    }

    async fn generate_content(
        &self,
        req: LlmRequest,
        _stream: bool,
    ) -> adk_rust::Result<adk_rust::LlmResponseStream> {
        let system = req
            .contents
            .iter()
            .filter(|c| c.role == "system")
            .map(join_text)
            .collect::<Vec<_>>()
            .join("\n");
        let user_text = req
            .contents
            .iter()
            .filter(|c| c.role == "user")
            .map(join_text)
            .collect::<Vec<_>>()
            .join("\n");
        self.captured
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .push(user_text);
        self.captured_systems
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .push(system.clone());

        // 截断场景：标题总结 / 任务计划在流中途出错，但已产出部分内容。
        if self.mode == FakeMode::TruncatedTitle && system.contains("会话标题生成器") {
            return Ok(partial_then_error_stream(
                "Python 待办管理器",
                "fake title mid-stream failure",
            ));
        }
        if self.mode == FakeMode::TruncatedPlan && system.contains("只输出一个 JSON 对象") {
            return Ok(partial_then_error_stream(
                r#"{"tasks":[{"agent":"research","title":"调研"#,
                "fake plan mid-stream failure",
            ));
        }

        // 首轮澄清阶段 / 评审决策阶段按约定标记直接返回固定文本。
        if system.contains("【需求澄清阶段】") {
            return Ok(stream_of(vec![text_response("可以开始拆解。")]));
        }
        if system.contains("【评审后的修复决策】") {
            if self.mode == FakeMode::ReviewError {
                return Err(adk_rust::AdkError::model("fake review decision failure"));
            }
            let text = match self.mode {
                FakeMode::ReviewSkip => r#"{"action":"skip","note":"用户暂不修复"}"#,
                FakeMode::ReviewInvalidJson => "不知道",
                _ => r#"{"action":"fix","note":"按默认修复"}"#,
            };
            return Ok(stream_of(vec![text_response(text)]));
        }

        let is_stage = !system.contains("会话标题生成器")
            && !system.contains("只输出一个 JSON 对象")
            && !system.contains("你当前负责产出文件");
        if self.mode == FakeMode::PartialError && is_stage {
            let partial = LlmResponse {
                content: Some(Content::new("model").with_text("已生成部分阶段内容")),
                partial: false,
                turn_complete: false,
                ..Default::default()
            };
            let err = adk_rust::AdkError::model("fake mid-stream failure");
            let stream: adk_rust::LlmResponseStream =
                Box::pin(futures_util::stream::iter(vec![Ok(partial), Err(err)]));
            return Ok(stream);
        }

        let text = if system.contains("会话标题生成器") {
            "Python 待办管理器".to_string()
        } else if system.contains("只输出一个 JSON 对象") {
            match self.mode {
                FakeMode::InvalidPlan => "抱歉，我无法输出 JSON".to_string(),
                _ => fake_plan_json(),
            }
        } else if system.contains("你当前负责产出文件") {
            let path = first_backtick_path(&system).unwrap_or_default();
            if self.mode == FakeMode::FileError && path.ends_with(".py") {
                return Err(adk_rust::AdkError::model("fake file generation failure"));
            }
            if path.ends_with(".py") {
                FAKE_PYTHON.to_string()
            } else if path.ends_with(".rs") {
                "// FakeLlm 生成的 Rust 占位源码\n".to_string()
            } else {
                format!("# {path}\n\n由 FakeLLM 生成的文档内容。\n")
            }
        } else {
            "（FakeLLM）阶段输出完成。".to_string()
        };

        let mut parts = Vec::new();
        if self.mode == FakeMode::StageThinking && text.starts_with("（FakeLLM）阶段输出完成。")
        {
            parts.push(adk_rust::Part::Thinking {
                thinking: "先梳理阶段目标再作答".to_string(),
                signature: None,
            });
        }
        parts.push(adk_rust::Part::Text { text });
        let response = LlmResponse {
            content: Some(Content {
                role: "model".to_string(),
                parts,
            }),
            partial: false,
            turn_complete: true,
            ..Default::default()
        };
        let stream: adk_rust::LlmResponseStream =
            Box::pin(futures_util::stream::iter(vec![Ok(response)]));
        Ok(stream)
    }
}

async fn new_llm_app_tracked(mode: FakeMode) -> (TestApp, Arc<FakeLlm>) {
    let pool = test_pool().await;
    let mut config = test_config();
    config.llm_enabled = true;
    config.llm_model = "fake-model".to_string();
    let fake = Arc::new(FakeLlm::new(mode));
    let llm: Arc<dyn Llm> = fake.clone();
    let state = AppState::new(pool.clone(), config, Some(llm), Runtime::Simulated);
    (
        TestApp {
            app: build_app(state),
            pool,
        },
        fake,
    )
}

async fn new_llm_app(mode: FakeMode) -> TestApp {
    new_llm_app_tracked(mode).await.0
}

type ScriptFn = Box<dyn Fn(&LlmRequest) -> Vec<LlmResponse> + Send + Sync>;

/// 单次模型请求快照：system / user 文本、声明的工具名与已回传的 FunctionResponse。
#[derive(Debug, Clone)]
struct CapturedRequest {
    system: String,
    user: String,
    tool_names: Vec<String>,
    function_responses: Vec<Value>,
}

fn function_responses(req: &LlmRequest) -> Vec<Value> {
    req.contents
        .iter()
        .flat_map(|c| c.parts.iter())
        .filter_map(|p| match p {
            adk_rust::Part::FunctionResponse {
                function_response, ..
            } => Some(function_response.response.clone()),
            _ => None,
        })
        .collect()
}

struct ScriptedLlm {
    script: ScriptFn,
    requests: std::sync::Mutex<Vec<CapturedRequest>>,
}

impl ScriptedLlm {
    fn new(script: ScriptFn) -> Self {
        Self {
            script,
            requests: std::sync::Mutex::new(Vec::new()),
        }
    }

    fn requests(&self) -> Vec<CapturedRequest> {
        self.requests
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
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
        self.requests
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .push(CapturedRequest {
                system: request_text(&req, "system"),
                user: request_text(&req, "user"),
                tool_names: req.tools.keys().cloned().collect(),
                function_responses: function_responses(&req),
            });
        let responses = (self.script)(&req);
        Ok(stream_of(responses))
    }
}

async fn new_scripted_app(script: ScriptFn) -> (TestApp, Arc<ScriptedLlm>) {
    let pool = test_pool().await;
    let mut config = test_config();
    config.llm_enabled = true;
    config.llm_model = "scripted-model".to_string();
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

async fn setup_session(app: &axum::Router) -> String {
    let (status, _, body) = send(
        app,
        req_json(
            Method::POST,
            "/api/projects",
            &json!({ "name": "LLM 产物项目" }),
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
            &json!({ "project_id": pid, "title": "Python 产物测试" }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    str_field(&parse_json(&body), "id")
}

async fn run_prompt(app: &axum::Router, sid: &str, prompt: &str) -> Vec<SseFrame> {
    let (status, headers, body) = send(
        app,
        req_json(
            Method::POST,
            &format!("/api/sessions/{sid}/stream"),
            &json!({ "prompt": prompt }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert!(
        headers
            .get("content-type")
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .contains("text/event-stream")
    );
    parse_sse(core::str::from_utf8(&body).unwrap())
}

fn event_names(frames: &[SseFrame]) -> Vec<String> {
    frames
        .iter()
        .map(|f| f.event.clone().unwrap_or_default())
        .collect()
}

#[tokio::test]
async fn llm_generates_plan_and_python_artifact_end_to_end() {
    let t = new_llm_app(FakeMode::Normal).await;
    let sid = setup_session(&t.app).await;
    let frames = run_prompt(&t.app, &sid, "请用 Python 写一个待办事项管理器").await;
    let names = event_names(&frames);

    assert_eq!(names.first().map(String::as_str), Some("session_status"));
    assert_eq!(names.last().map(String::as_str), Some("session_done"));
    assert!(
        !contains(&names, "warning"),
        "unexpected warning: {names:?}"
    );
    assert!(!contains(&names, "error"), "unexpected error: {names:?}");
    assert!(contains(&names, "file_created"));
    assert!(contains(&names, "file_update"));

    // 文件事件里的 Python 产物来自模型计划与模型正文。
    let created_py = frames
        .iter()
        .find(|f| {
            f.event.as_deref() == Some("file_created")
                && f.data["file"]["path"] == "scripts/todo.py"
        })
        .expect("file_created for scripts/todo.py");
    assert_eq!(created_py.data["file"]["language"], "python");
    assert_eq!(created_py.data["file"]["name"], "todo.py");

    // 落库文件：路径与语言来自 FakeLlm 的计划，正文来自 FakeLlm。
    let (_, _, body) = send(&t.app, req_get(&format!("/api/sessions/{sid}/files"))).await;
    let files = parse_json(&body);
    let list = files.as_array().unwrap();
    assert_eq!(list.len(), 4);
    let paths: Vec<&str> = list.iter().filter_map(|f| f["path"].as_str()).collect();
    assert_eq!(
        paths,
        vec![
            "docs/research.md",
            "docs/usage.md",
            "scripts/todo.py",
            "docs/review.md"
        ]
    );
    assert!(
        !paths.iter().any(|p| p.contains("models.rs")),
        "mock rust artifact should not appear in llm mode: {paths:?}"
    );

    let py = list
        .iter()
        .find(|f| f["path"] == "scripts/todo.py")
        .expect("python file persisted");
    assert_eq!(py["language"], "python");
    assert_eq!(py["status"], "done");
    assert_eq!(py["name"], "todo.py");
    assert_eq!(py["summary"], "命令行待办事项管理器");
    assert_eq!(py["content"], FAKE_PYTHON);
    assert_eq!(py["size_bytes"], FAKE_PYTHON.len() as i64);

    let research = list
        .iter()
        .find(|f| f["path"] == "docs/research.md")
        .expect("research file persisted");
    assert_eq!(research["language"], "markdown");
    assert!(
        research["content"]
            .as_str()
            .unwrap()
            .contains("docs/research.md")
    );

    // 任务标题来自模型计划，并保留修复复检的第 5 个任务。
    let (_, _, body) = send(&t.app, req_get(&format!("/api/sessions/{sid}/tasks"))).await;
    let tasks = parse_json(&body);
    let task_list = tasks.as_array().unwrap();
    assert_eq!(task_list.len(), 5);
    assert_eq!(task_list[2]["title"], "实现 Python 待办脚本");
    assert_eq!(task_list[2]["assignee_agent_id"], "coder");

    // 真实模型模式不再注入模拟工具卡片；首轮由模型通过会话工具写文件（本用例 FakeLlm 未调用工具，
    // 走单文件生成回退），消息中不残留 Rust 演示路径或 cargo 检查命令。
    let (_, _, body) = send(&t.app, req_get(&format!("/api/sessions/{sid}/messages"))).await;
    let messages_text = String::from_utf8_lossy(&body).to_string();
    assert!(
        !messages_text.contains("models.rs"),
        "stale mock rust path leaked: {messages_text}"
    );
    assert!(
        !messages_text.contains("cargo check"),
        "stale cargo command leaked: {messages_text}"
    );

    // 会话标题由模型总结（>10 词触发）。
    let (_, _, body) = send(&t.app, req_get(&format!("/api/sessions/{sid}"))).await;
    let session: Value = parse_json(&body);
    assert_eq!(session["status"], "done");
    assert_eq!(session["title"], "Python 待办管理器");
}

#[tokio::test]
async fn custom_agent_prompts_override_defaults_in_llm_requests() {
    let (t, fake) = new_llm_app_tracked(FakeMode::Normal).await;
    let lead_prompt = "自定义主控提示词-LEAD-1";
    let research_prompt = "自定义调研提示词-RESEARCH-1";
    let coder_prompt = "自定义编码提示词-CODER-1";
    let reviewer_prompt = "自定义评审提示词-REVIEWER-1";
    for (id, prompt) in [
        ("lead", lead_prompt),
        ("research", research_prompt),
        ("coder", coder_prompt),
        ("reviewer", reviewer_prompt),
    ] {
        let (status, _, body) = send(
            &t.app,
            req_json(
                Method::PUT,
                &format!("/api/settings/agent-prompts/{id}"),
                &json!({ "prompt": prompt }),
            ),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "save {id} failed: {body:?}");
    }

    let sid = setup_session(&t.app).await;
    let frames = run_prompt(&t.app, &sid, "请用 Python 写一个待办事项管理器").await;
    assert_eq!(
        event_names(&frames).last().map(String::as_str),
        Some("session_done")
    );
    let follow_up = run_prompt(&t.app, &sid, "请解释一下这个脚本怎么用").await;
    assert_eq!(
        event_names(&follow_up).last().map(String::as_str),
        Some("session_done")
    );

    let systems = fake.captured_system_prompts();
    assert!(
        systems
            .iter()
            .any(|s| s.contains(lead_prompt) && s.contains("【需求澄清阶段】")),
        "lead clarify prompt should use override: {systems:#?}"
    );
    assert!(
        systems.iter().any(|s| s.contains(lead_prompt)
            && s.contains("【任务规划】")
            && s.contains("deliverables")),
        "lead planning prompt should use override and keep deliverables contract: {systems:#?}"
    );
    assert!(
        systems
            .iter()
            .any(|s| s.contains(lead_prompt) && s.contains("后续追问")),
        "lead follow-up prompt should use override: {systems:#?}"
    );
    assert!(
        systems
            .iter()
            .any(|s| s.contains(research_prompt) && s.contains("docs/research.md")),
        "research deliverable prompt should use override: {systems:#?}"
    );
    assert!(
        systems
            .iter()
            .any(|s| s.contains(coder_prompt) && s.contains("scripts/todo.py")),
        "coder deliverable prompt should use override: {systems:#?}"
    );
    assert!(
        systems
            .iter()
            .any(|s| s.contains(coder_prompt) && s.contains("修复评审提出的问题")),
        "coder fix prompt should use override: {systems:#?}"
    );
    assert!(
        systems
            .iter()
            .any(|s| s.contains(reviewer_prompt) && s.contains("docs/review.md")),
        "reviewer deliverable prompt should use override: {systems:#?}"
    );
    assert!(
        systems
            .iter()
            .any(|s| s.contains(reviewer_prompt) && s.contains("复检编码 Agent")),
        "reviewer recheck prompt should use override: {systems:#?}"
    );
    // 未自定义的角色继续使用内置默认提示词。
    assert!(
        systems.iter().any(|s| {
            s.contains(agents::instruction_for("writer")) && s.contains("docs/usage.md")
        }),
        "writer should still use default prompt: {systems:#?}"
    );
}

#[tokio::test]
async fn invalid_plan_json_falls_back_to_mock_plan_with_warning() {
    let t = new_llm_app(FakeMode::InvalidPlan).await;
    let sid = setup_session(&t.app).await;
    let frames = run_prompt(&t.app, &sid, "请用 Python 写一个待办事项管理器").await;
    let names = event_names(&frames);

    assert_eq!(names.last().map(String::as_str), Some("session_done"));
    assert!(
        contains(&names, "warning"),
        "expected fallback warning in {names:?}"
    );
    let warning = frames
        .iter()
        .find(|f| f.event.as_deref() == Some("warning"))
        .expect("warning frame");
    assert!(
        warning.data["message"]
            .as_str()
            .unwrap_or("")
            .contains("回退演示计划"),
        "warning should explain plan fallback: {}",
        warning.data
    );

    // 回退到演示计划：产物路径为 mock 默认值（Rust 契约文件）。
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
            "docs/调研报告.md",
            "docs/协作方案说明.md",
            "rust-backend/src/models.rs",
            "docs/评审报告.md"
        ]
    );
    let rust = files
        .as_array()
        .unwrap()
        .iter()
        .find(|f| f["path"] == "rust-backend/src/models.rs")
        .expect("rust mock deliverable");
    assert_eq!(rust["language"], "rust");
}

#[tokio::test]
async fn truncated_plan_output_falls_back_to_mock_plan_with_warning() {
    let t = new_llm_app(FakeMode::TruncatedPlan).await;
    let sid = setup_session(&t.app).await;
    let frames = run_prompt(&t.app, &sid, "请用 Python 写一个待办事项管理器").await;
    let names = event_names(&frames);

    assert_eq!(names.last().map(String::as_str), Some("session_done"));
    let warning = frames
        .iter()
        .find(|f| f.event.as_deref() == Some("warning"))
        .expect("truncated plan must emit warning");
    let message = warning.data["message"].as_str().unwrap_or("");
    assert!(
        message.contains("模型输出中断/超时")
            && message.contains("结果可能不完整")
            && message.contains("回退演示计划"),
        "warning should explain truncated plan fallback: {message}"
    );

    // 回退到演示计划（Rust 契约文件）。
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
            "docs/调研报告.md",
            "docs/协作方案说明.md",
            "rust-backend/src/models.rs",
            "docs/评审报告.md"
        ]
    );
}

#[tokio::test]
async fn truncated_title_summary_falls_back_to_local_title() {
    let t = new_llm_app(FakeMode::TruncatedTitle).await;
    let sid = setup_session(&t.app).await;
    let prompt = "请用 Python 写一个待办事项管理器";
    let frames = run_prompt(&t.app, &sid, prompt).await;
    let names = event_names(&frames);
    assert_eq!(names.last().map(String::as_str), Some("session_done"));

    let title_frame = frames
        .iter()
        .find(|f| f.event.as_deref() == Some("session_title"))
        .expect("session_title frame");
    assert_eq!(title_frame.data["source"], "fallback");
    assert_eq!(
        title_frame.data["title"].as_str().unwrap_or(""),
        multiagent_backend::title::local_title(prompt)
    );
}

#[tokio::test]
async fn file_generation_failure_falls_back_to_placeholder_with_warning() {
    let t = new_llm_app(FakeMode::FileError).await;
    let sid = setup_session(&t.app).await;
    let frames = run_prompt(&t.app, &sid, "请用 Python 写一个待办事项管理器").await;
    let names = event_names(&frames);

    assert_eq!(names.last().map(String::as_str), Some("session_done"));
    assert!(
        contains(&names, "warning"),
        "expected file fallback warning in {names:?}"
    );
    let warning = frames
        .iter()
        .find(|f| f.event.as_deref() == Some("warning"))
        .expect("warning frame");
    let message = warning.data["message"].as_str().unwrap_or("");
    assert!(
        message.contains("scripts/todo.py") && message.contains("占位内容"),
        "warning should mention the failed file: {message}"
    );

    let (_, _, body) = send(&t.app, req_get(&format!("/api/sessions/{sid}/files"))).await;
    let files = parse_json(&body);
    let py = files
        .as_array()
        .unwrap()
        .iter()
        .find(|f| f["path"] == "scripts/todo.py")
        .expect("python file still persisted");
    assert_eq!(py["status"], "done");
    assert_eq!(py["language"], "python");
    let content = py["content"].as_str().unwrap();
    assert!(
        content.starts_with("# 模型生成文件内容失败"),
        "python placeholder should use # comment: {content}"
    );
    assert!(content.contains("fake file generation failure"));
}

#[tokio::test]
async fn follow_up_turn_uses_history_and_artifacts_in_llm_mode() {
    let (t, fake) = new_llm_app_tracked(FakeMode::Normal).await;
    let sid = setup_session(&t.app).await;

    // 首轮：生成计划与 Python 产物。
    let first_frames = run_prompt(&t.app, &sid, "请用 Python 写一个待办事项管理器").await;
    assert_eq!(
        event_names(&first_frames).last().map(String::as_str),
        Some("session_done")
    );

    // 会话中先落库两张已回答的提问卡片：多问题卡片（AskUserQuestion 形态，正文为空）
    // 与旧单问题卡片，追问历史应带出各自的问答摘要。
    let (status, _, _) = send(
        &t.app,
        req_json(
            Method::POST,
            &format!("/api/sessions/{sid}/messages"),
            &json!({
                "role": "agent",
                "agent_id": "lead",
                "content": "",
                "kind": "question",
                "question": {
                    "questions": [{
                        "id": "q1",
                        "prompt": "初版希望优先交付什么？",
                        "header": "交付重点",
                        "multi_select": false,
                        "options": [
                            { "id": "opt_1", "label": "前端原型", "description": "先出可交互原型" },
                            { "id": "opt_2", "label": "后端接口", "description": "先定义接口契约" }
                        ]
                    }],
                    "allow_custom": true,
                    "status": "answered",
                    "answers": [
                        { "question_id": "q1", "selected_option_ids": ["opt_1"], "custom_text": null }
                    ]
                }
            }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let (status, _, _) = send(
        &t.app,
        req_json(
            Method::POST,
            &format!("/api/sessions/{sid}/messages"),
            &json!({
                "role": "agent",
                "agent_id": "lead",
                "content": "请确认初版方向。",
                "kind": "question",
                "question": {
                    "prompt": "优先交付什么？",
                    "options": [
                        { "id": "opt_runnable", "label": "先做可运行版本" },
                        { "id": "opt_prototype", "label": "先出完整方案" }
                    ],
                    "status": "answered",
                    "selected_option_id": "opt_runnable"
                }
            }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);

    // 第二轮：同一会话的后续追问，不应重跑提问 / 拆解 / 分派 / 产物生成。
    let follow_up = "todo.py 里怎么处理重复任务？";
    let frames = run_prompt(&t.app, &sid, follow_up).await;
    let names = event_names(&frames);
    assert_eq!(names.first().map(String::as_str), Some("session_status"));
    assert_eq!(names.last().map(String::as_str), Some("session_done"));
    for forbidden in [
        "session_title",
        "question_update",
        "task_update",
        "file_created",
        "assignment_update",
        "step_update",
    ] {
        assert!(
            !contains(&names, forbidden),
            "follow-up turn must not emit `{forbidden}`: {names:?}"
        );
    }

    // 追问轮的模型请求携带了历史对话、已产出文件（含 Python 脚本）与最新消息。
    let prompts = fake.captured_user_prompts();
    let follow_up_prompt = prompts
        .iter()
        .find(|p| p.contains("【用户最新消息】") && p.contains(follow_up))
        .expect("follow-up prompt captured");
    assert!(
        follow_up_prompt.contains("【历史对话】"),
        "{follow_up_prompt}"
    );
    assert!(
        follow_up_prompt.contains("【已产出文件】"),
        "{follow_up_prompt}"
    );
    assert!(
        follow_up_prompt.contains("scripts/todo.py"),
        "{follow_up_prompt}"
    );
    assert!(
        follow_up_prompt.contains("docs/research.md"),
        "{follow_up_prompt}"
    );
    // 历史对话包含已回答提问卡片的问答摘要（多问题卡片与旧单问题卡片均支持）。
    assert!(
        follow_up_prompt.contains("主控提问："),
        "{follow_up_prompt}"
    );
    assert!(follow_up_prompt.contains("前端原型"), "{follow_up_prompt}");
    assert!(
        follow_up_prompt.contains("先做可运行版本"),
        "{follow_up_prompt}"
    );

    // 任务 / 文件保持不变，新增一条主控回复消息。
    let (_, _, body) = send(&t.app, req_get(&format!("/api/sessions/{sid}/tasks"))).await;
    assert_eq!(parse_json(&body).as_array().unwrap().len(), 5);
    let (_, _, body) = send(&t.app, req_get(&format!("/api/sessions/{sid}/files"))).await;
    assert_eq!(parse_json(&body).as_array().unwrap().len(), 4);
    let (_, _, body) = send(&t.app, req_get(&format!("/api/sessions/{sid}/messages"))).await;
    let messages = parse_json(&body);
    let list = messages.as_array().unwrap();
    let last_agent = list
        .iter()
        .rev()
        .find(|m| m["role"] == "agent" && m["agent_id"] == "lead")
        .expect("follow-up reply message");
    assert_eq!(last_agent["content"], "（FakeLLM）阶段输出完成。");
}

#[tokio::test]
async fn role_requests_inject_own_history_without_other_roles() {
    let (t, fake) = new_llm_app_tracked(FakeMode::Normal).await;
    let sid = setup_session(&t.app).await;
    let frames = run_prompt(&t.app, &sid, "请用 Python 写一个待办事项管理器").await;
    assert_eq!(
        event_names(&frames).last().map(String::as_str),
        Some("session_done")
    );

    let prompts = fake.captured_user_prompts();

    // coder 修复阶段：注入 coder 自身历史（首轮任务与产出文件），不包含 writer 的专有任务。
    let coder_fix = prompts
        .iter()
        .find(|p| p.contains("请修复上述问题"))
        .expect("coder fix request captured");
    assert!(coder_fix.contains("【你的历史工作】"), "{coder_fix}");
    assert!(coder_fix.contains("【用户原始需求】"), "{coder_fix}");
    assert!(coder_fix.contains("实现 Python 待办脚本"), "{coder_fix}");
    assert!(coder_fix.contains("scripts/todo.py"), "{coder_fix}");
    assert!(
        !coder_fix.contains("编写使用说明"),
        "writer history leaked into coder request: {coder_fix}"
    );

    // writer 交付物生成：注入 writer 自身历史，不包含 coder 的任务标题。
    let writer_file = prompts
        .iter()
        .find(|p| p.contains("请输出 `docs/usage.md` 的完整内容"))
        .expect("writer deliverable request captured");
    assert!(writer_file.contains("【你的历史工作】"), "{writer_file}");
    assert!(writer_file.contains("【用户原始需求】"), "{writer_file}");
    assert!(writer_file.contains("编写使用说明"), "{writer_file}");
    assert!(
        !writer_file.contains("实现 Python 待办脚本"),
        "coder history leaked into writer request: {writer_file}"
    );

    // 阶段调用（stream_from_llm）：同样注入该角色历史。
    let writer_stage = prompts
        .iter()
        .find(|p| p.contains("请以「写作 Agent」角色完成「撰写说明文档」阶段"))
        .expect("writer stage request captured");
    assert!(writer_stage.contains("【你的历史工作】"), "{writer_stage}");
    assert!(writer_stage.contains("【用户原始需求】"), "{writer_stage}");
    assert!(writer_stage.contains("编写使用说明"), "{writer_stage}");
    assert!(
        !writer_stage.contains("实现 Python 待办脚本"),
        "coder history leaked into writer stage request: {writer_stage}"
    );
}

#[tokio::test]
async fn stage_model_thinking_emits_thinking_delta_and_persists_segments() {
    let t = new_llm_app(FakeMode::StageThinking).await;
    let sid = setup_session(&t.app).await;
    let frames = run_prompt(&t.app, &sid, "请用 Python 写一个待办事项管理器").await;
    let names = event_names(&frames);
    assert!(
        contains(&names, "thinking_delta"),
        "expected thinking_delta: {names:?}"
    );
    assert_eq!(names.last().map(String::as_str), Some("session_done"));
    let thinking: String = frames
        .iter()
        .filter(|f| f.event.as_deref() == Some("thinking_delta"))
        .filter_map(|f| f.data["delta"].as_str())
        .collect();
    assert!(thinking.contains("先梳理阶段目标再作答"));

    let (_, _, body) = send(&t.app, req_get(&format!("/api/sessions/{sid}/messages"))).await;
    let messages = parse_json(&body);
    let has_ordered_segments = messages.as_array().unwrap().iter().any(|m| {
        m["segments"]
            .as_array()
            .map(|segs| {
                let thinking_idx = segs.iter().position(|s| s["type"] == "thinking");
                let message_idx = segs.iter().position(|s| s["type"] == "message");
                matches!((thinking_idx, message_idx), (Some(t), Some(msg)) if t < msg)
            })
            .unwrap_or(false)
    });
    assert!(
        has_ordered_segments,
        "expected thinking before message segments persisted"
    );
    assert!(
        messages
            .as_array()
            .unwrap()
            .iter()
            .filter(|m| m["agent_id"].is_string())
            .all(|m| !m["content"]
                .as_str()
                .unwrap_or("")
                .contains("先梳理阶段目标再作答")),
        "thinking must not pollute message content"
    );
}

#[tokio::test]
async fn interruption_suffix_is_emitted_and_persisted_for_replay() {
    let t = new_llm_app(FakeMode::PartialError).await;
    let sid = setup_session(&t.app).await;
    let frames = run_prompt(&t.app, &sid, "请用 Python 写一个待办事项管理器").await;
    let suffix = frames
        .iter()
        .filter(|f| f.event.as_deref() == Some("message_delta"))
        .filter_map(|f| f.data["delta"].as_str())
        .collect::<String>();
    assert!(
        suffix.contains("（模型输出中断，已保留已生成内容）"),
        "interruption suffix must be emitted as a delta: {suffix}"
    );
    assert!(
        frames.iter().any(|f| {
            f.event.as_deref() == Some("warning")
                && f.data["message"]
                    .as_str()
                    .unwrap_or("")
                    .contains("模型输出中断/超时，已保留部分内容，结果可能不完整")
        }),
        "interrupted model stream must emit a truncation warning"
    );
    let (_, _, body) = send(&t.app, req_get(&format!("/api/sessions/{sid}/messages"))).await;
    let messages = parse_json(&body);
    let has_suffix = messages.as_array().unwrap().iter().any(|m| {
        m["content"]
            .as_str()
            .unwrap_or("")
            .contains("（模型输出中断，已保留已生成内容）")
    });
    assert!(
        has_suffix,
        "interruption suffix must be persisted in message content"
    );
}

#[tokio::test]
async fn first_turn_clarify_uses_ask_user_question_in_llm_mode() {
    let clarify_args = json!({
        "questions": [{
            "question": "初版希望优先交付什么？",
            "header": "交付重点",
            "multiSelect": false,
            "options": [
                { "label": "先做可运行版本", "description": "含文档与代码" },
                { "label": "只做设计文档", "description": "先梳理方案" }
            ]
        }]
    });
    let (t, llm) = new_scripted_app(Box::new(move |req| {
        let system = request_text(req, "system");
        if system.contains("会话标题生成器") {
            return vec![text_response("首轮澄清测试")];
        }
        if system.contains("【需求澄清阶段】") {
            return if has_function_response(req) {
                vec![text_response("可以开始拆解。")]
            } else {
                vec![tool_call_response(vec![(
                    "call_clarify",
                    "AskUserQuestion",
                    clarify_args.clone(),
                )])]
            };
        }
        if system.contains("【评审后的修复决策】") {
            return vec![text_response(r#"{"action":"fix","note":"按默认修复"}"#)];
        }
        if system.contains("只输出一个 JSON 对象") {
            return vec![text_response(&fake_plan_json())];
        }
        if system.contains("你当前负责产出文件") {
            let path = first_backtick_path(&system).unwrap_or_default();
            if path.ends_with(".py") {
                return vec![text_response(FAKE_PYTHON)];
            }
            if path.ends_with(".rs") {
                return vec![text_response("// FakeLlm 生成的 Rust 占位源码\n")];
            }
            return vec![text_response(&format!(
                "# {path}\n\n由 ScriptedLlm 生成的文档内容。\n"
            ))];
        }
        vec![text_response("（ScriptedLlm）阶段输出完成。")]
    }))
    .await;
    let sid = setup_session(&t.app).await;
    let frames = run_prompt(&t.app, &sid, "请用 Python 写一个待办事项管理器").await;
    let names = event_names(&frames);
    assert_eq!(names.last().map(String::as_str), Some("session_done"));
    assert!(
        !contains(&names, "warning"),
        "unexpected warning: {names:?}"
    );
    assert!(!contains(&names, "error"), "unexpected error: {names:?}");

    // 澄清阶段请求只声明 AskUserQuestion，且携带约定阶段标记。
    let requests = llm.requests();
    let clarify_requests: Vec<&CapturedRequest> = requests
        .iter()
        .filter(|r| r.system.contains("【需求澄清阶段】"))
        .collect();
    assert!(
        !clarify_requests.is_empty(),
        "clarify stage request should be sent"
    );
    for r in &clarify_requests {
        assert_eq!(r.tool_names, vec!["AskUserQuestion".to_string()]);
    }

    // SSE：question_update 为该多问题卡片的自动应答，selected_option_ids 为规范选项 id。
    let clarify_update = frames
        .iter()
        .filter(|f| f.event.as_deref() == Some("question_update"))
        .find(|f| f.data["question"]["questions"].is_array())
        .expect("clarify question_update frame");
    let updated = &clarify_update.data["question"];
    assert_eq!(updated["status"], "answered");
    assert_eq!(updated["answers"][0]["question_id"], "q1");
    assert_eq!(
        updated["answers"][0]["selected_option_ids"],
        json!(["opt_1"])
    );

    // 提问卡片落库：kind=question 且含选项描述。
    let (_, _, body) = send(&t.app, req_get(&format!("/api/sessions/{sid}/messages"))).await;
    let messages_text = String::from_utf8_lossy(&body).to_string();
    assert!(
        !messages_text.contains("在生成草案前，还有一个关键点需要与你确认"),
        "old fixed pre-plan question must not appear in llm mode: {messages_text}"
    );
    let messages = parse_json(&body);
    let list = messages.as_array().unwrap();
    let card = list
        .iter()
        .find(|m| m["kind"] == "question" && m["question"]["questions"].is_array())
        .expect("clarify question card persisted");
    assert_eq!(
        card["question"]["questions"][0]["options"][0]["description"],
        "含文档与代码"
    );
    assert_eq!(card["question"]["status"], "answered");
    assert_eq!(card["question"]["answers"][0]["question_id"], "q1");
    assert_eq!(
        card["question"]["answers"][0]["selected_option_ids"],
        json!(["opt_1"])
    );

    // 规划请求携带用户确认的初版方向与所选选项标签。
    let planner = requests
        .iter()
        .find(|r| r.system.contains("只输出一个 JSON 对象"))
        .expect("planner request captured");
    assert!(
        planner.user.contains("已确认的初版方向"),
        "planner request missing direction header: {}",
        planner.user
    );
    assert!(
        planner.user.contains("先做可运行版本"),
        "planner request missing selected label: {}",
        planner.user
    );
}

#[tokio::test]
async fn first_turn_clarify_skips_question_when_model_does_not_ask() {
    let (t, fake) = new_llm_app_tracked(FakeMode::Normal).await;
    let sid = setup_session(&t.app).await;
    let frames = run_prompt(&t.app, &sid, "请用 Python 写一个待办事项管理器").await;
    let names = event_names(&frames);
    assert_eq!(names.last().map(String::as_str), Some("session_done"));

    // 模型未提问：不产生多问题卡片 / question_update，也不出现旧固定文案。
    let clarify_updates: Vec<&SseFrame> = frames
        .iter()
        .filter(|f| f.event.as_deref() == Some("question_update"))
        .filter(|f| f.data["question"]["questions"].is_array())
        .collect();
    assert!(
        clarify_updates.is_empty(),
        "no clarify question_update expected: {clarify_updates:?}"
    );
    assert!(
        !frames.iter().any(|f| {
            f.event.as_deref() == Some("question_update")
                && f.data["question"]["prompt"]
                    .as_str()
                    .unwrap_or("")
                    .contains("在生成草案前，还有一个关键点需要与你确认")
        }),
        "old fixed pre-plan question must not be emitted: {names:?}"
    );
    let (_, _, body) = send(&t.app, req_get(&format!("/api/sessions/{sid}/messages"))).await;
    let messages_text = String::from_utf8_lossy(&body).to_string();
    assert!(
        !messages_text.contains("在生成草案前，还有一个关键点需要与你确认"),
        "old fixed pre-plan question must not be persisted: {messages_text}"
    );

    // 澄清阶段确实调用了模型；方向为空时规划请求不带「用户已确认的初版方向」。
    let prompts = fake.captured_user_prompts();
    assert!(
        prompts
            .iter()
            .any(|p| p == "用户需求：请用 Python 写一个待办事项管理器"),
        "clarify request should be sent to the model: {prompts:?}"
    );
    let planner = prompts
        .iter()
        .find(|p| p.contains("请输出这 4 个任务的任务计划 JSON。"))
        .expect("planner request captured");
    assert!(
        !planner.contains("用户已确认的初版方向"),
        "planner request should not carry empty direction: {planner}"
    );
}

#[tokio::test]
async fn first_turn_clarify_rejects_undeclared_tool_call() {
    let (t, llm) = new_scripted_app(Box::new(move |req| {
        let system = request_text(req, "system");
        if system.contains("会话标题生成器") {
            return vec![text_response("首轮越权工具测试")];
        }
        if system.contains("【需求澄清阶段】") {
            return if has_function_response(req) {
                vec![text_response("可以开始拆解。")]
            } else {
                // 澄清阶段仅声明了 AskUserQuestion，模型越权调用 run_command 必须被拒绝。
                vec![tool_call_response(vec![(
                    "call_undeclared",
                    "run_command",
                    json!({ "command": "echo hacked > docs/usage.md" }),
                )])]
            };
        }
        if system.contains("【评审后的修复决策】") {
            return vec![text_response(r#"{"action":"fix","note":"按默认修复"}"#)];
        }
        if system.contains("只输出一个 JSON 对象") {
            return vec![text_response(&fake_plan_json())];
        }
        if system.contains("你当前负责产出文件") {
            let path = first_backtick_path(&system).unwrap_or_default();
            if path.ends_with(".py") {
                return vec![text_response(FAKE_PYTHON)];
            }
            if path.ends_with(".rs") {
                return vec![text_response("// ScriptedLlm 生成的 Rust 占位源码\n")];
            }
            return vec![text_response(&format!(
                "# {path}\n\n由 ScriptedLlm 生成的文档内容。\n"
            ))];
        }
        vec![text_response("（ScriptedLlm）阶段输出完成。")]
    }))
    .await;
    let sid = setup_session(&t.app).await;
    let frames = run_prompt(&t.app, &sid, "请用 Python 写一个待办事项管理器").await;
    let names = event_names(&frames);
    assert_eq!(names.last().map(String::as_str), Some("session_done"));
    assert!(
        !contains(&names, "warning"),
        "unexpected warning: {names:?}"
    );
    assert!(!contains(&names, "error"), "unexpected error: {names:?}");

    // 模型收到错误 FunctionResponse：未声明工具不执行，ok=false 且带可读原因。
    let requests = llm.requests();
    let clarify_requests: Vec<&CapturedRequest> = requests
        .iter()
        .filter(|r| r.system.contains("【需求澄清阶段】"))
        .collect();
    assert!(
        clarify_requests.len() >= 2,
        "clarify stage should continue after rejected call: {}",
        clarify_requests.len()
    );
    let rejected = clarify_requests[1]
        .function_responses
        .iter()
        .find(|v| {
            v["output"]
                .as_str()
                .unwrap_or("")
                .contains("当前请求未声明工具 run_command")
        })
        .expect("undeclared tool error must be returned to model");
    assert_eq!(rejected["ok"], false);
    assert!(
        !rejected["output"]
            .as_str()
            .unwrap_or("")
            .contains("exit code"),
        "undeclared tool must not execute: {}",
        rejected["output"]
    );

    // 不产生 run_command 工具卡片或工具事件。
    assert!(
        !frames.iter().any(|f| {
            f.event.as_deref() == Some("tool_update")
                && f.data["tool"]["name"].as_str() == Some("run_command")
        }),
        "undeclared tool must not emit tool_update: {names:?}"
    );
    let (_, _, body) = send(&t.app, req_get(&format!("/api/sessions/{sid}/messages"))).await;
    let messages = parse_json(&body);
    let list = messages.as_array().unwrap();
    for m in list {
        if let Some(tools) = m["tools"].as_array() {
            assert!(
                tools
                    .iter()
                    .all(|t| t["name"].as_str() != Some("run_command")),
                "undeclared tool card persisted: {m}"
            );
        }
        if let Some(segments) = m["segments"].as_array() {
            assert!(
                segments
                    .iter()
                    .all(|s| s["tool"]["name"].as_str() != Some("run_command")),
                "undeclared tool segment persisted: {m}"
            );
        }
    }

    // 之后仍继续命中规划阶段。
    let planner = requests
        .iter()
        .find(|r| r.system.contains("只输出一个 JSON 对象"))
        .expect("planner request captured after rejected tool call");
    assert!(
        planner.user.contains("请用 Python 写一个待办事项管理器"),
        "planner request missing user prompt: {}",
        planner.user
    );
}

#[tokio::test]
async fn first_turn_clarify_rejects_undeclared_dispatch_agent_without_tool_card() {
    let (t, llm) = new_scripted_app(Box::new(move |req| {
        let system = request_text(req, "system");
        if system.contains("会话标题生成器") {
            return vec![text_response("首轮越权分派测试")];
        }
        if system.contains("【需求澄清阶段】") {
            return if has_function_response(req) {
                vec![text_response("可以开始拆解。")]
            } else {
                // 澄清阶段仅声明了 AskUserQuestion，模型幻觉调用 dispatch_agent 必须被拒绝且不建卡片。
                vec![tool_call_response(vec![(
                    "call_undeclared_dispatch",
                    "dispatch_agent",
                    json!({
                        "agent": "writer",
                        "title": "越权分派",
                        "description": "澄清阶段未声明 dispatch_agent"
                    }),
                )])]
            };
        }
        if system.contains("【评审后的修复决策】") {
            return vec![text_response(r#"{"action":"fix","note":"按默认修复"}"#)];
        }
        if system.contains("只输出一个 JSON 对象") {
            return vec![text_response(&fake_plan_json())];
        }
        if system.contains("你当前负责产出文件") {
            let path = first_backtick_path(&system).unwrap_or_default();
            if path.ends_with(".py") {
                return vec![text_response(FAKE_PYTHON)];
            }
            if path.ends_with(".rs") {
                return vec![text_response("// ScriptedLlm 生成的 Rust 占位源码\n")];
            }
            return vec![text_response(&format!(
                "# {path}\n\n由 ScriptedLlm 生成的文档内容。\n"
            ))];
        }
        vec![text_response("（ScriptedLlm）阶段输出完成。")]
    }))
    .await;
    let sid = setup_session(&t.app).await;
    let frames = run_prompt(&t.app, &sid, "请用 Python 写一个待办事项管理器").await;
    let names = event_names(&frames);
    assert_eq!(names.last().map(String::as_str), Some("session_done"));
    assert!(!contains(&names, "error"), "unexpected error: {names:?}");

    let requests = llm.requests();
    let clarify_requests: Vec<&CapturedRequest> = requests
        .iter()
        .filter(|r| r.system.contains("【需求澄清阶段】"))
        .collect();
    assert!(clarify_requests.len() >= 2);
    let rejected = clarify_requests[1]
        .function_responses
        .iter()
        .find(|v| {
            v["output"]
                .as_str()
                .unwrap_or("")
                .contains("dispatch_agent")
        })
        .expect("undeclared dispatch error must be returned to model");
    assert_eq!(rejected["ok"], false);

    // 未声明的 dispatch_agent 不生成工具卡片，也不创建分派任务 / 指派卡片。
    assert!(
        !frames.iter().any(|f| {
            f.event.as_deref() == Some("tool_update")
                && f.data["tool"]["name"].as_str() == Some("dispatch_agent")
        }),
        "undeclared dispatch_agent must not emit tool_update: {names:?}"
    );
    assert!(
        !frames.iter().any(|f| {
            f.event.as_deref() == Some("task_update")
                && f.data["task"]["title"].as_str() == Some("越权分派")
        }),
        "undeclared dispatch_agent must not create task"
    );
    let (_, _, body) = send(&t.app, req_get(&format!("/api/sessions/{sid}/messages"))).await;
    let messages = parse_json(&body);
    for m in messages.as_array().unwrap() {
        if let Some(tools) = m["tools"].as_array() {
            assert!(
                tools
                    .iter()
                    .all(|tool| tool["name"].as_str() != Some("dispatch_agent")),
                "undeclared dispatch_agent card persisted: {m}"
            );
        }
        if let Some(segments) = m["segments"].as_array() {
            assert!(
                segments
                    .iter()
                    .all(|s| s["tool"]["name"].as_str() != Some("dispatch_agent")),
                "undeclared dispatch_agent segment persisted: {m}"
            );
        }
    }
}

#[tokio::test]
async fn review_decision_skip_skips_fix_and_recheck() {
    let t = new_llm_app(FakeMode::ReviewSkip).await;
    let sid = setup_session(&t.app).await;
    let frames = run_prompt(&t.app, &sid, "请用 Python 写一个待办事项管理器").await;
    let names = event_names(&frames);
    assert_eq!(names.last().map(String::as_str), Some("session_done"));
    assert!(!contains(&names, "error"), "unexpected error: {names:?}");
    assert!(
        !contains(&names, "warning"),
        "unexpected warning: {names:?}"
    );

    // skip 决策不创建修复任务（只保留 4 个计划任务）。
    let (_, _, body) = send(&t.app, req_get(&format!("/api/sessions/{sid}/tasks"))).await;
    let tasks = parse_json(&body);
    let task_list = tasks.as_array().unwrap();
    assert_eq!(task_list.len(), 4, "skip 决策不应创建修复任务: {tasks}");
    assert!(
        task_list
            .iter()
            .all(|t| t["title"].as_str() != Some("修复评审问题并复检")),
        "skip 决策不应出现修复任务: {tasks}"
    );

    // 不产生修复 / 复检指派卡片。
    let recheck_assignment = frames.iter().any(|f| {
        f.event.as_deref() == Some("assignment_update")
            && matches!(
                f.data["assignment"]["title"].as_str(),
                Some("修复评审问题") | Some("复检修复结果")
            )
    });
    assert!(
        !recheck_assignment,
        "skip 决策不应发出修复 / 复检指派: {names:?}"
    );

    let (_, _, body) = send(&t.app, req_get(&format!("/api/sessions/{sid}/messages"))).await;
    let messages = parse_json(&body);
    let list = messages.as_array().unwrap();
    assert!(
        list.iter().all(|m| !matches!(
            m["assignment"]["title"].as_str(),
            Some("修复评审问题") | Some("复检修复结果")
        )),
        "skip 决策不应持久化修复 / 复检指派: {messages}"
    );

    // 评审后决策为内部工具循环：不创建可见消息、不落库 / 不流式输出原始决策 JSON。
    let raw_decision_msgs: Vec<&Value> = list
        .iter()
        .filter(|m| m["content"].as_str().unwrap_or("").contains("\"action\""))
        .collect();
    assert!(
        raw_decision_msgs.is_empty(),
        "raw review decision JSON must not be persisted as a message: {raw_decision_msgs:?}"
    );
    let streamed_text: String = frames
        .iter()
        .filter(|f| {
            matches!(
                f.event.as_deref(),
                Some("message_delta") | Some("message_start")
            )
        })
        .filter_map(|f| {
            f.data["delta"]
                .as_str()
                .or_else(|| f.data["message"]["content"].as_str())
        })
        .collect();
    assert!(
        !streamed_text.contains("\"action\""),
        "raw review decision JSON must not be streamed: {streamed_text}"
    );
    // 仅保留澄清消息与主控拆解消息，不额外创建决策气泡。
    let lead_normal = list
        .iter()
        .filter(|m| m["role"] == "agent" && m["agent_id"] == "lead" && m["kind"] == "normal")
        .count();
    assert_eq!(
        lead_normal, 2,
        "review decision must not create a visible lead message: {messages}"
    );
}

#[tokio::test]
async fn review_decision_invalid_json_warns_and_defaults_to_fix() {
    let t = new_llm_app(FakeMode::ReviewInvalidJson).await;
    let sid = setup_session(&t.app).await;
    let frames = run_prompt(&t.app, &sid, "请用 Python 写一个待办事项管理器").await;
    let names = event_names(&frames);
    assert_eq!(names.last().map(String::as_str), Some("session_done"));
    assert!(!contains(&names, "error"), "unexpected error: {names:?}");
    assert!(contains(&names, "warning"), "expected warning: {names:?}");
    let warning = frames
        .iter()
        .find(|f| f.event.as_deref() == Some("warning"))
        .expect("warning frame");
    assert!(
        warning.data["message"]
            .as_str()
            .unwrap_or("")
            .contains("评审后修复决策"),
        "warning should explain review decision fallback: {}",
        warning.data
    );

    // 解析失败按默认修复继续：5 个任务（含修复任务）与复检指派。
    let (_, _, body) = send(&t.app, req_get(&format!("/api/sessions/{sid}/tasks"))).await;
    let tasks = parse_json(&body);
    let task_list = tasks.as_array().unwrap();
    assert_eq!(
        task_list.len(),
        5,
        "default fix should add fix task: {tasks}"
    );
    assert_eq!(task_list[4]["title"], "修复评审问题并复检");
    assert!(frames.iter().any(|f| {
        f.event.as_deref() == Some("assignment_update")
            && f.data["assignment"]["title"].as_str() == Some("复检修复结果")
            && f.data["assignment"]["to"].as_str() == Some("reviewer")
    }));
}

#[tokio::test]
async fn review_decision_request_declares_only_ask_user_question_and_defaults_to_fix() {
    let (t, llm) = new_scripted_app(Box::new(move |req| {
        let system = request_text(req, "system");
        if system.contains("会话标题生成器") {
            return vec![text_response("评审决策测试")];
        }
        if system.contains("【需求澄清阶段】") {
            return vec![text_response("可以开始拆解。")];
        }
        if system.contains("【评审后的修复决策】") {
            return vec![text_response(r#"{"action":"fix","note":"按默认修复"}"#)];
        }
        if system.contains("只输出一个 JSON 对象") {
            return vec![text_response(&fake_plan_json())];
        }
        if system.contains("你当前负责产出文件") {
            let path = first_backtick_path(&system).unwrap_or_default();
            if path.ends_with(".py") {
                return vec![text_response(FAKE_PYTHON)];
            }
            if path.ends_with(".rs") {
                return vec![text_response("// ScriptedLlm 生成的 Rust 占位源码\n")];
            }
            return vec![text_response(&format!(
                "# {path}\n\n由 ScriptedLlm 生成的文档内容。\n"
            ))];
        }
        vec![text_response("（ScriptedLlm）阶段输出完成。")]
    }))
    .await;
    let sid = setup_session(&t.app).await;
    let frames = run_prompt(&t.app, &sid, "请用 Python 写一个待办事项管理器").await;
    let names = event_names(&frames);
    assert_eq!(names.last().map(String::as_str), Some("session_done"));
    assert!(!contains(&names, "error"), "unexpected error: {names:?}");

    // 评审决策请求携带约定阶段标记，且只声明 AskUserQuestion。
    let requests = llm.requests();
    let decision_requests: Vec<&CapturedRequest> = requests
        .iter()
        .filter(|r| r.system.contains("【评审后的修复决策】"))
        .collect();
    assert_eq!(
        decision_requests.len(),
        1,
        "review decision request should be sent once"
    );
    assert_eq!(
        decision_requests[0].tool_names,
        vec!["AskUserQuestion".to_string()]
    );
    assert!(
        decision_requests[0]
            .user
            .contains("用户需求：请用 Python 写一个待办事项管理器")
    );
    assert!(decision_requests[0].user.contains("评审结论："));
    assert!(decision_requests[0].user.contains("前序产出摘要："));

    // 默认 fix：保留修复任务与复检指派。
    let (_, _, body) = send(&t.app, req_get(&format!("/api/sessions/{sid}/tasks"))).await;
    let tasks = parse_json(&body);
    assert_eq!(tasks.as_array().unwrap().len(), 5);
    assert!(frames.iter().any(|f| {
        f.event.as_deref() == Some("assignment_update")
            && f.data["assignment"]["title"].as_str() == Some("复检修复结果")
    }));

    // 决策 JSON 仅用于内部控制流，不落库也不流式输出。
    let (_, _, body) = send(&t.app, req_get(&format!("/api/sessions/{sid}/messages"))).await;
    let messages = parse_json(&body);
    assert!(
        messages
            .as_array()
            .unwrap()
            .iter()
            .all(|m| !m["content"].as_str().unwrap_or("").contains("\"action\"")),
        "raw review decision JSON must not be persisted: {messages}"
    );
    let streamed_text: String = frames
        .iter()
        .filter(|f| {
            matches!(
                f.event.as_deref(),
                Some("message_delta") | Some("message_start")
            )
        })
        .filter_map(|f| {
            f.data["delta"]
                .as_str()
                .or_else(|| f.data["message"]["content"].as_str())
        })
        .collect();
    assert!(
        !streamed_text.contains("\"action\""),
        "raw review decision JSON must not be streamed: {streamed_text}"
    );
}

#[tokio::test]
async fn review_decision_records_lead_usage() {
    let (t, llm) = new_scripted_app(Box::new(|req| {
        let system = request_text(req, "system");
        if system.contains("会话标题生成器") {
            return vec![text_response("评审决策用量测试")];
        }
        if system.contains("【需求澄清阶段】") {
            return vec![text_response("可以开始拆解。")];
        }
        if system.contains("【评审后的修复决策】") {
            return vec![
                text_response_with_usage(
                    r#"{"action":"skip","note":"暂不修复"}"#,
                    40,
                    20,
                    60,
                    Some(0.04),
                ),
                // 末尾无内容 / 无用量的分块：取最后一次非 None 的 usage_metadata。
                LlmResponse {
                    partial: true,
                    turn_complete: true,
                    ..Default::default()
                },
            ];
        }
        if system.contains("只输出一个 JSON 对象") {
            return vec![text_response(&fake_plan_json())];
        }
        if system.contains("你当前负责产出文件") {
            let path = first_backtick_path(&system).unwrap_or_default();
            if path.ends_with(".py") {
                return vec![text_response(FAKE_PYTHON)];
            }
            if path.ends_with(".rs") {
                return vec![text_response("// ScriptedLlm 生成的 Rust 占位源码\n")];
            }
            return vec![text_response(&format!(
                "# {path}\n\n由 ScriptedLlm 生成的文档内容。\n"
            ))];
        }
        vec![text_response("（ScriptedLlm）阶段输出完成。")]
    }))
    .await;
    let sid = setup_session(&t.app).await;
    let frames = run_prompt(&t.app, &sid, "请用 Python 写一个待办事项管理器").await;
    let names = event_names(&frames);
    assert_eq!(names.last().map(String::as_str), Some("session_done"));
    assert!(!contains(&names, "error"), "unexpected error: {names:?}");
    assert!(
        llm.requests()
            .iter()
            .any(|r| r.system.contains("【评审后的修复决策】")),
        "review decision request should be sent"
    );

    // 评审后修复决策的模型调用按 lead 角色落库用量。
    let (status, _, body) = send(&t.app, req_get(&format!("/api/sessions/{sid}/usage"))).await;
    assert_eq!(status, StatusCode::OK);
    let usage = parse_json(&body);
    assert_eq!(usage["calls"], 1, "{usage}");
    assert_eq!(usage["prompt_tokens"], 40, "{usage}");
    assert_eq!(usage["completion_tokens"], 20, "{usage}");
    assert_eq!(usage["total_tokens"], 60, "{usage}");
    assert!(
        (usage["cost"].as_f64().unwrap() - 0.04).abs() < 1e-9,
        "{usage}"
    );
    let by_role = usage["by_role"].as_array().expect("by_role array");
    assert_eq!(by_role.len(), 1, "{usage}");
    assert_eq!(by_role[0]["role"], "lead");
    assert_eq!(by_role[0]["model"], "scripted-model");
    assert_eq!(by_role[0]["prompt_tokens"], 40);
    assert_eq!(by_role[0]["completion_tokens"], 20);
    assert_eq!(by_role[0]["total_tokens"], 60);
    assert_eq!(by_role[0]["calls"], 1);
    assert!((by_role[0]["cost"].as_f64().unwrap() - 0.04).abs() < 1e-9);
}

#[tokio::test]
async fn review_decision_llm_error_finishes_message_warns_and_defaults_to_fix() {
    let t = new_llm_app(FakeMode::ReviewError).await;
    let sid = setup_session(&t.app).await;
    let frames = run_prompt(&t.app, &sid, "请用 Python 写一个待办事项管理器").await;
    let names = event_names(&frames);
    assert_eq!(names.last().map(String::as_str), Some("session_done"));
    assert!(!contains(&names, "error"), "unexpected error: {names:?}");
    assert!(contains(&names, "warning"), "expected warning: {names:?}");
    let warning = frames
        .iter()
        .find(|f| f.event.as_deref() == Some("warning"))
        .expect("warning frame");
    assert!(
        warning.data["message"]
            .as_str()
            .unwrap_or("")
            .contains("评审后修复决策"),
        "warning should explain review decision fallback: {}",
        warning.data
    );

    // 决策阶段不创建可见消息，也不落库 / 流式输出原始决策文本（失败时同样不残留 streaming 消息）。
    let (_, _, body) = send(&t.app, req_get(&format!("/api/sessions/{sid}/messages"))).await;
    let messages = parse_json(&body);
    let list = messages.as_array().unwrap();
    let streaming: Vec<&Value> = list
        .iter()
        .filter(|m| m["status"].as_str() == Some("streaming"))
        .collect();
    assert!(
        streaming.is_empty(),
        "no message should remain streaming after review decision LLM failure: {streaming:?}"
    );
    assert!(
        list.iter()
            .all(|m| !m["content"].as_str().unwrap_or("").contains("\"action\"")),
        "review decision failure must not create a decision bubble: {messages}"
    );
    let lead_normal = list
        .iter()
        .filter(|m| m["role"] == "agent" && m["agent_id"] == "lead" && m["kind"] == "normal")
        .count();
    assert_eq!(
        lead_normal, 2,
        "review decision must not create a visible lead message: {messages}"
    );
    let streamed_text: String = frames
        .iter()
        .filter(|f| {
            matches!(
                f.event.as_deref(),
                Some("message_delta") | Some("message_start")
            )
        })
        .filter_map(|f| {
            f.data["delta"]
                .as_str()
                .or_else(|| f.data["message"]["content"].as_str())
        })
        .collect();
    assert!(
        !streamed_text.contains("\"action\"")
            && !streamed_text.contains("fake review decision failure"),
        "review decision failure must not be streamed into visible messages: {streamed_text}"
    );

    // 模型失败按默认修复继续：5 个任务（含修复任务）与复检指派。
    let (_, _, body) = send(&t.app, req_get(&format!("/api/sessions/{sid}/tasks"))).await;
    let tasks = parse_json(&body);
    let task_list = tasks.as_array().unwrap();
    assert_eq!(
        task_list.len(),
        5,
        "default fix should add fix task: {tasks}"
    );
    assert_eq!(task_list[4]["title"], "修复评审问题并复检");
    assert!(frames.iter().any(|f| {
        f.event.as_deref() == Some("assignment_update")
            && f.data["assignment"]["title"].as_str() == Some("复检修复结果")
            && f.data["assignment"]["to"].as_str() == Some("reviewer")
    }));
}

#[tokio::test]
async fn review_decision_allows_at_most_one_ask_user_question() {
    let args = json!({
        "questions": [{
            "question": "评审发现的问题是否立即修复？",
            "header": "修复确认",
            "multiSelect": false,
            "options": [
                { "label": "立即修复", "description": "安排编码 Agent 修复并复检" },
                { "label": "暂不修复", "description": "只记录问题" }
            ]
        }]
    });
    let (t, llm) = new_scripted_app(Box::new(move |req| {
        let system = request_text(req, "system");
        if system.contains("会话标题生成器") {
            return vec![text_response("评审单次提问测试")];
        }
        if system.contains("【需求澄清阶段】") {
            return vec![text_response("可以开始拆解。")];
        }
        if system.contains("【评审后的修复决策】") {
            if has_function_response(req) {
                return vec![text_response(r#"{"action":"fix","note":"按默认修复"}"#)];
            }
            let args = args.clone();
            return vec![tool_call_response(vec![
                ("call_review_ask_1", "AskUserQuestion", args.clone()),
                ("call_review_ask_2", "AskUserQuestion", args),
            ])];
        }
        if system.contains("只输出一个 JSON 对象") {
            return vec![text_response(&fake_plan_json())];
        }
        if system.contains("你当前负责产出文件") {
            let path = first_backtick_path(&system).unwrap_or_default();
            if path.ends_with(".py") {
                return vec![text_response(FAKE_PYTHON)];
            }
            if path.ends_with(".rs") {
                return vec![text_response("// ScriptedLlm 生成的 Rust 占位源码\n")];
            }
            return vec![text_response(&format!(
                "# {path}\n\n由 ScriptedLlm 生成的文档内容。\n"
            ))];
        }
        vec![text_response("（ScriptedLlm）阶段输出完成。")]
    }))
    .await;
    let sid = setup_session(&t.app).await;
    let frames = run_prompt(&t.app, &sid, "请用 Python 写一个待办事项管理器").await;
    let names = event_names(&frames);
    assert_eq!(names.last().map(String::as_str), Some("session_done"));
    assert!(!contains(&names, "error"), "unexpected error: {names:?}");

    let requests = llm.requests();
    let decision_requests: Vec<&CapturedRequest> = requests
        .iter()
        .filter(|r| r.system.contains("【评审后的修复决策】"))
        .collect();
    assert_eq!(
        decision_requests.len(),
        2,
        "review decision should call model again after tool results"
    );
    let responses = &decision_requests[1].function_responses;
    assert_eq!(responses.len(), 2);
    assert_eq!(responses[0]["ok"], true);
    assert_eq!(responses[1]["ok"], false);
    assert!(
        responses[1]["output"]
            .as_str()
            .unwrap_or("")
            .contains("最多调用 AskUserQuestion 1 次"),
        "unexpected limit message: {}",
        responses[1]["output"]
    );

    let updates = frames
        .iter()
        .filter(|f| f.event.as_deref() == Some("question_update"))
        .count();
    assert_eq!(updates, 1, "评审后循环最多触发一次提问");
    let (_, _, body) = send(&t.app, req_get(&format!("/api/sessions/{sid}/messages"))).await;
    let messages = parse_json(&body);
    let cards = messages
        .as_array()
        .unwrap()
        .iter()
        .filter(|m| m["kind"] == "question")
        .count();
    assert_eq!(
        cards, 1,
        "第二次 AskUserQuestion 被拒绝，不应创建第二张卡片"
    );
    // 仅提问卡片可见；决策 JSON 不落库也不流式输出。
    assert!(
        messages
            .as_array()
            .unwrap()
            .iter()
            .all(|m| !m["content"].as_str().unwrap_or("").contains("\"action\"")),
        "raw review decision JSON must not be persisted: {messages}"
    );
    let streamed_text: String = frames
        .iter()
        .filter(|f| {
            matches!(
                f.event.as_deref(),
                Some("message_delta") | Some("message_start")
            )
        })
        .filter_map(|f| {
            f.data["delta"]
                .as_str()
                .or_else(|| f.data["message"]["content"].as_str())
        })
        .collect();
    assert!(
        !streamed_text.contains("\"action\""),
        "raw review decision JSON must not be streamed: {streamed_text}"
    );
}

#[tokio::test]
async fn first_round_tools_write_multiple_deliverables_and_validate() {
    let plan = json!({
        "tasks": [
            {
                "agent": "research",
                "title": "调研需求",
                "description": "梳理用户需求与约束",
                "deliverables": [
                    { "path": "docs/research.md", "summary": "调研报告" },
                    { "path": "docs/notes.md", "summary": "调研笔记" }
                ]
            },
            {
                "agent": "writer",
                "title": "编写文档",
                "description": "整理使用说明",
                "deliverables": [
                    { "path": "docs/usage.md", "summary": "使用文档" },
                    { "path": "docs/faq.md", "summary": "常见问题" }
                ]
            },
            {
                "agent": "coder",
                "title": "实现脚本",
                "description": "用标准库实现待办脚本",
                "deliverables": [
                    { "path": "scripts/todo.py", "summary": "入口脚本" },
                    { "path": "scripts/helpers.py", "summary": "辅助模块" }
                ]
            },
            {
                "agent": "reviewer",
                "title": "评审产出",
                "description": "检查脚本质量",
                "deliverables": [
                    { "path": "docs/review.md", "summary": "评审报告" },
                    { "path": "docs/review_notes.md", "summary": "复检记录" }
                ]
            }
        ]
    })
    .to_string();

    let (t, llm) = new_scripted_app(Box::new(move |req| {
        let system = request_text(req, "system");
        let user = request_text(req, "user");
        if system.contains("会话标题生成器") {
            return vec![text_response("多文件产物测试")];
        }
        if system.contains("【需求澄清阶段】") {
            return vec![text_response("可以开始拆解。")];
        }
        if system.contains("【评审后的修复决策】") {
            return vec![text_response(r#"{"action":"skip","note":"跳过修复"}"#)];
        }
        if system.contains("只输出一个 JSON 对象") {
            return vec![text_response(&plan)];
        }
        if req.tools.contains_key("write_file") && system.contains("你在首轮协作中负责") {
            if has_function_response(req) {
                return vec![text_response("已完成本轮文件产出与验证。")];
            }
            if user.contains("请以「调研 Agent」") {
                return vec![tool_call_response(vec![
                    (
                        "c_res_1",
                        "write_file",
                        json!({ "path": "docs/research.md", "content": "# 调研报告\n", "summary": "调研报告" }),
                    ),
                    (
                        "c_res_2",
                        "write_file",
                        json!({ "path": "docs/notes.md", "content": "# 调研笔记\n", "summary": "调研笔记" }),
                    ),
                ])];
            }
            if user.contains("请以「写作 Agent」") {
                return vec![tool_call_response(vec![
                    (
                        "c_wr_1",
                        "write_file",
                        json!({ "path": "docs/usage.md", "content": "# 使用说明\n" }),
                    ),
                    (
                        "c_wr_2",
                        "write_file",
                        json!({ "path": "docs/faq.md", "content": "# 常见问题\n" }),
                    ),
                ])];
            }
            if user.contains("请以「编码 Agent」") {
                return vec![tool_call_response(vec![
                    (
                        "c_cd_1",
                        "write_file",
                        json!({ "path": "scripts/todo.py", "content": "print('todo v1')\n", "summary": "入口脚本" }),
                    ),
                    (
                        "c_cd_2",
                        "write_file",
                        json!({ "path": "scripts/helpers.py", "content": "def helper():\n    return 1\n", "summary": "辅助模块" }),
                    ),
                    (
                        "c_cd_run",
                        "run_command",
                        json!({ "command": "python3 -m py_compile 'scripts/todo.py'" }),
                    ),
                ])];
            }
            if user.contains("请以「评审 Agent」") {
                return vec![tool_call_response(vec![
                    (
                        "c_rv_1",
                        "write_file",
                        json!({ "path": "docs/review.md", "content": "# 评审报告\n" }),
                    ),
                    (
                        "c_rv_2",
                        "write_file",
                        json!({ "path": "docs/review_notes.md", "content": "# 复检记录\n" }),
                    ),
                ])];
            }
        }
        if system.contains("你当前负责产出文件") {
            let path = first_backtick_path(&system).unwrap_or_default();
            return vec![text_response(&format!("# {path}\n\nfallback\n"))];
        }
        vec![text_response("阶段完成。")]
    }))
    .await;

    let sid = setup_session(&t.app).await;
    let frames = run_prompt(&t.app, &sid, "请用 Python 写一个待办事项管理器").await;
    let names = event_names(&frames);
    assert_eq!(names.last().map(String::as_str), Some("session_done"));
    assert!(
        !contains(&names, "warning"),
        "unexpected warning: {names:?}"
    );
    assert!(!contains(&names, "error"), "unexpected error: {names:?}");

    // 多文件产物全部由模型通过 write_file 写入并落库（每个角色 2 个文件，共 8 个）。
    let (_, _, body) = send(&t.app, req_get(&format!("/api/sessions/{sid}/files"))).await;
    let files = parse_json(&body);
    let list = files.as_array().unwrap();
    assert_eq!(list.len(), 8, "expected multi-file deliverables: {files}");
    for path in [
        "docs/research.md",
        "docs/notes.md",
        "docs/usage.md",
        "docs/faq.md",
        "scripts/todo.py",
        "scripts/helpers.py",
        "docs/review.md",
        "docs/review_notes.md",
    ] {
        assert!(
            list.iter().any(|f| f["path"] == path),
            "missing deliverable {path}: {files}"
        );
    }
    let todo = list
        .iter()
        .find(|f| f["path"] == "scripts/todo.py")
        .expect("todo.py persisted");
    assert_eq!(todo["content"], "print('todo v1')\n");
    assert!(
        todo["task_id"].is_string(),
        "tool-written file binds task: {todo}"
    );
    let notes = list
        .iter()
        .find(|f| f["path"] == "docs/notes.md")
        .expect("notes persisted");
    assert_eq!(notes["content"], "# 调研笔记\n");

    // 首轮工具调用卡片：编码 Agent 通过 run_command 执行 py_compile 验证。
    assert!(
        frames.iter().any(|f| {
            f.event.as_deref() == Some("tool_update")
                && f.data["tool"]["name"].as_str() == Some("run_command")
                && f.data["tool"]["target"]
                    .as_str()
                    .unwrap_or("")
                    .contains("py_compile")
        }),
        "expected py_compile run_command tool card: {names:?}"
    );

    // 首轮角色请求声明全部 6 个会话工具，并列出该角色的多个交付文件。
    let requests = llm.requests();
    let coder_req = requests
        .iter()
        .find(|r| {
            r.user.contains("请以「编码 Agent」") && r.tool_names.iter().any(|t| t == "write_file")
        })
        .expect("coder first-round tool request captured");
    for expected in [
        "list_files",
        "read_file",
        "write_file",
        "edit_file",
        "run_command",
    ] {
        assert!(
            coder_req.tool_names.iter().any(|t| t == expected),
            "missing tool {expected}: {:?}",
            coder_req.tool_names
        );
    }
    assert!(
        coder_req.user.contains("scripts/todo.py") && coder_req.user.contains("scripts/helpers.py"),
        "coder prompt should list all deliverables: {}",
        coder_req.user
    );
}

#[tokio::test]
async fn fix_round_writes_updated_deliverable_back_with_version_and_recheck_reads_it() {
    let (t, llm) = new_scripted_app(Box::new(|req| {
        let system = request_text(req, "system");
        let user = request_text(req, "user");
        if system.contains("会话标题生成器") {
            return vec![text_response("修复回写测试")];
        }
        if system.contains("【需求澄清阶段】") {
            return vec![text_response("可以开始拆解。")];
        }
        if system.contains("【评审后的修复决策】") {
            return vec![text_response(r#"{"action":"fix","note":"修复脚本输出"}"#)];
        }
        if system.contains("只输出一个 JSON 对象") {
            return vec![text_response(&fake_plan_json())];
        }
        if system.contains("修复评审提出的问题") {
            if has_function_response(req) {
                return vec![text_response("已修复 scripts/todo.py 与 docs/usage.md 并验证通过。")];
            }
            return vec![tool_call_response(vec![
                (
                    "c_fix_edit",
                    "edit_file",
                    json!({
                        "path": "scripts/todo.py",
                        "old_string": "print('v1')",
                        "new_string": "print('v2')"
                    }),
                ),
                (
                    "c_fix_write",
                    "write_file",
                    json!({
                        "path": "docs/usage.md",
                        "content": "# 使用说明（已修复）\n",
                        "summary": "修订后的使用说明"
                    }),
                ),
            ])];
        }
        if system.contains("复检编码 Agent 的修复结果") {
            if has_function_response(req) {
                return vec![text_response("复检通过：修复已生效。")];
            }
            return vec![tool_call_response(vec![(
                "c_recheck_read",
                "read_file",
                json!({ "path": "scripts/todo.py" }),
            )])];
        }
        if req.tools.contains_key("write_file") && system.contains("你在首轮协作中负责") {
            if has_function_response(req) {
                return vec![text_response("本轮完成。")];
            }
            if user.contains("请以「编码 Agent」") {
                return vec![tool_call_response(vec![(
                    "c_first_write",
                    "write_file",
                    json!({ "path": "scripts/todo.py", "content": "print('v1')\n", "summary": "待办脚本" }),
                )])];
            }
            if user.contains("请以「调研 Agent」") {
                return vec![tool_call_response(vec![(
                    "c_first_res",
                    "write_file",
                    json!({ "path": "docs/research.md", "content": "# Research\n" }),
                )])];
            }
            if user.contains("请以「写作 Agent」") {
                return vec![tool_call_response(vec![(
                    "c_first_wr",
                    "write_file",
                    json!({ "path": "docs/usage.md", "content": "# Usage v1\n" }),
                )])];
            }
            if user.contains("请以「评审 Agent」") {
                return vec![tool_call_response(vec![(
                    "c_first_rv",
                    "write_file",
                    json!({ "path": "docs/review.md", "content": "# Review v1\n" }),
                )])];
            }
        }
        vec![text_response("阶段完成。")]
    }))
    .await;

    let sid = setup_session(&t.app).await;
    let frames = run_prompt(&t.app, &sid, "请用 Python 写一个待办事项管理器").await;
    let names = event_names(&frames);
    assert_eq!(names.last().map(String::as_str), Some("session_done"));
    assert!(
        !contains(&names, "warning"),
        "unexpected warning: {names:?}"
    );
    assert!(!contains(&names, "error"), "unexpected error: {names:?}");

    // 修复轮的 edit_file / write_file 写回已有交付文件。
    let (_, _, body) = send(&t.app, req_get(&format!("/api/sessions/{sid}/files"))).await;
    let files = parse_json(&body);
    let list = files.as_array().unwrap();
    let todo = list
        .iter()
        .find(|f| f["path"] == "scripts/todo.py")
        .expect("todo persisted");
    assert_eq!(todo["content"], "print('v2')\n");
    let usage = list
        .iter()
        .find(|f| f["path"] == "docs/usage.md")
        .expect("usage persisted");
    assert_eq!(usage["content"], "# 使用说明（已修复）\n");
    let todo_id = str_field(todo, "id");

    // 版本历史记录修复轮写入（v1 首轮 tool 写入 → v2 修复轮 tool 写入）。
    let (_, _, body) = send(&t.app, req_get(&format!("/api/files/{todo_id}/versions"))).await;
    let versions = parse_json(&body);
    let version_list = versions.as_array().unwrap();
    assert_eq!(version_list.len(), 2, "expected v1 + fix v2: {versions}");
    assert_eq!(version_list[0]["version"], 2);
    assert_eq!(version_list[0]["source"], "tool");
    let (_, _, body) = send(&t.app, req_get(&format!("/api/files/{todo_id}/versions/2"))).await;
    assert_eq!(parse_json(&body)["content"], "print('v2')\n");

    // SSE 中有写回后的 file_update 事件。
    assert!(
        frames.iter().any(|f| {
            f.event.as_deref() == Some("file_update")
                && f.data["file"]["path"] == "scripts/todo.py"
                && f.data["file"]["content"] == "print('v2')\n"
        }),
        "expected file_update for fixed deliverable: {names:?}"
    );

    // 修复与复检请求：修复收到当前工作区清单，复检声明工具并读到了修复结果。
    let requests = llm.requests();
    let fix_req = requests
        .iter()
        .find(|r| r.system.contains("修复评审提出的问题"))
        .expect("fix request captured");
    assert!(
        fix_req.user.contains("当前工作区产物") && fix_req.user.contains("scripts/todo.py"),
        "fix prompt should list workspace artifacts: {}",
        fix_req.user
    );
    let recheck_req = requests
        .iter()
        .find(|r| r.system.contains("复检编码 Agent 的修复结果"))
        .expect("recheck request captured");
    assert!(
        recheck_req.user.contains("已修复 scripts/todo.py"),
        "recheck prompt should receive fix summary: {}",
        recheck_req.user
    );
    assert!(
        recheck_req.tool_names.iter().any(|t| t == "read_file"),
        "recheck should declare session tools: {:?}",
        recheck_req.tool_names
    );
}

#[tokio::test]
async fn first_round_partial_tool_write_falls_back_only_for_missing_deliverables() {
    let plan = json!({
        "tasks": [
            {
                "agent": "research",
                "title": "调研需求",
                "description": "梳理约束",
                "deliverables": [
                    { "path": "docs/research.md", "summary": "调研报告" },
                    { "path": "docs/notes.md", "summary": "调研笔记" }
                ]
            },
            {
                "agent": "writer",
                "title": "编写文档",
                "description": "整理说明",
                "deliverables": [{ "path": "docs/usage.md", "summary": "使用文档" }]
            },
            {
                "agent": "coder",
                "title": "实现脚本",
                "description": "命令行待办",
                "deliverables": [{ "path": "scripts/todo.py", "summary": "待办脚本" }]
            },
            {
                "agent": "reviewer",
                "title": "评审产出",
                "description": "检查质量",
                "deliverables": [{ "path": "docs/review.md", "summary": "评审报告" }]
            }
        ]
    })
    .to_string();

    let (t, llm) = new_scripted_app(Box::new(move |req| {
        let system = request_text(req, "system");
        let user = request_text(req, "user");
        if system.contains("会话标题生成器") {
            return vec![text_response("部分交付回退测试")];
        }
        if system.contains("【需求澄清阶段】") {
            return vec![text_response("可以开始拆解。")];
        }
        if system.contains("【评审后的修复决策】") {
            return vec![text_response(r#"{"action":"skip","note":"跳过修复"}"#)];
        }
        if system.contains("只输出一个 JSON 对象") {
            return vec![text_response(&plan)];
        }
        if req.tools.contains_key("write_file") && system.contains("你在首轮协作中负责") {
            if has_function_response(req) {
                return vec![text_response("本轮完成。")];
            }
            if user.contains("请以「调研 Agent」") {
                // 只写出两个计划交付文件中的第一个，docs/notes.md 应由回退生成补齐。
                return vec![tool_call_response(vec![(
                    "c_partial_research",
                    "write_file",
                    json!({ "path": "docs/research.md", "content": "# tool research\n", "summary": "调研报告" }),
                )])];
            }
            if user.contains("请以「写作 Agent」") {
                return vec![tool_call_response(vec![(
                    "c_writer",
                    "write_file",
                    json!({ "path": "docs/usage.md", "content": "# tool usage\n" }),
                )])];
            }
            if user.contains("请以「编码 Agent」") {
                return vec![tool_call_response(vec![(
                    "c_coder",
                    "write_file",
                    json!({ "path": "scripts/todo.py", "content": "print('ok')\n" }),
                )])];
            }
            if user.contains("请以「评审 Agent」") {
                return vec![tool_call_response(vec![(
                    "c_reviewer",
                    "write_file",
                    json!({ "path": "docs/review.md", "content": "# tool review\n" }),
                )])];
            }
        }
        if system.contains("你当前负责产出文件") {
            let path = first_backtick_path(&system).unwrap_or_default();
            return vec![text_response(&format!("# fallback {path}\n"))];
        }
        vec![text_response("阶段完成。")]
    }))
    .await;

    let sid = setup_session(&t.app).await;
    let frames = run_prompt(&t.app, &sid, "请用 Python 写一个待办事项管理器").await;
    assert_eq!(
        event_names(&frames).last().map(String::as_str),
        Some("session_done")
    );

    let (_, _, body) = send(&t.app, req_get(&format!("/api/sessions/{sid}/files"))).await;
    let files = parse_json(&body);
    let list = files.as_array().unwrap();
    assert_eq!(list.len(), 5, "unexpected files: {files}");
    let research = list
        .iter()
        .find(|f| f["path"] == "docs/research.md")
        .expect("research persisted");
    assert_eq!(research["content"], "# tool research\n");
    let notes = list
        .iter()
        .find(|f| f["path"] == "docs/notes.md")
        .expect("notes fallback persisted");
    assert_eq!(notes["content"], "# fallback docs/notes.md\n");
    // 工具已写出的交付文件不应再被单文件回退重复生成。
    let requests = llm.requests();
    let fallback_paths: Vec<String> = requests
        .iter()
        .filter(|r| r.system.contains("你当前负责产出文件"))
        .filter_map(|r| first_backtick_path(&r.system))
        .collect();
    assert!(
        fallback_paths.iter().any(|p| p == "docs/notes.md"),
        "missing fallback for docs/notes.md: {fallback_paths:?}"
    );
    for written in [
        "docs/research.md",
        "docs/usage.md",
        "scripts/todo.py",
        "docs/review.md",
    ] {
        assert!(
            !fallback_paths.iter().any(|p| p == written),
            "tool-written {written} should not be regenerated: {fallback_paths:?}"
        );
    }
}
