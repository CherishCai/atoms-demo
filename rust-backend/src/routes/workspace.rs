//! 会话级工作区快照（checkpoint）、写文件审批策略与审批决定接口。

use axum::Json;
use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use serde::Deserialize;

use crate::approvals::{self, ApprovalOutcome};
use crate::error::AppError;
use crate::models::{
    CheckpointDetail, CreateCheckpointRequest, ExecPolicy, RestoreCheckpointRequest,
    RestoreCheckpointResponse, UpdateExecPolicyRequest, UpdateWritePolicyRequest,
    WorkspaceCheckpoint, WriteApproval, WriteApprovalDecisionRequest, WriteApprovalPolicy,
};
use crate::orchestrator;
use crate::repo;
use crate::state::AppState;

// ===================== 工作区快照（checkpoint） =====================

/// `GET /api/sessions/{id}/checkpoints`：列出会话快照（最新在前，不含文件明细）。
pub(super) async fn list_checkpoints(
    State(st): State<AppState>,
    Path(id): Path<String>,
) -> Result<Json<Vec<WorkspaceCheckpoint>>, AppError> {
    let _ = repo::get_session(&st.pool, &id).await?;
    Ok(Json(repo::list_checkpoints(&st.pool, &id).await?))
}

/// `POST /api/sessions/{id}/checkpoints`：创建手动快照，请求体 `{ "reason"?: "..." }`。
pub(super) async fn create_checkpoint(
    State(st): State<AppState>,
    Path(id): Path<String>,
    payload: Option<Json<CreateCheckpointRequest>>,
) -> Result<(StatusCode, Json<WorkspaceCheckpoint>), AppError> {
    let _ = repo::get_session(&st.pool, &id).await?;
    let reason = payload
        .and_then(|Json(body)| body.reason)
        .map(|r| r.trim().to_string())
        .filter(|r| !r.is_empty())
        .unwrap_or_else(|| "手动快照".to_string());
    let checkpoint = repo::create_checkpoint(&st.pool, &id, "manual", &reason).await?;
    Ok((StatusCode::CREATED, Json(checkpoint)))
}

/// `GET /api/sessions/{id}/checkpoints/{cid}`：查看快照详情与文件清单（含正文）。
pub(super) async fn get_checkpoint(
    State(st): State<AppState>,
    Path((id, cid)): Path<(String, String)>,
) -> Result<Json<CheckpointDetail>, AppError> {
    let _ = repo::get_session(&st.pool, &id).await?;
    Ok(Json(
        repo::get_checkpoint_detail(&st.pool, &id, &cid).await?,
    ))
}

/// `DELETE /api/sessions/{id}/checkpoints/{cid}`：删除快照（文件明细级联删除）。
pub(super) async fn delete_checkpoint(
    State(st): State<AppState>,
    Path((id, cid)): Path<(String, String)>,
) -> Result<StatusCode, AppError> {
    let _ = repo::get_session(&st.pool, &id).await?;
    repo::delete_checkpoint(&st.pool, &id, &cid).await?;
    Ok(StatusCode::NO_CONTENT)
}

/// `POST /api/sessions/{id}/checkpoints/{cid}/restore`：恢复整个工作区到指定快照。
/// 请求体 `{ "prune_extra"?: true }`（默认 true：软删除快照之后新增的文件；false 保留）。
pub(super) async fn restore_checkpoint(
    State(st): State<AppState>,
    Path((id, cid)): Path<(String, String)>,
    payload: Option<Json<RestoreCheckpointRequest>>,
) -> Result<Json<RestoreCheckpointResponse>, AppError> {
    let _ = repo::get_session(&st.pool, &id).await?;
    // 与运行启动共享会话操作锁：持锁后重新检查活动运行并完成恢复，消除「检查时无运行、
    // 恢复途中新运行启动」的 TOCTOU 竞态。
    let _session_op_guard = orchestrator::acquire_session_op_lock(&id).await;
    if orchestrator::has_active_run(&id) {
        return Err(AppError::Conflict(
            "会话正在运行，无法恢复工作区快照".into(),
        ));
    }
    let body = payload.map(|Json(body)| body).unwrap_or_default();
    let response = repo::restore_checkpoint(&st.pool, &id, &cid, body.prune_extra).await?;
    Ok(Json(response))
}

// ===================== 写文件审批策略 =====================

/// `GET /api/sessions/{id}/write-policy`：读取会话写文件审批策略（默认 auto）。
pub(super) async fn get_write_policy(
    State(st): State<AppState>,
    Path(id): Path<String>,
) -> Result<Json<WriteApprovalPolicy>, AppError> {
    let _ = repo::get_session(&st.pool, &id).await?;
    let policy = repo::get_write_policy(&st.pool, &id).await?;
    Ok(Json(WriteApprovalPolicy {
        session_id: id,
        policy,
    }))
}

