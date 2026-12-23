-- 0002_message_run_ref.sql — 为消息增加 run_ref，用于把主控的「已处理 N 个步骤」活动卡片关联到对应轮次
ALTER TABLE messages ADD COLUMN run_ref TEXT;

CREATE INDEX IF NOT EXISTS idx_messages_session_run ON messages(session_id, run_ref);
