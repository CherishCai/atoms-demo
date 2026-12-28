//! 沙箱运行与交互式终端的集成测试（`Simulated` 运行时，不依赖 Docker / podman）。
//!
//! 覆盖 `POST /api/sessions/{id}/run`、`POST /api/sessions/{id}/terminal` 的 SSE 帧、
//! 运行记录落库、自定义命令、退出码与校验错误。

mod common;

use axum::http::{Method, StatusCode};
use common::*;
use multiagent_backend::build_app;
use multiagent_backend::sandbox::{self, Runtime};
use multiagent_backend::state::AppState;
use serde_json::json;

async fn setup_session_with_file(app: &axum::Router, file_body: serde_json::Value) -> String {
    let (status, _, body) = send(
        app,
        req_json(
            Method::POST,
            "/api/projects",
            &json!({ "name": "沙箱项目" }),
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
            &json!({ "project_id": pid, "title": "沙箱测试" }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let sid = str_field(&parse_json(&body), "id");

    if !file_body.is_null() {
        let (status, _, body) = send(
            app,
            req_json(
                Method::POST,
                &format!("/api/sessions/{sid}/files"),
                &file_body,
            ),
        )
        .await;
        assert_eq!(status, StatusCode::CREATED);
        let _fid = str_field(&parse_json(&body), "id");
    }
    sid
}

/// 构造真实运行时（Podman）但容器准备必然失败的应用：用普通文件占据 `SANDBOX_WORKDIR`，
/// 使 `ensure_container` 在创建会话目录阶段确定性失败，不依赖宿主机是否安装 podman/docker。
async fn failing_real_sandbox_app() -> (TestApp, std::path::PathBuf) {
    let pool = test_pool().await;
    let mut config = test_config();
    config.sandbox_enabled = true;
    config.sandbox_runtime = "podman".to_string();
    let blocker = std::env::temp_dir().join(format!(
        "atoms-sandbox-blocker-{}",
        multiagent_backend::repo::new_id("t")
    ));
    std::fs::write(&blocker, "not a directory").expect("create blocker file");
    config.sandbox_workdir = blocker.to_string_lossy().into_owned();
    let state = AppState::new(pool.clone(), config, None, Runtime::Podman);
    let app = build_app(state);
    (TestApp { app, pool }, blocker)
}

async fn setup_session(app: &axum::Router) -> String {
    let (status, _, body) = send(
        app,
        req_json(
            Method::POST,
            "/api/projects",
            &json!({ "name": "沙箱项目" }),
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
            &json!({ "project_id": pid, "title": "终端测试" }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    str_field(&parse_json(&body), "id")
}

#[tokio::test]
async fn run_artifact_streams_simulated_output_and_records_run() {
    let t = new_app().await;
    let sid = setup_session_with_file(
        &t.app,
        json!({
            "name": "api-contract.rs",
            "path": "rust-backend/src/models.rs",
            "content": "fn main() { println!(\"ok\"); }"
        }),
    )
    .await;

    // 缺省命令按文件类型推导（.rs → rustc …），运行后落到 run_records。
    let (status, headers, body) = send(
        &t.app,
        req_json(
            Method::POST,
            &format!("/api/sessions/{sid}/run"),
            &json!({}),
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

    let frames = parse_sse(core::str::from_utf8(&body).unwrap());
    assert!(!frames.is_empty());
    let names = agui_custom_names(&frames);
    assert_eq!(names.first().unwrap(), "run_started");
    assert_eq!(names.last().unwrap(), "run_finished");
    assert!(contains(&names, "run_output"));
    // 每帧都是 CUSTOM（无 event: 行）
    assert!(frames.iter().all(|f| f.data["type"] == "CUSTOM"));
    assert!(frames.iter().all(|f| f.event.is_none()));

    let started = frames
        .iter()
        .find(|f| f.data["name"] == "run_started")
        .expect("run_started frame");
    assert_eq!(started.data["value"]["run"]["runtime"], "simulated");
    assert_eq!(started.data["value"]["run"]["status"], "running");
    assert!(
        started.data["value"]["run"]["command"]
            .as_str()
            .unwrap()
            .contains("rustc")
    );

    let output: String = frames
        .iter()
        .filter(|f| f.data["name"] == "run_output")
        .filter_map(|f| f.data["value"]["delta"].as_str())
        .collect();
    assert!(output.contains("Compiling sandbox output"));
    assert!(output.contains("[simulated]"));

    let finished = frames
        .iter()
        .find(|f| f.data["name"] == "run_finished")
        .expect("run_finished frame");
    assert_eq!(finished.data["value"]["run"]["status"], "success");
    assert_eq!(finished.data["value"]["run"]["exit_code"], 0);
    assert!(finished.data["value"]["run"]["finished_at"].is_string());

    // 历史记录接口与数据库状态一致
    let (status, _, body) = send(&t.app, req_get(&format!("/api/sessions/{sid}/runs"))).await;
    assert_eq!(status, StatusCode::OK);
    let runs = parse_json(&body);
    let list = runs.as_array().unwrap();
    assert_eq!(list.len(), 1);
    assert_eq!(list[0]["status"], "success");
    assert_eq!(list[0]["runtime"], "simulated");
    assert_eq!(list[0]["exit_code"], 0);
    assert!(
        list[0]["output"]
            .as_str()
            .unwrap()
            .contains("sandbox check ok")
    );
    assert!(list[0]["file_id"].as_str().unwrap().starts_with("fil_"));
}

#[tokio::test]
async fn run_artifact_honors_custom_command_and_reports_failure() {
    let t = new_app().await;
    let sid = setup_session_with_file(
        &t.app,
        json!({ "name": "调研报告.md", "path": "docs/调研报告.md", "content": "# 调研报告" }),
    )
    .await;

    // 自定义失败命令 → exit_code 1 / status failed
    let (status, _, body) = send(
        &t.app,
        req_json(
            Method::POST,
            &format!("/api/sessions/{sid}/run"),
            &json!({ "command": "cargo build --fail" }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let frames = parse_sse(core::str::from_utf8(&body).unwrap());
    let finished = frames
        .iter()
        .find(|f| f.data["name"] == "run_finished")
        .expect("run_finished frame");
    assert_eq!(finished.data["value"]["run"]["status"], "failed");
    assert_eq!(finished.data["value"]["run"]["exit_code"], 1);

    let (_, _, body) = send(&t.app, req_get(&format!("/api/sessions/{sid}/runs"))).await;
    let runs = parse_json(&body);
    let failed = runs
        .as_array()
        .unwrap()
        .iter()
        .find(|r| r["status"] == "failed")
        .expect("failed run record persisted");
    assert_eq!(failed["exit_code"], 1);
    assert_eq!(failed["runtime"], "simulated");

    // 非 .rs 文件缺省命令：md → wc -l / head
    let (status, _, body) = send(
        &t.app,
        req_json(
            Method::POST,
            &format!("/api/sessions/{sid}/run"),
            &json!({}),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let frames = parse_sse(core::str::from_utf8(&body).unwrap());
    let started = frames
        .iter()
        .find(|f| f.data["name"] == "run_started")
        .expect("run_started frame");
    assert!(
        started.data["value"]["run"]["command"]
            .as_str()
            .unwrap()
            .contains("wc -l 'docs/调研报告.md'")
    );
}

#[tokio::test]
async fn run_artifact_validation_errors() {
    let t = new_app().await;

    // 会话不存在 → 404
    let (status, _, body) = send(
        &t.app,
        req_json(Method::POST, "/api/sessions/ses_missing/run", &json!({})),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(parse_json(&body)["error"]["code"], "not_found");

    // 会话没有文件 → 400
    let empty_sid = setup_session(&t.app).await;
    let (status, _, body) = send(
        &t.app,
        req_json(
            Method::POST,
            &format!("/api/sessions/{empty_sid}/run"),
            &json!({}),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(
        parse_json(&body)["error"]["message"],
        "session has no deliverable file to run"
    );

    // file_id 不属于该会话 → 404
    let sid = setup_session_with_file(
        &t.app,
        json!({ "name": "a.md", "path": "docs/a.md", "content": "# a" }),
    )
    .await;
    let (status, _, body) = send(
        &t.app,
        req_json(
            Method::POST,
            &format!("/api/sessions/{sid}/run"),
            &json!({ "file_id": "fil_missing" }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert!(
        parse_json(&body)["error"]["message"]
            .as_str()
            .unwrap()
            .contains("fil_missing")
    );

    // 命令过长（> 400 字符）→ 400（与终端校验一致）
    let long = "echo ".to_string() + &"x".repeat(401);
    let (status, _, body) = send(
        &t.app,
        req_json(
            Method::POST,
            &format!("/api/sessions/{sid}/run"),
            &json!({ "command": long }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(
        parse_json(&body)["error"]["message"],
        "命令过长（最多 400 字符）"
    );

    // 运行接口与终端共享白名单 / 黑名单校验。
    let (status, _, body) = send(
        &t.app,
        req_json(
            Method::POST,
            &format!("/api/sessions/{sid}/run"),
            &json!({ "command": "curl http://example.com" }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    let msg = parse_json(&body)["error"]["message"]
        .as_str()
        .unwrap()
        .to_string();
    assert!(msg.contains("`curl`"), "unexpected message: {msg}");
    assert!(msg.contains("不在白名单内"));

    let (status, _, body) = send(
        &t.app,
        req_json(
            Method::POST,
            &format!("/api/sessions/{sid}/run"),
            &json!({ "command": "rm -rf /" }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(
        parse_json(&body)["error"]["message"],
        "该命令被沙箱安全策略禁止"
    );

    let (status, _, body) = send(
        &t.app,
        req_json(
            Method::POST,
            &format!("/api/sessions/{sid}/run"),
            &json!({ "command": "echo $(curl http://example.com)" }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(
        parse_json(&body)["error"]["message"],
        "命令包含不允许的命令替换"
    );
}

#[tokio::test]
async fn terminal_streams_output_and_done_frame() {
    let t = new_app().await;
    let sid = setup_session_with_file(
        &t.app,
        json!({ "name": "调研报告.md", "path": "docs/调研报告.md", "content": "# 调研报告" }),
    )
    .await;

    let (status, headers, body) = send(
        &t.app,
        req_json(
            Method::POST,
            &format!("/api/sessions/{sid}/terminal"),
            &json!({ "command": "ls -la" }),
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

    let frames = parse_sse(core::str::from_utf8(&body).unwrap());
    let names = agui_custom_names(&frames);
    assert!(contains(&names, "terminal_output"));
    assert_eq!(names.last().unwrap(), "terminal_done");
    assert!(frames.iter().all(|f| f.data["type"] == "CUSTOM"));

    let output: String = frames
        .iter()
        .filter(|f| f.data["name"] == "terminal_output")
        .filter_map(|f| f.data["value"]["delta"].as_str())
        .collect();
    assert!(output.contains("docs"));
    let output_frame = frames
        .iter()
        .find(|f| f.data["name"] == "terminal_output")
        .unwrap();
    assert_eq!(output_frame.data["value"]["sessionId"], sid);
    assert_eq!(output_frame.data["value"]["stream"], "stdout");

    let done = frames.last().unwrap();
    assert_eq!(done.data["name"], "terminal_done");
    assert_eq!(done.data["value"]["sessionId"], sid);
    assert_eq!(done.data["value"]["command"], "ls -la");
    assert_eq!(done.data["value"]["exitCode"], 0);
    assert_eq!(done.data["value"]["runtime"], "simulated");

    // 失败命令（模拟分支：包含 fail → exit 1）；shell 解释器不在白名单内，这里用白名单内的 cargo 触发失败。
    let (_, _, body) = send(
        &t.app,
        req_json(
            Method::POST,
            &format!("/api/sessions/{sid}/terminal"),
            &json!({ "command": "cargo build --fail" }),
        ),
    )
    .await;
    let frames = parse_sse(core::str::from_utf8(&body).unwrap());
    let done = frames.last().unwrap();
    assert_eq!(done.data["name"], "terminal_done");
    assert_eq!(done.data["value"]["exitCode"], 1);
}

#[tokio::test]
async fn terminal_accepts_quoted_regex_pipes_and_env_prefix() {
    let t = new_app().await;
    let sid = setup_session(&t.app).await;

    // 回归：引号 / 转义内的 `|` 是 grep 模式参数，不是管道分隔符。
    let command = r#"grep -rn "run_demo.sh\|rust_core\|py_client" /workspace --include=*.py --include=*.md --include=*.toml --include=*.rs"#;
    let (status, _, body) = send(
        &t.app,
        req_json(
            Method::POST,
            &format!("/api/sessions/{sid}/terminal"),
            &json!({ "command": command }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let frames = parse_sse(core::str::from_utf8(&body).unwrap());
    let done = frames
        .iter()
        .find(|f| f.data["name"] == "terminal_done")
        .expect("terminal_done frame");
    assert_eq!(done.data["value"]["exitCode"], 0);
    assert_eq!(done.data["value"]["command"], command);

    // 环境变量前缀 + 重定向 + 管道组合：每段首词仍是白名单命令。
    let (status, _, body) = send(
        &t.app,
        req_json(
            Method::POST,
            &format!("/api/sessions/{sid}/terminal"),
            &json!({ "command": "TODO_FILE=/tmp/todo.json python3 scripts/todo.py list 2>&1 | head -n 5" }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let frames = parse_sse(core::str::from_utf8(&body).unwrap());
    assert!(
        frames
            .iter()
            .any(|f| f.data["name"] == "terminal_done" && f.data["value"]["exitCode"] == 0)
    );
}

#[tokio::test]
async fn terminal_rejects_invalid_commands_and_unknown_session() {
    let t = new_app().await;
    let sid = setup_session(&t.app).await;

    // 未知会话 → 404
    let (status, _, body) = send(
        &t.app,
        req_json(
            Method::POST,
            "/api/sessions/ses_missing/terminal",
            &json!({ "command": "ls" }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(parse_json(&body)["error"]["code"], "not_found");

    // 空命令 → 400
    let (status, _, body) = send(
        &t.app,
        req_json(
            Method::POST,
            &format!("/api/sessions/{sid}/terminal"),
            &json!({ "command": "   " }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(parse_json(&body)["error"]["message"], "命令不能为空");

    // 黑名单 → 400
    let (status, _, body) = send(
        &t.app,
        req_json(
            Method::POST,
            &format!("/api/sessions/{sid}/terminal"),
            &json!({ "command": "rm -rf /" }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(
        parse_json(&body)["error"]["message"],
        "该命令被沙箱安全策略禁止"
    );

    // 不在白名单 → 400（含命令名）
    let (status, _, body) = send(
        &t.app,
        req_json(
            Method::POST,
            &format!("/api/sessions/{sid}/terminal"),
            &json!({ "command": "curl http://example.com" }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    let msg = parse_json(&body)["error"]["message"]
        .as_str()
        .unwrap()
        .to_string();
    assert!(msg.contains("`curl`"), "unexpected message: {msg}");
    assert!(msg.contains("不在白名单内"));

    // 过长命令 → 400
    let (status, _, body) = send(
        &t.app,
        req_json(
            Method::POST,
            &format!("/api/sessions/{sid}/terminal"),
            &json!({ "command": format!("echo {}", "a".repeat(400)) }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(
        parse_json(&body)["error"]["message"],
        "命令过长（最多 400 字符）"
    );
}

#[tokio::test]
async fn run_artifact_fails_explicitly_instead_of_simulating_when_real_container_setup_fails() {
    let (t, blocker) = failing_real_sandbox_app().await;
    let sid = setup_session_with_file(
        &t.app,
        json!({
            "name": "todo.py",
            "path": "scripts/todo.py",
            "content": "print('should not pretend success')\n"
        }),
    )
    .await;

    let (status, _, body) = send(
        &t.app,
        req_json(
            Method::POST,
            &format!("/api/sessions/{sid}/run"),
            &json!({}),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let frames = parse_sse(core::str::from_utf8(&body).unwrap());
    let names = agui_custom_names(&frames);
    assert_eq!(names.first().unwrap(), "run_started");
    assert!(contains(&names, "run_output"), "names: {names:?}");
    assert_eq!(names.last().unwrap(), "run_finished");

    let started = frames
        .iter()
        .find(|f| f.data["name"] == "run_started")
        .expect("run_started frame");
    assert_eq!(started.data["value"]["run"]["runtime"], "podman");

    let output: String = frames
        .iter()
        .filter(|f| f.data["name"] == "run_output")
        .filter_map(|f| f.data["value"]["delta"].as_str())
        .collect();
    assert!(
        output.contains("沙箱容器启动失败"),
        "unexpected output: {output}"
    );
    assert!(
        !output.contains("[simulated]"),
        "real runtime failure must not fall back to simulated output: {output}"
    );

    let finished = frames
        .iter()
        .find(|f| f.data["name"] == "run_finished")
        .expect("run_finished frame");
    assert_eq!(finished.data["value"]["run"]["status"], "failed");
    assert_ne!(finished.data["value"]["run"]["exit_code"], 0);
    assert_eq!(finished.data["value"]["run"]["runtime"], "podman");

    let (status, _, body) = send(&t.app, req_get(&format!("/api/sessions/{sid}/runs"))).await;
    assert_eq!(status, StatusCode::OK);
    let runs = parse_json(&body);
    let record = &runs.as_array().unwrap()[0];
    assert_eq!(record["status"], "failed");
    assert_ne!(record["exit_code"], 0);
    assert_eq!(record["runtime"], "podman");
    let stored_output = record["output"].as_str().unwrap_or("");
    assert!(
        stored_output.contains("沙箱容器启动失败"),
        "unexpected stored output: {stored_output}"
    );
    assert!(!stored_output.contains("[simulated]"));

    let _ = std::fs::remove_file(&blocker);
}

#[tokio::test]
async fn terminal_fails_explicitly_instead_of_simulating_when_real_container_setup_fails() {
    let (t, blocker) = failing_real_sandbox_app().await;
    let sid = setup_session(&t.app).await;

    let (status, _, body) = send(
        &t.app,
        req_json(
            Method::POST,
            &format!("/api/sessions/{sid}/terminal"),
            &json!({ "command": "ls -la" }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let frames = parse_sse(core::str::from_utf8(&body).unwrap());
    let names = agui_custom_names(&frames);
    assert!(contains(&names, "terminal_output"), "names: {names:?}");
    assert_eq!(names.last().unwrap(), "terminal_done");

    let output: String = frames
        .iter()
        .filter(|f| f.data["name"] == "terminal_output")
        .filter_map(|f| f.data["value"]["delta"].as_str())
        .collect();
    assert!(
        output.contains("沙箱容器启动失败"),
        "unexpected output: {output}"
    );
    assert!(
        !output.contains("[simulated]"),
        "real runtime failure must not fall back to simulated output: {output}"
    );

    let done = frames.last().unwrap();
    assert_eq!(done.data["value"]["sessionId"], sid);
    assert_ne!(done.data["value"]["exitCode"], 0);
    assert_eq!(done.data["value"]["runtime"], "podman");

    let _ = std::fs::remove_file(&blocker);
}

#[tokio::test]
async fn run_artifact_derives_python_command_in_simulated_runtime() {
    let t = new_app().await;
    let sid = setup_session_with_file(
        &t.app,
        json!({
            "name": "todo.py",
            "path": "scripts/todo.py",
            "content": "print(\"todo ok\")\n"
        }),
    )
    .await;

    // 文件创建时推断语言为 python。
    let (status, _, body) = send(&t.app, req_get(&format!("/api/sessions/{sid}/files"))).await;
    assert_eq!(status, StatusCode::OK);
    let files = parse_json(&body);
    assert_eq!(files[0]["language"], "python");

    // 未指定命令时按文件类型推导：.py → python3 '<path>'。
    let (status, _, body) = send(
        &t.app,
        req_json(
            Method::POST,
            &format!("/api/sessions/{sid}/run"),
            &json!({}),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let frames = parse_sse(core::str::from_utf8(&body).unwrap());
    let names = agui_custom_names(&frames);
    assert_eq!(names.first().unwrap(), "run_started");
    assert_eq!(names.last().unwrap(), "run_finished");

    let started = frames
        .iter()
        .find(|f| f.data["name"] == "run_started")
        .expect("run_started frame");
    assert_eq!(
        started.data["value"]["run"]["command"],
        "python3 'scripts/todo.py'"
    );
    assert_eq!(started.data["value"]["run"]["runtime"], "simulated");

    let output: String = frames
        .iter()
        .filter(|f| f.data["name"] == "run_output")
        .filter_map(|f| f.data["value"]["delta"].as_str())
        .collect();
    assert!(
        output.contains("[simulated]"),
        "unexpected output: {output}"
    );
    assert!(
        !output.contains("$ python3"),
        "run output should not duplicate the prompt line: {output}"
    );

    let finished = frames
        .iter()
        .find(|f| f.data["name"] == "run_finished")
        .expect("run_finished frame");
    assert_eq!(finished.data["value"]["run"]["status"], "success");
    assert_eq!(finished.data["value"]["run"]["exit_code"], 0);

    // 运行记录落库的命令与事件一致。
    let (_, _, body) = send(&t.app, req_get(&format!("/api/sessions/{sid}/runs"))).await;
    let runs = parse_json(&body);
    assert_eq!(runs[0]["command"], "python3 'scripts/todo.py'");
    assert_eq!(runs[0]["runtime"], "simulated");
}

/// 真实容器分支（默认跳过）：设置 `ATOMS_REAL_CONTAINER_TESTS=1` 后，在真实 podman/docker 中
/// 运行模型风格的 Python 产物并断言输出。镜像默认取 `rust:1-bookworm`
/// （可通过 `SANDBOX_IMAGE` 覆盖），需包含 python3。
#[tokio::test]
async fn run_python_artifact_in_real_container_when_enabled() {
    use multiagent_backend::build_app;
    use multiagent_backend::sandbox::{Runtime, detect_runtime};
    use multiagent_backend::state::AppState;

    if std::env::var("ATOMS_REAL_CONTAINER_TESTS").ok().as_deref() != Some("1") {
        eprintln!("skip: set ATOMS_REAL_CONTAINER_TESTS=1 to run the real container test");
        return;
    }

    let pool = test_pool().await;
    let mut config = test_config();
    config.sandbox_enabled = true;
    config.sandbox_runtime =
        std::env::var("SANDBOX_RUNTIME").unwrap_or_else(|_| "auto".to_string());
    config.sandbox_image =
        std::env::var("SANDBOX_IMAGE").unwrap_or_else(|_| "rust:1-bookworm".to_string());
    config.sandbox_timeout_ms = 15_000;
    let unique = format!(
        "atoms-sandbox-test-{}-{}",
        std::process::id(),
        chrono::Utc::now().timestamp_millis()
    );
    config.sandbox_workdir = std::env::temp_dir()
        .join(unique)
        .to_string_lossy()
        .into_owned();

    let runtime = detect_runtime(&config).await;
    if runtime == Runtime::Simulated {
        eprintln!("skip: podman/docker not available in PATH");
        return;
    }
    let image_ok = std::process::Command::new(runtime.as_str())
        .args(["image", "inspect", &config.sandbox_image])
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .status()
        .map(|s| s.success())
        .unwrap_or(false);
    if !image_ok {
        eprintln!(
            "skip: sandbox image {} not found locally",
            config.sandbox_image
        );
        return;
    }

    let state = AppState::new(pool.clone(), config.clone(), None, runtime);
    let app = build_app(state);
    let sid = setup_session_with_file(
        &app,
        json!({
            "name": "todo.py",
            "path": "scripts/todo.py",
            "content": "print('python sandbox ok')\n"
        }),
    )
    .await;

    let (status, _, body) = send(
        &app,
        req_json(
            Method::POST,
            &format!("/api/sessions/{sid}/run"),
            &json!({}),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let frames = parse_sse(core::str::from_utf8(&body).unwrap());

    let started = frames
        .iter()
        .find(|f| f.data["name"] == "run_started")
        .expect("run_started frame");
    assert_eq!(
        started.data["value"]["run"]["command"],
        "python3 'scripts/todo.py'"
    );
    assert_eq!(started.data["value"]["run"]["runtime"], runtime.as_str());

    let finished = frames
        .iter()
        .find(|f| f.data["name"] == "run_finished")
        .expect("run_finished frame");
    assert_eq!(
        finished.data["value"]["run"]["exit_code"], 0,
        "real container run should succeed: {}",
        finished.data
    );
    assert_eq!(finished.data["value"]["run"]["status"], "success");

    let output: String = frames
        .iter()
        .filter(|f| f.data["name"] == "run_output")
        .filter_map(|f| f.data["value"]["delta"].as_str())
        .collect();
    assert!(
        output.contains("python sandbox ok"),
        "unexpected output: {output}"
    );

    // 同一镜像里的 rustc 也应可用（验证非登录 shell 保留了镜像 ENV 的 PATH）。
    let (status, _, body) = send(
        &app,
        req_json(
            Method::POST,
            &format!("/api/sessions/{sid}/terminal"),
            &json!({ "command": "rustc --version && python3 --version" }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let term_frames = parse_sse(core::str::from_utf8(&body).unwrap());
    let term_output: String = term_frames
        .iter()
        .filter(|f| f.data["name"] == "terminal_output")
        .filter_map(|f| f.data["value"]["delta"].as_str())
        .collect();
    let term_done = term_frames
        .iter()
        .find(|f| f.data["name"] == "terminal_done")
        .expect("terminal_done frame");
    assert_eq!(
        term_done.data["value"]["exitCode"], 0,
        "toolchain check should succeed: output={term_output}"
    );
    assert!(
        term_output.contains("rustc "),
        "rustc missing in sandbox: {term_output}"
    );
    assert!(
        term_output.contains("Python 3"),
        "python3 missing in sandbox: {term_output}"
    );

    // 删除会话会回收容器并清理运行记录；宿主挂载目录由测试自行清理。
    let (status, _, _) = send(&app, req_delete(&format!("/api/sessions/{sid}"))).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    let _ = std::fs::remove_dir_all(&config.sandbox_workdir);
}

async fn create_session_with_user_message(app: &axum::Router, prompt: Option<&str>) -> String {
    let (status, _, body) = send(
        app,
        req_json(
            Method::POST,
            "/api/projects",
            &json!({ "name": "镜像选择测试" }),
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
            &json!({ "project_id": pid, "title": "镜像选择" }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let sid = str_field(&parse_json(&body), "id");
    if let Some(prompt) = prompt {
        let (status, _, _) = send(
            app,
            req_json(
                Method::POST,
                &format!("/api/sessions/{sid}/messages"),
                &json!({ "role": "user", "content": prompt }),
            ),
        )
        .await;
        assert_eq!(status, StatusCode::CREATED);
    }
    sid
}

#[tokio::test]
async fn session_image_selects_node_for_frontend_requirement_and_default_otherwise() {
    let pool = test_pool().await;
    let mut config = test_config();
    config.sandbox_image = "rust:1-bookworm".to_string();
    config.sandbox_image_node = "node:24-bookworm".to_string();
    let state = AppState::new(pool.clone(), config.clone(), None, Runtime::Simulated);
    let app = build_app(state);

    // 前端需求（首条用户消息命中前端关键词）→ Node 镜像。
    let frontend_sid =
        create_session_with_user_message(&app, Some("帮我写一个 React 前端页面")).await;
    assert_eq!(
        sandbox::resolve_session_image(&pool, &config, &frontend_sid).await,
        "node:24-bookworm"
    );
    // 其它需求 → 默认镜像。
    let python_sid =
        create_session_with_user_message(&app, Some("写一个 Python 数据分析脚本")).await;
    assert_eq!(
        sandbox::resolve_session_image(&pool, &config, &python_sid).await,
        "rust:1-bookworm"
    );
    // 尚无用户消息 → 默认镜像。
    let empty_sid = create_session_with_user_message(&app, None).await;
    assert_eq!(
        sandbox::resolve_session_image(&pool, &config, &empty_sid).await,
        "rust:1-bookworm"
    );
    // 会话级判定看首条用户消息：后续追问不改变镜像选择。
    let (status, _, _) = send(
        &app,
        req_json(
            Method::POST,
            &format!("/api/sessions/{python_sid}/messages"),
            &json!({ "role": "user", "content": "再补一个前端页面" }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    assert_eq!(
        sandbox::resolve_session_image(&pool, &config, &python_sid).await,
        "rust:1-bookworm"
    );
}
