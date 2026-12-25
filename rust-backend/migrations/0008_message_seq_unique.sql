-- 0008_message_seq_unique.sql — 保证同一会话内消息序号唯一，避免并发写入产生重复 seq
-- 先修复历史数据中可能存在的重复（按原 seq 顺序重新编号），再建立唯一索引，避免旧库升级失败。
WITH ranked AS (
    SELECT id, ROW_NUMBER() OVER (PARTITION BY session_id ORDER BY seq, created_at, rowid) AS rn
    FROM messages
)
UPDATE messages SET seq = (SELECT rn FROM ranked WHERE ranked.id = messages.id);
DROP INDEX IF EXISTS idx_messages_session_seq;
CREATE UNIQUE INDEX IF NOT EXISTS idx_messages_session_seq ON messages(session_id, seq);
