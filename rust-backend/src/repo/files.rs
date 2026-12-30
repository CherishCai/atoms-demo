use sqlx::SqlitePool;

use crate::error::AppError;
use crate::models::{CreateFile, FileArtifact, FileVersion, FileVersionMeta};

use super::sessions::get_session;
use super::tasks::get_task;
use super::{byte_len, new_id, now_iso};

// ===================== Files =====================

pub async fn list_files(
    pool: &SqlitePool,
    session_id: &str,
) -> Result<Vec<FileArtifact>, AppError> {
    let rows = sqlx::query_as::<_, FileArtifact>(
        "SELECT id, session_id, task_id, agent_id, name, path, language, size_bytes, summary, content, status, created_at \
         FROM file_artifacts WHERE session_id = ? AND deleted_at IS NULL ORDER BY created_at ASC, rowid ASC",
    )
    .bind(session_id)
    .fetch_all(pool)
    .await?;
    Ok(rows)
}

/// 元数据模式的文件列表：SQL 中以空串占位 `content`，不读取磁盘/数据库中的正文，
/// 其余字段（`size_bytes` / `path` / `language` 等）与 `list_files` 完全一致。
/// 前端懒加载完整正文时再调用 `GET /api/files/{id}`。
pub async fn list_files_meta(
    pool: &SqlitePool,
    session_id: &str,
) -> Result<Vec<FileArtifact>, AppError> {
    let rows = sqlx::query_as::<_, FileArtifact>(
        "SELECT id, session_id, task_id, agent_id, name, path, language, size_bytes, summary, '' AS content, status, created_at \
         FROM file_artifacts WHERE session_id = ? AND deleted_at IS NULL ORDER BY created_at ASC, rowid ASC",
    )
    .bind(session_id)
    .fetch_all(pool)
    .await?;
    Ok(rows)
}

pub async fn get_file(pool: &SqlitePool, id: &str) -> Result<FileArtifact, AppError> {
    sqlx::query_as::<_, FileArtifact>(
        "SELECT id, session_id, task_id, agent_id, name, path, language, size_bytes, summary, content, status, created_at \
         FROM file_artifacts WHERE id = ? AND deleted_at IS NULL",
    )
    .bind(id)
    .fetch_optional(pool)
    .await?
    .ok_or_else(|| AppError::NotFound(format!("file {id} not found")))
}

/// 读取文件（包含快照恢复时被软删除的文件）：仅用于保留历史版本查询。
pub async fn get_file_any(pool: &SqlitePool, id: &str) -> Result<FileArtifact, AppError> {
    sqlx::query_as::<_, FileArtifact>(
        "SELECT id, session_id, task_id, agent_id, name, path, language, size_bytes, summary, content, status, created_at \
         FROM file_artifacts WHERE id = ?",
    )
    .bind(id)
    .fetch_optional(pool)
    .await?
    .ok_or_else(|| AppError::NotFound(format!("file {id} not found")))
}

pub(crate) async fn insert_file_on(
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

pub(crate) async fn update_file_content_on(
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
    validate_file_content_len(&input.content)?;
    // 与 rename_file / 沙箱路径语义保持一致：创建时同样规范化并校验 name / path。
    let name = normalize_file_name(&input.name)?;
    let path = normalize_file_path(&input.path)?;
    let language = input.language.unwrap_or_else(|| language_from_name(&name));
    let size_bytes = byte_len(&input.content);
    let file = FileArtifact {
        id: new_id("fil"),
        session_id: session_id.to_string(),
        task_id: input.task_id,
        agent_id: input.agent_id,
        name,
        path,
        language,
        // 文件大小始终由服务端按实际正文计算，忽略客户端传入的 size_bytes。
        size_bytes,
        summary: input.summary.unwrap_or_default(),
        content: input.content,
        status: "done".to_string(),
        created_at: now_iso(),
    };
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    let conflict: Option<(String,)> = sqlx::query_as(
        "SELECT id FROM file_artifacts WHERE session_id = ? AND path = ? AND deleted_at IS NULL LIMIT 1",
    )
    .bind(session_id)
    .bind(&file.path)
    .fetch_optional(&mut *tx)
    .await?;
    if conflict.is_some() {
        return Err(AppError::Conflict(format!("文件路径已存在：{}", file.path)));
    }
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

/// 规范化并校验文件相对路径：trim、反斜杠转正斜杠、拒绝空串 / 绝对路径 /
/// `..` 段 / 控制字符 / Windows 盘符；多余空段与 `.` 段会被去除。
pub fn normalize_file_path(raw: &str) -> Result<String, AppError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(AppError::BadRequest("文件路径不能为空".into()));
    }
    if trimmed.chars().any(char::is_control) {
        return Err(AppError::BadRequest("文件路径包含非法控制字符".into()));
    }
    let normalized = trimmed.replace('\\', "/");
    if normalized.starts_with('/') {
        return Err(AppError::BadRequest("文件路径必须是相对路径".into()));
    }
    let mut segments: Vec<String> = Vec::new();
    for segment in normalized.split('/') {
        let seg = segment.trim();
        if seg.is_empty() || seg == "." {
            continue;
        }
        if seg == ".." {
            return Err(AppError::BadRequest("文件路径不允许包含 ..".into()));
        }
        // 首段或任意段以 Windows 盘符（如 `C:`）开头都拒绝。
        let seg_bytes = seg.as_bytes();
        if seg_bytes.len() >= 2 && seg_bytes[0].is_ascii_alphabetic() && seg_bytes[1] == b':' {
            return Err(AppError::BadRequest("文件路径不能包含 Windows 盘符".into()));
        }
        segments.push(seg.to_string());
    }
    if segments.is_empty() {
        return Err(AppError::BadRequest("文件路径不能为空".into()));
    }
    Ok(segments.join("/"))
}

