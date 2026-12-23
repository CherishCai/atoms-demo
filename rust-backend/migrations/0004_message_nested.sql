-- 0004_message_nested.sql — 为消息增加指派卡片、工具调用与嵌套回复字段
-- assignment：kind=assignment 的指派卡片内容（主控 → 子 Agent 的 Assignment JSON）
-- tools：消息携带的工具调用列表（ToolCall 数组 JSON，按执行顺序）
-- parent_ref：嵌套回复的父消息 id（通常指向对应的指派卡片消息）
ALTER TABLE messages ADD COLUMN assignment TEXT;
ALTER TABLE messages ADD COLUMN tools TEXT;
ALTER TABLE messages ADD COLUMN parent_ref TEXT;

CREATE INDEX IF NOT EXISTS idx_messages_session_parent ON messages(session_id, parent_ref);
