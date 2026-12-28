use sqlx::SqlitePool;

use crate::error::AppError;
use crate::models::{CreateMessage, Message, UpdateMessage};

use super::sessions::get_session;
use super::{new_id, now_iso};

// ===================== Messages =====================

pub async fn list_messages(pool: &SqlitePool, session_id: &str) -> Result<Vec<Message>, AppError> {
    let mut rows = sqlx::query_as::<_, Message>(
        "SELECT id, session_id, seq, role, agent_id, content, status, kind, task_ref, run_ref, question, assignment, tools, segments, parent_ref, created_at \
         FROM messages WHERE session_id = ? ORDER BY seq ASC",
    )
    .bind(session_id)
    .fetch_all(pool)
    .await?;
    // 内嵌每条消息的附件元数据（按消息 id 关联），供时间线展示与后续上下文引用。
    super::populate_message_attachments(pool, &mut rows).await?;
    Ok(rows)
}

pub async fn get_message(pool: &SqlitePool, id: &str) -> Result<Message, AppError> {
    let mut message = sqlx::query_as::<_, Message>(
        "SELECT id, session_id, seq, role, agent_id, content, status, kind, task_ref, run_ref, question, assignment, tools, segments, parent_ref, created_at \
         FROM messages WHERE id = ?",
    )
    .bind(id)
    .fetch_optional(pool)
    .await?
    .ok_or_else(|| AppError::NotFound(format!("message {id} not found")))?;
    super::populate_one_message_attachments(pool, &mut message).await?;
    Ok(message)
}

/// 把可选的 JSON 字段序列化为文本，供 SQLite 的 TEXT 列写入。
fn json_text(value: Option<&serde_json::Value>, field: &str) -> Result<Option<String>, AppError> {
    value
        .map(serde_json::to_string)
        .transpose()
        .map_err(|e| AppError::internal(format!("serialize {field}: {e}")))
}

