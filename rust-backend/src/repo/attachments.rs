//! 会话附件仓储：上传落库（含文本物化到工作区）、列表、下载读取、删除与绑定到用户消息。
//!
//! 字节存 SQLite `attachments.content`（BLOB），文件名只作为展示 / 工作区相对路径使用且经过清洗；
//! 文本附件在同一个数据库事务内写入 `file_artifacts` 与版本快照，失败整体回滚，不残留孤儿记录。

use std::collections::{HashMap, HashSet};

use sqlx::SqlitePool;

use crate::attachments::{
    extract_text_from_attachment_async, mime_from_filename, sanitize_filename, sanitize_mime,
    text_content_for_workspace, unique_upload_path,
};
use crate::config::Config;
use crate::error::AppError;
use crate::models::{AttachmentContent, AttachmentMeta, FileArtifact, Message};

use super::files::{append_file_version_on, insert_file_on, language_from_name};
use super::sessions::get_session;
use super::{byte_len, new_id, now_iso};

fn file_language(name: &str) -> String {
    language_from_name(name)
}

/// 附件可物化到工作区的文本与目标上传文件名：
/// 普通文本附件直接解码并保留原名；PDF / DOCX 抽取文本成功时使用 `<原名>.extracted.txt`。
/// 两者均不适用或抽取失败时返回 `None`（保持仅二进制存储）。
async fn workspace_text_for_attachment(
    filename: &str,
    mime: &str,
    bytes: &[u8],
) -> Option<(String, String)> {
    if let Some(text) = text_content_for_workspace(bytes, mime, filename) {
        return Some((text, filename.to_string()));
    }
    extract_text_from_attachment_async(filename, mime, bytes)
        .await
        .map(|text| (text, format!("{filename}.extracted.txt")))
}

/// 上传附件的输入（由 multipart 提取并清洗后传入）。
pub struct UploadAttachmentInput {
    pub filename: String,
    pub mime: String,
    pub content: Vec<u8>,
}

