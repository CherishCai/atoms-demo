mod common;
use common::test_pool;
use multiagent_backend::agent_history::build_agent_history;
use sqlx::SqlitePool;

const TS: &str = "2026-01-01T00:00:00.000Z";

async fn seed_session(pool: &SqlitePool) -> String {
    sqlx::query("INSERT INTO projects (id, name, description, created_at, updated_at) VALUES ('prj_1','p','',?,?)")
        .bind(TS).bind(TS).execute(pool).await.unwrap();
    sqlx::query("INSERT INTO sessions (id, project_id, title, status, created_at, updated_at) VALUES ('ses_1','prj_1','t','done',?,?)")
        .bind(TS).bind(TS).execute(pool).await.unwrap();
    sqlx::query("INSERT INTO messages (id, session_id, seq, role, content, status, created_at) VALUES ('m_u','ses_1',1,'user','做一个待办工具','done',?)")
        .bind(TS).execute(pool).await.unwrap();
    "ses_1".to_string()
}

async fn insert_task(pool: &SqlitePool, id: &str, seq: i64, role: &str, title: &str) {
    sqlx::query("INSERT INTO tasks (id, session_id, seq, title, description, assignee_agent_id, status, created_at, updated_at) VALUES (?, 'ses_1', ?, ?, ?, ?, 'done', ?, ?)")
        .bind(id).bind(seq).bind(title).bind(format!("{title}说明")).bind(role).bind(TS).bind(TS)
        .execute(pool).await.unwrap();
}

async fn insert_reply(
    pool: &SqlitePool,
    id: &str,
    seq: i64,
    role: &str,
    task_id: &str,
    text: &str,
) {
    sqlx::query("INSERT INTO messages (id, session_id, seq, role, agent_id, content, status, kind, task_ref, created_at) VALUES (?, 'ses_1', ?, 'agent', ?, ?, 'done', 'normal', ?, ?)")
        .bind(id).bind(seq).bind(role).bind(text).bind(task_id).bind(TS)
        .execute(pool).await.unwrap();
}

async fn insert_reply_with_status(
    pool: &SqlitePool,
    id: &str,
    seq: i64,
    role: &str,
    task_id: Option<&str>,
    text: &str,
    status: &str,
) {
    sqlx::query("INSERT INTO messages (id, session_id, seq, role, agent_id, content, status, kind, task_ref, created_at) VALUES (?, 'ses_1', ?, 'agent', ?, ?, ?, 'normal', ?, ?)")
        .bind(id).bind(seq).bind(role).bind(text).bind(status).bind(task_id).bind(TS)
        .execute(pool).await.unwrap();
}

async fn insert_file(pool: &SqlitePool, id: &str, task_id: &str, path: &str) {
    sqlx::query("INSERT INTO file_artifacts (id, session_id, task_id, agent_id, name, path, language, size_bytes, summary, content, status, created_at) VALUES (?, 'ses_1', ?, 'coder', ?, ?, 'python', 10, '待办脚本', '', 'done', ?)")
        .bind(id).bind(task_id).bind(path.rsplit('/').next().unwrap()).bind(path).bind(TS)
        .execute(pool).await.unwrap();
}

#[tokio::test]
async fn history_contains_only_target_role_tasks_and_messages() {
    let pool = test_pool().await;
    let sid = seed_session(&pool).await;
    insert_task(&pool, "tsk_r", 1, "research", "调研需求").await;
    insert_reply(&pool, "m_r", 2, "research", "tsk_r", "调研结论").await;
    insert_task(&pool, "tsk_c", 3, "coder", "实现脚本").await;
    insert_reply(&pool, "m_c", 4, "coder", "tsk_c", "实现 add/done").await;
    // 取消 / 中断产生的 error / streaming 部分回复以及未完成回复不注入历史。
    insert_reply_with_status(
        &pool,
        "m_c_err",
        5,
        "coder",
        Some("tsk_c"),
        "取消前的半截回复",
        "error",
    )
    .await;
    insert_reply_with_status(
        &pool,
        "m_c_stream",
        6,
        "coder",
        Some("tsk_c"),
        "仍在流式中的半截回复",
        "streaming",
    )
    .await;
    insert_reply_with_status(
        &pool,
        "m_c_loose_err",
        7,
        "coder",
        None,
        "未关联任务的错误回复",
        "error",
    )
    .await;
    insert_reply_with_status(
        &pool,
        "m_c_loose_stream",
        8,
        "coder",
        None,
        "未关联任务的流式回复",
        "streaming",
    )
    .await;
    insert_reply_with_status(
        &pool,
        "m_c_loose_done",
        9,
        "coder",
        None,
        "未关联任务的完成回复",
        "done",
    )
    .await;
    insert_file(&pool, "fil_c", "tsk_c", "scripts/todo.py").await;

    let coder = build_agent_history(&pool, &sid, "coder").await;
    assert!(coder.contains("用户原始需求") && coder.contains("做一个待办工具"));
    assert!(coder.contains("实现脚本") && coder.contains("实现 add/done"));
    assert!(coder.contains("scripts/todo.py"));
    assert!(coder.contains("未关联任务的完成回复"));
    assert!(!coder.contains("取消前的半截回复"));
    assert!(!coder.contains("仍在流式中的半截回复"));
    assert!(!coder.contains("未关联任务的错误回复"));
    assert!(!coder.contains("未关联任务的流式回复"));
    assert!(!coder.contains("调研结论"));

    let research = build_agent_history(&pool, &sid, "research").await;
    assert!(research.contains("调研结论"));
    assert!(!research.contains("实现 add/done"));
}
