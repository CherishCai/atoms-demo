//! 会话生命周期集成测试：删除 / 中断与运行登记互斥、删除项目遇到新增会话时的竞态收敛、
//! PATCH 会话只改标题、文件创建路径规范化与拒绝。

mod common;

use std::time::Duration;

use axum::Router;
use axum::http::{Method, StatusCode};
use common::*;
use multiagent_backend::orchestrator;
use multiagent_backend::repo;
use serde_json::{Value, json};

async fn try_create_session(app: &Router, project_id: &str, title: &str) -> (StatusCode, Value) {
    let (status, _, body) = send(
        app,
        req_json(
            Method::POST,
            "/api/sessions",
            &json!({ "project_id": project_id, "title": title }),
        ),
    )
    .await;
    (status, parse_json(&body))
}

/// 创建会话并返回 id，失败时打印响应体便于定位。
async fn create_session(app: &Router, project_id: &str, title: &str) -> String {
    let (status, session) = try_create_session(app, project_id, title).await;
    assert_eq!(status, StatusCode::CREATED, "session={session}");
    str_field(&session, "id")
}

async fn get_session_status(app: &Router, sid: &str) -> (StatusCode, Value) {
    let (status, _, body) = send(app, req_get(&format!("/api/sessions/{sid}"))).await;
    (status, parse_json(&body))
}

/// 探测项目级操作锁是否被其他任务持有（用于等待删除项目进入持锁等待会话锁阶段）。
async fn project_lock_is_held(project_id: &str) -> bool {
    let key = format!("project:{project_id}");
    match tokio::time::timeout(
        Duration::from_millis(10),
        orchestrator::acquire_session_op_lock(&key),
    )
    .await
    {
        Ok(guard) => {
            drop(guard);
            false
        }
        Err(_) => true,
    }
}

