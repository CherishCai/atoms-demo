use std::collections::HashMap;

use sqlx::SqlitePool;

use crate::error::AppError;
use crate::models::{
    CheckpointFile, CreateSession, FileArtifact, ForkSessionRequest, Message, ProcessStep, Session,
    Task, UpdateSession,
};

use super::files::{append_file_version_on, insert_file_on, language_from_name};
use super::messages::insert_message_on;
use super::projects::get_project;
use super::{byte_len, new_id, now_iso, validate_custom_id};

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

/// 更新会话标题（PATCH 接口语义）：只允许修改 `title`，`status` 为只读字段，
/// 携带非空 `status` 时返回 400，避免绕过运行状态机把 `status` 改得与内存 `active_runs` 脱节。
pub async fn update_session(
    pool: &SqlitePool,
    id: &str,
    input: UpdateSession,
) -> Result<Session, AppError> {
    let current = get_session(pool, id).await?;
    let requested_status = input.status.as_deref().map(str::trim).unwrap_or("");
    if !requested_status.is_empty() {
        return Err(AppError::BadRequest(
            "status 为只读字段，不能通过此接口修改".into(),
        ));
    }
    let title = input
        .title
        .map(|t| t.trim().to_string())
        .filter(|t| !t.is_empty())
        .unwrap_or(current.title);
    let updated_at = now_iso();
    sqlx::query("UPDATE sessions SET title = ?, updated_at = ? WHERE id = ?")
        .bind(&title)
        .bind(&updated_at)
        .bind(id)
        .execute(pool)
        .await?;
    Ok(Session {
        title,
        updated_at,
        ..current
    })
}

/// 删除会话关联的数据行（附件、文件、步骤、任务、消息）；供删除会话与删除项目复用。
/// 调用方负责外层事务与会话行本身的删除（其余表通过外键级联清理）。
pub(super) async fn delete_session_rows(
    conn: &mut sqlx::SqliteConnection,
    session_id: &str,
) -> Result<(), AppError> {
    for table in [
        "attachments",
        "run_events",
        "file_artifacts",
        "process_steps",
        "tasks",
        "messages",
    ] {
        sqlx::query(sqlx::AssertSqlSafe(format!(
            "DELETE FROM {table} WHERE session_id = ?"
        )))
        .bind(session_id)
        .execute(&mut *conn)
        .await?;
    }
    Ok(())
}

pub async fn delete_session(pool: &SqlitePool, id: &str) -> Result<(), AppError> {
    let _ = get_session(pool, id).await?;
    let mut tx = pool.begin().await?;
    delete_session_rows(&mut tx, id).await?;
    sqlx::query("DELETE FROM sessions WHERE id = ?")
        .bind(id)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    Ok(())
}

