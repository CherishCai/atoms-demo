-- 0006_run_records.sql — 沙箱运行记录（容器内执行产物构建 / 运行命令）
-- runtime：podman | docker | simulated（无容器运行时时的回退模拟）
-- status：running | success | failed
CREATE TABLE IF NOT EXISTS run_records (
    id           TEXT PRIMARY KEY,
    session_id   TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    file_id      TEXT REFERENCES file_artifacts(id) ON DELETE SET NULL,
    command      TEXT NOT NULL,
    status       TEXT NOT NULL DEFAULT 'running',
    output       TEXT NOT NULL DEFAULT '',
    exit_code    INTEGER,
    container_id TEXT,
    runtime      TEXT NOT NULL DEFAULT 'simulated',
    created_at   TEXT NOT NULL,
    finished_at  TEXT
);

CREATE INDEX IF NOT EXISTS idx_runs_session ON run_records(session_id, created_at);
