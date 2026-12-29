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
    let (status, _, body) = send(
        app,
        req_json(
            Method::POST,
            "/api/projects",
            &json!({ "name": "分叉项目" }),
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
            &json!({ "project_id": pid, "title": title }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    (pid, str_field(&parse_json(&body), "id"))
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