/// 规范化并校验单个文件名：trim、拒绝空串 / 控制字符 / 路径分隔符 / `.`、`..` 与盘符。
fn normalize_file_name(raw: &str) -> Result<String, AppError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(AppError::BadRequest("文件名不能为空".into()));
    }
    if trimmed.chars().any(char::is_control) {
        return Err(AppError::BadRequest("文件名包含非法控制字符".into()));
    }
    if trimmed.contains('/') || trimmed.contains('\\') {
        return Err(AppError::BadRequest("文件名不能包含路径分隔符".into()));
    }
    if trimmed == "." || trimmed == ".." || trimmed.contains(':') {
        return Err(AppError::BadRequest("文件名不合法".into()));
    }
    Ok(trimmed.to_string())
}

/// 重命名文件：仅更新 `name` / `path` / `language`，不改正文、大小与版本历史。
///
/// `name` 与 `path` 至少提供一个非空值：仅提供 `name` 时保持原目录；仅提供 `path` 时
/// 文件名取路径末段；同会话活跃文件路径冲突返回 409，文件不存在返回 404。
pub async fn rename_file(
    pool: &SqlitePool,
    file_id: &str,
    name: Option<&str>,
    path: Option<&str>,
) -> Result<FileArtifact, AppError> {
    let name = name.map(str::trim).filter(|s| !s.is_empty());
    let path = path.map(str::trim).filter(|s| !s.is_empty());
    if name.is_none() && path.is_none() {
        return Err(AppError::BadRequest("至少需要提供 name 或 path".into()));
    }
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    let current = sqlx::query_as::<_, FileArtifact>(
        "SELECT id, session_id, task_id, agent_id, name, path, language, size_bytes, summary, content, status, created_at \
         FROM file_artifacts WHERE id = ? AND deleted_at IS NULL",
    )
    .bind(file_id)
    .fetch_optional(&mut *tx)
    .await?
    .ok_or_else(|| AppError::NotFound(format!("file {file_id} not found")))?;

    let new_path = match path {
        Some(raw) => normalize_file_path(raw)?,
        None => {
            let new_name = normalize_file_name(name.unwrap_or_default())?;
            let dir = current.path.rsplit_once('/').map(|(d, _)| d).unwrap_or("");
            let joined = if dir.is_empty() {
                new_name
            } else {
                format!("{dir}/{new_name}")
            };
            normalize_file_path(&joined)?
        }
    };
    let new_name = match name {
        Some(raw) => normalize_file_name(raw)?,
        None => {
            let base = new_path.rsplit('/').next().unwrap_or(&new_path);
            normalize_file_name(base)?
        }
    };
    let conflict: Option<(String,)> = sqlx::query_as(
        "SELECT id FROM file_artifacts WHERE session_id = ? AND path = ? AND id != ? AND deleted_at IS NULL LIMIT 1",
    )
    .bind(&current.session_id)
    .bind(&new_path)
    .bind(file_id)
    .fetch_optional(&mut *tx)
    .await?;
    if conflict.is_some() {
        return Err(AppError::Conflict(format!("文件路径已存在：{new_path}")));
    }
    let language = language_from_name(&new_name);
    sqlx::query(
        "UPDATE file_artifacts SET name = ?, path = ?, language = ? WHERE id = ? AND deleted_at IS NULL",
    )
    .bind(&new_name)
    .bind(&new_path)
    .bind(&language)
    .bind(file_id)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(FileArtifact {
        name: new_name,
        path: new_path,
        language,
        ..current
    })
}

// ===================== File versions =====================

/// 在已有事务内追加一条文件版本快照：版本号由 `INSERT ... SELECT MAX(version)+1` 原子计算，
/// 避免并发写入读到相同最大版本号。调用方传入实际落库的正文与字节数。
/// 每个文件保留的最大历史版本数；超出后删除更早的版本快照，避免版本表无限增长。
pub const MAX_FILE_VERSIONS_PER_FILE: i64 = 50;

