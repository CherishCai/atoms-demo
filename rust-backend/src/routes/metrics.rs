use axum::Json;
use axum::extract::State;
use serde_json::{Value, json};

use crate::state::AppState;

/// `GET /api/metrics`：供监控 / 运维采集的轻量运行指标（受访问令牌保护，不在公开端点白名单内）。
///
/// 返回服务版本、运行时长、全局活跃协作会话与沙箱后台任务计数及其配置上限、
/// 当前模型模式（`llm` / `mock`）与沙箱运行时。
pub(super) async fn metrics(State(st): State<AppState>) -> Json<Value> {
    Json(json!({
        "service": "multiagent-backend",
        "version": env!("CARGO_PKG_VERSION"),
        "uptime_seconds": st.started_at.elapsed().as_secs(),
        "active_runs": crate::orchestrator::active_run_count(),
        "max_active_runs": st.config.max_active_runs,
        "active_sandbox_tasks": crate::sandbox::background_task_count(),
        "max_concurrent_sandbox_tasks": st.config.max_concurrent_sandbox_tasks,
        "llm_mode": if st.llm.is_some() { "llm" } else { "mock" },
        "sandbox_runtime": st.runtime.as_str(),
    }))
}