async fn insert_message_on(
    conn: &mut sqlx::SqliteConnection,
    message: &Message,
) -> Result<(), AppError> {
    sqlx::query(
        "INSERT INTO messages (id, session_id, seq, role, agent_id, content, status, kind, task_ref, run_ref, question, assignment, tools, segments, parent_ref, created_at) \
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(&message.id)
    .bind(&message.session_id)
    .bind(message.seq)
    .bind(&message.role)
    .bind(&message.agent_id)
    .bind(&message.content)
    .bind(&message.status)
    .bind(&message.kind)
    .bind(&message.task_ref)
    .bind(&message.run_ref)
    .bind(json_text(message.question.as_ref(), "question")?)
    .bind(json_text(message.assignment.as_ref(), "assignment")?)
    .bind(json_text(message.tools.as_ref(), "tools")?)
    .bind(json_text(message.segments.as_ref(), "segments")?)
    .bind(&message.parent_ref)
    .bind(&message.created_at)
    .execute(&mut *conn)
    .await?;
    Ok(())
}

pub async fn insert_message(pool: &SqlitePool, message: &Message) -> Result<(), AppError> {
    let mut conn = pool.acquire().await?;
    insert_message_on(&mut conn, message).await
}

/// 在单个写事务内分配 `seq` 并插入消息，避免并发写入产生重复序号。
pub async fn insert_message_next_seq(
    pool: &SqlitePool,
    message: &mut Message,
) -> Result<(), AppError> {
    // BEGIN IMMEDIATE 在事务开始即取得写锁，配合 SQLite busy_timeout 串行化并发分配的 MAX(seq) + INSERT，
    // 避免并发子 Agent 创建消息时两个连接读到相同 MAX(seq) 触发唯一索引冲突。
    // 同时保证新 seq 不低于对话摘要覆盖游标：删除尾部消息后 MAX(seq) 可能回落，若复用游标以内的 seq
    // 会让新消息被摘要游标过滤掉（追问历史与增量摘要静默丢失）。
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    let (max, covered): (Option<i64>, Option<i64>) = sqlx::query_as(
        "SELECT (SELECT MAX(seq) FROM messages WHERE session_id = ?), \
         (SELECT CAST(covered_upto AS INTEGER) FROM session_summaries \
          WHERE session_id = ? AND scope = 'dialog')",
    )
    .bind(&message.session_id)
    .bind(&message.session_id)
    .fetch_one(&mut *tx)
    .await?;
    message.seq = max.unwrap_or(0).max(covered.unwrap_or(0)).max(0) + 1;
    insert_message_on(&mut tx, message).await?;
    tx.commit().await?;
    Ok(())
}

pub async fn create_message(
    pool: &SqlitePool,
    session_id: &str,
    input: CreateMessage,
) -> Result<Message, AppError> {
    let _ = get_session(pool, session_id).await?;
    if !matches!(input.role.as_str(), "user" | "agent" | "system") {
        return Err(AppError::BadRequest(
            "role must be user | agent | system".into(),
        ));
    }
    let mut message = Message {
        id: new_id("msg"),
        session_id: session_id.to_string(),
        seq: 0,
        role: input.role,
        agent_id: input.agent_id,
        content: input.content,
        status: "done".to_string(),
        kind: input.kind,
        task_ref: input.task_ref,
        run_ref: input.run_ref,
        question: input.question,
        assignment: input.assignment,
        tools: input.tools,
        segments: input.segments,
        parent_ref: input.parent_ref,
        created_at: now_iso(),
        attachments: Vec::new(),
    };
    insert_message_next_seq(pool, &mut message).await?;
    Ok(message)
}

pub async fn update_message(
    pool: &SqlitePool,
    id: &str,
    input: UpdateMessage,
) -> Result<Message, AppError> {
    let current = get_message(pool, id).await?;
    let content_changed = input.content.is_some();
    let content = input.content.unwrap_or(current.content);
    let status = input.status.unwrap_or(current.status);
    if !matches!(status.as_str(), "streaming" | "done" | "error") {
        return Err(AppError::BadRequest(
            "status must be streaming | done | error".into(),
        ));
    }
    let kind = input.kind.or(current.kind);
    let question = match input.question {
        Some(q) => Some(q),
        None => current.question,
    };
    let assignment = match input.assignment {
        Some(a) => Some(a),
        None => current.assignment,
    };
    let tools = match input.tools {
        Some(t) => Some(t),
        None => current.tools,
    };
    let segments = match input.segments {
        Some(s) => Some(s),
        None if content_changed => None,
        None => current.segments,
    };
    let parent_ref = input.parent_ref.or(current.parent_ref);
    sqlx::query(
        "UPDATE messages SET content = ?, status = ?, kind = ?, question = ?, assignment = ?, tools = ?, segments = ?, parent_ref = ? WHERE id = ?",
    )
    .bind(&content)
    .bind(&status)
    .bind(&kind)
    .bind(json_text(question.as_ref(), "question")?)
    .bind(json_text(assignment.as_ref(), "assignment")?)
    .bind(json_text(tools.as_ref(), "tools")?)
    .bind(json_text(segments.as_ref(), "segments")?)
    .bind(&parent_ref)
    .bind(id)
    .execute(pool)
    .await?;
    Ok(Message {
        content,
        status,
        kind,
        question,
        assignment,
        tools,
        segments,
        parent_ref,
        ..current
    })
}

pub async fn delete_message(pool: &SqlitePool, id: &str) -> Result<(), AppError> {
    let _ = get_message(pool, id).await?;
    sqlx::query("DELETE FROM messages WHERE id = ?")
        .bind(id)
        .execute(pool)
        .await?;
    Ok(())
}

/// 流式输出过程中保存当前已生成的内容（供中途刷新或断线后恢复）。
pub async fn save_message_progress(
    pool: &SqlitePool,
    id: &str,
    content: &str,
) -> Result<(), AppError> {
    sqlx::query("UPDATE messages SET content = ? WHERE id = ?")
        .bind(content)
        .bind(id)
        .execute(pool)
        .await?;
    Ok(())
}

/// 更新提问卡片（`kind=question` 消息）的 question 字段。
pub async fn save_message_question(
    pool: &SqlitePool,
    id: &str,
    question: &serde_json::Value,
) -> Result<(), AppError> {
    sqlx::query("UPDATE messages SET question = ? WHERE id = ?")
        .bind(serde_json::to_string(question).unwrap_or_else(|_| "null".to_string()))
        .bind(id)
        .execute(pool)
        .await?;
    Ok(())
}

/// 更新指派卡片（`kind=assignment` 消息）的 assignment 字段。
pub async fn save_message_assignment(
    pool: &SqlitePool,
    id: &str,
    assignment: &serde_json::Value,
) -> Result<(), AppError> {
    sqlx::query("UPDATE messages SET assignment = ? WHERE id = ?")
        .bind(serde_json::to_string(assignment).unwrap_or_else(|_| "null".to_string()))
        .bind(id)
        .execute(pool)
        .await?;
    Ok(())
}

/// 覆盖写入消息的工具调用列表（`tools` 为 ToolCall 数组）。
pub async fn save_message_tools(
    pool: &SqlitePool,
    id: &str,
    tools: &serde_json::Value,
) -> Result<(), AppError> {
    sqlx::query("UPDATE messages SET tools = ? WHERE id = ?")
        .bind(serde_json::to_string(tools).unwrap_or_else(|_| "[]".to_string()))
        .bind(id)
        .execute(pool)
        .await?;
    Ok(())
}

/// 覆盖写入消息的有序过程分段（`segments` 为 MessageSegment 数组）。
pub async fn save_message_segments(
    pool: &SqlitePool,
    id: &str,
    segments: &serde_json::Value,
) -> Result<(), AppError> {
    sqlx::query("UPDATE messages SET segments = ? WHERE id = ?")
        .bind(serde_json::to_string(segments).unwrap_or_else(|_| "[]".to_string()))
        .bind(id)
        .execute(pool)
        .await?;
    Ok(())
}

/// 结束一条流式消息：写入完整内容、状态与类型。
pub async fn finish_message(
    pool: &SqlitePool,
    id: &str,
    content: &str,
    status: &str,
    kind: Option<&str>,
) -> Result<(), AppError> {
    sqlx::query(
        "UPDATE messages SET content = ?, status = ?, kind = COALESCE(?, kind) WHERE id = ?",
    )
    .bind(content)
    .bind(status)
    .bind(kind)
    .bind(id)
    .execute(pool)
    .await?;
    Ok(())
}
