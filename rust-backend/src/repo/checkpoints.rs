//! 会话级工作区快照（checkpoint）：保存 / 列出 / 查看 / 恢复 / 删除。
//!
//! 恢复语义：
//! - 快照内文件：缺失则新建（新 `fil_*`，追加 `restore` 版本）；内容或元信息变化则更新并追加 `restore` 版本；
//!   内容与元信息一致则保持不变（不追加版本）。
//! - 快照之后新增的文件：`prune_extra=true`（默认）时软删除（写入 `deleted_at` 并追加一条 `restore` 版本），
//!   不物理删除文件行与版本历史；`prune_extra=false` 时保留。
//! - 所有恢复都会返回受影响文件列表（created / updated / deleted / unchanged）与恢复后的快照内文件。

use sqlx::SqlitePool;

use crate::error::AppError;
use crate::models::{
    CheckpointDetail, CheckpointFile, FileArtifact, RestoreAffectedFile, RestoreCheckpointResponse,
    WorkspaceCheckpoint,
};

use super::files::{append_file_version_on, insert_file_on, language_from_name, list_files};
use super::{byte_len, new_id, now_iso};

/// 每个会话最多保留的自动快照数量（超出淘汰最旧自动快照）。
pub const MAX_AUTO_CHECKPOINTS_PER_SESSION: usize = 20;
/// 每个会话最多保留的快照总数（手动 + 自动；超出优先淘汰最旧自动快照，再淘汰最旧手动快照）。
pub const MAX_CHECKPOINTS_PER_SESSION: usize = 50;

