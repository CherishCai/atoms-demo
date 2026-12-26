use sqlx::SqlitePool;

use crate::error::AppError;
use crate::models::{
    CreateFile, CreateMessage, CreateProject, CreateSession, CreateTask, FileArtifact, FileVersion,
    FileVersionMeta, Message, ProcessStep, Project, RunRecord, Session, Task, UpdateMessage,
    UpdateProject, UpdateSession, UpdateTask,
};

pub fn now_iso() -> String {
    chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

pub fn new_id(prefix: &str) -> String {
    format!("{prefix}_{}", uuid::Uuid::new_v4().simple())
}

const MAX_ID_LEN: usize = 64;

fn validate_custom_id(id: &str, kind: &str) -> Result<(), AppError> {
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

// ===================== Projects =====================

pub async fn list_projects(pool: &SqlitePool) -> Result<Vec<Project>, AppError> {
    let rows = sqlx::query_as::<_, Project>(
        "SELECT id, name, description, created_at, updated_at FROM projects ORDER BY updated_at DESC",
    )
    .fetch_all(pool)
    .await?;
    Ok(rows)
}

pub async fn get_project(pool: &SqlitePool, id: &str) -> Result<Project, AppError> {
    sqlx::query_as::<_, Project>(
        "SELECT id, name, description, created_at, updated_at FROM projects WHERE id = ?",
    )
    .bind(id)
    .fetch_optional(pool)
    .await?
    .ok_or_else(|| AppError::NotFound(format!("project {id} not found")))
}

pub async fn create_project(pool: &SqlitePool, input: CreateProject) -> Result<Project, AppError> {
    let name = input.name.trim();
    if name.is_empty() {
        return Err(AppError::BadRequest("project name is required".into()));
    }
    let custom_id = input
        .id
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    if let Some(ref custom) = custom_id {
        validate_custom_id(custom, "project")?;
        if get_project(pool, custom).await.is_ok() {
            return Err(AppError::Conflict(format!(
                "project {custom} already exists"
            )));
        }
    }
    let now = now_iso();
    let project = Project {
        id: custom_id.unwrap_or_else(|| new_id("prj")),
        name: name.to_string(),
        description: input.description.trim().to_string(),
        created_at: now.clone(),
        updated_at: now,
    };
    sqlx::query(
        "INSERT INTO projects (id, name, description, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
    )
    .bind(&project.id)
    .bind(&project.name)
    .bind(&project.description)
    .bind(&project.created_at)
    .bind(&project.updated_at)
    .execute(pool)
    .await?;
    Ok(project)
}

pub async fn update_project(
    pool: &SqlitePool,
    id: &str,
    input: UpdateProject,
) -> Result<Project, AppError> {
    let current = get_project(pool, id).await?;
    let name = input
        .name
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
        .unwrap_or(current.name);
    let description = input.description.unwrap_or(current.description);
    let updated_at = now_iso();
    sqlx::query("UPDATE projects SET name = ?, description = ?, updated_at = ? WHERE id = ?")
        .bind(&name)
        .bind(&description)
        .bind(&updated_at)
        .bind(id)
        .execute(pool)
        .await?;
    Ok(Project {
        name,
        description,
        updated_at,
        ..current
    })
}

/// 删除项目，并级联删除其会话、消息、任务、文件与步骤。
pub async fn delete_project(pool: &SqlitePool, id: &str) -> Result<(), AppError> {
    let _ = get_project(pool, id).await?;
    let mut tx = pool.begin().await?;
    let session_ids: Vec<(String,)> =
        sqlx::query_as("SELECT id FROM sessions WHERE project_id = ?")
            .bind(id)
            .fetch_all(&mut *tx)
            .await?;
    for (sid,) in &session_ids {
        sqlx::query("DELETE FROM file_artifacts WHERE session_id = ?")
            .bind(sid)
            .execute(&mut *tx)
            .await?;
        sqlx::query("DELETE FROM process_steps WHERE session_id = ?")
            .bind(sid)
            .execute(&mut *tx)
            .await?;
        sqlx::query("DELETE FROM tasks WHERE session_id = ?")
            .bind(sid)
            .execute(&mut *tx)
            .await?;
        sqlx::query("DELETE FROM messages WHERE session_id = ?")
            .bind(sid)
            .execute(&mut *tx)
            .await?;
    }
    sqlx::query("DELETE FROM sessions WHERE project_id = ?")
        .bind(id)
        .execute(&mut *tx)
        .await?;
    sqlx::query("DELETE FROM projects WHERE id = ?")
        .bind(id)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    Ok(())
}

// ===================== Sessions =====================

pub async fn list_sessions(
    pool: &SqlitePool,
    project_id: Option<&str>,
) -> Result<Vec<Session>, AppError> {
    let rows = match project_id {
        Some(pid) => {
            sqlx::query_as::<_, Session>(
                "SELECT id, project_id, title, status, created_at, updated_at FROM sessions WHERE project_id = ? ORDER BY updated_at DESC",
            )
            .bind(pid)
            .fetch_all(pool)
            .await?
        }
        None => {
            sqlx::query_as::<_, Session>(
                "SELECT id, project_id, title, status, created_at, updated_at FROM sessions ORDER BY updated_at DESC",
            )
            .fetch_all(pool)
            .await?
        }
    };
    Ok(rows)
}

pub async fn get_session(pool: &SqlitePool, id: &str) -> Result<Session, AppError> {
    sqlx::query_as::<_, Session>(
        "SELECT id, project_id, title, status, created_at, updated_at FROM sessions WHERE id = ?",
    )
    .bind(id)
    .fetch_optional(pool)
    .await?
    .ok_or_else(|| AppError::NotFound(format!("session {id} not found")))
}

pub async fn create_session(pool: &SqlitePool, input: CreateSession) -> Result<Session, AppError> {
    let _ = get_project(pool, &input.project_id).await?;
    let custom_id = input
        .id
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    if let Some(ref custom) = custom_id {
        validate_custom_id(custom, "session")?;
        if get_session(pool, custom).await.is_ok() {
            return Err(AppError::Conflict(format!(
                "session {custom} already exists"
            )));
        }
    }
    let now = now_iso();
    let session = Session {
        id: custom_id.unwrap_or_else(|| new_id("ses")),
        project_id: input.project_id,
        title: input
            .title
            .map(|t| t.trim().to_string())
            .filter(|t| !t.is_empty())
            .unwrap_or_else(|| "新的协作会话".to_string()),
        status: "idle".to_string(),
        created_at: now.clone(),
        updated_at: now,
    };
    sqlx::query(
        "INSERT INTO sessions (id, project_id, title, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
    )
    .bind(&session.id)
    .bind(&session.project_id)
    .bind(&session.title)
    .bind(&session.status)
    .bind(&session.created_at)
    .bind(&session.updated_at)
    .execute(pool)
    .await?;
    Ok(session)
}

pub async fn update_session(
    pool: &SqlitePool,
    id: &str,
    input: UpdateSession,
) -> Result<Session, AppError> {
    let current = get_session(pool, id).await?;
    let title = input
        .title
        .map(|t| t.trim().to_string())
        .filter(|t| !t.is_empty())
        .unwrap_or(current.title);
    let status = input.status.unwrap_or(current.status);
    if !matches!(status.as_str(), "idle" | "running" | "done") {
        return Err(AppError::BadRequest(
            "status must be idle | running | done".into(),
        ));
    }
    let updated_at = now_iso();
    sqlx::query("UPDATE sessions SET title = ?, status = ?, updated_at = ? WHERE id = ?")
        .bind(&title)
        .bind(&status)
        .bind(&updated_at)
        .bind(id)
        .execute(pool)
        .await?;
    Ok(Session {
        title,
        status,
        updated_at,
        ..current
    })
}

pub async fn delete_session(pool: &SqlitePool, id: &str) -> Result<(), AppError> {
    let _ = get_session(pool, id).await?;
    let mut tx = pool.begin().await?;
    for table in ["file_artifacts", "process_steps", "tasks", "messages"] {
        sqlx::query(sqlx::AssertSqlSafe(format!(
            "DELETE FROM {table} WHERE session_id = ?"
        )))
        .bind(id)
        .execute(&mut *tx)
        .await?;
    }
    sqlx::query("DELETE FROM sessions WHERE id = ?")
        .bind(id)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    Ok(())
}

// ===================== Messages =====================

pub async fn list_messages(pool: &SqlitePool, session_id: &str) -> Result<Vec<Message>, AppError> {
    let rows = sqlx::query_as::<_, Message>(
        "SELECT id, session_id, seq, role, agent_id, content, status, kind, task_ref, run_ref, question, assignment, tools, segments, parent_ref, created_at \
         FROM messages WHERE session_id = ? ORDER BY seq ASC",
    )
    .bind(session_id)
    .fetch_all(pool)
    .await?;
    Ok(rows)
}

pub async fn get_message(pool: &SqlitePool, id: &str) -> Result<Message, AppError> {
    sqlx::query_as::<_, Message>(
        "SELECT id, session_id, seq, role, agent_id, content, status, kind, task_ref, run_ref, question, assignment, tools, segments, parent_ref, created_at \
         FROM messages WHERE id = ?",
    )
    .bind(id)
    .fetch_optional(pool)
    .await?
    .ok_or_else(|| AppError::NotFound(format!("message {id} not found")))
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
    let mut tx = pool.begin().await?;
    let (max,): (Option<i64>,) =
        sqlx::query_as("SELECT MAX(seq) FROM messages WHERE session_id = ?")
            .bind(&message.session_id)
            .fetch_one(&mut *tx)
            .await?;
    message.seq = max.unwrap_or(0) + 1;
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

/// 更新会话状态并刷新 updated_at。
pub async fn set_session_status(
    pool: &SqlitePool,
    session_id: &str,
    status: &str,
) -> Result<Session, AppError> {
    update_session(
        pool,
        session_id,
        UpdateSession {
            title: None,
            status: Some(status.to_string()),
        },
    )
    .await
}

/// 更新会话标题并刷新 updated_at（保留当前状态）。
pub async fn set_session_title(
    pool: &SqlitePool,
    session_id: &str,
    title: &str,
) -> Result<Session, AppError> {
    update_session(
        pool,
        session_id,
        UpdateSession {
            title: Some(title.to_string()),
            status: None,
        },
    )
    .await
}

// ===================== Tasks =====================

pub async fn list_tasks(pool: &SqlitePool, session_id: &str) -> Result<Vec<Task>, AppError> {
    let rows = sqlx::query_as::<_, Task>(
        "SELECT id, session_id, seq, title, description, assignee_agent_id, status, result, created_at, updated_at \
         FROM tasks WHERE session_id = ? ORDER BY seq ASC",
    )
    .bind(session_id)
    .fetch_all(pool)
    .await?;
    Ok(rows)
}

pub async fn get_task(pool: &SqlitePool, id: &str) -> Result<Task, AppError> {
    sqlx::query_as::<_, Task>(
        "SELECT id, session_id, seq, title, description, assignee_agent_id, status, result, created_at, updated_at \
         FROM tasks WHERE id = ?",
    )
    .bind(id)
    .fetch_optional(pool)
    .await?
    .ok_or_else(|| AppError::NotFound(format!("task {id} not found")))
}

pub async fn next_task_seq(pool: &SqlitePool, session_id: &str) -> Result<i64, AppError> {
    let (max,): (Option<i64>,) = sqlx::query_as("SELECT MAX(seq) FROM tasks WHERE session_id = ?")
        .bind(session_id)
        .fetch_one(pool)
        .await?;
    Ok(max.unwrap_or(0) + 1)
}

pub async fn insert_task(pool: &SqlitePool, task: &Task) -> Result<(), AppError> {
    sqlx::query(
        "INSERT INTO tasks (id, session_id, seq, title, description, assignee_agent_id, status, result, created_at, updated_at) \
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(&task.id)
    .bind(&task.session_id)
    .bind(task.seq)
    .bind(&task.title)
    .bind(&task.description)
    .bind(&task.assignee_agent_id)
    .bind(&task.status)
    .bind(&task.result)
    .bind(&task.created_at)
    .bind(&task.updated_at)
    .execute(pool)
    .await?;
    Ok(())
}

pub async fn create_task(
    pool: &SqlitePool,
    session_id: &str,
    input: CreateTask,
) -> Result<Task, AppError> {
    let _ = get_session(pool, session_id).await?;
    let now = now_iso();
    let seq = match input.seq {
        Some(v) => v,
        None => next_task_seq(pool, session_id).await?,
    };
    let task = Task {
        id: new_id("tsk"),
        session_id: session_id.to_string(),
        seq,
        title: input.title,
        description: input.description,
        assignee_agent_id: input.assignee_agent_id,
        status: "pending".to_string(),
        result: None,
        created_at: now.clone(),
        updated_at: now,
    };
    insert_task(pool, &task).await?;
    Ok(task)
}

pub async fn update_task(pool: &SqlitePool, id: &str, input: UpdateTask) -> Result<Task, AppError> {
    let current = get_task(pool, id).await?;
    let status = input.status.unwrap_or(current.status.clone());
    if !matches!(status.as_str(), "pending" | "in_progress" | "done") {
        return Err(AppError::BadRequest(
            "status must be pending | in_progress | done".into(),
        ));
    }
    let task = Task {
        title: input.title.unwrap_or(current.title),
        description: input.description.unwrap_or(current.description),
        assignee_agent_id: input.assignee_agent_id.unwrap_or(current.assignee_agent_id),
        status,
        result: input.result.or(current.result),
        updated_at: now_iso(),
        ..current
    };
    sqlx::query(
        "UPDATE tasks SET title = ?, description = ?, assignee_agent_id = ?, status = ?, result = ?, updated_at = ? WHERE id = ?",
    )
    .bind(&task.title)
    .bind(&task.description)
    .bind(&task.assignee_agent_id)
    .bind(&task.status)
    .bind(&task.result)
    .bind(&task.updated_at)
    .bind(id)
    .execute(pool)
    .await?;
    Ok(task)
}

pub async fn delete_task(pool: &SqlitePool, id: &str) -> Result<(), AppError> {
    let _ = get_task(pool, id).await?;
    sqlx::query("DELETE FROM tasks WHERE id = ?")
        .bind(id)
        .execute(pool)
        .await?;
    Ok(())
}

// ===================== Files =====================

pub async fn list_files(
    pool: &SqlitePool,
    session_id: &str,
) -> Result<Vec<FileArtifact>, AppError> {
    let rows = sqlx::query_as::<_, FileArtifact>(
        "SELECT id, session_id, task_id, agent_id, name, path, language, size_bytes, summary, content, status, created_at \
         FROM file_artifacts WHERE session_id = ? ORDER BY created_at ASC",
    )
    .bind(session_id)
    .fetch_all(pool)
    .await?;
    Ok(rows)
}

pub async fn get_file(pool: &SqlitePool, id: &str) -> Result<FileArtifact, AppError> {
    sqlx::query_as::<_, FileArtifact>(
        "SELECT id, session_id, task_id, agent_id, name, path, language, size_bytes, summary, content, status, created_at \
         FROM file_artifacts WHERE id = ?",
    )
    .bind(id)
    .fetch_optional(pool)
    .await?
    .ok_or_else(|| AppError::NotFound(format!("file {id} not found")))
}

async fn insert_file_on(
    conn: &mut sqlx::SqliteConnection,
    file: &FileArtifact,
) -> Result<(), AppError> {
    sqlx::query(
        "INSERT INTO file_artifacts (id, session_id, task_id, agent_id, name, path, language, size_bytes, summary, content, status, created_at) \
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(&file.id)
    .bind(&file.session_id)
    .bind(&file.task_id)
    .bind(&file.agent_id)
    .bind(&file.name)
    .bind(&file.path)
    .bind(&file.language)
    .bind(file.size_bytes)
    .bind(&file.summary)
    .bind(&file.content)
    .bind(&file.status)
    .bind(&file.created_at)
    .execute(&mut *conn)
    .await?;
    Ok(())
}

pub async fn insert_file(pool: &SqlitePool, file: &FileArtifact) -> Result<(), AppError> {
    let mut conn = pool.acquire().await?;
    insert_file_on(&mut conn, file).await
}

async fn update_file_content_on(
    conn: &mut sqlx::SqliteConnection,
    id: &str,
    content: &str,
    size_bytes: i64,
    status: &str,
) -> Result<(), AppError> {
    sqlx::query("UPDATE file_artifacts SET content = ?, size_bytes = ?, status = ? WHERE id = ?")
        .bind(content)
        .bind(size_bytes)
        .bind(status)
        .bind(id)
        .execute(&mut *conn)
        .await?;
    Ok(())
}

/// 更新文件内容、大小与状态（流式写入进度与收尾都走这里）。
pub async fn update_file_content(
    pool: &SqlitePool,
    id: &str,
    content: &str,
    size_bytes: i64,
    status: &str,
) -> Result<(), AppError> {
    let mut conn = pool.acquire().await?;
    update_file_content_on(&mut conn, id, content, size_bytes, status).await
}

pub async fn create_file(
    pool: &SqlitePool,
    session_id: &str,
    input: CreateFile,
) -> Result<FileArtifact, AppError> {
    let _ = get_session(pool, session_id).await?;
    if let Some(task_id) = &input.task_id {
        let _ = get_task(pool, task_id).await?;
    }
    let language = input
        .language
        .unwrap_or_else(|| language_from_name(&input.name));
    let file = FileArtifact {
        id: new_id("fil"),
        session_id: session_id.to_string(),
        task_id: input.task_id,
        agent_id: input.agent_id,
        name: input.name,
        path: input.path,
        language,
        size_bytes: input.size_bytes.unwrap_or_else(|| byte_len(&input.content)),
        summary: input.summary.unwrap_or_default(),
        content: input.content,
        status: "done".to_string(),
        created_at: now_iso(),
    };
    let mut tx = pool.begin().await?;
    insert_file_on(&mut tx, &file).await?;
    append_file_version_on(
        &mut tx,
        &file.id,
        &file.session_id,
        &file.content,
        file.size_bytes,
        "api",
        "创建文件",
    )
    .await?;
    tx.commit().await?;
    Ok(file)
}

pub async fn delete_file(pool: &SqlitePool, id: &str) -> Result<(), AppError> {
    let _ = get_file(pool, id).await?;
    sqlx::query("DELETE FROM file_artifacts WHERE id = ?")
        .bind(id)
        .execute(pool)
        .await?;
    Ok(())
}

// ===================== File versions =====================

/// 在已有事务内追加一条文件版本快照：版本号由 `INSERT ... SELECT MAX(version)+1` 原子计算，
/// 避免并发写入读到相同最大版本号。调用方传入实际落库的正文与字节数。
/// 每个文件保留的最大历史版本数；超出后删除更早的版本快照，避免版本表无限增长。
pub const MAX_FILE_VERSIONS_PER_FILE: i64 = 50;

async fn append_file_version_on(
    conn: &mut sqlx::SqliteConnection,
    file_id: &str,
    session_id: &str,
    content: &str,
    size_bytes: i64,
    source: &str,
    summary: &str,
) -> Result<FileVersionMeta, AppError> {
    let id = new_id("filv");
    let created_at = now_iso();
    sqlx::query(
        "INSERT INTO file_versions (id, file_id, session_id, version, content, size_bytes, source, summary, created_at) \
         SELECT ?, ?, ?, COALESCE(MAX(version), 0) + 1, ?, ?, ?, ?, ? FROM file_versions WHERE file_id = ?",
    )
    .bind(&id)
    .bind(file_id)
    .bind(session_id)
    .bind(content)
    .bind(size_bytes)
    .bind(source)
    .bind(summary)
    .bind(&created_at)
    .bind(file_id)
    .execute(&mut *conn)
    .await?;
    let (version,): (i64,) = sqlx::query_as("SELECT version FROM file_versions WHERE id = ?")
        .bind(&id)
        .fetch_one(&mut *conn)
        .await?;
    if version > MAX_FILE_VERSIONS_PER_FILE {
        sqlx::query("DELETE FROM file_versions WHERE file_id = ? AND version <= ?")
            .bind(file_id)
            .bind(version - MAX_FILE_VERSIONS_PER_FILE)
            .execute(&mut *conn)
            .await?;
    }
    Ok(FileVersionMeta {
        id,
        file_id: file_id.to_string(),
        version,
        size_bytes,
        source: source.to_string(),
        summary: summary.to_string(),
        created_at,
    })
}

/// 追加一条文件版本快照（独立事务）。调用方传入实际落库的正文与字节数。
pub async fn append_file_version(
    pool: &SqlitePool,
    file_id: &str,
    content: &str,
    size_bytes: i64,
    source: &str,
    summary: &str,
) -> Result<FileVersionMeta, AppError> {
    let mut tx = pool.begin().await?;
    let (session_id,): (String,) =
        sqlx::query_as("SELECT session_id FROM file_artifacts WHERE id = ?")
            .bind(file_id)
            .fetch_optional(&mut *tx)
            .await?
            .ok_or_else(|| AppError::NotFound(format!("file {file_id} not found")))?;
    let meta = append_file_version_on(
        &mut tx,
        file_id,
        &session_id,
        content,
        size_bytes,
        source,
        summary,
    )
    .await?;
    tx.commit().await?;
    Ok(meta)
}

/// 更新文件内容并在状态落为 `done` 时记录版本快照（流式 `streaming` 中间态不记版本）。
#[allow(clippy::too_many_arguments)]
pub async fn update_file_content_versioned(
    pool: &SqlitePool,
    id: &str,
    content: &str,
    size_bytes: i64,
    status: &str,
    source: &str,
    summary: &str,
) -> Result<Option<FileVersionMeta>, AppError> {
    let mut tx = pool.begin().await?;
    let session_id = if status == "done" {
        let (session_id,): (String,) =
            sqlx::query_as("SELECT session_id FROM file_artifacts WHERE id = ?")
                .bind(id)
                .fetch_optional(&mut *tx)
                .await?
                .ok_or_else(|| AppError::NotFound(format!("file {id} not found")))?;
        Some(session_id)
    } else {
        None
    };
    update_file_content_on(&mut tx, id, content, size_bytes, status).await?;
    let meta = match session_id {
        Some(session_id) => Some(
            append_file_version_on(
                &mut tx,
                id,
                &session_id,
                content,
                size_bytes,
                source,
                summary,
            )
            .await?,
        ),
        None => None,
    };
    tx.commit().await?;
    Ok(meta)
}

/// 文件版本列表（按版本号倒序，最新在前）。
pub async fn list_file_versions(
    pool: &SqlitePool,
    file_id: &str,
) -> Result<Vec<FileVersionMeta>, AppError> {
    let rows = sqlx::query_as::<_, FileVersionMeta>(
        "SELECT id, file_id, version, size_bytes, source, summary, created_at \
         FROM file_versions WHERE file_id = ? ORDER BY version DESC",
    )
    .bind(file_id)
    .fetch_all(pool)
    .await?;
    Ok(rows)
}

pub async fn get_file_version(
    pool: &SqlitePool,
    file_id: &str,
    version: i64,
) -> Result<FileVersion, AppError> {
    sqlx::query_as::<_, FileVersion>(
        "SELECT id, file_id, session_id, version, content, size_bytes, source, summary, created_at \
         FROM file_versions WHERE file_id = ? AND version = ?",
    )
    .bind(file_id)
    .bind(version)
    .fetch_optional(pool)
    .await?
    .ok_or_else(|| AppError::NotFound(format!("file {file_id} version {version} not found")))
}

/// 回滚文件到历史版本：恢复该版本正文，并追加一条 `rollback` 版本记录（非破坏性）。
pub async fn rollback_file_version(
    pool: &SqlitePool,
    file_id: &str,
    version: i64,
) -> Result<(FileArtifact, FileVersionMeta), AppError> {
    if version <= 0 {
        return Err(AppError::BadRequest("version must be positive".into()));
    }
    let file = get_file(pool, file_id).await?;
    let target = get_file_version(pool, file_id, version).await?;
    let size_bytes = byte_len(&target.content);
    let mut tx = pool.begin().await?;
    update_file_content_on(&mut tx, file_id, &target.content, size_bytes, "done").await?;
    let meta = append_file_version_on(
        &mut tx,
        file_id,
        &file.session_id,
        &target.content,
        size_bytes,
        "rollback",
        &format!("回滚到 v{version}"),
    )
    .await?;
    tx.commit().await?;
    let file = get_file(pool, file_id).await?;
    Ok((file, meta))
}

/// 按文件名推断前端代码面板使用的语言标识。
pub fn language_from_name(name: &str) -> String {
    match name
        .rsplit('.')
        .next()
        .unwrap_or("")
        .to_ascii_lowercase()
        .as_str()
    {
        "md" | "markdown" => "markdown",
        "rs" => "rust",
        "ts" | "tsx" => "typescript",
        "js" | "jsx" | "mjs" | "cjs" => "javascript",
        "py" => "python",
        "sh" | "bash" | "zsh" => "shell",
        "json" => "json",
        "sql" => "sql",
        "toml" => "toml",
        "yaml" | "yml" => "yaml",
        "css" => "css",
        "html" | "htm" => "html",
        _ => "text",
    }
    .to_string()
}

// ===================== Process steps =====================

pub async fn list_steps(pool: &SqlitePool, session_id: &str) -> Result<Vec<ProcessStep>, AppError> {
    let rows = sqlx::query_as::<_, ProcessStep>(
        "SELECT id, session_id, seq, key, title, detail, agent_id, status, created_at, updated_at \
         FROM process_steps WHERE session_id = ? ORDER BY seq ASC",
    )
    .bind(session_id)
    .fetch_all(pool)
    .await?;
    Ok(rows)
}

pub async fn insert_step(pool: &SqlitePool, step: &ProcessStep) -> Result<(), AppError> {
    sqlx::query(
        "INSERT INTO process_steps (id, session_id, seq, key, title, detail, agent_id, status, created_at, updated_at) \
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(&step.id)
    .bind(&step.session_id)
    .bind(step.seq)
    .bind(&step.key)
    .bind(&step.title)
    .bind(&step.detail)
    .bind(&step.agent_id)
    .bind(&step.status)
    .bind(&step.created_at)
    .bind(&step.updated_at)
    .execute(pool)
    .await?;
    Ok(())
}

pub async fn update_step_status(
    pool: &SqlitePool,
    id: &str,
    status: &str,
) -> Result<ProcessStep, AppError> {
    let updated_at = now_iso();
    sqlx::query("UPDATE process_steps SET status = ?, updated_at = ? WHERE id = ?")
        .bind(status)
        .bind(&updated_at)
        .bind(id)
        .execute(pool)
        .await?;
    sqlx::query_as::<_, ProcessStep>(
        "SELECT id, session_id, seq, key, title, detail, agent_id, status, created_at, updated_at \
         FROM process_steps WHERE id = ?",
    )
    .bind(id)
    .fetch_one(pool)
    .await
    .map_err(AppError::from)
}

pub async fn delete_step(pool: &SqlitePool, id: &str) -> Result<(), AppError> {
    let result = sqlx::query("DELETE FROM process_steps WHERE id = ?")
        .bind(id)
        .execute(pool)
        .await?;
    if result.rows_affected() == 0 {
        return Err(AppError::NotFound(format!("step {id} not found")));
    }
    Ok(())
}

// ===================== Run records =====================

pub async fn list_runs(pool: &SqlitePool, session_id: &str) -> Result<Vec<RunRecord>, AppError> {
    let rows = sqlx::query_as::<_, RunRecord>(
        "SELECT id, session_id, file_id, command, status, output, exit_code, container_id, runtime, created_at, finished_at \
         FROM run_records WHERE session_id = ? ORDER BY created_at ASC",
    )
    .bind(session_id)
    .fetch_all(pool)
    .await?;
    Ok(rows)
}

pub async fn insert_run(pool: &SqlitePool, run: &RunRecord) -> Result<(), AppError> {
    sqlx::query(
        "INSERT INTO run_records (id, session_id, file_id, command, status, output, exit_code, container_id, runtime, created_at, finished_at) \
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(&run.id)
    .bind(&run.session_id)
    .bind(&run.file_id)
    .bind(&run.command)
    .bind(&run.status)
    .bind(&run.output)
    .bind(run.exit_code)
    .bind(&run.container_id)
    .bind(&run.runtime)
    .bind(&run.created_at)
    .bind(&run.finished_at)
    .execute(pool)
    .await?;
    Ok(())
}

pub async fn update_run(
    pool: &SqlitePool,
    id: &str,
    status: &str,
    output: &str,
    exit_code: Option<i64>,
    container_id: Option<&str>,
    finished_at: Option<&str>,
) -> Result<(), AppError> {
    sqlx::query(
        "UPDATE run_records SET status = ?, output = ?, exit_code = ?, container_id = COALESCE(?, container_id), finished_at = ? WHERE id = ?",
    )
    .bind(status)
    .bind(output)
    .bind(exit_code)
    .bind(container_id)
    .bind(finished_at)
    .bind(id)
    .execute(pool)
    .await?;
    Ok(())
}
