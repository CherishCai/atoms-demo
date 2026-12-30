//! 评测回放（确定性基线测试）：
//! 使用脚本化 `Llm`（每次请求按固定规则返回计划 / 交付文件 / 工具调用 / 评审决策与 `usage_metadata`），
//! 回放一次完整协作：首轮澄清 → 任务规划 → 子 Agent 通过会话工具写文件并执行验证命令 →
//! 评审与修复决策 → 汇总；断言关键事件序列、文件落库内容、任务与用量记录。
//!
//! 所有响应固定、`demo_delay_ms = 0`、`max_parallel_subagents = 1`（串行子 Agent 保证事件顺序稳定），
//! 不依赖网络、真实容器或真实大模型；作为后续模型与提示词迭代的回归基线。

mod common;

use std::sync::Arc;

use adk_rust::prelude::{LlmRequest, LlmResponse};
use axum::http::{Method, StatusCode};
use common::*;
use multiagent_backend::config::Config;
use serde_json::json;

/// 固定回放计划：4 个角色各交付 1 个文件，路径与语言固定。
fn replay_plan_json() -> String {
    json!({
        "tasks": [
            {
                "agent": "research",
                "title": "调研待办需求",
                "description": "梳理命令行待办工具的核心功能",
                "deliverables": [
                    { "path": "docs/research.md", "summary": "调研结论" }
                ]
            },
            {
                "agent": "writer",
                "title": "编写使用说明",
                "description": "整理命令用法与示例",
                "deliverables": [
                    { "path": "docs/usage.md", "summary": "使用文档" }
                ]
            },
            {
                "agent": "coder",
                "title": "实现待办脚本",
                "description": "用标准库实现 add / done / list",
                "deliverables": [
                    { "path": "scripts/todo.py", "summary": "命令行待办事项管理器" }
                ]
            },
            {
                "agent": "reviewer",
                "title": "评审待办脚本",
                "description": "检查边界情况并给出评审意见",
                "deliverables": [
                    { "path": "docs/review.md", "summary": "评审报告" }
                ]
            }
        ]
    })
    .to_string()
}

const REPLAY_PYTHON: &str = "#!/usr/bin/env python3\nprint(\"replay ok\")\n";

/// 确定性脚本：按系统提示词标记与角色用户提示词返回固定响应；每个响应都携带 usage_metadata。
fn replay_script(req: &LlmRequest) -> Vec<LlmResponse> {
    let system = request_text(req, "system");
    let user = request_text(req, "user");

    if system.contains("会话标题生成器") {
        return vec![text_response_with_usage(
            "回放待办管理器",
            3,
            2,
            5,
            Some(0.001),
        )];
    }
    if system.contains("【需求澄清阶段】") {
        return vec![text_response_with_usage(
            "信息足够，可以开始拆解。",
            4,
            1,
            5,
            Some(0.001),
        )];
    }
    if system.contains("【评审后的修复决策】") {
        return vec![text_response_with_usage(
            r#"{"action":"skip","note":"基线回放跳过修复"}"#,
            12,
            6,
            18,
            Some(0.003),
        )];
    }
    if system.contains("只输出一个 JSON 对象") {
        return vec![text_response_with_usage(
            &replay_plan_json(),
            10,
            5,
            15,
            Some(0.002),
        )];
    }

    // 首轮各角色通过会话工具产出交付文件；编码 Agent 额外执行语法验证命令。
    if req.tools.contains_key("write_file") && system.contains("你在首轮协作中负责") {
        if has_function_response(req) {
            return vec![text_response_with_usage(
                "已完成本轮文件产出与验证。",
                8,
                4,
                12,
                Some(0.001),
            )];
        }
        if user.contains("请以「调研 Agent」") {
            return vec![tool_call_response_with_usage(
                vec![(
                    "replay_research_write",
                    "write_file",
                    json!({
                        "path": "docs/research.md",
                        "content": "# 调研报告\n\n基线回放：命令行待办工具需求结论。\n",
                        "summary": "调研结论"
                    }),
                )],
                6,
                3,
                9,
                Some(0.001),
            )];
        }
        if user.contains("请以「写作 Agent」") {
            return vec![tool_call_response_with_usage(
                vec![(
                    "replay_writer_write",
                    "write_file",
                    json!({
                        "path": "docs/usage.md",
                        "content": "# 使用说明\n\npython3 scripts/todo.py list\n",
                        "summary": "使用文档"
                    }),
                )],
                6,
                3,
                9,
                Some(0.001),
            )];
        }
        if user.contains("请以「编码 Agent」") {
            return vec![tool_call_response_with_usage(
                vec![
                    (
                        "replay_coder_write",
                        "write_file",
                        json!({
                            "path": "scripts/todo.py",
                            "content": REPLAY_PYTHON,
                            "summary": "命令行待办事项管理器"
                        }),
                    ),
                    (
                        "replay_coder_cmd",
                        "run_command",
                        json!({ "command": "python3 -m py_compile 'scripts/todo.py'" }),
                    ),
                ],
                7,
                4,
                11,
                Some(0.002),
            )];
        }
        if user.contains("请以「评审 Agent」") {
            return vec![tool_call_response_with_usage(
                vec![(
                    "replay_reviewer_write",
                    "write_file",
                    json!({
                        "path": "docs/review.md",
                        "content": "# 评审报告\n\n基线回放评审通过：无阻塞问题。\n",
                        "summary": "评审报告"
                    }),
                )],
                6,
                3,
                9,
                Some(0.001),
            )];
        }
    }

    if system.contains("你当前负责产出文件") {
        return vec![text_response_with_usage(
            "基线回放占位内容。\n",
            5,
            2,
            7,
            Some(0.001),
        )];
    }
    vec![text_response_with_usage(
        "（回放）阶段输出完成。",
        6,
        3,
        9,
        Some(0.001),
    )]
}

