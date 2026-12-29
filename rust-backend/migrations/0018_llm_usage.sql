-- 0018_llm_usage.sql — 模型调用用量统计
-- 每次真实模型调用完成后记录一条用量（token 计数与可选费用估算）；随会话级联删除。
CREATE TABLE IF NOT EXISTS llm_usage (
    id                TEXT PRIMARY KEY,
    session_id        TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    role              TEXT NOT NULL,
    model             TEXT NOT NULL,
    prompt_tokens     INTEGER NOT NULL DEFAULT 0,
    candidates_tokens INTEGER NOT NULL DEFAULT 0,
    total_tokens      INTEGER NOT NULL DEFAULT 0,
    cost              REAL,
    created_at        TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_llm_usage_session
    ON llm_usage(session_id, created_at);