#[tokio::test]
async fn patch_session_only_updates_title_and_rejects_status() {
    let t = new_app().await;
    let pid = create_project(&t.app, "状态机项目").await;
    let sid = create_session(&t.app, &pid, "状态机会话").await;

    // 仅标题：200 且 status 保持 idle。
    let (status, _, body) = send(
        &t.app,
        req_json(
            Method::PATCH,
            &format!("/api/sessions/{sid}"),
            &json!({ "title": "新标题" }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "body={body:?}");
    let updated = parse_json(&body);
    assert_eq!(updated["title"], "新标题");
    assert_eq!(updated["status"], "idle");

    // 携带非空 status（合法或非法值）都返回 400，且不修改标题与状态。
    for requested in ["running", "done", "idle", "bogus"] {
        let (status, _, body) = send(
            &t.app,
            req_json(
                Method::PATCH,
                &format!("/api/sessions/{sid}"),
                &json!({ "title": "不应生效", "status": requested }),
            ),
        )
        .await;
        assert_eq!(
            status,
            StatusCode::BAD_REQUEST,
            "status={requested} body={}",
            String::from_utf8_lossy(&body)
        );
        assert_eq!(parse_json(&body)["error"]["code"], "bad_request");
    }
    let (status, session) = get_session_status(&t.app, &sid).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(session["title"], "新标题");
    assert_eq!(session["status"], "idle");
}

#[tokio::test]
async fn delete_session_waits_for_session_op_lock() {
    let t = new_app().await;
    let pid = create_project(&t.app, "删除会话锁项目").await;
    let sid = create_session(&t.app, &pid, "删除会话锁").await;

    // 持有会话操作锁（模拟运行启动 / 其他生命周期操作）时，删除必须等待。
    let held = orchestrator::acquire_session_op_lock(&sid).await;
    let app = t.app.clone();
    let delete_sid = sid.clone();
    let mut task = tokio::spawn(async move {
        let (status, _, _) = send(&app, req_delete(&format!("/api/sessions/{delete_sid}"))).await;
        status
    });
    assert!(
        tokio::time::timeout(Duration::from_millis(100), &mut task)
            .await
            .is_err(),
        "delete should block on the session op lock"
    );
    let (status, _) = get_session_status(&t.app, &sid).await;
    assert_eq!(
        status,
        StatusCode::OK,
        "session must still exist while op lock is held"
    );

    drop(held);
    let status = tokio::time::timeout(Duration::from_secs(5), task)
        .await
        .expect("delete task should finish")
        .expect("delete task join");
    assert_eq!(status, StatusCode::NO_CONTENT);
    let (status, _) = get_session_status(&t.app, &sid).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn create_session_waits_for_delete_project_lock_and_cannot_insert_orphan() {
    let t = new_app().await;
    let pid = create_project(&t.app, "删项目竞态").await;
    let sid1 = create_session(&t.app, &pid, "已有会话").await;

    // 持有已有会话的操作锁，让删除项目在持有项目锁后停在获取会话锁阶段。
    let held = orchestrator::acquire_session_op_lock(&sid1).await;
    let app = t.app.clone();
    let delete_pid = pid.clone();
    let delete_task = tokio::spawn(async move {
        let (status, _, body) =
            send(&app, req_delete(&format!("/api/projects/{delete_pid}"))).await;
        (status, body)
    });
    assert!(
        wait_until(Duration::from_secs(5), || project_lock_is_held(&pid)).await,
        "project delete should acquire the project op lock and block on held session op lock"
    );
    assert!(
        !delete_task.is_finished(),
        "project delete should block on held session op lock"
    );

    // 并发新建会话：与删除项目共享项目级操作锁，必须等待删除完成后重查项目（404），
    // 不能在删除快照与事务之间插入孤儿会话。
    let app_for_create = t.app.clone();
    let create_pid = pid.clone();
    let mut create_task = tokio::spawn(async move {
        send(
            &app_for_create,
            req_json(
                Method::POST,
                "/api/sessions",
                &json!({ "project_id": create_pid, "title": "竞态新增会话" }),
            ),
        )
        .await
    });
    assert!(
        tokio::time::timeout(Duration::from_millis(100), &mut create_task)
            .await
            .is_err(),
        "create session should wait for the project op lock held by delete"
    );

    drop(held);
    let (status, body) = tokio::time::timeout(Duration::from_secs(10), delete_task)
        .await
        .expect("delete project task should finish")
        .expect("delete project task join");
    assert_eq!(
        status,
        StatusCode::NO_CONTENT,
        "body={}",
        String::from_utf8_lossy(&body)
    );

    let (create_status, _, create_body) = tokio::time::timeout(Duration::from_secs(5), create_task)
        .await
        .expect("create session task should finish after project lock released")
        .expect("create session task join");
    assert_eq!(
        create_status,
        StatusCode::NOT_FOUND,
        "create after project deletion should 404: {}",
        String::from_utf8_lossy(&create_body)
    );

    // 项目与原会话均已删除，数据库无残留会话行。
    let (status, _, _) = send(&t.app, req_get(&format!("/api/projects/{pid}"))).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let (status, _) = get_session_status(&t.app, &sid1).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let (count,): (i64,) = sqlx::query_as("SELECT COUNT(*) FROM sessions WHERE project_id = ?")
        .bind(&pid)
        .fetch_one(&t.pool)
        .await
        .expect("count remaining sessions");
    assert_eq!(
        count, 0,
        "no session rows should remain for deleted project"
    );
}

#[tokio::test]
async fn delete_project_waits_for_session_op_lock_and_conflicts_on_sandbox_lock() {
    let t = new_app().await;
    let pid = create_project(&t.app, "删除项目锁").await;
    let sid = create_session(&t.app, &pid, "项目会话").await;

    // 持有会话操作锁时，删除项目必须等待且不删除。
    let held = orchestrator::acquire_session_op_lock(&sid).await;
    let app = t.app.clone();
    let delete_pid = pid.clone();
    let delete_task = tokio::spawn(async move {
        let (status, _, _) = send(&app, req_delete(&format!("/api/projects/{delete_pid}"))).await;
        status
    });
    assert!(
        wait_until(Duration::from_secs(5), || project_lock_is_held(&pid)).await,
        "project delete should acquire the project op lock and block on held session op lock"
    );
    assert!(
        !delete_task.is_finished(),
        "project delete must wait while the session op lock is held"
    );
    let (status, _, _) = send(&t.app, req_get(&format!("/api/projects/{pid}"))).await;
    assert_eq!(
        status,
        StatusCode::OK,
        "project must not be deleted while op lock is held"
    );
    drop(held);
    let status = tokio::time::timeout(Duration::from_secs(5), delete_task)
        .await
        .expect("delete project task should finish")
        .expect("join");
    assert_eq!(status, StatusCode::NO_CONTENT);

    // 沙箱会话锁被占用时，删除项目返回 409 且不删除；释放后可正常删除。
    let pid2 = create_project(&t.app, "删除项目沙箱锁").await;
    let sid2 = create_session(&t.app, &pid2, "沙箱锁会话").await;
    let sandbox_guard = multiagent_backend::sandbox::acquire_session_lock(&sid2).await;
    let (status, _, _) = send(&t.app, req_delete(&format!("/api/projects/{pid2}"))).await;
    assert_eq!(status, StatusCode::CONFLICT);
    let (status, _, _) = send(&t.app, req_get(&format!("/api/projects/{pid2}"))).await;
    assert_eq!(status, StatusCode::OK);
    drop(sandbox_guard);
    let (status, _, _) = send(&t.app, req_delete(&format!("/api/projects/{pid2}"))).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
}

#[tokio::test]
async fn interrupt_fallback_recovery_holds_session_op_lock() {
    let t = new_app().await;
    let pid = create_project(&t.app, "中断回收项目").await;
    let sid = create_session(&t.app, &pid, "中断回收会话").await;

    // 模拟残留 running（没有活动运行）：中断应走兜底回收把状态复位为 idle。
    repo::set_session_status(&t.pool, &sid, "running")
        .await
        .expect("seed running status");

    // 持有会话操作锁（模拟并发运行启动登记）：兜底回收必须等待，不能与登记交错。
    let held = orchestrator::acquire_session_op_lock(&sid).await;
    let app = t.app.clone();
    let interrupt_sid = sid.clone();
    let mut interrupt_task = tokio::spawn(async move {
        let (status, _, _) = send(
            &app,
            req_json(
                Method::POST,
                &format!("/api/sessions/{interrupt_sid}/interrupt"),
                &json!({}),
            ),
        )
        .await;
        status
    });
    assert!(
        tokio::time::timeout(Duration::from_millis(100), &mut interrupt_task)
            .await
            .is_err(),
        "interrupt should block on the session op lock"
    );
    let (_, session) = get_session_status(&t.app, &sid).await;
    assert_eq!(
        session["status"], "running",
        "fallback recovery must wait for the session op lock"
    );

    drop(held);
    let status = tokio::time::timeout(Duration::from_secs(5), interrupt_task)
        .await
        .expect("interrupt task should finish")
        .expect("join");
    assert_eq!(status, StatusCode::NO_CONTENT);
    let (_, session) = get_session_status(&t.app, &sid).await;
    assert_eq!(session["status"], "idle");
}

#[tokio::test]
async fn interrupt_done_and_idle_sessions_preserve_status() {
    let t = new_app().await;
    let pid = create_project(&t.app, "中断状态保护项目").await;
    let sid = create_session(&t.app, &pid, "中断状态保护会话").await;

    // 默认 idle：中断无活动运行的 idle 会话保持 idle。
    let (status, _, _) = send(
        &t.app,
        req_json(
            Method::POST,
            &format!("/api/sessions/{sid}/interrupt"),
            &json!({}),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    let (_, session) = get_session_status(&t.app, &sid).await;
    assert_eq!(session["status"], "idle");

    // 已完成（done）会话：中断不得把状态回退为 idle。
    repo::set_session_status(&t.pool, &sid, "done")
        .await
        .expect("seed done status");
    let (status, _, _) = send(
        &t.app,
        req_json(
            Method::POST,
            &format!("/api/sessions/{sid}/interrupt"),
            &json!({}),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    let (_, session) = get_session_status(&t.app, &sid).await;
    assert_eq!(
        session["status"], "done",
        "interrupting a finished session must not regress it to idle"
    );
}
