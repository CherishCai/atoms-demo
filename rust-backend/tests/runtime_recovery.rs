//! 启动 / 退出阶段的残留运行记录回收测试（不依赖真实容器）。

mod common;

use common::test_pool;
use multiagent_backend::models::RunRecord;
use multiagent_backend::repo;
use sqlx::SqlitePool;

async fn seed_session(pool: &SqlitePool) -> String {
    let now = repo::now_iso();
    sqlx::query(
        "INSERT INTO projects (id, name, description, created_at, updated_at) VALUES ('prj_recovery', '恢复测试', '', ?, ?)",
    )
    .bind(&now)
    .bind(&now)
    .execute(pool)
    .await
    .expect("insert project");
    sqlx::query(
        "INSERT INTO sessions (id, project_id, title, status, created_at, updated_at) VALUES ('ses_recovery', 'prj_recovery', '恢复测试', 'idle', ?, ?)",
    )
    .bind(&now)
    .bind(&now)
    .execute(pool)
    .await
    .expect("insert session");
    "ses_recovery".to_string()
}

fn run_record(
    id: &str,
    session_id: &str,
    status: &str,
    exit_code: Option<i64>,
    finished_at: Option<&str>,
) -> RunRecord {
    RunRecord {
        id: id.to_string(),
        session_id: session_id.to_string(),
        file_id: None,
        command: "echo hi".to_string(),
        status: status.to_string(),
        output: String::new(),
        exit_code,
        container_id: None,
        runtime: "simulated".to_string(),
        created_at: "2025-01-01T00:00:00.000Z".to_string(),
        finished_at: finished_at.map(str::to_string),
    }
}

#[tokio::test]
async fn fail_stale_running_runs_reclaims_only_running_and_preserves_fields() {
    let pool = test_pool().await;
    let sid = seed_session(&pool).await;
    repo::insert_run(
        &pool,
        &run_record("run_stale_plain", &sid, "running", None, None),
    )
    .await
    .expect("insert stale running run");
    repo::insert_run(
        &pool,
        &run_record(
            "run_stale_partial",
            &sid,
            "running",
            Some(42),
            Some("2025-02-02T00:00:00.000Z"),
        ),
    )
    .await
    .expect("insert stale running run with existing fields");
    repo::insert_run(
        &pool,
        &run_record(
            "run_success",
            &sid,
            "success",
            Some(0),
            Some("2025-03-03T00:00:00.000Z"),
        ),
    )
    .await
    .expect("insert success run");
    repo::insert_run(
        &pool,
        &run_record(
            "run_failed",
            &sid,
            "failed",
            Some(1),
            Some("2025-04-04T00:00:00.000Z"),
        ),
    )
    .await
    .expect("insert failed run");

    let before = repo::now_iso();
    let changed = repo::fail_stale_running_runs(&pool)
        .await
        .expect("recover stale runs");
    assert_eq!(changed, 2, "only running records should be updated");

    let runs = repo::list_runs(&pool, &sid).await.expect("list runs");
    let find = |id: &str| {
        runs.iter()
            .find(|run| run.id == id)
            .unwrap_or_else(|| panic!("missing run {id}"))
    };

    let plain = find("run_stale_plain");
    assert_eq!(plain.status, "failed");
    assert_eq!(plain.exit_code, Some(130));
    let plain_finished = plain.finished_at.as_deref().expect("finished_at filled");
    assert!(
        plain_finished >= before.as_str(),
        "finished_at should be recovery time: {plain_finished} vs {before}"
    );

    let partial = find("run_stale_partial");
    assert_eq!(partial.status, "failed");
    assert_eq!(partial.exit_code, Some(42), "existing exit_code preserved");
    assert_eq!(
        partial.finished_at.as_deref(),
        Some("2025-02-02T00:00:00.000Z"),
        "existing finished_at preserved"
    );

    let success = find("run_success");
    assert_eq!(success.status, "success");
    assert_eq!(success.exit_code, Some(0));
    assert_eq!(
        success.finished_at.as_deref(),
        Some("2025-03-03T00:00:00.000Z")
    );

    let failed = find("run_failed");
    assert_eq!(failed.status, "failed");
    assert_eq!(failed.exit_code, Some(1));
    assert_eq!(
        failed.finished_at.as_deref(),
        Some("2025-04-04T00:00:00.000Z")
    );

    // 幂等：没有 running 记录时返回 0，不再影响其他记录。
    assert_eq!(
        repo::fail_stale_running_runs(&pool)
            .await
            .expect("second recovery"),
        0
    );
}
