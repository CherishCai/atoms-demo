//! 真实模型工具调用集成测试（FakeLlm 脚本化 FunctionCall，内存 SQLite + 模拟沙箱）。
//!
//! 覆盖多轮追问中模型调用 write_file / read_file / run_command / list_files：
//! - 请求中确实声明了 4 个工具；
//! - 工具按顺序执行并产出 tool_update 卡片、文件落库 / 文件事件；
//! - 工具结果以 FunctionResponse 回传模型并得到最终回复；
//! - 非法命令 / 不存在文件返回错误结果且不中断后续工具调用。

mod common;

use std::sync::{Arc, Mutex};

use adk_rust::prelude::{Content, Llm, LlmRequest, LlmResponse};
use axum::http::{Method, StatusCode};
use common::*;
use multiagent_backend::build_app;
use multiagent_backend::sandbox::Runtime;
use multiagent_backend::state::AppState;
use serde_json::{Value, json};

type ScriptFn = Box<dyn Fn(&LlmRequest) -> Vec<LlmResponse> + Send + Sync>;

struct ScriptedLlm {
    script: ScriptFn,
    seen_tool_names: Mutex<Vec<String>>,
    call_count: Mutex<usize>,
}

impl ScriptedLlm {
    fn new(script: ScriptFn) -> Self {
        Self {
            script,
            seen_tool_names: Mutex::new(Vec::new()),
            call_count: Mutex::new(0),
        }
    }

