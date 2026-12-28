-- 0013_attachments.sql — 会话附件：按会话存储字节（SQLite BLOB），可关联到发送它的用户消息。
-- content 存原始字节；materialized_path 为文本类附件物化到工作区（file_artifacts）的相对路径，二进制为 NULL。
CREATE TABLE IF NOT EXISTS attachments (
    id                TEXT PRIMARY KEY,
    session_id        TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    message_id        TEXT REFERENCES messages(id) ON DELETE SET NULL,
    filename          TEXT NOT NULL,
    mime              TEXT NOT NULL DEFAULT 'application/octet-stream',
    size_bytes        INTEGER NOT NULL DEFAULT 0,
    content           BLOB NOT NULL,
    materialized_path TEXT,
    created_at        TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_attachments_session
    ON attachments(session_id, created_at);
CREATE INDEX IF NOT EXISTS idx_attachments_message
    ON attachments(message_id);
