use crate::error::AppError;

pub fn now_iso() -> String {
    chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

pub fn new_id(prefix: &str) -> String {
    format!("{prefix}_{}", uuid::Uuid::new_v4().simple())
}

const MAX_ID_LEN: usize = 64;

pub(super) fn validate_custom_id(id: &str, kind: &str) -> Result<(), AppError> {
    if id.is_empty()
        || id.len() > MAX_ID_LEN
        || !id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
    {
        return Err(AppError::BadRequest(format!(
            "{kind} id 只能包含字母、数字、下划线和连字符，且长度不超过 {MAX_ID_LEN}"
        )));
    }
    Ok(())
}

/// 按 UTF-8 字节长度估算文件体积，与前端 `byteLength` 一致。
pub fn byte_len(text: &str) -> i64 {
    text.len() as i64
}

mod agent_prompts;
mod approvals;
mod attachments;
mod checkpoints;
mod files;
mod messages;
mod projects;
mod runs;
mod session_summaries;
mod sessions;
mod steps;
mod tasks;

pub use agent_prompts::*;
pub use approvals::*;
pub use attachments::*;
pub use checkpoints::*;
pub use files::*;
pub use messages::*;
pub use projects::*;
pub use runs::*;
pub use session_summaries::*;
pub use sessions::*;
pub use steps::*;
pub use tasks::*;
