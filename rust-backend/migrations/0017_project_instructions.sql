-- 0017_project_instructions.sql — 项目规范（instructions）字段
-- 每个项目可配置一段规范文本，真实模型编排时注入所有 Agent 系统提示词；存量项目默认空串。
ALTER TABLE projects ADD COLUMN instructions TEXT NOT NULL DEFAULT '';