/// 上传并保存附件：校验大小 / 数量 / 总量上限，文本类附件在同一事务内物化到工作区
/// `uploads/<安全唯一文件名>`（写入 `file_artifacts` + 版本快照）。校验失败不落任何记录。
pub async fn create_attachment(
    pool: &SqlitePool,
    config: &Config,
    session_id: &str,
    input: UploadAttachmentInput,
) -> Result<AttachmentMeta, AppError> {
    let _ = get_session(pool, session_id).await?;
    let filename = sanitize_filename(&input.filename);
    let mime = sanitize_mime(Some(&input.mime), &filename);
    let mime = if input.mime.trim().is_empty() {
        mime_from_filename(&filename).to_string()
    } else {
        mime
    };
    if input.content.is_empty() {
        return Err(AppError::BadRequest("文件内容为空，无法上传空文件".into()));
    }
    let size = input.content.len();
    if config.attachment_max_bytes > 0 && size as u64 > config.attachment_max_bytes {
        return Err(AppError::PayloadTooLarge(format!(
            "单个附件不能超过 {} 字节（当前 {} 字节）",
            config.attachment_max_bytes, size
        )));
    }
    let materialized_text = workspace_text_for_attachment(&filename, &mime, &input.content).await;

    let mut tx = pool.begin().await?;
    // 先对会话行做一次无变化 UPDATE 以取得 SQLite 写锁，串行化同库并发上传，避免数量 / 总量检查竞态。
    let locked = sqlx::query("UPDATE sessions SET updated_at = updated_at WHERE id = ?")
        .bind(session_id)
        .execute(&mut *tx)
        .await?;
    if locked.rows_affected() == 0 {
        return Err(AppError::NotFound(format!(
            "session {session_id} not found"
        )));
    }
    let (count, total): (i64, Option<i64>) = sqlx::query_as(
        "SELECT COUNT(*), COALESCE(SUM(size_bytes), 0) FROM attachments WHERE session_id = ?",
    )
    .bind(session_id)
    .fetch_one(&mut *tx)
    .await?;
    let total = total.unwrap_or(0);
    if config.attachment_max_per_session > 0 && count as usize >= config.attachment_max_per_session
    {
        return Err(AppError::LimitExceeded(format!(
            "单个会话最多允许 {} 个附件",
            config.attachment_max_per_session
        )));
    }
    if config.attachment_max_total_bytes > 0
        && total.saturating_add(size as i64) as u64 > config.attachment_max_total_bytes
    {
        return Err(AppError::PayloadTooLarge(format!(
            "会话附件总大小不能超过 {} 字节",
            config.attachment_max_total_bytes
        )));
    }

    let created_at = now_iso();
    let attachment_id = new_id("att");
    let materialized_path = if let Some((text, upload_name)) = materialized_text {
        let existing_paths: HashSet<String> = sqlx::query_scalar::<_, String>(
            "SELECT path FROM file_artifacts WHERE session_id = ? AND deleted_at IS NULL",
        )
        .bind(session_id)
        .fetch_all(&mut *tx)
        .await?
        .into_iter()
        .collect();
        let extracted = upload_name != filename;
        let (unique_name, path) = unique_upload_path(&existing_paths, &upload_name);
        let summary = if extracted {
            format!("上传附件文本抽取：{filename}")
        } else {
            format!("上传附件：{filename}")
        };
        let language = file_language(&unique_name);
        let size_bytes = byte_len(&text);
        let file = FileArtifact {
            id: new_id("fil"),
            session_id: session_id.to_string(),
            task_id: None,
            agent_id: None,
            name: unique_name,
            path: path.clone(),
            language,
            size_bytes,
            summary,
            content: text,
            status: "done".to_string(),
            created_at: created_at.clone(),
        };
        insert_file_on(&mut tx, &file).await?;
        append_file_version_on(
            &mut tx,
            &file.id,
            &file.session_id,
            &file.content,
            file.size_bytes,
            "upload",
            if extracted {
                "上传附件文本抽取物化到工作区"
            } else {
                "上传附件物化到工作区"
            },
        )
        .await?;
        Some(path)
    } else {
        None
    };

    sqlx::query(
        "INSERT INTO attachments (id, session_id, message_id, filename, mime, size_bytes, content, materialized_path, created_at) \
         VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?)",
    )
    .bind(&attachment_id)
    .bind(session_id)
    .bind(&filename)
    .bind(&mime)
    .bind(size as i64)
    .bind(&input.content)
    .bind(&materialized_path)
    .bind(&created_at)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;

    Ok(AttachmentMeta {
        id: attachment_id,
        session_id: session_id.to_string(),
        message_id: None,
        filename,
        mime,
        size_bytes: size as i64,
        materialized_path,
        created_at,
    })
}

pub async fn list_attachments(
    pool: &SqlitePool,
    session_id: &str,
) -> Result<Vec<AttachmentMeta>, AppError> {
    let rows = sqlx::query_as::<_, AttachmentMeta>(
        "SELECT id, session_id, message_id, filename, mime, size_bytes, materialized_path, created_at \
         FROM attachments WHERE session_id = ? ORDER BY created_at ASC, rowid ASC",
    )
    .bind(session_id)
    .fetch_all(pool)
    .await?;
    Ok(rows)
}

pub async fn get_attachment(
    pool: &SqlitePool,
    session_id: &str,
    attachment_id: &str,
) -> Result<AttachmentMeta, AppError> {
    sqlx::query_as::<_, AttachmentMeta>(
        "SELECT id, session_id, message_id, filename, mime, size_bytes, materialized_path, created_at \
         FROM attachments WHERE id = ? AND session_id = ?",
    )
    .bind(attachment_id)
    .bind(session_id)
    .fetch_optional(pool)
    .await?
    .ok_or_else(|| AppError::NotFound(format!("attachment {attachment_id} not found")))
}

pub async fn get_attachment_content(
    pool: &SqlitePool,
    session_id: &str,
    attachment_id: &str,
) -> Result<AttachmentContent, AppError> {
    sqlx::query_as::<_, AttachmentContent>(
        "SELECT id, session_id, message_id, filename, mime, size_bytes, materialized_path, created_at, content \
         FROM attachments WHERE id = ? AND session_id = ?",
    )
    .bind(attachment_id)
    .bind(session_id)
    .fetch_optional(pool)
    .await?
    .ok_or_else(|| AppError::NotFound(format!("attachment {attachment_id} not found")))
}

