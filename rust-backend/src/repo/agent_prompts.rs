use std::collections::HashMap;

use sqlx::SqlitePool;

use crate::error::AppError;

use super::now_iso;

/// 全部已自定义的 Agent 系统提示词：`role_id -> (prompt, updated_at)`。
pub async fn list_agent_prompts(
    pool: &SqlitePool,
) -> Result<HashMap<String, (String, String)>, AppError> {
    let rows = sqlx::query_as::<_, (String, String, String)>(
        "SELECT role_id, prompt, updated_at FROM agent_prompts",
    )
    .fetch_all(pool)
    .await?;
    Ok(rows
        .into_iter()
        .map(|(role_id, prompt, updated_at)| (role_id, (prompt, updated_at)))
        .collect())
}

/// 读取单个角色的自定义系统提示词；未配置返回 `None`。
pub async fn get_agent_prompt(
    pool: &SqlitePool,
    role_id: &str,
) -> Result<Option<String>, AppError> {
    let row = sqlx::query_scalar::<_, String>("SELECT prompt FROM agent_prompts WHERE role_id = ?")
        .bind(role_id)
        .fetch_optional(pool)
        .await?;
    Ok(row)
}

/// 写入或覆盖单个角色的系统提示词，返回更新后的 `updated_at`。
pub async fn upsert_agent_prompt(
    pool: &SqlitePool,
    role_id: &str,
    prompt: &str,
) -> Result<String, AppError> {
    let updated_at = now_iso();
    sqlx::query(
        "INSERT INTO agent_prompts (role_id, prompt, updated_at) VALUES (?, ?, ?) \
         ON CONFLICT(role_id) DO UPDATE SET prompt = excluded.prompt, updated_at = excluded.updated_at",
    )
    .bind(role_id)
    .bind(prompt)
    .bind(&updated_at)
    .execute(pool)
    .await?;
    Ok(updated_at)
}

/// 删除单个角色的系统提示词覆盖（恢复内置默认提示词）；不存在时为空操作。
pub async fn delete_agent_prompt(pool: &SqlitePool, role_id: &str) -> Result<(), AppError> {
    sqlx::query("DELETE FROM agent_prompts WHERE role_id = ?")
        .bind(role_id)
        .execute(pool)
        .await?;
    Ok(())
}