pub(crate) async fn append_file_version_on(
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
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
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
    // BEGIN IMMEDIATE：先读后写的版本更新在并发子 Agent 同时落盘不同文件时排队获取写锁，
    // 避免 SQLITE_BUSY_SNAPSHOT 或版本号竞态。
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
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

/// 代码面板手动编辑允许的最大字符数（与模型工具写文件上限保持一致）。
pub const MAX_EDITABLE_FILE_CHARS: usize = 500_000;

/// 校验创建 / 编辑的文件正文长度不超过上限（按 Unicode 字符计数）。
fn validate_file_content_len(content: &str) -> Result<(), AppError> {
    if content.chars().count() > MAX_EDITABLE_FILE_CHARS {
        return Err(AppError::BadRequest(format!(
            "文件内容过大（最多 {MAX_EDITABLE_FILE_CHARS} 字符）"
        )));
    }
    Ok(())
}

/// 手动编辑保存：在单个写事务内校验状态与内容、替换正文并追加一条 `user` 版本快照。
/// 文件正在生成中（`streaming`）或内容未变化时分别返回 409 / 400；查询与更新在同一事务内完成，
/// 并用带状态 / 内容条件的 UPDATE 防止覆盖并发流式写入。
pub async fn update_file_content_by_user(
    pool: &SqlitePool,
    file_id: &str,
    content: &str,
    summary: Option<&str>,
) -> Result<(FileArtifact, FileVersionMeta), AppError> {
    validate_file_content_len(content)?;
    let size_bytes = byte_len(content);
    let summary = summary
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("手动编辑保存");
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    let file = sqlx::query_as::<_, FileArtifact>(
        "SELECT id, session_id, task_id, agent_id, name, path, language, size_bytes, summary, content, status, created_at \
         FROM file_artifacts WHERE id = ? AND deleted_at IS NULL",
    )
    .bind(file_id)
    .fetch_optional(&mut *tx)
    .await?
    .ok_or_else(|| AppError::NotFound(format!("file {file_id} not found")))?;
    if file.status == "streaming" {
        return Err(AppError::Conflict(
            "文件正在生成中，请等待生成结束后再保存".into(),
        ));
    }
    if file.content == content {
        return Err(AppError::BadRequest("文件内容未变化".into()));
    }
    let updated = sqlx::query(
        "UPDATE file_artifacts SET content = ?, size_bytes = ?, status = 'done' \
         WHERE id = ? AND status != 'streaming' AND content != ?",
    )
    .bind(content)
    .bind(size_bytes)
    .bind(file_id)
    .bind(content)
    .execute(&mut *tx)
    .await?;
    if updated.rows_affected() == 0 {
        return Err(AppError::Conflict(
            "文件已被其他操作修改或正在生成，请刷新后重试".into(),
        ));
    }
    let meta = append_file_version_on(
        &mut tx,
        file_id,
        &file.session_id,
        content,
        size_bytes,
        "user",
        summary,
    )
    .await?;
    tx.commit().await?;
    let file = FileArtifact {
        content: content.to_string(),
        size_bytes,
        status: "done".into(),
        ..file
    };
    Ok((file, meta))
}

/// 回滚文件到历史版本：恢复该版本正文，并追加一条 `rollback` 版本记录（非破坏性）。
/// 与手动编辑一致，在单个写事务内校验状态并用带条件的 UPDATE 防止覆盖并发流式写入：
/// 文件正在生成中（`streaming`）返回 409，版本不存在返回 404。
pub async fn rollback_file_version(
    pool: &SqlitePool,
    file_id: &str,
    version: i64,
) -> Result<(FileArtifact, FileVersionMeta), AppError> {
    if version <= 0 {
        return Err(AppError::BadRequest("version must be positive".into()));
    }
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    let file = sqlx::query_as::<_, FileArtifact>(
        "SELECT id, session_id, task_id, agent_id, name, path, language, size_bytes, summary, content, status, created_at \
         FROM file_artifacts WHERE id = ? AND deleted_at IS NULL",
    )
    .bind(file_id)
    .fetch_optional(&mut *tx)
    .await?
    .ok_or_else(|| AppError::NotFound(format!("file {file_id} not found")))?;
    let target = sqlx::query_as::<_, FileVersion>(
        "SELECT id, file_id, session_id, version, content, size_bytes, source, summary, created_at \
         FROM file_versions WHERE file_id = ? AND version = ?",
    )
    .bind(file_id)
    .bind(version)
    .fetch_optional(&mut *tx)
    .await?
    .ok_or_else(|| AppError::NotFound(format!("file {file_id} version {version} not found")))?;
    if file.status == "streaming" {
        return Err(AppError::Conflict(
            "文件正在生成中，请等待生成结束后再回滚".into(),
        ));
    }
    let size_bytes = byte_len(&target.content);
    let updated = sqlx::query(
        "UPDATE file_artifacts SET content = ?, size_bytes = ?, status = 'done' \
         WHERE id = ? AND status != 'streaming'",
    )
    .bind(&target.content)
    .bind(size_bytes)
    .bind(file_id)
    .execute(&mut *tx)
    .await?;
    if updated.rows_affected() == 0 {
        return Err(AppError::Conflict(
            "文件正在生成中或已被其他操作修改，请刷新后重试".into(),
        ));
    }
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
    let file = FileArtifact {
        content: target.content,
        size_bytes,
        status: "done".into(),
        ..file
    };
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
