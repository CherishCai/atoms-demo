//! 会话分叉集成测试：基础分叉（消息 / 任务 / 步骤 / 文件 / 初始 fork 版本与 id 映射）、
//! 按消息截断、按快照文件恢复、可选请求体、404 与非法输入校验。

mod common;

use axum::body::Body;
use axum::http::{Method, Request, StatusCode};
use common::*;
use multiagent_backend::models::ProcessStep;
use multiagent_backend::repo;
use serde_json::{Value, json};

async fn setup_session(app: &axum::Router, title: &str) -> (String, String) {
    create_project_and_session(app, "分叉项目", title).await
}

async fn create_message(app: &axum::Router, sid: &str, body: &Value) -> String {
    let (status, _, resp) = send(
        app,
        req_json(Method::POST, &format!("/api/sessions/{sid}/messages"), body),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "create message: {resp:?}");
    str_field(&parse_json(&resp), "id")
}

async fn create_task(app: &axum::Router, sid: &str, title: &str) -> String {
    let (status, _, body) = send(
        app,
        req_json(
            Method::POST,
            &format!("/api/sessions/{sid}/tasks"),
            &json!({ "title": title, "assignee_agent_id": "coder" }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "create task: {body:?}");
    str_field(&parse_json(&body), "id")
}

async fn create_file(
    app: &axum::Router,
    sid: &str,
    path: &str,
    content: &str,
    task_id: Option<&str>,
) -> String {
    let name = path.rsplit('/').next().unwrap_or(path);
    let mut body = json!({ "name": name, "path": path, "content": content });
    if let Some(task_id) = task_id {
        body["task_id"] = json!(task_id);
    }
    let (status, _, resp) = send(
        app,
        req_json(Method::POST, &format!("/api/sessions/{sid}/files"), &body),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "create file: {resp:?}");
    str_field(&parse_json(&resp), "id")
}

async fn create_checkpoint(app: &axum::Router, sid: &str, reason: &str) -> String {
    let (status, _, body) = send(
        app,
        req_json(
            Method::POST,
            &format!("/api/sessions/{sid}/checkpoints"),
            &json!({ "reason": reason }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "checkpoint: {body:?}");
    str_field(&parse_json(&body), "id")
}

async fn restore_checkpoint(app: &axum::Router, sid: &str, cp_id: &str) {
    let (status, _, body) = send(
        app,
        req_json(
            Method::POST,
            &format!("/api/sessions/{sid}/checkpoints/{cp_id}/restore"),
            &json!({}),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "restore: {body:?}");
}

async fn fork_session(app: &axum::Router, sid: &str, body: Option<&Value>) -> (StatusCode, Value) {
    let req = match body {
        Some(body) => req_json(Method::POST, &format!("/api/sessions/{sid}/fork"), body),
        None => Request::builder()
            .method(Method::POST)
            .uri(format!("/api/sessions/{sid}/fork"))
            .body(Body::empty())
            .expect("fork request without body"),
    };
    let (status, _, resp) = send(app, req).await;
    (status, parse_json(&resp))
}

async fn list_json(app: &axum::Router, uri: &str) -> Value {
    let (status, _, body) = send(app, req_get(uri)).await;
    assert_eq!(status, StatusCode::OK, "GET {uri}: {body:?}");
    parse_json(&body)
}

#[tokio::test]
async fn fork_copies_messages_tasks_steps_files_and_fork_versions() {
    let t = new_app().await;
    let (pid, sid) = setup_session(&t.app, "原始会话").await;

    let task_id = create_task(&t.app, &sid, "实现登录接口").await;
    repo::insert_step(
        &t.pool,
        &ProcessStep {
            id: repo::new_id("stp"),
            session_id: sid.clone(),
            seq: 1,
            key: "decompose".into(),
            title: "拆解需求".into(),
            detail: "拆成三个子任务".into(),
            agent_id: "lead".into(),
            status: "done".into(),
            created_at: "2026-01-01T00:00:00.000Z".into(),
            updated_at: "2026-01-01T00:00:00.000Z".into(),
        },
    )
    .await
    .expect("insert step");

    let msg1 = create_message(
        &t.app,
        &sid,
        &json!({ "role": "user", "content": "第一条需求" }),
    )
    .await;
    let msg2 = create_message(
        &t.app,
        &sid,
        &json!({
            "role": "agent",
            "agent_id": "lead",
            "content": "已拆解需求",
            "parent_ref": msg1,
            "task_ref": task_id,
        }),
    )
    .await;
    let _msg3 = create_message(
        &t.app,
        &sid,
        &json!({ "role": "user", "content": "继续推进" }),
    )
    .await;

    // 工作区：a.md / b.md 建立快照后修改 a.md 并新增 c.md，再恢复快照让 c.md 软删除。
    let a_id = create_file(&t.app, &sid, "docs/a.md", "# A v1\n", Some(&task_id)).await;
    let _b_id = create_file(&t.app, &sid, "docs/b.md", "# B\n", None).await;
    let cp_id = create_checkpoint(&t.app, &sid, "基线").await;
    let (status, _, _) = send(
        &t.app,
        req_json(
            Method::PATCH,
            &format!("/api/files/{a_id}"),
            &json!({ "content": "# A v2\n" }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let c_id = create_file(&t.app, &sid, "docs/c.md", "# C\n", None).await;
    restore_checkpoint(&t.app, &sid, &cp_id).await;
    let source_files = list_json(&t.app, &format!("/api/sessions/{sid}/files")).await;
    assert_eq!(source_files.as_array().unwrap().len(), 2);
    assert!(
        source_files
            .as_array()
            .unwrap()
            .iter()
            .all(|f| f["id"] != c_id)
    );

    // 无请求体分叉（可选 body）。
    let (status, target) = fork_session(&t.app, &sid, None).await;
    assert_eq!(status, StatusCode::CREATED, "fork: {target}");
    let new_sid = str_field(&target, "id");
    assert_ne!(new_sid, sid);
    assert_eq!(target["project_id"], pid);
    assert_eq!(target["title"], "原始会话 (副本)");
    assert_eq!(target["status"], "idle");

    // 消息：内容 / 顺序保留，id 重建，parent_ref 与 task_ref 映射到新 id。
    let target_messages = list_json(&t.app, &format!("/api/sessions/{new_sid}/messages")).await;
    let msgs = target_messages.as_array().unwrap();
    assert_eq!(msgs.len(), 3, "target messages: {target_messages}");
    for (i, m) in msgs.iter().enumerate() {
        assert_eq!(m["seq"], (i + 1) as i64);
        assert_eq!(m["session_id"], new_sid);
    }
    assert_eq!(msgs[0]["content"], "第一条需求");
    assert_eq!(msgs[1]["content"], "已拆解需求");
    assert_eq!(msgs[2]["content"], "继续推进");
    let new_msg1 = str_field(&msgs[0], "id");
    let new_msg2 = str_field(&msgs[1], "id");
    assert_ne!(new_msg1, msg1);
    assert_ne!(new_msg2, msg2);
    assert_eq!(msgs[1]["parent_ref"], new_msg1);

    // 任务：重建 id，标题与状态保留；消息 task_ref 与文件 task_id 映射到新任务 id。
    let target_tasks = list_json(&t.app, &format!("/api/sessions/{new_sid}/tasks")).await;
    let tasks = target_tasks.as_array().unwrap();
    assert_eq!(tasks.len(), 1);
    let new_task_id = str_field(&tasks[0], "id");
    assert_ne!(new_task_id, task_id);
    assert_eq!(tasks[0]["title"], "实现登录接口");
    assert_eq!(tasks[0]["status"], "pending");
    assert_eq!(msgs[1]["task_ref"], new_task_id);

    // 步骤：重建 id，保留顺序 / 内容 / 状态。
    let target_steps = list_json(&t.app, &format!("/api/sessions/{new_sid}/steps")).await;
    let steps = target_steps.as_array().unwrap();
    assert_eq!(steps.len(), 1);
    assert_eq!(steps[0]["key"], "decompose");
    assert_eq!(steps[0]["title"], "拆解需求");
    assert_eq!(steps[0]["status"], "done");
    assert_eq!(steps[0]["session_id"], new_sid);

    // 活跃文件：仅 2 个（不含已软删除的 c.md），重建 id，保留内容 / 路径与 task_id 映射。
    let target_files = list_json(&t.app, &format!("/api/sessions/{new_sid}/files")).await;
    let files = target_files.as_array().unwrap();
    assert_eq!(files.len(), 2, "target files: {target_files}");
    let paths: Vec<&str> = files.iter().filter_map(|f| f["path"].as_str()).collect();
    assert!(paths.contains(&"docs/a.md"));
    assert!(paths.contains(&"docs/b.md"));
    assert!(!paths.contains(&"docs/c.md"));
    let a_file = files.iter().find(|f| f["path"] == "docs/a.md").unwrap();
    assert_eq!(a_file["content"], "# A v1\n");
    assert_eq!(a_file["task_id"], new_task_id);
    let a_file_id = str_field(a_file, "id");
    assert_ne!(a_file_id, a_id);
    for file in files {
        let fid = str_field(file, "id");
        let versions = list_json(&t.app, &format!("/api/files/{fid}/versions")).await;
        let versions = versions.as_array().unwrap();
        assert_eq!(versions.len(), 1, "fork file initial version: {versions:?}");
        assert_eq!(versions[0]["source"], "fork");
        assert_eq!(versions[0]["version"], 1);
    }

    // 源会话保持不变。
    let source_messages = list_json(&t.app, &format!("/api/sessions/{sid}/messages")).await;
    assert_eq!(source_messages.as_array().unwrap().len(), 3);
    assert_eq!(source_messages.as_array().unwrap()[0]["id"], msg1);
}

#[tokio::test]
async fn fork_truncates_messages_by_up_to_message_id_and_maps_refs() {
    let t = new_app().await;
    let (_, sid) = setup_session(&t.app, "截断会话").await;
    let msg1 = create_message(
        &t.app,
        &sid,
        &json!({ "role": "user", "content": "第一轮" }),
    )
    .await;
    let msg2 = create_message(
        &t.app,
        &sid,
        &json!({
            "role": "agent",
            "agent_id": "lead",
            "content": "第二轮",
            "parent_ref": msg1,
        }),
    )
    .await;
    let _msg3 = create_message(
        &t.app,
        &sid,
        &json!({ "role": "user", "content": "第三轮" }),
    )
    .await;

    let (status, target) =
        fork_session(&t.app, &sid, Some(&json!({ "up_to_message_id": msg2 }))).await;
    assert_eq!(status, StatusCode::CREATED, "fork: {target}");
    let new_sid = str_field(&target, "id");
    let messages = list_json(&t.app, &format!("/api/sessions/{new_sid}/messages")).await;
    let msgs = messages.as_array().unwrap();
    assert_eq!(msgs.len(), 2, "messages={messages}");
    assert_eq!(msgs[1]["content"], "第二轮");
    assert_eq!(msgs[1]["parent_ref"], msgs[0]["id"]);
    assert_ne!(msgs[0]["id"], msg1);

    // 截断到第一条：仅保留 1 条消息。
    let (status, target) =
        fork_session(&t.app, &sid, Some(&json!({ "up_to_message_id": msg1 }))).await;
    assert_eq!(status, StatusCode::CREATED);
    let new_sid = str_field(&target, "id");
    let messages = list_json(&t.app, &format!("/api/sessions/{new_sid}/messages")).await;
    assert_eq!(messages.as_array().unwrap().len(), 1);
    assert_eq!(messages.as_array().unwrap()[0]["content"], "第一轮");

    // 不属于源会话的消息 id 返回 400。
    let (_, other_sid) = setup_session(&t.app, "其它会话").await;
    let other_msg = create_message(
        &t.app,
        &other_sid,
        &json!({ "role": "user", "content": "别的会话" }),
    )
    .await;
    let (status, body) = fork_session(
        &t.app,
        &sid,
        Some(&json!({ "up_to_message_id": other_msg })),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "body={body}");
    assert_eq!(body["error"]["code"], "bad_request");
}

#[tokio::test]
async fn fork_from_checkpoint_uses_snapshot_files_ignoring_current_files() {
    let t = new_app().await;
    let (_, sid) = setup_session(&t.app, "快照分叉会话").await;
    let a_id = create_file(&t.app, &sid, "src/a.txt", "a v1", None).await;
    create_file(&t.app, &sid, "src/b.txt", "b v1", None).await;
    let cp_id = create_checkpoint(&t.app, &sid, "发布点").await;
    // 快照之后修改 a、新增 extra：按快照分叉时都应被忽略。
    let (status, _, _) = send(
        &t.app,
        req_json(
            Method::PATCH,
            &format!("/api/files/{a_id}"),
            &json!({ "content": "a v2" }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    create_file(&t.app, &sid, "src/extra.txt", "extra", None).await;

    let (status, target) =
        fork_session(&t.app, &sid, Some(&json!({ "from_checkpoint_id": cp_id }))).await;
    assert_eq!(status, StatusCode::CREATED, "fork: {target}");
    let new_sid = str_field(&target, "id");
    let files = list_json(&t.app, &format!("/api/sessions/{new_sid}/files")).await;
    let files = files.as_array().unwrap();
    assert_eq!(files.len(), 2, "snapshot files: {files:?}");
    let a = files.iter().find(|f| f["path"] == "src/a.txt").unwrap();
    assert_eq!(a["content"], "a v1");
    assert!(files.iter().all(|f| f["path"] != "src/extra.txt"));
    for file in files {
        let fid = str_field(file, "id");
        let versions = list_json(&t.app, &format!("/api/files/{fid}/versions")).await;
        let versions = versions.as_array().unwrap();
        assert_eq!(versions.len(), 1);
        assert_eq!(versions[0]["source"], "fork");
    }

    // 源会话仍保持当前文件（a v2 + extra）。
    let source_files = list_json(&t.app, &format!("/api/sessions/{sid}/files")).await;
    assert_eq!(source_files.as_array().unwrap().len(), 3);

    // 快照属于其它会话：404。
    let (_, other_sid) = setup_session(&t.app, "其它会话").await;
    let other_cp = create_checkpoint(&t.app, &other_sid, "其它快照").await;
    let (status, body) = fork_session(
        &t.app,
        &sid,
        Some(&json!({ "from_checkpoint_id": other_cp })),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND, "body={body}");
    assert_eq!(body["error"]["code"], "not_found");
}

#[tokio::test]
async fn fork_normalizes_in_flight_states_and_preserves_timestamps() {
    let t = new_app().await;
    let (_, sid) = setup_session(&t.app, "运行中会话").await;

    // 任务 in_progress；步骤 in_progress（带固定时间戳验证分叉保留源记录时间）。
    let task_id = create_task(&t.app, &sid, "进行中任务").await;
    let (status, _, body) = send(
        &t.app,
        req_json(
            Method::PATCH,
            &format!("/api/tasks/{task_id}"),
            &json!({ "status": "in_progress" }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "update task: {body:?}");
    repo::insert_step(
        &t.pool,
        &ProcessStep {
            id: repo::new_id("stp"),
            session_id: sid.clone(),
            seq: 1,
            key: "execute".into(),
            title: "执行中步骤".into(),
            detail: "进行中".into(),
            agent_id: "coder".into(),
            status: "in_progress".into(),
            created_at: "2026-02-02T01:02:03.000Z".into(),
            updated_at: "2026-02-02T04:05:06.000Z".into(),
        },
    )
    .await
    .expect("insert step");

    // 消息：提问 waiting + 工具 awaiting_approval / running + 分段内嵌工具，随后置为 streaming。
    let msg_id = create_message(
        &t.app,
        &sid,
        &json!({
            "role": "agent",
            "agent_id": "lead",
            "content": "等待提问与工具完成",
            "kind": "question",
            "question": { "prompt": "选择方案？", "options": [], "status": "waiting" },
            "tools": [
                { "id": "tool_a", "name": "write_file", "action": "写文件", "target": "a.md", "status": "awaiting_approval", "started_at": "2026-01-01T00:00:00.000Z" },
                { "id": "tool_b", "name": "read_file", "action": "读文件", "target": "b.md", "status": "running", "started_at": "2026-01-01T00:00:00.000Z" },
                { "id": "tool_c", "name": "read_file", "action": "读文件", "target": "c.md", "status": "done", "started_at": "2026-01-01T00:00:00.000Z" }
            ],
            "segments": [
                { "id": "seg_1", "type": "tool", "tool": { "id": "tool_a", "name": "write_file", "action": "写文件", "target": "a.md", "status": "awaiting_approval", "started_at": "2026-01-01T00:00:00.000Z" } }
            ]
        }),
    )
    .await;
    let (status, _, body) = send(
        &t.app,
        req_json(
            Method::PATCH,
            &format!("/api/messages/{msg_id}"),
            &json!({ "status": "streaming" }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "update message: {body:?}");

    let source_tasks = list_json(&t.app, &format!("/api/sessions/{sid}/tasks")).await;
    let source_task = &source_tasks.as_array().unwrap()[0];

    let (status, target) = fork_session(&t.app, &sid, None).await;
    assert_eq!(status, StatusCode::CREATED, "fork: {target}");
    let new_sid = str_field(&target, "id");

    // 消息 status streaming → done；question waiting → skipped；工具 running / awaiting_approval → error。
    let target_messages = list_json(&t.app, &format!("/api/sessions/{new_sid}/messages")).await;
    let msgs = target_messages.as_array().unwrap();
    assert_eq!(msgs.len(), 1, "messages={target_messages}");
    let msg = &msgs[0];
    assert_eq!(msg["status"], "done", "message={msg}");
    assert_eq!(msg["question"]["status"], "skipped", "message={msg}");
    let tools = msg["tools"].as_array().unwrap();
    assert_eq!(tools[0]["status"], "error", "tools={tools:?}");
    assert_eq!(tools[1]["status"], "error", "tools={tools:?}");
    assert_eq!(tools[2]["status"], "done", "tools={tools:?}");
    let segments = msg["segments"].as_array().unwrap();
    assert_eq!(
        segments[0]["tool"]["status"], "error",
        "segments={segments:?}"
    );

    // 任务 in_progress → pending 且保留源记录时间戳。
    let target_tasks = list_json(&t.app, &format!("/api/sessions/{new_sid}/tasks")).await;
    let task = &target_tasks.as_array().unwrap()[0];
    assert_eq!(task["status"], "pending", "task={task}");
    assert_eq!(task["created_at"], source_task["created_at"]);
    assert_eq!(task["updated_at"], source_task["updated_at"]);

    // 步骤 in_progress → pending 且保留源记录时间戳。
    let target_steps = list_json(&t.app, &format!("/api/sessions/{new_sid}/steps")).await;
    let step = &target_steps.as_array().unwrap()[0];
    assert_eq!(step["status"], "pending", "step={step}");
    assert_eq!(step["created_at"], "2026-02-02T01:02:03.000Z");
    assert_eq!(step["updated_at"], "2026-02-02T04:05:06.000Z");

    // 源会话在途状态保持不变。
    let source_messages = list_json(&t.app, &format!("/api/sessions/{sid}/messages")).await;
    let source_msg = &source_messages.as_array().unwrap()[0];
    assert_eq!(source_msg["status"], "streaming");
    assert_eq!(source_msg["question"]["status"], "waiting");
    assert_eq!(source_msg["tools"][0]["status"], "awaiting_approval");

    // 二次校验源任务状态仍为 in_progress。
    let source_tasks = list_json(&t.app, &format!("/api/sessions/{sid}/tasks")).await;
    assert_eq!(source_tasks.as_array().unwrap()[0]["status"], "in_progress");
}

#[tokio::test]
async fn fork_remaps_assignment_task_ref_and_clears_run_ref_and_normalizes_question_answers() {
    let t = new_app().await;
    let (_, sid) = setup_session(&t.app, "分叉归一化会话").await;
    let task_id = create_task(&t.app, &sid, "分叉任务").await;

    // 多问题等待卡片：分叉后 skipped 且补齐 answers: []；消息 run_ref 指向源会话运行。
    let _question_msg = create_message(
        &t.app,
        &sid,
        &json!({
            "role": "agent",
            "agent_id": "lead",
            "content": "请回答问题",
            "kind": "question",
            "run_ref": "run_source",
            "question": {
                "status": "waiting",
                "questions": [{ "id": "q1", "question": "目标平台？", "options": [] }],
                "answers": []
            }
        }),
    )
    .await;
    // 指派卡片：assignment.task_ref 指向源任务；另有一条未知任务引用。
    let _assignment_msg = create_message(
        &t.app,
        &sid,
        &json!({
            "role": "agent",
            "agent_id": "lead",
            "content": "指派给 coder",
            "kind": "assignment",
            "task_ref": task_id,
            "run_ref": "run_source",
            "assignment": {
                "from": "lead",
                "to": "coder",
                "title": "实现",
                "detail": "实现任务",
                "task_ref": task_id,
                "status": "accepted"
            }
        }),
    )
    .await;
    let _unknown_assignment_msg = create_message(
        &t.app,
        &sid,
        &json!({
            "role": "agent",
            "agent_id": "lead",
            "content": "未知任务引用",
            "kind": "assignment",
            "assignment": {
                "from": "lead",
                "to": "coder",
                "title": "未知",
                "detail": "未知任务",
                "task_ref": "tsk_unknown",
                "status": "pending"
            }
        }),
    )
    .await;

    let (status, target) = fork_session(&t.app, &sid, None).await;
    assert_eq!(status, StatusCode::CREATED, "fork: {target}");
    let new_sid = str_field(&target, "id");

    let target_tasks = list_json(&t.app, &format!("/api/sessions/{new_sid}/tasks")).await;
    let new_task_id = str_field(&target_tasks.as_array().unwrap()[0], "id");
    assert_ne!(new_task_id, task_id);

    let target_messages = list_json(&t.app, &format!("/api/sessions/{new_sid}/messages")).await;
    let msgs = target_messages.as_array().unwrap();
    assert_eq!(msgs.len(), 3, "messages={target_messages}");

    // run_ref 不随分叉复制（无运行记录映射）。
    assert!(msgs[0]["run_ref"].is_null(), "question msg={}", msgs[0]);
    assert_eq!(msgs[0]["question"]["status"], "skipped");
    assert_eq!(msgs[0]["question"]["answers"], json!([]));

    assert!(msgs[1]["run_ref"].is_null(), "assignment msg={}", msgs[1]);
    assert_eq!(msgs[1]["task_ref"], new_task_id);
    assert_eq!(msgs[1]["assignment"]["task_ref"], new_task_id);
    assert_eq!(msgs[1]["assignment"]["status"], "accepted");

    // 未知任务引用映射为 None。
    assert!(
        msgs[2]["assignment"]["task_ref"].is_null(),
        "msg={}",
        msgs[2]
    );

    // 源消息保持原有 run_ref 与 task_ref。
    let source_messages = list_json(&t.app, &format!("/api/sessions/{sid}/messages")).await;
    let source_msgs = source_messages.as_array().unwrap();
    assert_eq!(source_msgs[0]["run_ref"], "run_source");
    assert_eq!(source_msgs[1]["assignment"]["task_ref"], task_id);
}

#[tokio::test]
async fn fork_requires_authentication_when_token_enabled() {
    let mut config = test_config();
    config.api_token = Some("fork-secret".to_string());
    let t = new_app_with_config(config).await;

    let (status, _, _) = send(
        &t.app,
        req_json(Method::POST, "/api/sessions/ses_any/fork", &json!({})),
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);

    let req = Request::builder()
        .method(Method::POST)
        .uri("/api/sessions/ses_any/fork")
        .header("authorization", "Bearer fork-secret")
        .header("content-type", "application/json")
        .body(Body::from("{}"))
        .expect("auth fork request");
    let (status, _, body) = send(&t.app, req).await;
    // 通过鉴权后进入业务校验：源会话不存在返回 404。
    assert_eq!(
        status,
        StatusCode::NOT_FOUND,
        "body={}",
        String::from_utf8_lossy(&body)
    );
    assert_eq!(parse_json(&body)["error"]["code"], "not_found");
}

#[tokio::test]
async fn fork_returns_404_for_missing_source_and_truncates_long_title() {
    let t = new_app().await;
    let (status, body) = fork_session(&t.app, "ses_missing_fork_source", Some(&json!({}))).await;
    assert_eq!(status, StatusCode::NOT_FOUND, "body={body}");
    assert_eq!(body["error"]["code"], "not_found");

    let long_title = "很长的标题".repeat(60);
    let (_, sid) = setup_session(&t.app, &long_title).await;
    let (status, target) = fork_session(&t.app, &sid, Some(&json!({}))).await;
    assert_eq!(status, StatusCode::CREATED, "fork: {target}");
    let title = target["title"].as_str().unwrap();
    assert!(
        title.chars().count() <= 200,
        "title len={}",
        title.chars().count()
    );
    assert!(title.ends_with(" (副本)"));
}