fn replay_config() -> Config {
    let mut config = test_config();
    config.llm_enabled = true;
    config.llm_model = "replay-model".to_string();
    // 串行首轮子 Agent，确保事件序列可重复。
    config.max_parallel_subagents = 1;
    config
}

async fn new_replay_app() -> (TestApp, Arc<ScriptedLlm>) {
    let llm = Arc::new(ScriptedLlm::new(Box::new(replay_script)));
    let app = new_app_with_llm(replay_config(), llm.clone()).await;
    (app, llm)
}

async fn setup_session(app: &axum::Router) -> String {
    create_project_and_session(app, "评测回放项目", "评测回放会话")
        .await
        .1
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

/// 归一化关键事件序列（仅保留里程碑事件，忽略增量帧），用于可重复回放对比。
fn milestone_events(frames: &[SseFrame]) -> Vec<String> {
    frames
        .iter()
        .filter_map(|f| {
            let name = f.event.as_deref()?;
            let keep = matches!(
                name,
                "session_status"
                    | "session_title"
                    | "step_update"
                    | "task_update"
                    | "assignment_update"
                    | "file_created"
                    | "file_update"
                    | "tool_update"
                    | "session_done"
            );
            keep.then(|| name.to_string())
        })
        .collect()
}

#[tokio::test]
async fn eval_replay_full_collaboration_baseline() {
    let (t, llm) = new_replay_app().await;
    let sid = setup_session(&t.app).await;
    let prompt = "请用 Python 写一个支持添加、完成与列表查看的待办事项管理器";
    let frames = run_prompt(&t.app, &sid, prompt).await;
    let names = event_names(&frames);
    let milestones = milestone_events(&frames);

    // 1. 事件序列基线：正常开始与结束，无 warning / error。
    assert_eq!(
        names.first().map(String::as_str),
        Some("session_status"),
        "{names:?}"
    );
    assert_eq!(
        names.last().map(String::as_str),
        Some("session_done"),
        "{names:?}"
    );
    assert!(
        !contains(&names, "warning"),
        "unexpected warning: {names:?}"
    );
    assert!(!contains(&names, "error"), "unexpected error: {names:?}");

    // 标题总结、任务 / 步骤 / 文件事件、工具调用卡片齐全。
    assert!(contains(&names, "session_title"), "{names:?}");
    assert!(contains(&names, "step_update"), "{names:?}");
    assert!(contains(&names, "task_update"), "{names:?}");
    assert!(contains(&names, "file_created"), "{names:?}");
    assert!(contains(&names, "tool_update"), "{names:?}");
    assert!(contains(&names, "message_start"), "{names:?}");
    assert!(contains(&names, "message_end"), "{names:?}");

    // 关键里程碑顺序：标题早于文件创建；4 个交付文件各触发一次 file_created；最后为 session_done。
    let pos = |target: &str| {
        milestones
            .iter()
            .position(|e| e == target)
            .unwrap_or_else(|| panic!("missing milestone {target}: {milestones:?}"))
    };
    assert!(pos("session_title") < pos("file_created"), "{milestones:?}");
    assert_eq!(
        milestones
            .iter()
            .filter(|e| e.as_str() == "file_created")
            .count(),
        4,
        "{milestones:?}"
    );
    assert!(
        milestones.iter().any(|e| e == "task_update")
            && milestones.iter().any(|e| e == "assignment_update"),
        "{milestones:?}"
    );
    assert!(
        milestones.last().map(String::as_str) == Some("session_done"),
        "{milestones:?}"
    );

    // 2. 模型请求基线：澄清 / 规划 / 各角色工具调用 / 评审决策 / 标题均按脚本化路径发生。
    let requests = llm.requests();
    let systems: Vec<&str> = requests.iter().map(|r| r.system.as_str()).collect();
    let users: Vec<&str> = requests.iter().map(|r| r.user.as_str()).collect();
    assert!(
        systems.iter().any(|s| s.contains("会话标题生成器")),
        "title request missing"
    );
    assert!(
        systems.iter().any(|s| s.contains("【需求澄清阶段】")),
        "clarify request missing"
    );
    assert!(
        systems.iter().any(|s| s.contains("只输出一个 JSON 对象")),
        "plan request missing"
    );
    assert!(
        systems.iter().any(|s| s.contains("【评审后的修复决策】")),
        "review decision request missing"
    );
    for role_marker in [
        "请以「调研 Agent」",
        "请以「写作 Agent」",
        "请以「编码 Agent」",
        "请以「评审 Agent」",
    ] {
        assert!(
            users.iter().any(|u| u.contains(role_marker)),
            "missing role request {role_marker}"
        );
    }
    let coder_req = requests
        .iter()
        .find(|r| {
            r.user.contains("请以「编码 Agent」") && r.tool_names.iter().any(|t| t == "write_file")
        })
        .expect("coder tool request");
    for tool in [
        "list_files",
        "search_files",
        "read_file",
        "write_file",
        "edit_file",
        "run_command",
    ] {
        assert!(
            coder_req.tool_names.iter().any(|t| t == tool),
            "missing tool {tool}: {:?}",
            coder_req.tool_names
        );
    }

    // 3. 文件落库基线：路径、语言、状态、正文与摘要完全一致。
    let (_, _, body) = send(&t.app, req_get(&format!("/api/sessions/{sid}/files"))).await;
    let files = parse_json(&body);
    let list = files.as_array().expect("files array");
    let mut paths: Vec<&str> = list.iter().filter_map(|f| f["path"].as_str()).collect();
    paths.sort_unstable();
    assert_eq!(
        paths,
        vec![
            "docs/research.md",
            "docs/review.md",
            "docs/usage.md",
            "scripts/todo.py"
        ],
        "{files}"
    );
    let todo = list
        .iter()
        .find(|f| f["path"] == "scripts/todo.py")
        .expect("todo.py persisted");
    assert_eq!(todo["language"], "python", "{todo}");
    assert_eq!(todo["status"], "done", "{todo}");
    assert_eq!(todo["content"], REPLAY_PYTHON, "{todo}");
    assert_eq!(todo["summary"], "命令行待办事项管理器", "{todo}");
    assert_eq!(todo["size_bytes"], REPLAY_PYTHON.len() as i64);
    assert!(
        todo["task_id"].is_string(),
        "tool-written file should bind task: {todo}"
    );
    let research = list
        .iter()
        .find(|f| f["path"] == "docs/research.md")
        .expect("research.md persisted");
    assert!(
        research["content"].as_str().unwrap().contains("基线回放"),
        "{research}"
    );

    // 工具调用卡片：编码 Agent 的 run_command 验证出现在事件中。
    assert!(
        frames.iter().any(|f| {
            f.event.as_deref() == Some("tool_update")
                && f.data["tool"]["name"].as_str() == Some("run_command")
                && f.data["tool"]["target"]
                    .as_str()
                    .unwrap_or("")
                    .contains("py_compile")
        }),
        "expected run_command tool card"
    );
    assert!(
        frames.iter().any(|f| {
            f.event.as_deref() == Some("tool_update")
                && f.data["tool"]["name"].as_str() == Some("write_file")
        }),
        "expected write_file tool card"
    );

    // 4. 任务与消息基线。
    let (_, _, body) = send(&t.app, req_get(&format!("/api/sessions/{sid}/tasks"))).await;
    let tasks = parse_json(&body);
    let task_list = tasks.as_array().expect("tasks array");
    assert_eq!(task_list.len(), 4, "{tasks}");
    assert_eq!(task_list[2]["title"], "实现待办脚本");
    assert_eq!(task_list[2]["assignee_agent_id"], "coder");
    assert!(
        task_list.iter().all(|task| task["status"] == "done"),
        "all tasks should finish: {tasks}"
    );

    let (_, _, body) = send(&t.app, req_get(&format!("/api/sessions/{sid}/messages"))).await;
    let messages = parse_json(&body);
    let message_list = messages.as_array().expect("messages array");
    assert!(
        message_list.iter().any(|m| m["role"] == "user"
            && m["content"]
                .as_str()
                .unwrap_or("")
                .contains("待办事项管理器")),
        "user prompt message persisted"
    );
    assert!(
        message_list.iter().any(|m| m["role"] == "agent"
            && m["content"].as_str().unwrap_or("").contains("阶段输出完成")),
        "lead summary message persisted"
    );

    // 5. 用量记录基线：每次模型请求均带 usage_metadata，落库条数与请求数一致且汇总自洽。
    let usage_rows: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM llm_usage")
        .fetch_one(&t.pool)
        .await
        .expect("count usage rows");
    assert_eq!(
        usage_rows as usize,
        requests.len(),
        "every scripted model call should record usage"
    );

    let (_, _, body) = send(&t.app, req_get(&format!("/api/sessions/{sid}/usage"))).await;
    let session_usage = parse_json(&body);
    assert_eq!(
        session_usage["calls"],
        requests.len() as i64,
        "{session_usage}"
    );
    assert_eq!(session_usage["session_id"], sid);
    let session_tokens = session_usage["total_tokens"].as_i64().unwrap();
    assert!(session_tokens > 0, "{session_usage}");
    assert!(
        (session_usage["prompt_tokens"].as_i64().unwrap()
            + session_usage["completion_tokens"].as_i64().unwrap())
            == session_tokens
            || session_usage["prompt_tokens"].as_i64().unwrap() > 0,
        "{session_usage}"
    );
    let by_role = session_usage["by_role"].as_array().expect("by_role array");
    let roles: Vec<&str> = by_role
        .iter()
        .filter_map(|row| row["role"].as_str())
        .collect();
    for expected_role in ["lead", "title", "research", "writer", "coder", "reviewer"] {
        assert!(
            roles.contains(&expected_role),
            "missing role {expected_role} in usage rows: {session_usage}"
        );
    }
    assert!(
        by_role.iter().all(|row| row["model"] == "replay-model"),
        "all role requests routed to configured model: {session_usage}"
    );

    let (_, _, body) = send(&t.app, req_get("/api/usage")).await;
    let global_usage = parse_json(&body);
    assert_eq!(global_usage["calls"], session_usage["calls"]);
    assert_eq!(global_usage["total_tokens"], session_usage["total_tokens"]);
    assert_eq!(
        global_usage["prompt_tokens"],
        session_usage["prompt_tokens"]
    );
    assert_eq!(
        global_usage["completion_tokens"],
        session_usage["completion_tokens"]
    );
    assert!(
        (global_usage["cost"].as_f64().unwrap() - session_usage["cost"].as_f64().unwrap()).abs()
            < 1e-9,
        "global/session cost mismatch: {global_usage} vs {session_usage}"
    );
    // 默认未配置预算：返回兼容字段，不启用预算。
    assert_eq!(global_usage["budget"]["enabled"], false, "{global_usage}");
    assert_eq!(global_usage["budget"]["exceeded"], false, "{global_usage}");

    // 会话最终状态为 done，标题来自脚本化标题总结响应。
    let (_, _, body) = send(&t.app, req_get(&format!("/api/sessions/{sid}"))).await;
    let session = parse_json(&body);
    assert_eq!(session["status"], "done", "{session}");
    assert_eq!(session["title"], "回放待办管理器", "{session}");

    // 6. 可重复性：同一脚本在新应用中回放得到相同的归一化里程碑序列与文件清单。
    let (t2, llm2) = new_replay_app().await;
    let sid2 = setup_session(&t2.app).await;
    let frames2 = run_prompt(&t2.app, &sid2, prompt).await;
    assert_eq!(
        milestone_events(&frames2),
        milestones,
        "replay milestones must be deterministic"
    );
    assert_eq!(llm2.requests().len(), requests.len());
    let (_, _, body) = send(&t2.app, req_get(&format!("/api/sessions/{sid2}/usage"))).await;
    let session_usage2 = parse_json(&body);
    assert_eq!(
        session_usage2["total_tokens"], session_usage["total_tokens"],
        "replay usage tokens must be deterministic"
    );
    assert_eq!(
        session_usage2["cost"], session_usage["cost"],
        "replay usage cost must be deterministic"
    );
}