/// 更新会话状态并刷新 updated_at（仅供编排器内部状态机与测试使用，不暴露给 PATCH 接口）。
pub async fn set_session_status(
    pool: &SqlitePool,
    session_id: &str,
    status: &str,
) -> Result<Session, AppError> {
    if !matches!(status, "idle" | "running" | "done") {
        return Err(AppError::BadRequest(
            "status must be idle | running | done".into(),
        ));
    }
    let current = get_session(pool, session_id).await?;
    let updated_at = now_iso();
    sqlx::query("UPDATE sessions SET status = ?, updated_at = ? WHERE id = ?")
        .bind(status)
        .bind(&updated_at)
        .bind(session_id)
        .execute(pool)
        .await?;
    Ok(Session {
        status: status.to_string(),
        updated_at,
        ..current
    })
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

/// 分叉会话标题后缀与最大字符数（原标题 + 后缀超过上限时截断原标题）。
const FORK_TITLE_SUFFIX: &str = " (副本)";
const MAX_SESSION_TITLE_CHARS: usize = 200;

/// 生成分叉会话标题：`{原标题} (副本)`，总长不超过 200 字符。
fn fork_title(source_title: &str) -> String {
    let suffix_chars = FORK_TITLE_SUFFIX.chars().count();
    let budget = MAX_SESSION_TITLE_CHARS.saturating_sub(suffix_chars);
    let base: String = source_title.chars().take(budget).collect();
    let base = base.trim_end();
    let base = if base.is_empty() {
        "新的协作会话"
    } else {
        base
    };
    format!("{base}{FORK_TITLE_SUFFIX}")
}

/// 分叉时归一化在途状态：`streaming` → `done`。
fn normalize_fork_message_status(status: &str) -> String {
    match status {
        "streaming" => "done".to_string(),
        other => other.to_string(),
    }
}

/// 分叉时归一化任务 / 步骤状态：`in_progress` → `pending`。
fn normalize_fork_progress_status(status: &str) -> String {
    match status {
        "in_progress" => "pending".to_string(),
        other => other.to_string(),
    }
}

/// 归一化单个工具调用 JSON 对象的状态：`running` / `awaiting_approval` → `error`。
fn normalize_fork_tool_value(tool: &mut serde_json::Value) {
    // 审批记录不随会话复制，移除 approval_id 避免副本引用源会话审批。
    if let serde_json::Value::Object(map) = tool {
        map.remove("approval_id");
    }
    if let Some(status) = tool.get_mut("status")
        && matches!(status.as_str(), Some("running" | "awaiting_approval"))
    {
        *status = serde_json::Value::String("error".to_string());
    }
}

fn normalize_fork_tools(tools: &mut Option<serde_json::Value>) {
    if let Some(serde_json::Value::Array(items)) = tools {
        for item in items {
            normalize_fork_tool_value(item);
        }
    }
}

/// 归一化分段中内嵌工具调用的状态（与 `tools[*]` 保持一致）。
fn normalize_fork_segments(segments: &mut Option<serde_json::Value>) {
    if let Some(serde_json::Value::Array(items)) = segments {
        for item in items {
            if item.get("type").and_then(|kind| kind.as_str()) == Some("tool")
                && let Some(tool) = item.get_mut("tool")
            {
                normalize_fork_tool_value(tool);
            }
        }
    }
}

/// 归一化提问卡片 JSON：`status=waiting` → `skipped` 并补齐 `answers: []`，避免副本停留在等待回答状态。
fn normalize_fork_question(question: &mut Option<serde_json::Value>) {
    if let Some(question) = question.as_mut() {
        crate::models::normalize_waiting_question(question);
    }
}

/// 重映射指派卡片中的 `task_ref`：按 `task_id_map` 指向新会话任务，未知 / 缺失映射为 `None`。
fn normalize_fork_assignment(
    assignment: &mut Option<serde_json::Value>,
    task_id_map: &HashMap<String, String>,
) {
    if let Some(serde_json::Value::Object(map)) = assignment
        && let Some(task_ref) = map.get("task_ref")
    {
        let mapped = task_ref
            .as_str()
            .and_then(|task_id| task_id_map.get(task_id).cloned())
            .map(serde_json::Value::String)
            .unwrap_or(serde_json::Value::Null);
        map.insert("task_ref".to_string(), mapped);
    }
}

/// 分叉副本文件统一归一化：重建 id / 会话归属，映射 `task_id`，补齐语言、重算大小、
/// 将 `streaming` 文件归位为 `done` 并刷新创建时间。
fn normalize_fork_file(
    mut file: FileArtifact,
    new_session_id: &str,
    task_id_map: &HashMap<String, String>,
    now: &str,
) -> FileArtifact {
    file.id = new_id("fil");
    file.session_id = new_session_id.to_string();
    file.task_id = file
        .task_id
        .as_ref()
        .and_then(|task_id| task_id_map.get(task_id).cloned());
    file.size_bytes = byte_len(&file.content);
    if file.language.is_empty() {
        file.language = language_from_name(&file.path);
    }
    if file.status == "streaming" {
        file.status = "done".to_string();
    }
    file.created_at = now.to_string();
    file
}

/// 在单个写事务内分叉会话：新建同项目的 `idle` 会话（标题追加 ` (副本)`），复制消息（可按
/// `up_to_message_id` 截断）、任务、步骤与活跃文件（或 `from_checkpoint_id` 快照文件），
/// 重建各实体 id 并映射 `parent_ref` / `task_ref` / 文件 `task_id`，为每个文件追加 `fork` 初始版本。
/// 在途状态会归一化：消息 `streaming` → `done`、提问 `waiting` → `skipped`、工具
/// `running` / `awaiting_approval` → `error`、任务 / 步骤 `in_progress` → `pending`、流式文件 → `done`。
/// 附件关联、运行记录与会话摘要不复制。源会话 / 快照不属于源会话返回 404，消息不属于源会话返回 400。
pub async fn fork_session(
    pool: &SqlitePool,
    source_id: &str,
    input: ForkSessionRequest,
) -> Result<Session, AppError> {
    let up_to_message_id = input
        .up_to_message_id
        .map(|id| id.trim().to_string())
        .filter(|id| !id.is_empty());
    let from_checkpoint_id = input
        .from_checkpoint_id
        .map(|id| id.trim().to_string())
        .filter(|id| !id.is_empty());

    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    let source: Session = sqlx::query_as(
        "SELECT id, project_id, title, status, created_at, updated_at FROM sessions WHERE id = ?",
    )
    .bind(source_id)
    .fetch_optional(&mut *tx)
    .await?
    .ok_or_else(|| AppError::NotFound(format!("session {source_id} not found")))?;

    // up_to_message_id 必须属于源会话；取其 seq 作为消息截断游标。
    let cutoff_seq = match &up_to_message_id {
        Some(message_id) => {
            let seq: Option<i64> =
                sqlx::query_scalar("SELECT seq FROM messages WHERE id = ? AND session_id = ?")
                    .bind(message_id)
                    .bind(source_id)
                    .fetch_optional(&mut *tx)
                    .await?;
            Some(seq.ok_or_else(|| {
                AppError::BadRequest(format!("up_to_message_id 不属于源会话：{message_id}"))
            })?)
        }
        None => None,
    };

    // from_checkpoint_id 必须属于源会话；先校验再加载快照文件。
    let snapshot_files: Option<Vec<CheckpointFile>> = match &from_checkpoint_id {
        Some(checkpoint_id) => {
            let exists: Option<(String,)> = sqlx::query_as(
                "SELECT id FROM workspace_checkpoints WHERE id = ? AND session_id = ?",
            )
            .bind(checkpoint_id)
            .bind(source_id)
            .fetch_optional(&mut *tx)
            .await?;
            if exists.is_none() {
                return Err(AppError::NotFound(format!(
                    "checkpoint {checkpoint_id} not found"
                )));
            }
            let files: Vec<CheckpointFile> = sqlx::query_as(
                "SELECT checkpoint_id, file_id, path, name, language, summary, size_bytes, content, agent_id, task_id, status, created_at \
                 FROM checkpoint_files WHERE checkpoint_id = ? ORDER BY path ASC",
            )
            .bind(checkpoint_id)
            .fetch_all(&mut *tx)
            .await?;
            Some(files)
        }
        None => None,
    };

    let now = now_iso();
    let new_session = Session {
        id: new_id("ses"),
        project_id: source.project_id.clone(),
        title: fork_title(&source.title),
        status: "idle".to_string(),
        created_at: now.clone(),
        updated_at: now.clone(),
    };
    sqlx::query(
        "INSERT INTO sessions (id, project_id, title, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
    )
    .bind(&new_session.id)
    .bind(&new_session.project_id)
    .bind(&new_session.title)
    .bind(&new_session.status)
    .bind(&new_session.created_at)
    .bind(&new_session.updated_at)
    .execute(&mut *tx)
    .await?;

    // 1. 复制任务并建立旧任务 id → 新任务 id 映射（供消息 task_ref 与文件 task_id 映射）。
    let old_tasks: Vec<Task> = sqlx::query_as(
        "SELECT id, session_id, seq, title, description, assignee_agent_id, status, result, created_at, updated_at \
         FROM tasks WHERE session_id = ? ORDER BY seq ASC, rowid ASC",
    )
    .bind(source_id)
    .fetch_all(&mut *tx)
    .await?;
    let mut task_id_map: HashMap<String, String> = HashMap::with_capacity(old_tasks.len());
    for task in &old_tasks {
        let new_task_id = new_id("tsk");
        task_id_map.insert(task.id.clone(), new_task_id.clone());
        sqlx::query(
            "INSERT INTO tasks (id, session_id, seq, title, description, assignee_agent_id, status, result, created_at, updated_at) \
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .bind(&new_task_id)
        .bind(&new_session.id)
        .bind(task.seq)
        .bind(&task.title)
        .bind(&task.description)
        .bind(&task.assignee_agent_id)
        .bind(normalize_fork_progress_status(&task.status))
        .bind(&task.result)
        .bind(&task.created_at)
        .bind(&task.updated_at)
        .execute(&mut *tx)
        .await?;
    }

    // 2. 复制消息：按 up_to_message_id 截断，重建 id 并映射 parent_ref / task_ref。
    let old_messages: Vec<Message> = sqlx::query_as(
        "SELECT id, session_id, seq, role, agent_id, content, status, kind, task_ref, run_ref, question, assignment, tools, segments, parent_ref, created_at \
         FROM messages WHERE session_id = ? ORDER BY seq ASC",
    )
    .bind(source_id)
    .fetch_all(&mut *tx)
    .await?;
    let selected: Vec<Message> = old_messages
        .into_iter()
        .filter(|m| cutoff_seq.is_none_or(|cutoff| m.seq <= cutoff))
        .collect();
    let message_id_map: HashMap<String, String> = selected
        .iter()
        .map(|m| (m.id.clone(), new_id("msg")))
        .collect();
    for old in &selected {
        let mut question = old.question.clone();
        normalize_fork_question(&mut question);
        let mut tools = old.tools.clone();
        normalize_fork_tools(&mut tools);
        let mut segments = old.segments.clone();
        normalize_fork_segments(&mut segments);
        let mut assignment = old.assignment.clone();
        normalize_fork_assignment(&mut assignment, &task_id_map);
        let new_message = Message {
            id: message_id_map[&old.id].clone(),
            session_id: new_session.id.clone(),
            seq: old.seq,
            role: old.role.clone(),
            agent_id: old.agent_id.clone(),
            content: old.content.clone(),
            status: normalize_fork_message_status(&old.status),
            kind: old.kind.clone(),
            task_ref: old
                .task_ref
                .as_ref()
                .and_then(|task_id| task_id_map.get(task_id).cloned()),
            // 运行记录不随会话复制，副本消息不再引用源会话的 run_ref。
            run_ref: None,
            question,
            assignment,
            tools,
            segments,
            parent_ref: old
                .parent_ref
                .as_ref()
                .and_then(|parent_id| message_id_map.get(parent_id).cloned()),
            created_at: old.created_at.clone(),
            attachments: Vec::new(),
        };
        insert_message_on(&mut tx, &new_message).await?;
    }

    // 3. 复制过程步骤（重建 id，保留顺序与状态）。
    let old_steps: Vec<ProcessStep> = sqlx::query_as(
        "SELECT id, session_id, seq, key, title, detail, agent_id, status, created_at, updated_at \
         FROM process_steps WHERE session_id = ? ORDER BY seq ASC, rowid ASC",
    )
    .bind(source_id)
    .fetch_all(&mut *tx)
    .await?;
    for step in &old_steps {
        sqlx::query(
            "INSERT INTO process_steps (id, session_id, seq, key, title, detail, agent_id, status, created_at, updated_at) \
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .bind(new_id("stp"))
        .bind(&new_session.id)
        .bind(step.seq)
        .bind(&step.key)
        .bind(&step.title)
        .bind(&step.detail)
        .bind(&step.agent_id)
        .bind(normalize_fork_progress_status(&step.status))
        .bind(&step.created_at)
        .bind(&step.updated_at)
        .execute(&mut *tx)
        .await?;
    }

    // 4. 复制文件：优先使用快照文件（忽略当前文件）；否则复制活跃文件。
    //    每个文件追加一条 `fork` 初始版本记录，便于后续 diff / 回滚。
    let copy_and_version_file = async |tx: &mut sqlx::SqliteConnection,
                                       file: FileArtifact,
                                       version_summary: &str|
           -> Result<(), AppError> {
        insert_file_on(&mut *tx, &file).await?;
        append_file_version_on(
            &mut *tx,
            &file.id,
            &file.session_id,
            &file.content,
            file.size_bytes,
            "fork",
            version_summary,
        )
        .await?;
        Ok(())
    };

    if let Some(snapshot_files) = snapshot_files {
        let checkpoint_label = from_checkpoint_id.as_deref().unwrap_or_default();
        let version_summary = format!("分叉自快照（checkpoint {checkpoint_label}）");
        for cp in snapshot_files {
            let file = FileArtifact {
                id: String::new(),
                session_id: String::new(),
                task_id: cp.task_id,
                agent_id: cp.agent_id,
                name: cp.name,
                path: cp.path,
                language: cp.language,
                size_bytes: 0,
                summary: cp.summary,
                content: cp.content,
                status: cp.status,
                created_at: String::new(),
            };
            let file = normalize_fork_file(file, &new_session.id, &task_id_map, &now);
            copy_and_version_file(&mut tx, file, &version_summary).await?;
        }
    } else {
        let old_files: Vec<FileArtifact> = sqlx::query_as(
            "SELECT id, session_id, task_id, agent_id, name, path, language, size_bytes, summary, content, status, created_at \
             FROM file_artifacts WHERE session_id = ? AND deleted_at IS NULL ORDER BY created_at ASC, rowid ASC",
        )
        .bind(source_id)
        .fetch_all(&mut *tx)
        .await?;
        for old in old_files {
            let file = normalize_fork_file(old, &new_session.id, &task_id_map, &now);
            copy_and_version_file(&mut tx, file, "分叉创建初始版本").await?;
        }
    }

    tx.commit().await?;
    Ok(new_session)
}
