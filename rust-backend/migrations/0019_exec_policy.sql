-- 0019_exec_policy.sql — 会话级命令执行前审批策略
-- 仅允许 auto（默认，直接执行）| ask（执行前审批）；存量会话默认 auto，保持历史行为不变。
ALTER TABLE sessions ADD COLUMN exec_policy TEXT NOT NULL DEFAULT 'auto';