/// `PUT /api/sessions/{id}/write-policy`：更新会话写文件审批策略，请求体 `{ "policy": "auto"|"ask" }`。
pub(super) async fn update_write_policy(
    State(st): State<AppState>,
    Path(id): Path<String>,
    Json(body): Json<UpdateWritePolicyRequest>,
) -> Result<Json<WriteApprovalPolicy>, AppError> {
    let _ = repo::get_session(&st.pool, &id).await?;
    let policy = repo::set_write_policy(&st.pool, &id, &body.policy).await?;
    Ok(Json(WriteApprovalPolicy {
        session_id: id,
        policy,
    }))
}

// ===================== 命令执行前审批策略 =====================

/// `GET /api/sessions/{id}/exec-policy`：读取会话命令执行审批策略（默认 auto）。
pub(super) async fn get_exec_policy(
    State(st): State<AppState>,
    Path(id): Path<String>,
) -> Result<Json<ExecPolicy>, AppError> {
    let _ = repo::get_session(&st.pool, &id).await?;
    let policy = repo::get_exec_policy(&st.pool, &id).await?;
    Ok(Json(ExecPolicy {
        session_id: id,
        policy,
    }))
}

/// `PUT /api/sessions/{id}/exec-policy`：更新会话命令执行审批策略，请求体 `{ "policy": "auto"|"ask" }`。
pub(super) async fn update_exec_policy(
    State(st): State<AppState>,
    Path(id): Path<String>,
    Json(body): Json<UpdateExecPolicyRequest>,
) -> Result<Json<ExecPolicy>, AppError> {
    let _ = repo::get_session(&st.pool, &id).await?;
    let policy = repo::set_exec_policy(&st.pool, &id, &body.policy).await?;
    Ok(Json(ExecPolicy {
        session_id: id,
        policy,
    }))
}

// ===================== 写文件审批记录与决定 =====================

#[derive(Debug, Default, Deserialize)]
pub(super) struct ApprovalListQuery {
    status: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
pub(super) struct ApprovalAuditQuery {
    status: Option<String>,
    limit: Option<i64>,
}

/// `GET /api/approvals?status=pending&limit=50`：跨会话列出审批记录（设置页审计面板）。
pub(super) async fn list_all_write_approvals(
    State(st): State<AppState>,
    Query(q): Query<ApprovalAuditQuery>,
) -> Result<Json<Vec<WriteApproval>>, AppError> {
    let limit = q.limit.unwrap_or(50).clamp(1, 200);
    Ok(Json(
        repo::list_all_write_approvals(&st.pool, q.status.as_deref(), limit).await?,
    ))
}

/// `GET /api/sessions/{id}/approvals?status=pending`：列出会话审批记录（审计 / 刷新恢复）。
pub(super) async fn list_write_approvals(
    State(st): State<AppState>,
    Path(id): Path<String>,
    Query(q): Query<ApprovalListQuery>,
) -> Result<Json<Vec<WriteApproval>>, AppError> {
    let _ = repo::get_session(&st.pool, &id).await?;
    Ok(Json(
        repo::list_write_approvals(&st.pool, &id, q.status.as_deref()).await?,
    ))
}

/// `GET /api/approvals/{id}`：读取单条审批记录。
pub(super) async fn get_write_approval(
    State(st): State<AppState>,
    Path(id): Path<String>,
) -> Result<Json<WriteApproval>, AppError> {
    Ok(Json(repo::get_write_approval(&st.pool, &id).await?))
}

/// `POST /api/approvals/{id}`：提交审批决定 `{ "decision": "approve"|"reject", "reason"?: "..." }`。
pub(super) async fn decide_write_approval(
    State(st): State<AppState>,
    Path(id): Path<String>,
    Json(body): Json<WriteApprovalDecisionRequest>,
) -> Result<Json<WriteApproval>, AppError> {
    let current = repo::get_write_approval(&st.pool, &id).await?;
    if current.status != "pending" {
        return Err(AppError::Conflict(format!(
            "审批已处理（当前状态：{}）",
            current.status
        )));
    }
    let decision = body.decision.trim().to_ascii_lowercase();
    let approved = match decision.as_str() {
        "approve" | "approved" => true,
        "reject" | "rejected" => false,
        _ => {
            return Err(AppError::BadRequest(
                "decision must be approve | reject".into(),
            ));
        }
    };
    let reason = body.reason.unwrap_or_default().trim().to_string();
    let effective_reason = if approved { String::new() } else { reason };
    let outcome = ApprovalOutcome {
        approved,
        reason: Some(effective_reason.clone()),
    };
    if !approvals::decide(&id, outcome) {
        // 等待方已超时 / 取消 / 服务重启：由等待方负责落库终态，这里只返回冲突，
        // 避免与已收到决定的请求并发时把记录覆盖成 cancelled。
        return Err(AppError::Conflict("审批已失效或已处理".into()));
    }
    let status = if approved { "approved" } else { "rejected" };
    let settled =
        repo::settle_write_approval(&st.pool, &id, status, &effective_reason, "user").await?;
    let record = match settled {
        Some(record) => record,
        None => repo::get_write_approval(&st.pool, &id).await?,
    };
    Ok(Json(record))
}
