use axum::Json;
use axum::extract::{Path, State};

use crate::agents;
use crate::error::AppError;
use crate::models::{AgentPromptEntry, UpdateAgentPrompt};
use crate::repo;
use crate::state::AppState;

fn default_instruction(role_id: &str) -> Option<(&'static str, &'static str)> {
    agents::instructions()
        .into_iter()
        .find(|(id, _, _)| *id == role_id)
        .map(|(_, name, instruction)| (name, instruction))
}

fn build_entry(
    role_id: &str,
    name: &str,
    default_prompt: &str,
    override_row: Option<(String, String)>,
) -> AgentPromptEntry {
    let role = agents::agent_roles().into_iter().find(|r| r.id == role_id);
    let (prompt, customized, updated_at) = match override_row {
        Some((prompt, updated_at)) => (prompt, true, Some(updated_at)),
        None => (default_prompt.to_string(), false, None),
    };
    AgentPromptEntry {
        id: role_id.to_string(),
        name: name.to_string(),
        role: role.as_ref().map(|r| r.role.clone()).unwrap_or_default(),
        description: role
            .as_ref()
            .map(|r| r.description.clone())
            .unwrap_or_default(),
        default_prompt: default_prompt.to_string(),
        prompt,
        customized,
        updated_at,
    }
}

/// `GET /api/settings/agent-prompts`：列出 5 个预置 Agent 的系统提示词（内置默认值 + 当前生效值）。
pub(super) async fn list_agent_prompts(
    State(st): State<AppState>,
) -> Result<Json<Vec<AgentPromptEntry>>, AppError> {
    let overrides = repo::list_agent_prompts(&st.pool).await?;
    let entries = agents::instructions()
        .into_iter()
        .map(|(id, name, default_prompt)| {
            build_entry(id, name, default_prompt, overrides.get(id).cloned())
        })
        .collect();
    Ok(Json(entries))
}

/// `PUT /api/settings/agent-prompts/{id}`：保存角色系统提示词覆盖；提交内置默认值时自动清除覆盖。
pub(super) async fn update_agent_prompt(
    State(st): State<AppState>,
    Path(id): Path<String>,
    payload: Result<Json<UpdateAgentPrompt>, axum::extract::rejection::JsonRejection>,
) -> Result<Json<AgentPromptEntry>, AppError> {
    let Json(body) = payload
        .map_err(|err| AppError::BadRequest(format!("请求体格式非法：{}", err.body_text())))?;
    let Some((name, default_prompt)) = default_instruction(&id) else {
        return Err(AppError::NotFound(format!("agent {id} not found")));
    };
    let prompt = body.prompt.trim().to_string();
    if prompt.is_empty() {
        return Err(AppError::BadRequest("系统提示词不能为空".into()));
    }
    if prompt.chars().count() > agents::MAX_INSTRUCTION_CHARS {
        return Err(AppError::BadRequest(format!(
            "系统提示词不能超过 {} 个字符",
            agents::MAX_INSTRUCTION_CHARS
        )));
    }
    let override_row = if prompt == default_prompt {
        repo::delete_agent_prompt(&st.pool, &id).await?;
        None
    } else {
        let updated_at = repo::upsert_agent_prompt(&st.pool, &id, &prompt).await?;
        Some((prompt, updated_at))
    };
    Ok(Json(build_entry(&id, name, default_prompt, override_row)))
}

/// `DELETE /api/settings/agent-prompts/{id}`：清除角色自定义提示词，恢复内置默认值。
pub(super) async fn reset_agent_prompt(
    State(st): State<AppState>,
    Path(id): Path<String>,
) -> Result<Json<AgentPromptEntry>, AppError> {
    let Some((name, default_prompt)) = default_instruction(&id) else {
        return Err(AppError::NotFound(format!("agent {id} not found")));
    };
    repo::delete_agent_prompt(&st.pool, &id).await?;
    Ok(Json(build_entry(&id, name, default_prompt, None)))
}
