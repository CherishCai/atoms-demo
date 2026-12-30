//! 模型用量统计接口：会话级汇总与全局汇总（均受 `/api/*` 鉴权守卫保护）。

use axum::Json;
use axum::extract::{Path, State};

use crate::error::AppError;
use crate::models::{GlobalUsage, SessionUsage};
use crate::repo;
use crate::state::AppState;

/// `GET /api/sessions/{id}/usage`：返回会话级模型用量汇总（总计 + 按角色 / 模型明细）。
pub(super) async fn get_session_usage(
    State(st): State<AppState>,
    Path(id): Path<String>,
) -> Result<Json<SessionUsage>, AppError> {
    let _ = repo::get_session(&st.pool, &id).await?;
    Ok(Json(repo::summarize_session_usage(&st.pool, &id).await?))
}

/// `GET /api/usage`：返回全局模型用量汇总（总计 + 按角色 / 模型明细 + 会话 Top 列表 + 预算状态）。
/// 预算阈值来自配置（`LLM_BUDGET_TOKENS` / `LLM_BUDGET_COST_USD`，默认 0 不启用）。
pub(super) async fn get_global_usage(
    State(st): State<AppState>,
) -> Result<Json<GlobalUsage>, AppError> {
    Ok(Json(
        repo::summarize_global_usage_with_budget(
            &st.pool,
            st.config.llm_budget_tokens,
            st.config.llm_budget_cost_usd,
        )
        .await?,
    ))
}
