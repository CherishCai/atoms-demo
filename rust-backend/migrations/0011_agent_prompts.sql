-- 0011_agent_prompts.sql — 平台系统配置：各预置 Agent 角色的系统提示词覆盖（未配置时使用内置默认提示词）
CREATE TABLE IF NOT EXISTS agent_prompts (
    role_id    TEXT PRIMARY KEY,
    prompt     TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
