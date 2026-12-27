use std::sync::Arc;
use std::time::Duration;

use adk_rust::prelude::*;
use futures_util::StreamExt;

use crate::models::AgentRole;

/// 单次模型调用超时（含流式读取总时长）；超时后按阶段回退或重试，避免上游挂起长期占用运行。
pub const LLM_REQUEST_TIMEOUT: Duration = Duration::from_secs(120);

pub fn llm_timeout_message() -> String {
    format!("模型调用超时（超过 {} 秒）", LLM_REQUEST_TIMEOUT.as_secs())
}

/// 非流式模型调用：单次超时 + 失败时最多重试一次（仅在尚未取得内容时）。
pub async fn collect_text_with_retry(
    client: &Arc<dyn Llm>,
    request: LlmRequest,
) -> std::result::Result<String, String> {
    let mut last_err = String::new();
    for attempt in 0..2 {
        // 单次尝试的总截止时间覆盖「发起请求 + 读完整个流」；流中途超时也会保留已生成内容，与流式路径一致。
        let deadline = tokio::time::Instant::now() + LLM_REQUEST_TIMEOUT;
        let mut acc = String::new();
        let mut failed = false;
        match tokio::time::timeout_at(deadline, client.generate_content(request.clone(), false))
            .await
        {
            Ok(Ok(mut stream)) => loop {
                match tokio::time::timeout_at(deadline, stream.next()).await {
                    Ok(Some(Ok(response))) => {
                        if let Some(content) = response.content {
                            for part in content.parts.iter() {
                                if let Some(text) = part.text() {
                                    acc.push_str(text);
                                }
                            }
                        }
                    }
                    Ok(Some(Err(err))) => {
                        last_err = err.to_string();
                        failed = true;
                        break;
                    }
                    Ok(None) => break,
                    Err(_) => {
                        last_err = llm_timeout_message();
                        failed = true;
                        break;
                    }
                }
            },
            Ok(Err(err)) => {
                last_err = err.to_string();
                failed = true;
            }
            Err(_) => {
                last_err = llm_timeout_message();
                failed = true;
            }
        }
        if !failed || !acc.trim().is_empty() {
            return Ok(acc);
        }
        if attempt == 0 {
            tracing::warn!("模型调用失败，重试一次：{last_err}");
        }
    }
    Err(last_err)
}

/// 预置的 5 个 Agent 角色，与前端 `src/lib/agents.ts` 保持一致。
pub fn agent_roles() -> Vec<AgentRole> {
    vec![
        AgentRole {
            id: "lead".into(),
            name: "主控调度".into(),
            person_name: Some("Mike".into()),
            role: "Lead Orchestrator".into(),
            description: "理解需求、拆解任务并分派给子 Agent，最后汇总结果回复用户。".into(),
            accent: "#C8322B".into(),
            status: "idle".into(),
        },
        AgentRole {
            id: "research".into(),
            name: "调研".into(),
            person_name: None,
            role: "Researcher".into(),
            description: "收集背景信息、梳理约束与风险，为方案提供依据。".into(),
            accent: "#2563A8".into(),
            status: "idle".into(),
        },
        AgentRole {
            id: "writer".into(),
            name: "写作".into(),
            person_name: None,
            role: "Writer".into(),
            description: "撰写文档、方案与说明，保证结构清晰、表达准确。".into(),
            accent: "#8A5A2B".into(),
            status: "idle".into(),
        },
        AgentRole {
            id: "coder".into(),
            name: "编码".into(),
            person_name: Some("Alex".into()),
            role: "Engineer".into(),
            description: "产出工程代码、配置与脚本，落实可执行的实现。".into(),
            accent: "#2F7D5B".into(),
            status: "idle".into(),
        },
        AgentRole {
            id: "reviewer".into(),
            name: "评审".into(),
            person_name: None,
            role: "Reviewer".into(),
            description: "检查产出质量、一致性与风险，给出改进意见。".into(),
            accent: "#6B4FA3".into(),
            status: "idle".into(),
        },
    ]
}

/// 角色系统提示词：真实模型模式下作为 system 消息，也是演示编排的文案依据。
pub fn instructions() -> Vec<(&'static str, &'static str, &'static str)> {
    vec![
        (
            "lead",
            "主控调度",
            "你是主控调度 Agent。理解用户需求，将其拆解为 3-5 个可执行任务并分派给调研、写作、编码、评审子 Agent；待子 Agent 返回结果后整合为简洁的汇总回复。",
        ),
        (
            "research",
            "调研",
            "你是调研 Agent。围绕任务梳理背景、目标用户、约束条件与潜在风险，输出要点清晰的调研结论。",
        ),
        (
            "writer",
            "写作",
            "你是写作 Agent。将调研与方案整理成结构清晰、可直接查阅的中文文档，避免空话。",
        ),
        (
            "coder",
            "编码",
            "你是编码 Agent。根据任务产出可执行的代码、配置或数据模型定义，并说明关键设计取舍。",
        ),
        (
            "reviewer",
            "评审",
            "你是评审 Agent。核对交付的一致性、完整性与风险，给出明确结论和可执行的改进建议。",
        ),
    ]
}

/// 按角色 id 取内置系统提示词（平台未自定义时使用）。
pub fn instruction_for(role_id: &str) -> &'static str {
    instructions()
        .into_iter()
        .find(|(id, _, _)| *id == role_id)
        .map(|(_, _, instruction)| instruction)
        .unwrap_or("你是多智能体工作台中的协作 Agent，请用简洁的中文回复。")
}

/// 平台系统配置允许编辑的系统提示词最大字符数（按 Unicode 字符计）。
pub const MAX_INSTRUCTION_CHARS: usize = 8000;

/// 按角色 id 解析当前生效的系统提示词：优先平台系统配置中的自定义值，未配置或读取失败时回退内置默认值。
pub async fn resolve_instruction(pool: &sqlx::SqlitePool, role_id: &str) -> String {
    match crate::repo::get_agent_prompt(pool, role_id).await {
        Ok(Some(prompt)) if !prompt.trim().is_empty() => prompt,
        Ok(_) => instruction_for(role_id).to_string(),
        Err(err) => {
            tracing::warn!("读取 Agent 系统提示词失败，回退内置默认提示词（{role_id}）：{err}");
            instruction_for(role_id).to_string()
        }
    }
}

/// 真实模型启用时构建 adk-rust 的 OpenAI 兼容客户端（`LLM_ENABLED=true` 且提供 `LLM_API_KEY`）。
///
/// 使用 `OpenAICompatibleConfig::new(api_key, model)` + `with_base_url` / `with_provider_name`
/// 指向任意 OpenAI 兼容的 Chat Completions 服务（OpenAI、DeepSeek、通义、vLLM、Ollama 等）。
pub fn build_llm_client(
    api_key: &str,
    model: &str,
    base_url: &str,
    provider_name: &str,
) -> std::result::Result<Arc<dyn Llm>, String> {
    let config = OpenAICompatibleConfig::new(api_key, model)
        .with_provider_name(provider_name)
        .with_base_url(base_url);
    let client = OpenAICompatible::new(config).map_err(|e| e.to_string())?;
    Ok(Arc::new(client))
}
