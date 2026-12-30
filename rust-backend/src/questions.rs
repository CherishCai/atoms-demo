//! 进行中提问卡片的应答注册表。
//!
//! 编排器发布 `kind=question` 卡片后按 `message_id` 注册一个 oneshot 通道并等待用户作答；
//! 前端通过 `POST /api/messages/{id}/answer` 提交回答，由本模块唤醒等待方。
//! 超时（倒计时结束）或通道被丢弃时，等待方按「已超时 / 默认选项」继续。

use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};

use tokio::sync::oneshot;

use crate::ask_user::AnswerItem;

/// 用户对提问卡片的回答类型。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AnswerKind {
    /// 选择预设选项（旧单问题卡片）。
    Option(String),
    /// 自定义文本（旧单问题卡片）。
    Custom(String),
    /// 主动跳过。
    Skip,
    /// 倒计时结束（自动继续默认选项）。
    Expired,
    /// 多问题卡片逐题答案。
    Answers(Vec<AnswerItem>),
}

#[derive(Debug, Clone)]
pub struct Answer {
    pub kind: AnswerKind,
}

struct PendingQuestion {
    sender: oneshot::Sender<Answer>,
    session_id: Option<String>,
}

type Registry = Mutex<HashMap<String, PendingQuestion>>;

fn registry() -> &'static Registry {
    static REGISTRY: OnceLock<Registry> = OnceLock::new();
    REGISTRY.get_or_init(|| Mutex::new(HashMap::new()))
}

/// 为指定会话的提问消息注册等待通道（用于按会话释放残留等待项）。
pub fn register_for_session(session_id: &str, question_id: &str) -> oneshot::Receiver<Answer> {
    let (tx, rx) = oneshot::channel();
    let mut map = registry().lock().unwrap_or_else(|e| e.into_inner());
    map.insert(
        question_id.to_string(),
        PendingQuestion {
            sender: tx,
            session_id: Some(session_id.to_string()),
        },
    );
    rx
}

/// 判断某条提问是否仍在等待作答。
pub fn is_waiting(question_id: &str) -> bool {
    let map = registry().lock().unwrap_or_else(|e| e.into_inner());
    map.contains_key(question_id)
}

/// 提交回答；返回 `false` 表示该提问不存在或已处理（超时 / 重复提交）。
pub fn answer(question_id: &str, answer: Answer) -> bool {
    let pending = {
        let mut map = registry().lock().unwrap_or_else(|e| e.into_inner());
        map.remove(question_id)
    };
    match pending {
        Some(pending) => pending.sender.send(answer).is_ok(),
        None => false,
    }
}

/// 清理未完成的等待（例如等待结束后移除残留项）。
pub fn cancel(question_id: &str) {
    let mut map = registry().lock().unwrap_or_else(|e| e.into_inner());
    map.remove(question_id);
}

/// 释放指定会话的全部内存提问注册项，返回清理数量。
pub fn cancel_session(session_id: &str) -> usize {
    let mut map = registry().lock().unwrap_or_else(|e| e.into_inner());
    let before = map.len();
    map.retain(|_, pending| pending.session_id.as_deref() != Some(session_id));
    before - map.len()
}