    fn seen_tools(&self) -> Vec<String> {
        self.seen_tool_names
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
        let mut count = self.call_count.lock().unwrap_or_else(|e| e.into_inner());
        *count += 1;
        drop(count);
        let names: Vec<String> = req.tools.keys().cloned().collect();
        if !names.is_empty() {
            self.seen_tool_names
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .push(names.join(","));
        }
        let responses = (self.script)(&req);
        let stream: adk_rust::LlmResponseStream =
            Box::pin(futures_util::stream::iter(responses.into_iter().map(Ok)));
        Ok(stream)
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

async fn setup_session_with_prior_user(app: &axum::Router) -> String {
    let (status, _, body) = send(
        app,
        req_json(
            Method::POST,
            "/api/projects",
            &json!({ "name": "工具测试项目" }),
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
            &json!({ "project_id": pid, "title": "工具测试" }),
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
            &json!({ "role": "user", "content": "请用 Python 写一个待办脚本" }),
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

#[tokio::test]
async fn follow_up_model_uses_sandbox_tools_to_modify_read_and_run_files() {
    let (t, llm) = new_scripted_app(Box::new(|req| {
        if has_function_response(req) {
            return vec![text_response(
                "已更新 scripts/todo.py 并在沙箱中运行验证通过。",
            )];
        }
        vec![tool_call_response(vec![
            (
                "call_write",
                "write_file",
                json!({
                    "path": "scripts/todo.py",
                    "content": "print('v2')\n",
                    "summary": "更新后的待办脚本"
                }),
            ),
            (
                "call_read",
                "read_file",
                json!({ "path": "scripts/todo.py" }),
            ),
            (
                "call_run",
                "run_command",
                json!({ "command": "python3 'scripts/todo.py'" }),
            ),
            ("call_list", "list_files", json!({})),
        ])]
    }))
    .await;
    let sid = setup_session_with_prior_user(&t.app).await;
    let prompt = "请把 scripts/todo.py 改为打印 v2 并运行验证";
    let frames = stream_follow_up(&t.app, &sid, prompt).await;

    // 模型请求中声明了 4 个工具。
    let seen = llm.seen_tools();
    assert!(!seen.is_empty(), "tools must be declared on model requests");
    let first = seen[0].split(',').collect::<Vec<_>>();
    for expected in ["list_files", "read_file", "write_file", "run_command"] {
        assert!(
            first.contains(&expected),
            "missing tool `{expected}` in {first:?}"
        );
    }
    // 两轮模型调用：第一轮发起工具调用，第二轮返回最终答复。
    assert_eq!(llm.calls(), 2);

    // tool_update 事件：4 个工具各经历 running → done，结果正常。
    let names: Vec<String> = frames
        .iter()
        .map(|f| f.event.clone().unwrap_or_default())
        .collect();
    assert_eq!(names.last().map(String::as_str), Some("session_done"));
    assert!(!contains(&names, "question_update"));
    let tool_events: Vec<&SseFrame> = frames
        .iter()
        .filter(|f| f.event.as_deref() == Some("tool_update"))
        .collect();
    assert_eq!(tool_events.len(), 8, "4 tools × running/done");
    // 文件事件：write_file 新建文件并打开代码面板。
    assert!(
        frames
            .iter()
            .any(|f| f.event.as_deref() == Some("file_created")
                && f.data["file"]["path"] == "scripts/todo.py")
    );
    assert!(
        frames
            .iter()
            .any(|f| f.event.as_deref() == Some("editor_open"))
    );

    // 文件已落库为 Python 产物。
    let (_, _, body) = send(&t.app, req_get(&format!("/api/sessions/{sid}/files"))).await;
    let files = parse_json(&body);
    let py = files
        .as_array()
        .unwrap()
        .iter()
        .find(|f| f["path"] == "scripts/todo.py")
        .expect("written file persisted");
    assert_eq!(py["language"], "python");
    assert_eq!(py["status"], "done");
    assert_eq!(py["content"], "print('v2')\n");
    assert_eq!(py["summary"], "更新后的待办脚本");

    // 消息：最终回复 + 4 个真实工具卡片（含参数与输出）。
    let (_, _, body) = send(&t.app, req_get(&format!("/api/sessions/{sid}/messages"))).await;
    let messages = parse_json(&body);
    let reply = messages
        .as_array()
        .unwrap()
        .last()
        .expect("follow-up reply")
        .clone();
    assert_eq!(reply["role"], "agent");
    assert_eq!(reply["agent_id"], "lead");
    assert_eq!(
        reply["content"],
        "已更新 scripts/todo.py 并在沙箱中运行验证通过。"
    );

    let tools = reply["tools"].as_array().expect("tool cards persisted");
    assert_eq!(tools.len(), 4);
    let by_name = |name: &str| {
        tools
            .iter()
            .find(|t| t["name"] == name)
            .unwrap_or_else(|| panic!("missing tool card {name}"))
            .clone()
    };

    let write = by_name("write_file");
    assert_eq!(write["action"], "写入文件");
    assert_eq!(write["target"], "scripts/todo.py");
    assert_eq!(write["status"], "done");
    assert!(
        write["output"]
            .as_str()
            .unwrap()
            .contains("已创建文件 scripts/todo.py")
    );
    assert!(write["finished_at"].is_string());

    let read = by_name("read_file");
    assert_eq!(read["action"], "读取文件");
    assert_eq!(read["status"], "done");
    assert!(read["output"].as_str().unwrap().contains("print('v2')"));

    let run = by_name("run_command");
    assert_eq!(run["action"], "运行命令");
    assert_eq!(run["target"], "python3 'scripts/todo.py'");
    assert_eq!(run["status"], "done");
    let run_output = run["output"].as_str().unwrap();
    assert!(
        run_output.contains("$ python3 'scripts/todo.py'"),
        "{run_output}"
    );
    assert!(run_output.contains("[exit code: 0]"), "{run_output}");

    let list = by_name("list_files");
    assert_eq!(list["action"], "列出文件");
    assert_eq!(list["target"], "workspace");
    assert!(list["output"].as_str().unwrap().contains("scripts/todo.py"));
}

#[tokio::test]
async fn tool_errors_are_reported_to_the_model_without_aborting_the_loop() {
    let (t, llm) = new_scripted_app(Box::new(|req| {
        if has_function_response(req) {
            // 校验错误以 FunctionResponse 回传给了模型（ok=false + 可读原因）。
            let text: String = req
                .contents
                .iter()
                .flat_map(|c| c.parts.iter())
                .filter_map(|p| match p {
                    adk_rust::Part::FunctionResponse {
                        function_response, ..
                    } => Some(function_response.response.to_string()),
                    _ => None,
                })
                .collect::<Vec<_>>()
                .join("\n");
            assert!(
                text.contains("命令被拒绝"),
                "tool error not returned to model: {text}"
            );
            assert!(
                text.contains("文件不存在"),
                "read error not returned to model: {text}"
            );
            return vec![text_response("命令被拒绝且文件不存在，已向用户说明。")];
        }
        vec![tool_call_response(vec![
            (
                "call_bad_cmd",
                "run_command",
                json!({ "command": "curl http://example.com" }),
            ),
            (
                "call_missing",
                "read_file",
                json!({ "path": "docs/missing.md" }),
            ),
            (
                "call_traversal",
                "write_file",
                json!({ "path": "../../etc/evil.py", "content": "print('x')\n" }),
            ),
        ])]
    }))
    .await;
    let sid = setup_session_with_prior_user(&t.app).await;
    let frames = stream_follow_up(&t.app, &sid, "试运行并读取文档").await;

    let names: Vec<String> = frames
        .iter()
        .map(|f| f.event.clone().unwrap_or_default())
        .collect();
    assert_eq!(names.last().map(String::as_str), Some("session_done"));
    assert_eq!(llm.calls(), 2);

    let (_, _, body) = send(&t.app, req_get(&format!("/api/sessions/{sid}/messages"))).await;
    let messages = parse_json(&body);
    let reply = messages.as_array().unwrap().last().unwrap().clone();
    assert_eq!(reply["content"], "命令被拒绝且文件不存在，已向用户说明。");
    let tools = reply["tools"].as_array().unwrap();
    assert_eq!(tools.len(), 3);
    let bad_cmd = tools.iter().find(|t| t["name"] == "run_command").unwrap();
    assert_eq!(bad_cmd["status"], "error");
    assert!(bad_cmd["output"].as_str().unwrap().contains("命令被拒绝"));
    let missing = tools.iter().find(|t| t["name"] == "read_file").unwrap();
    assert_eq!(missing["status"], "error");
    assert!(missing["output"].as_str().unwrap().contains("文件不存在"));
    // 路径穿越被清洗：写入 etc/evil.py（相对工作区），不会逃逸。
    let written = tools.iter().find(|t| t["name"] == "write_file").unwrap();
    assert_eq!(written["status"], "done");
    assert_eq!(written["target"], "../../etc/evil.py");
    let (_, _, body) = send(&t.app, req_get(&format!("/api/sessions/{sid}/files"))).await;
    let files = parse_json(&body);
    let paths: Vec<&str> = files
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|f| f["path"].as_str())
        .collect();
    assert_eq!(paths, vec!["etc/evil.py"]);
}

#[tokio::test]
async fn tool_loop_stops_with_warning_and_completion_after_tool_call_limit() {
    let (t, llm) = new_scripted_app(Box::new(|_req| {
        // 每轮都请求工具，模拟模型不主动收尾；后端必须在达到上限后明确终止。
        vec![tool_call_response(vec![(
            "call_list",
            "list_files",
            json!({}),
        )])]
    }))
    .await;
    let sid = setup_session_with_prior_user(&t.app).await;
    let frames = stream_follow_up(&t.app, &sid, "一直查文件").await;

    // 每轮 1 次工具调用：达到 256 次调用上限后不再发起下一次模型调用。
    assert_eq!(
        llm.calls(),
        256,
        "model should not be called after the tool call cap is reached"
    );
    let names: Vec<String> = frames
        .iter()
        .map(|f| f.event.clone().unwrap_or_default())
        .collect();
    assert_eq!(names.last().map(String::as_str), Some("session_done"));
    assert!(
        contains(&names, "message_end"),
        "message_end must be emitted: {names:?}"
    );
    let warning = frames
        .iter()
        .find(|f| f.event.as_deref() == Some("warning"))
        .expect("limit reached warning");
    let warning_msg = warning.data["message"].as_str().unwrap_or("");
    assert!(warning_msg.contains("工具调用已终止"), "{warning_msg}");
    assert!(
        warning_msg.contains("工具调用次数上限（256 次）"),
        "{warning_msg}"
    );

    let (_, _, body) = send(&t.app, req_get(&format!("/api/sessions/{sid}/messages"))).await;
    let messages = parse_json(&body);
    let reply = messages.as_array().unwrap().last().unwrap().clone();
    let content = reply["content"].as_str().unwrap();
    assert!(content.contains("工具调用已终止"), "{content}");
    assert!(content.contains("工具调用次数上限（256 次）"), "{content}");
    assert_eq!(reply["status"], "done");
    assert_eq!(reply["tools"].as_array().unwrap().len(), 256);
    let (_, _, body) = send(&t.app, req_get(&format!("/api/sessions/{sid}"))).await;
    assert_eq!(parse_json(&body)["status"], "done");
}

#[tokio::test]
async fn tool_loop_caps_total_calls_and_terminates_with_warning() {
    let (t, llm) = new_scripted_app(Box::new(|_req| {
        let calls: Vec<(String, &str, Value)> = (0..300)
            .map(|i| (format!("call_{i}"), "list_files", json!({})))
            .collect();
        vec![tool_call_response(calls)]
    }))
    .await;
    let sid = setup_session_with_prior_user(&t.app).await;
    let frames = stream_follow_up(&t.app, &sid, "批量查文件").await;

    // 只执行上限内的 256 次调用；达到上限后立即结束循环，不再继续请求模型。
    assert_eq!(llm.calls(), 1);
    let names: Vec<String> = frames
        .iter()
        .map(|f| f.event.clone().unwrap_or_default())
        .collect();
    assert_eq!(names.last().map(String::as_str), Some("session_done"));
    assert!(contains(&names, "message_end"));
    let warning = frames
        .iter()
        .find(|f| f.event.as_deref() == Some("warning"))
        .expect("limit reached warning");
    let warning_msg = warning.data["message"].as_str().unwrap_or("");
    assert!(warning_msg.contains("工具调用已终止"), "{warning_msg}");
    assert!(
        warning_msg.contains("工具调用次数上限（256 次）"),
        "{warning_msg}"
    );
    let (_, _, body) = send(&t.app, req_get(&format!("/api/sessions/{sid}/messages"))).await;
    let messages = parse_json(&body);
    let reply = messages.as_array().unwrap().last().unwrap().clone();
    let content = reply["content"].as_str().unwrap();
    assert!(content.contains("工具调用已终止"), "{content}");
    assert!(content.contains("工具调用次数上限（256 次）"), "{content}");
    assert_eq!(reply["status"], "done");
    assert_eq!(reply["tools"].as_array().unwrap().len(), 256);
}

#[tokio::test]
async fn thinking_message_and_tools_are_ordered_and_persisted_as_segments() {
    use adk_rust::Part;

    let (t, _llm) = new_scripted_app(Box::new(|req| {
        if has_function_response(req) {
            return vec![text_response("已完成文件写入。")];
        }
        vec![LlmResponse {
            content: Some(Content {
                role: "model".to_string(),
                parts: vec![
                    Part::Thinking {
                        thinking: "先写文件再回复".to_string(),
                        signature: None,
                    },
                    Part::FunctionCall {
                        name: "write_file".to_string(),
                        args: json!({ "path": "scripts/ordered.py", "content": "print(1)\n" }),
                        id: Some("call_ordered".into()),
                        thought_signature: None,
                    },
                ],
            }),
            partial: false,
            turn_complete: false,
            ..Default::default()
        }]
    }))
    .await;
    let sid = setup_session_with_prior_user(&t.app).await;
    let frames = stream_follow_up(&t.app, &sid, "写一个脚本").await;

    let names: Vec<String> = frames
        .iter()
        .map(|f| f.event.clone().unwrap_or_default())
        .collect();
    let i_think = names
        .iter()
        .position(|n| n == "thinking_delta")
        .expect("thinking_delta event");
    let i_tool = names
        .iter()
        .position(|n| n == "tool_update")
        .expect("tool_update event");
    let i_text = names
        .iter()
        .position(|n| n == "message_delta")
        .expect("message_delta event");
    assert!(
        i_think < i_tool,
        "thinking must precede tool calls: {names:?}"
    );
    assert!(
        i_tool < i_text,
        "tool calls must precede the final text: {names:?}"
    );
    let thinking: String = frames
        .iter()
        .filter(|f| f.event.as_deref() == Some("thinking_delta"))
        .filter_map(|f| f.data["delta"].as_str())
        .collect();
    assert_eq!(thinking, "先写文件再回复");

    let (_, _, body) = send(&t.app, req_get(&format!("/api/sessions/{sid}/messages"))).await;
    let messages = parse_json(&body);
    let msg = messages
        .as_array()
        .unwrap()
        .iter()
        .find(|m| {
            m["content"]
                .as_str()
                .unwrap_or("")
                .contains("已完成文件写入")
        })
        .expect("final agent message");
    let content = msg["content"].as_str().unwrap();
    assert!(
        !content.contains("先写文件再回复"),
        "thinking must not pollute content"
    );
    let segments = msg["segments"].as_array().expect("segments persisted");
    let kinds: Vec<&str> = segments
        .iter()
        .map(|s| s["type"].as_str().unwrap_or(""))
        .collect();
    let pos = |kind: &str| kinds.iter().position(|k| *k == kind).unwrap_or(999);
    assert!(pos("thinking") < pos("tool"), "segments: {kinds:?}");
    assert!(pos("tool") < pos("message"), "segments: {kinds:?}");
    assert_eq!(segments[pos("thinking")]["content"], "先写文件再回复");
}

#[tokio::test]
async fn run_command_fails_explicitly_when_real_container_setup_fails() {
    let t = new_app().await;
    let sid = setup_session_with_prior_user(&t.app).await;
    // 用普通文件占据 SANDBOX_WORKDIR，使真实运行时的 ensure_container 确定性失败。
    let blocker = std::env::temp_dir().join(format!(
        "atoms-tool-blocker-{}",
        multiagent_backend::repo::new_id("t")
    ));
    std::fs::write(&blocker, "not a directory").expect("create blocker file");
    let mut config = test_config();
    config.sandbox_enabled = true;
    config.sandbox_runtime = "podman".to_string();
    config.sandbox_workdir = blocker.to_string_lossy().into_owned();

    let result = multiagent_backend::agent_tools::execute(
        &t.pool,
        &config,
        Runtime::Podman,
        &sid,
        "lead",
        None,
        "run_command",
        &json!({ "command": "ls -la" }),
    )
    .await;
    assert!(
        !result.ok,
        "real sandbox failure must not report ok: {}",
        result.output
    );
    assert!(
        result.output.contains("沙箱容器启动失败"),
        "unexpected output: {}",
        result.output
    );
    assert!(
        result.output.contains("exit code: 1"),
        "unexpected output: {}",
        result.output
    );
    assert!(
        !result.output.contains("[simulated]"),
        "real runtime failure must not fall back to simulated output: {}",
        result.output
    );
    let _ = std::fs::remove_file(&blocker);
}

#[tokio::test]
async fn edit_file_tool_replaces_unique_snippet_and_records_version() {
    let t = new_app().await;
    let sid = setup_session_with_prior_user(&t.app).await;
    let (status, _, body) = send(
        &t.app,
        req_json(
            Method::POST,
            &format!("/api/sessions/{sid}/files"),
            &json!({
                "name": "main.py",
                "path": "scripts/main.py",
                "content": "def greet():\n    return 'hello'\n\ndef bye():\n    return 'bye'\n"
            }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let fid = str_field(&parse_json(&body), "id");

    let args = json!({
        "path": "scripts/main.py",
        "old_string": "return 'hello'",
        "new_string": "return 'hi'"
    });
    let result = multiagent_backend::agent_tools::execute(
        &t.pool,
        &test_config(),
        Runtime::Simulated,
        &sid,
        "lead",
        None,
        "edit_file",
        &args,
    )
    .await;
    assert!(result.ok, "edit_file failed: {}", result.output);
    assert!(result.output.contains("替换 1 处"));
    assert_eq!(result.events.len(), 1);

    let files = multiagent_backend::repo::list_files(&t.pool, &sid)
        .await
        .expect("list files");
    let file = files.iter().find(|f| f.id == fid).expect("file");
    assert!(file.content.contains("return 'hi'"));
    assert!(file.content.contains("return 'bye'"));
    let versions = multiagent_backend::repo::list_file_versions(&t.pool, &fid)
        .await
        .expect("versions");
    assert_eq!(versions.len(), 2);

    // 多处匹配默认拒绝，避免误改。
    let ambiguous = multiagent_backend::agent_tools::execute(
        &t.pool,
        &test_config(),
        Runtime::Simulated,
        &sid,
        "lead",
        None,
        "edit_file",
        &json!({
            "path": "scripts/main.py",
            "old_string": "return ",
            "new_string": "return  "
        }),
    )
    .await;
    assert!(!ambiguous.ok);
    assert!(ambiguous.output.contains("出现了"));

    // replace_all 替换全部匹配；同值与缺失文件返回明确错误。
    let replace_all = multiagent_backend::agent_tools::execute(
        &t.pool,
        &test_config(),
        Runtime::Simulated,
        &sid,
        "lead",
        None,
        "edit_file",
        &json!({
            "path": "scripts/main.py",
            "old_string": "    return ",
            "new_string": "    return  ",
            "replace_all": true
        }),
    )
    .await;
    assert!(replace_all.ok, "replace_all failed: {}", replace_all.output);
    assert!(replace_all.output.contains("替换 2 处"));
    let same = multiagent_backend::agent_tools::execute(
        &t.pool,
        &test_config(),
        Runtime::Simulated,
        &sid,
        "lead",
        None,
        "edit_file",
        &json!({ "path": "scripts/main.py", "old_string": "x", "new_string": "x" }),
    )
    .await;
    assert!(!same.ok);
    let missing = multiagent_backend::agent_tools::execute(
        &t.pool,
        &test_config(),
        Runtime::Simulated,
        &sid,
        "lead",
        None,
        "edit_file",
        &json!({ "path": "scripts/missing.py", "old_string": "x", "new_string": "y" }),
    )
    .await;
    assert!(!missing.ok);
    assert!(missing.output.contains("文件不存在"));
}

#[tokio::test]
async fn run_command_tool_respects_sandbox_task_limit() {
    let pool = test_pool().await;
    let mut config = test_config();
    config.max_concurrent_sandbox_tasks = 1;
    let held = multiagent_backend::sandbox::track_background_task().expect("track guard");
    let result = multiagent_backend::agent_tools::execute(
        &pool,
        &config,
        Runtime::Simulated,
        "ses_limit_test",
        "coder",
        None,
        "run_command",
        &json!({ "command": "echo hi" }),
    )
    .await;
    drop(held);

    assert!(
        !result.ok,
        "command must be rejected when task limit is reached"
    );
    assert!(
        result.output.contains("沙箱后台任务数已达上限"),
        "unexpected output: {}",
        result.output
    );
}
