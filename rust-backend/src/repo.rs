use crate::error::AppError;

pub fn now_iso() -> String {
    chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

pub fn new_id(prefix: &str) -> String {
    format!("{prefix}_{}", uuid::Uuid::new_v4().simple())
}

const MAX_ID_LEN: usize = 64;
/// 自定义会话 id 作为预览静态资源的能力凭证，要求足够长度与字符多样性，避免 `demo` / `a` 等低熵值被猜测。
const MIN_SESSION_ID_LEN: usize = 12;
const MIN_SESSION_ID_DISTINCT_CHARS: usize = 6;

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
    if kind == "session" {
        let distinct = id.chars().collect::<std::collections::HashSet<_>>().len();
        if id.chars().count() < MIN_SESSION_ID_LEN || distinct < MIN_SESSION_ID_DISTINCT_CHARS {
            return Err(AppError::BadRequest(format!(
                "{kind} id 至少需要 {MIN_SESSION_ID_LEN} 个字符且包含至少 {MIN_SESSION_ID_DISTINCT_CHARS} 个不同字符"
            )));
        }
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
mod search;
mod session_summaries;
mod sessions;
mod steps;
mod tasks;
mod usage;

pub use agent_prompts::*;
pub use approvals::*;
pub use attachments::*;
pub use checkpoints::*;
pub use files::*;
pub use messages::*;
pub use projects::*;
pub use runs::*;
pub use search::*;
pub use session_summaries::*;
pub use sessions::*;
pub use steps::*;
pub use tasks::*;
pub use usage::*;
