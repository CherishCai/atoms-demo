use axum::Json;
use axum::extract::State;
use serde_json::{Map, Value, json};

use crate::error::AppError;
use crate::state::AppState;

/// 将预算状态按键名前缀 `budget_` 扁平展开写入指标 map（字段名与值保持既有契约）。
fn insert_budget_fields(metrics: &mut Map<String, Value>, budget: &crate::models::UsageBudget) {
    match serde_json::to_value(budget) {
        Ok(Value::Object(fields)) => {
            for (key, value) in fields {
                metrics.insert(format!("budget_{key}"), value);
            }
        }
        Ok(_) => tracing::warn!("序列化用量预算状态失败：结果不是 JSON 对象"),
        Err(err) => tracing::warn!("序列化用量预算状态失败：{err}"),
    }
}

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
    let (usage_tokens_total, usage_cost_total, usage_calls_total) =
        crate::repo::summarize_usage_totals(&st.pool).await?;
    let budget = crate::repo::evaluate_usage_budget(
        usage_tokens_total,
        usage_cost_total,
        st.config.llm_budget_tokens,
        st.config.llm_budget_cost_usd,
    );
    let mut metrics = json!({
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
        "usage_tokens_total": usage_tokens_total,
        "usage_cost_total": usage_cost_total,
        "usage_calls_total": usage_calls_total,
    });
    if let Some(map) = metrics.as_object_mut() {
        insert_budget_fields(map, &budget);
    }
    Ok(Json(metrics))
}
