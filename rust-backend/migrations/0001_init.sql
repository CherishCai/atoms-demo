-- 0001_init.sql — AI Agent 多智能体工作台初始表结构
-- 字段命名与前端 app/frontend/src/lib/types.ts 保持一致（snake_case）。

PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS projects (
    id          TEXT PRIMARY KEY,
    name        TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    created_at  TEXT NOT NULL,
    updated_at  TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
    id          TEXT PRIMARY KEY,
    project_id  TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    title       TEXT NOT NULL,
    status      TEXT NOT NULL DEFAULT 'idle', -- idle | running | done
    created_at  TEXT NOT NULL,
    updated_at  TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_sessions_project ON sessions(project_id);
CREATE INDEX IF NOT EXISTS idx_sessions_updated ON sessions(updated_at DESC);

CREATE TABLE IF NOT EXISTS messages (
    id          TEXT PRIMARY KEY,
    session_id  TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    seq         INTEGER NOT NULL,
    role        TEXT NOT NULL,               -- user | agent | system
    agent_id    TEXT,                        -- lead | research | writer | coder | reviewer
    content     TEXT NOT NULL DEFAULT '',
    status      TEXT NOT NULL DEFAULT 'done',-- streaming | done | error
    kind        TEXT,                        -- normal | summary | dispatch
    task_ref    TEXT,
    created_at  TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_messages_session_seq ON messages(session_id, seq);

CREATE TABLE IF NOT EXISTS tasks (
    id                TEXT PRIMARY KEY,
    session_id        TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    seq               INTEGER NOT NULL,
    title             TEXT NOT NULL,
    description       TEXT NOT NULL DEFAULT '',
    assignee_agent_id TEXT NOT NULL,
    status            TEXT NOT NULL DEFAULT 'pending', -- pending | in_progress | done
    result            TEXT,
    created_at        TEXT NOT NULL,
    updated_at        TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_tasks_session_seq ON tasks(session_id, seq);

CREATE TABLE IF NOT EXISTS file_artifacts (
    id          TEXT PRIMARY KEY,
    session_id  TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    task_id     TEXT REFERENCES tasks(id) ON DELETE SET NULL,
    name        TEXT NOT NULL,
    path        TEXT NOT NULL,
    language    TEXT NOT NULL DEFAULT 'text',
    size_bytes  INTEGER NOT NULL DEFAULT 0,
    summary     TEXT NOT NULL DEFAULT '',
    content     TEXT NOT NULL DEFAULT '',
    created_at  TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_files_session ON file_artifacts(session_id);

CREATE TABLE IF NOT EXISTS process_steps (
    id          TEXT PRIMARY KEY,
    session_id  TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    seq         INTEGER NOT NULL,
    key         TEXT NOT NULL,               -- decompose | dispatch | execute | review | summarize
    title       TEXT NOT NULL,
    detail      TEXT NOT NULL DEFAULT '',
    agent_id    TEXT NOT NULL,
    status      TEXT NOT NULL DEFAULT 'pending', -- pending | in_progress | done
    created_at  TEXT NOT NULL,
    updated_at  TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_steps_session_seq ON process_steps(session_id, seq);
