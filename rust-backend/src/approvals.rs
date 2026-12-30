//! Agent 写文件前审批的挂起注册表：编排器发布待审批记录后按审批 id 注册 oneshot 通道并等待；
//! 前端通过 `POST /api/approvals/{id}` 提交决定，由本模块唤醒等待方。
//!
//! 与 `questions.rs` 相同为进程内临时状态；审批记录本身持久化在 `write_approvals` 表，
//! 超时 / 取消 / 服务关闭或重启恢复时由等待方 / 路由 / 恢复流程清理并落库终态。

use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};

use tokio::sync::oneshot;

/// 用户对写文件审批的决定。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ApprovalOutcome {
    pub approved: bool,
    pub reason: Option<String>,
}

type Registry = Mutex<HashMap<String, oneshot::Sender<ApprovalOutcome>>>;

fn registry() -> &'static Registry {
    static REGISTRY: OnceLock<Registry> = OnceLock::new();
    REGISTRY.get_or_init(|| Mutex::new(HashMap::new()))
}

/// 为一条待审批记录注册等待通道。
pub fn register(approval_id: &str) -> oneshot::Receiver<ApprovalOutcome> {
    let (tx, rx) = oneshot::channel();
    let mut map = registry().lock().unwrap_or_else(|e| e.into_inner());
    map.insert(approval_id.to_string(), tx);
    rx
}

/// 判断某条审批是否仍在等待决定。
pub fn is_pending(approval_id: &str) -> bool {
    let map = registry().lock().unwrap_or_else(|e| e.into_inner());
    map.contains_key(approval_id)
}

/// 提交审批决定；返回 `false` 表示该审批不存在、已处理或等待方已退出。
pub fn decide(approval_id: &str, outcome: ApprovalOutcome) -> bool {
    let sender = {
        let mut map = registry().lock().unwrap_or_else(|e| e.into_inner());
        map.remove(approval_id)
    };
    match sender {
        Some(tx) => tx.send(outcome).is_ok(),
        None => false,
    }
}

/// 取消 / 清理未完成的等待；返回 `true` 表示调用前该审批仍在等待（调用方成功抢占终态）。
pub fn cancel(approval_id: &str) -> bool {
    let mut map = registry().lock().unwrap_or_else(|e| e.into_inner());
    map.remove(approval_id).is_some()
}

/// 释放全部内存待审批注册项（启动恢复 / 服务重启时清理进程内残留），返回清理数量。
pub fn cancel_all() -> usize {
    let mut map = registry().lock().unwrap_or_else(|e| e.into_inner());
    let count = map.len();
    map.clear();
    count
}

/// 挂起审批的 Drop 守卫：等待 future 被取消 / panic 时自动移除注册项，
/// 避免 `is_pending` 残留永久挂起。
pub struct PendingGuard {
    approval_id: String,
}

impl PendingGuard {
    pub fn new(approval_id: &str) -> Self {
        Self {
            approval_id: approval_id.to_string(),
        }
    }
}

impl Drop for PendingGuard {
    fn drop(&mut self) {
        cancel(&self.approval_id);
    }
}
