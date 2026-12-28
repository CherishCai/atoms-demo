-- 0014_session_summaries.sql — 会话级滚动上下文摘要（scope 区分对话历史 dialog 与按角色 agent:<role>）
-- 每 (session_id, scope) 仅保留一条最新摘要，covered_upto 记录已覆盖的游标（消息 seq / 任务 seq）。
CREATE TABLE IF NOT EXISTS session_summaries (
    session_id   TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    scope        TEXT NOT NULL,
    summary      TEXT NOT NULL DEFAULT '',
    covered_upto TEXT NOT NULL DEFAULT '',
    updated_at   TEXT NOT NULL,
    PRIMARY KEY (session_id, scope)
);

CREATE INDEX IF NOT EXISTS idx_session_summaries_session
    ON session_summaries(session_id);