/// 删除附件记录，并在同一事务内移除未被修改的物化到工作区的文件副本（不残留孤儿工作区文件）。
/// 若模型 / 用户已原位编辑该工作区文件，则只解除附件记录，保留工作区文件及其版本历史。
pub async fn delete_attachment(
    pool: &SqlitePool,
    session_id: &str,
    attachment_id: &str,
) -> Result<AttachmentMeta, AppError> {
    let full = sqlx::query_as::<_, AttachmentContent>(
        "SELECT id, session_id, message_id, filename, mime, size_bytes, materialized_path, created_at, content \
         FROM attachments WHERE id = ? AND session_id = ?",
    )
    .bind(attachment_id)
    .bind(session_id)
    .fetch_optional(pool)
    .await?
    .ok_or_else(|| AppError::NotFound(format!("attachment {attachment_id} not found")))?;
    let meta = AttachmentMeta {
        id: full.id.clone(),
        session_id: full.session_id.clone(),
        message_id: full.message_id.clone(),
        filename: full.filename.clone(),
        mime: full.mime.clone(),
        size_bytes: full.size_bytes,
        materialized_path: full.materialized_path.clone(),
        created_at: full.created_at.clone(),
    };
    // 抽取 PDF / DOCX 可能耗时数秒，必须在开启写事务前完成，避免删除事务持有 SQLite 写锁阻塞全场。
    // 仅携带物化路径的附件才需要比对抽取文本，避免为仅二进制附件重复执行抽取。
    let expected = if meta.materialized_path.is_some() {
        workspace_text_for_attachment(&full.filename, &full.mime, &full.content).await
    } else {
        None
    };
    let mut tx = pool.begin().await?;
    let deleted = sqlx::query("DELETE FROM attachments WHERE id = ? AND session_id = ?")
        .bind(attachment_id)
        .bind(session_id)
        .execute(&mut *tx)
        .await?;
    if deleted.rows_affected() == 0 {
        return Err(AppError::NotFound(format!(
            "attachment {attachment_id} not found"
        )));
    }
    if let Some(path) = meta.materialized_path.as_deref() {
        // 仅删除仍保持上传原样（版本 1 且 source=upload、正文与附件物化文本一致）的物化文件；
        // 被 Agent 重命名或原位编辑过的工作区文件不受影响。
        let rows: Vec<(String, String)> = sqlx::query_as(
            "SELECT id, content FROM file_artifacts WHERE session_id = ? AND path = ? AND deleted_at IS NULL",
        )
        .bind(session_id)
        .bind(path)
        .fetch_all(&mut *tx)
        .await?;
        for (file_id, content) in rows {
            let latest: Option<(i64, String)> = sqlx::query_as(
                "SELECT version, source FROM file_versions WHERE file_id = ? ORDER BY version DESC LIMIT 1",
            )
            .bind(&file_id)
            .fetch_optional(&mut *tx)
            .await?;
            let untouched = expected
                .as_ref()
                .is_some_and(|(expected_text, _)| expected_text == &content)
                && matches!(latest, Some((1, ref source)) if source == "upload");
            if untouched {
                sqlx::query("DELETE FROM file_artifacts WHERE id = ?")
                    .bind(&file_id)
                    .execute(&mut *tx)
                    .await?;
            }
        }
    }
    tx.commit().await?;
    Ok(meta)
}

/// 按消息分组加载会话附件（供消息列表 / 单条消息内嵌 `attachments` 字段）。
pub async fn attachments_by_message(
    pool: &SqlitePool,
    session_id: &str,
) -> Result<HashMap<String, Vec<AttachmentMeta>>, AppError> {
    let rows = sqlx::query_as::<_, AttachmentMeta>(
        "SELECT id, session_id, message_id, filename, mime, size_bytes, materialized_path, created_at \
         FROM attachments WHERE session_id = ? AND message_id IS NOT NULL ORDER BY created_at ASC, rowid ASC",
    )
    .bind(session_id)
    .fetch_all(pool)
    .await?;
    let mut grouped: HashMap<String, Vec<AttachmentMeta>> = HashMap::new();
    for meta in rows {
        if let Some(message_id) = meta.message_id.clone() {
            grouped.entry(message_id).or_default().push(meta);
        }
    }
    Ok(grouped)
}

