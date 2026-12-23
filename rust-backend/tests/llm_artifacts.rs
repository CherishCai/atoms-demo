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
use multiagent_backend::build_app;
use multiagent_backend::sandbox::Runtime;
use multiagent_backend::state::AppState;
use serde_json::{json, Value};

#[derive(Clone, Copy, PartialEq, Eq)]
enum FakeMode {
    Normal,
    InvalidPlan,
    FileError,
    StageThinking,
    PartialError,
}

struct FakeLlm {
    mode: FakeMode,
    /// 记录每次请求的 user 文本，供多轮追问断言上下文是否注入。
    captured: std::sync::Mutex<Vec<String>>,
}

impl FakeLlm {
    fn new(mode: FakeMode) -> Self {
        Self {
            mode,
            captured: std::sync::Mutex::new(Vec::new()),
        }
    }

    fn captured_user_prompts(&self) -> Vec<String> {
        self.captured.lock().unwrap_or_else(|e| e.into_inner()).clone()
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
        if self.mode == FakeMode::StageThinking && text.starts_with("（FakeLLM）阶段输出完成。") {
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
        let stream: adk_rust::LlmResponseStream = Box::pin(futures_util::stream::iter(vec![Ok(response)]));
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

async fn setup_session(app: &axum::Router) -> String {
    let (status, _, body) = send(
        app,
        req_json(Method::POST, "/api/projects", &json!({ "name": "LLM 产物项目" })),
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
    parse_sse(&String::from_utf8(body.to_vec()).unwrap())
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
    assert!(!contains(&names, "warning"), "unexpected warning: {names:?}");
    assert!(!contains(&names, "error"), "unexpected error: {names:?}");
    assert!(contains(&names, "file_created"));
    assert!(contains(&names, "file_update"));

    // 文件事件里的 Python 产物来自模型计划与模型正文。
    let created_py = frames
        .iter()
        .find(|f| {
            f.event.as_deref() == Some("file_created") && f.data["file"]["path"] == "scripts/todo.py"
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
        vec!["docs/research.md", "docs/usage.md", "scripts/todo.py", "docs/review.md"]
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
    assert!(research["content"].as_str().unwrap().contains("docs/research.md"));

    // 任务标题来自模型计划，并保留修复复检的第 5 个任务。
    let (_, _, body) = send(&t.app, req_get(&format!("/api/sessions/{sid}/tasks"))).await;
    let tasks = parse_json(&body);
    let task_list = tasks.as_array().unwrap();
    assert_eq!(task_list.len(), 5);
    assert_eq!(task_list[2]["title"], "实现 Python 待办脚本");
    assert_eq!(task_list[2]["assignee_agent_id"], "coder");

    // 工具调用同步替换为实际产物路径与 Python 检查命令，不残留 Rust 演示目标。
    let (_, _, body) = send(&t.app, req_get(&format!("/api/sessions/{sid}/messages"))).await;
    let messages_text = String::from_utf8_lossy(&body).to_string();
    assert!(
        messages_text.contains("python3 -m py_compile 'scripts/todo.py'"),
        "coder check command should use py_compile for python artifact"
    );
    assert!(
        messages_text.contains("scripts/todo.py"),
        "messages should reference model-generated artifact path"
    );
    assert!(!messages_text.contains("models.rs"), "stale mock rust path leaked: {messages_text}");
    assert!(!messages_text.contains("cargo check"), "stale cargo command leaked: {messages_text}");

    // 会话标题由模型总结（>10 词触发）。
    let (_, _, body) = send(&t.app, req_get(&format!("/api/sessions/{sid}"))).await;
    let session: Value = parse_json(&body);
    assert_eq!(session["status"], "done");
    assert_eq!(session["title"], "Python 待办管理器");
}

#[tokio::test]
async fn invalid_plan_json_falls_back_to_mock_plan_with_warning() {
    let t = new_llm_app(FakeMode::InvalidPlan).await;
    let sid = setup_session(&t.app).await;
    let frames = run_prompt(&t.app, &sid, "请用 Python 写一个待办事项管理器").await;
    let names = event_names(&frames);

    assert_eq!(names.last().map(String::as_str), Some("session_done"));
    assert!(contains(&names, "warning"), "expected fallback warning in {names:?}");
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
        vec!["docs/调研报告.md", "docs/协作方案说明.md", "rust-backend/src/models.rs", "docs/评审报告.md"]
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
async fn file_generation_failure_falls_back_to_placeholder_with_warning() {
    let t = new_llm_app(FakeMode::FileError).await;
    let sid = setup_session(&t.app).await;
    let frames = run_prompt(&t.app, &sid, "请用 Python 写一个待办事项管理器").await;
    let names = event_names(&frames);

    assert_eq!(names.last().map(String::as_str), Some("session_done"));
    assert!(contains(&names, "warning"), "expected file fallback warning in {names:?}");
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
    assert!(follow_up_prompt.contains("【历史对话】"), "{follow_up_prompt}");
    assert!(follow_up_prompt.contains("【已产出文件】"), "{follow_up_prompt}");
    assert!(follow_up_prompt.contains("scripts/todo.py"), "{follow_up_prompt}");
    assert!(follow_up_prompt.contains("docs/research.md"), "{follow_up_prompt}");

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
async fn stage_model_thinking_emits_thinking_delta_and_persists_segments() {
    let t = new_llm_app(FakeMode::StageThinking).await;
    let sid = setup_session(&t.app).await;
    let frames = run_prompt(&t.app, &sid, "请用 Python 写一个待办事项管理器").await;
    let names = event_names(&frames);
    assert!(contains(&names, "thinking_delta"), "expected thinking_delta: {names:?}");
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
    assert!(has_ordered_segments, "expected thinking before message segments persisted");
    assert!(
        messages
            .as_array()
            .unwrap()
            .iter()
            .filter(|m| m["agent_id"].is_string())
            .all(|m| !m["content"].as_str().unwrap_or("").contains("先梳理阶段目标再作答")),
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
    let (_, _, body) = send(&t.app, req_get(&format!("/api/sessions/{sid}/messages"))).await;
    let messages = parse_json(&body);
    let has_suffix = messages
        .as_array()
        .unwrap()
        .iter()
        .any(|m| m["content"].as_str().unwrap_or("").contains("（模型输出中断，已保留已生成内容）"));
    assert!(has_suffix, "interruption suffix must be persisted in message content");
}
