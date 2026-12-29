use axum::Json;
use axum::extract::State;
use serde_json::{Value, json};

use crate::error::AppError;
use crate::state::AppState;

/// `GET /api/metrics`：供监控 / 运维采集的轻量运行指标（受访问令牌保护，不在公开端点白名单内）。
///
/// 返回服务版本、运行时长、全局活跃协作会话与沙箱后台任务计数及其配置上限、
/// 当前模型模式（`llm` / `mock`）、沙箱运行时与基础数据表计数（数据库错误时返回 500 而非吞成 0）。
pub(super) async fn metrics(State(st): State<AppState>) -> Result<Json<Value>, AppError> {
    let (projects_total, sessions_total, messages_total, files_total) = tokio::try_join!(
        sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM projects").fetch_one(&st.pool),
        sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM sessions").fetch_one(&st.pool),
        sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM messages").fetch_one(&st.pool),
        sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM file_artifacts").fetch_one(&st.pool),
    )?;
    Ok(Json(json!({
        "service": "multiagent-backend",
        "version": env!("CARGO_PKG_VERSION"),
        "uptime_seconds": st.started_at.elapsed().as_secs(),
        "active_runs": crate::orchestrator::active_run_count(),
        "max_active_runs": st.config.max_active_runs,
        "active_sandbox_tasks": crate::sandbox::background_task_count(),
        "max_concurrent_sandbox_tasks": st.config.max_concurrent_sandbox_tasks,
        "llm_mode": if st.llm.is_some() { "llm" } else { "mock" },
        "sandbox_runtime": st.runtime.as_str(),
        "projects_total": projects_total,
        "sessions_total": sessions_total,
        "messages_total": messages_total,
        "files_total": files_total,
    })))
}