/// 为消息列表 / 单条消息填充内嵌附件元数据。
pub async fn populate_message_attachments(
    pool: &SqlitePool,
    messages: &mut [Message],
) -> Result<(), AppError> {
    if messages.is_empty() {
        return Ok(());
    }
    let session_id = messages[0].session_id.clone();
    let mut grouped = attachments_by_message(pool, &session_id).await?;
    for message in messages.iter_mut() {
        message.attachments = grouped.remove(&message.id).unwrap_or_default();
    }
    Ok(())
}

pub async fn populate_one_message_attachments(
    pool: &SqlitePool,
    message: &mut Message,
) -> Result<(), AppError> {
    message.attachments = sqlx::query_as::<_, AttachmentMeta>(
        "SELECT id, session_id, message_id, filename, mime, size_bytes, materialized_path, created_at \
         FROM attachments WHERE message_id = ? ORDER BY created_at ASC, rowid ASC",
    )
    .bind(&message.id)
    .fetch_all(pool)
    .await?;
    Ok(())
}

/// 启动运行前校验：给定 id 必须全部属于该会话且尚未绑定到其它消息（去重保留顺序）。
pub async fn validate_claimable(
    pool: &SqlitePool,
    session_id: &str,
    attachment_ids: &[String],
) -> Result<Vec<AttachmentMeta>, AppError> {
    let mut seen = HashSet::new();
    let mut ordered: Vec<String> = Vec::new();
    for id in attachment_ids {
        let id = id.trim();
        if id.is_empty() || !seen.insert(id.to_string()) {
            continue;
        }
        ordered.push(id.to_string());
    }
    if ordered.is_empty() {
        return Ok(Vec::new());
    }
    let all = list_attachments(pool, session_id).await?;
    let by_id: HashMap<&str, &AttachmentMeta> =
        all.iter().map(|meta| (meta.id.as_str(), meta)).collect();
    let mut result = Vec::with_capacity(ordered.len());
    for id in &ordered {
        let Some(meta) = by_id.get(id.as_str()) else {
            return Err(AppError::BadRequest(format!(
                "附件不存在或不属于当前会话：{id}"
            )));
        };
        if meta.message_id.is_some() {
            return Err(AppError::BadRequest(format!("附件已绑定到其它消息：{id}")));
        }
        result.push((*meta).clone());
    }
    // 按创建时间排序，保持上传顺序作为上下文清单顺序。
    result.sort_by(|a, b| {
        a.created_at
            .cmp(&b.created_at)
            .then_with(|| a.id.cmp(&b.id))
    });
    Ok(result)
}

/// 把附件绑定到指定用户消息（`message_id IS NULL` 才可绑定，避免跨消息重复占用）。
pub async fn claim_attachments(
    pool: &SqlitePool,
    session_id: &str,
    attachment_ids: &[String],
    message_id: &str,
) -> Result<Vec<AttachmentMeta>, AppError> {
    let mut tx = pool.begin().await?;
    let mut claimed: HashSet<String> = HashSet::new();
    for raw in attachment_ids {
        let id = raw.trim();
        if id.is_empty() || !claimed.insert(id.to_string()) {
            continue;
        }
        let result = sqlx::query(
            "UPDATE attachments SET message_id = ? WHERE id = ? AND session_id = ? AND message_id IS NULL",
        )
        .bind(message_id)
        .bind(id)
        .bind(session_id)
        .execute(&mut *tx)
        .await?;
        if result.rows_affected() == 0 {
            return Err(AppError::BadRequest(format!(
                "附件不存在、不属于当前会话或已绑定到其它消息：{id}"
            )));
        }
    }
    let mut metas = sqlx::query_as::<_, AttachmentMeta>(
        "SELECT id, session_id, message_id, filename, mime, size_bytes, materialized_path, created_at \
         FROM attachments WHERE message_id = ? ORDER BY created_at ASC, rowid ASC",
    )
    .bind(message_id)
    .fetch_all(&mut *tx)
    .await?;
    tx.commit().await?;
    if claimed.is_empty() {
        metas.clear();
    }
    Ok(metas)
}