pub async fn create_checkpoint(
    pool: &SqlitePool,
    session_id: &str,
    kind: &str,
    reason: &str,
) -> Result<WorkspaceCheckpoint, AppError> {
    if !matches!(kind, "manual" | "auto") {
        return Err(AppError::BadRequest("kind must be manual | auto".into()));
    }
    let raw_files = list_files(pool, session_id).await?;
    // 历史数据可能通过 POST /files 产生同路径多行：按路径保留最新一条，避免违反快照主键。
    let mut latest_by_path: std::collections::BTreeMap<String, FileArtifact> =
        std::collections::BTreeMap::new();
    for file in raw_files {
        latest_by_path.insert(file.path.clone(), file);
    }
    let files: Vec<FileArtifact> = latest_by_path.into_values().collect();
    let id = new_id("ckpt");
    let created_at = now_iso();
    let file_count = files.len() as i64;
    let total_bytes: i64 = files.iter().map(|f| f.size_bytes).sum();
    let checkpoint = WorkspaceCheckpoint {
        id,
        session_id: session_id.to_string(),
        kind: kind.to_string(),
        reason: reason.trim().to_string(),
        file_count,
        total_bytes,
        created_at,
    };
    let mut tx = pool.begin().await?;
    sqlx::query(
        "INSERT INTO workspace_checkpoints (id, session_id, kind, reason, file_count, total_bytes, created_at) \
         VALUES (?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(&checkpoint.id)
    .bind(&checkpoint.session_id)
    .bind(&checkpoint.kind)
    .bind(&checkpoint.reason)
    .bind(checkpoint.file_count)
    .bind(checkpoint.total_bytes)
    .bind(&checkpoint.created_at)
    .execute(&mut *tx)
    .await?;
    for file in &files {
        sqlx::query(
            "INSERT INTO checkpoint_files (checkpoint_id, file_id, path, name, language, summary, size_bytes, content, agent_id, task_id, status, created_at) \
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .bind(&checkpoint.id)
        .bind(&file.id)
        .bind(&file.path)
        .bind(&file.name)
        .bind(&file.language)
        .bind(&file.summary)
        .bind(file.size_bytes)
        .bind(&file.content)
        .bind(&file.agent_id)
        .bind(&file.task_id)
        .bind(&file.status)
        .bind(&file.created_at)
        .execute(&mut *tx)
        .await?;
    }
    prune_checkpoints_on(&mut tx, session_id).await?;
    tx.commit().await?;
    Ok(checkpoint)
}

/// 按上限清理会话快照：先裁剪超过上限的旧自动快照，再裁剪总量超过上限的最旧快照。
async fn prune_checkpoints_on(
    conn: &mut sqlx::SqliteConnection,
    session_id: &str,
) -> Result<(), AppError> {
    let rows: Vec<(String, String)> = sqlx::query_as(
        "SELECT id, kind FROM workspace_checkpoints WHERE session_id = ? ORDER BY created_at DESC, rowid DESC",
    )
    .bind(session_id)
    .fetch_all(&mut *conn)
    .await?;
    let mut remove: Vec<String> = Vec::new();
    let mut kept_autos = 0usize;
    let mut kept_total = 0usize;
    for (id, kind) in &rows {
        if kind == "auto" {
            if kept_autos >= MAX_AUTO_CHECKPOINTS_PER_SESSION {
                remove.push(id.clone());
                continue;
            }
            kept_autos += 1;
        }
        if kept_total >= MAX_CHECKPOINTS_PER_SESSION {
            remove.push(id.clone());
            continue;
        }
        kept_total += 1;
    }
    // 上面按最新在前遍历时，超限的手动快照会在后面被删；保持最新优先。
    for id in remove {
        sqlx::query("DELETE FROM workspace_checkpoints WHERE id = ?")
            .bind(id)
            .execute(&mut *conn)
            .await?;
    }
    Ok(())
}

/// 会话快照列表（最新在前，不含文件明细）。
pub async fn list_checkpoints(
    pool: &SqlitePool,
    session_id: &str,
) -> Result<Vec<WorkspaceCheckpoint>, AppError> {
    let rows = sqlx::query_as::<_, WorkspaceCheckpoint>(
        "SELECT id, session_id, kind, reason, file_count, total_bytes, created_at \
         FROM workspace_checkpoints WHERE session_id = ? ORDER BY created_at DESC, rowid DESC",
    )
    .bind(session_id)
    .fetch_all(pool)
    .await?;
    Ok(rows)
}

pub async fn get_checkpoint(
    pool: &SqlitePool,
    session_id: &str,
    checkpoint_id: &str,
) -> Result<WorkspaceCheckpoint, AppError> {
    sqlx::query_as::<_, WorkspaceCheckpoint>(
        "SELECT id, session_id, kind, reason, file_count, total_bytes, created_at \
         FROM workspace_checkpoints WHERE id = ? AND session_id = ?",
    )
    .bind(checkpoint_id)
    .bind(session_id)
    .fetch_optional(pool)
    .await?
    .ok_or_else(|| AppError::NotFound(format!("checkpoint {checkpoint_id} not found")))
}

pub async fn list_checkpoint_files(
    pool: &SqlitePool,
    checkpoint_id: &str,
) -> Result<Vec<CheckpointFile>, AppError> {
    let rows = sqlx::query_as::<_, CheckpointFile>(
        "SELECT checkpoint_id, file_id, path, name, language, summary, size_bytes, content, agent_id, task_id, status, created_at \
         FROM checkpoint_files WHERE checkpoint_id = ? ORDER BY path ASC",
    )
    .bind(checkpoint_id)
    .fetch_all(pool)
    .await?;
    Ok(rows)
}

/// 快照详情：元数据 + 文件清单（含正文）。
pub async fn get_checkpoint_detail(
    pool: &SqlitePool,
    session_id: &str,
    checkpoint_id: &str,
) -> Result<CheckpointDetail, AppError> {
    let checkpoint = get_checkpoint(pool, session_id, checkpoint_id).await?;
    let files = list_checkpoint_files(pool, checkpoint_id).await?;
    Ok(CheckpointDetail { checkpoint, files })
}

pub async fn delete_checkpoint(
    pool: &SqlitePool,
    session_id: &str,
    checkpoint_id: &str,
) -> Result<(), AppError> {
    let _ = get_checkpoint(pool, session_id, checkpoint_id).await?;
    sqlx::query("DELETE FROM workspace_checkpoints WHERE id = ? AND session_id = ?")
        .bind(checkpoint_id)
        .bind(session_id)
        .execute(pool)
        .await?;
    Ok(())
}

/// 恢复整个工作区到指定快照（非破坏性：历史版本保留，恢复以追加 `restore` 版本记录）。
pub async fn restore_checkpoint(
    pool: &SqlitePool,
    session_id: &str,
    checkpoint_id: &str,
    prune_extra: bool,
) -> Result<RestoreCheckpointResponse, AppError> {
    // BEGIN IMMEDIATE：先读后写的恢复在并发文件写入下直接排队获取写锁，避免升级事务触发 SQLITE_BUSY_SNAPSHOT。
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    // 快照与文件明细必须在同一写事务内读取：并发删除快照时不能把空文件列表当成
    // “空工作区快照”而把当前会话全部文件 prune 掉。
    let checkpoint: WorkspaceCheckpoint = sqlx::query_as(
        "SELECT id, session_id, kind, reason, file_count, total_bytes, created_at \
         FROM workspace_checkpoints WHERE id = ? AND session_id = ?",
    )
    .bind(checkpoint_id)
    .bind(session_id)
    .fetch_optional(&mut *tx)
    .await?
    .ok_or_else(|| AppError::NotFound(format!("checkpoint {checkpoint_id} not found")))?;
    let snapshot_files: Vec<CheckpointFile> = sqlx::query_as(
        "SELECT checkpoint_id, file_id, path, name, language, summary, size_bytes, content, agent_id, task_id, status, created_at \
         FROM checkpoint_files WHERE checkpoint_id = ? ORDER BY path ASC",
    )
    .bind(checkpoint_id)
    .fetch_all(&mut *tx)
    .await?;
    let snapshot_paths: std::collections::HashSet<String> =
        snapshot_files.iter().map(|f| f.path.clone()).collect();

    let current: Vec<FileArtifact> = sqlx::query_as(
        "SELECT id, session_id, task_id, agent_id, name, path, language, size_bytes, summary, content, status, created_at \
         FROM file_artifacts WHERE session_id = ? AND deleted_at IS NULL ORDER BY created_at ASC",
    )
    .bind(session_id)
    .fetch_all(&mut *tx)
    .await?;
    if current.iter().any(|f| f.status == "streaming") {
        return Err(AppError::Conflict(
            "文件正在生成中，请等待生成结束后再恢复快照".into(),
        ));
    }
    let current_by_path: std::collections::HashMap<String, FileArtifact> = current
        .iter()
        .map(|f| (f.path.clone(), f.clone()))
        .collect();
    let mut restored: Vec<FileArtifact> = Vec::new();
    let mut created: Vec<String> = Vec::new();
    let mut updated: Vec<String> = Vec::new();
    let mut unchanged: Vec<String> = Vec::new();
    let mut deleted: Vec<String> = Vec::new();
    let mut affected: Vec<RestoreAffectedFile> = Vec::new();

    for cp in &snapshot_files {
        let path = cp.path.clone();
        if let Some(existing) = current_by_path.get(&path) {
            let identical = existing.content == cp.content
                && existing.name == cp.name
                && existing.language == cp.language
                && existing.summary == cp.summary
                && existing.status == "done";
            if identical {
                unchanged.push(path.clone());
                affected.push(RestoreAffectedFile {
                    path,
                    action: "unchanged".into(),
                    file_id: Some(existing.id.clone()),
                });
                restored.push(existing.clone());
            } else {
                let size_bytes = byte_len(&cp.content);
                sqlx::query(
                    "UPDATE file_artifacts SET content = ?, size_bytes = ?, status = 'done', name = ?, language = ?, summary = ? WHERE id = ?",
                )
                .bind(&cp.content)
                .bind(size_bytes)
                .bind(&cp.name)
                .bind(&cp.language)
                .bind(&cp.summary)
                .bind(&existing.id)
                .execute(&mut *tx)
                .await?;
                append_file_version_on(
                    &mut tx,
                    &existing.id,
                    session_id,
                    &cp.content,
                    size_bytes,
                    "restore",
                    &format!("从快照恢复（checkpoint {checkpoint_id}）"),
                )
                .await?;
                let next = FileArtifact {
                    content: cp.content.clone(),
                    size_bytes,
                    status: "done".into(),
                    name: cp.name.clone(),
                    language: cp.language.clone(),
                    summary: cp.summary.clone(),
                    ..existing.clone()
                };
                updated.push(path.clone());
                affected.push(RestoreAffectedFile {
                    path,
                    action: "updated".into(),
                    file_id: Some(existing.id.clone()),
                });
                restored.push(next);
            }
        } else {
            let size_bytes = byte_len(&cp.content);
            let now = now_iso();
            // 任务可能已不存在（历史快照）：不存在时置空避免外键失败。
            let task_id = match &cp.task_id {
                Some(tid) => {
                    let hit: Option<(String,)> =
                        sqlx::query_as("SELECT id FROM tasks WHERE id = ?")
                            .bind(tid)
                            .fetch_optional(&mut *tx)
                            .await?;
                    hit.map(|(id,)| id)
                }
                None => None,
            };
            let file = FileArtifact {
                id: new_id("fil"),
                session_id: session_id.to_string(),
                task_id,
                agent_id: cp.agent_id.clone(),
                name: cp.name.clone(),
                path: path.clone(),
                language: if cp.language.is_empty() {
                    language_from_name(&cp.path)
                } else {
                    cp.language.clone()
                },
                size_bytes,
                summary: cp.summary.clone(),
                content: cp.content.clone(),
                status: "done".to_string(),
                created_at: now,
            };
            insert_file_on(&mut tx, &file).await?;
            append_file_version_on(
                &mut tx,
                &file.id,
                session_id,
                &cp.content,
                size_bytes,
                "restore",
                &format!("从快照恢复创建（checkpoint {checkpoint_id}）"),
            )
            .await?;
            created.push(path.clone());
            affected.push(RestoreAffectedFile {
                path,
                action: "created".into(),
                file_id: Some(file.id.clone()),
            });
            restored.push(file);
        }
    }

    if prune_extra {
        let now = now_iso();
        for extra in current.iter().filter(|f| !snapshot_paths.contains(&f.path)) {
            append_file_version_on(
                &mut tx,
                &extra.id,
                session_id,
                &extra.content,
                extra.size_bytes,
                "restore",
                &format!("快照恢复时移出工作区（checkpoint {checkpoint_id}）"),
            )
            .await?;
            sqlx::query("UPDATE file_artifacts SET deleted_at = ? WHERE id = ?")
                .bind(&now)
                .bind(&extra.id)
                .execute(&mut *tx)
                .await?;
            deleted.push(extra.path.clone());
            affected.push(RestoreAffectedFile {
                path: extra.path.clone(),
                action: "deleted".into(),
                file_id: Some(extra.id.clone()),
            });
        }
    }

    tx.commit().await?;
    Ok(RestoreCheckpointResponse {
        checkpoint,
        restored,
        created,
        updated,
        unchanged,
        deleted,
        affected,
        prune_extra,
    })
}
