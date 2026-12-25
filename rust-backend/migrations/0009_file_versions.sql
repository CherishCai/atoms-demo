-- 0009_file_versions.sql — 文件版本历史（每次有效写入保存一份快照，支持查看 Diff 与回滚）
CREATE TABLE IF NOT EXISTS file_versions (
    id          TEXT PRIMARY KEY,
    file_id     TEXT NOT NULL REFERENCES file_artifacts(id) ON DELETE CASCADE,
    session_id  TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    version     INTEGER NOT NULL,
    content     TEXT NOT NULL DEFAULT '',
    size_bytes  INTEGER NOT NULL DEFAULT 0,
    source      TEXT NOT NULL DEFAULT 'model', -- api | model | tool | rollback | recovery | initial
    summary     TEXT NOT NULL DEFAULT '',
    created_at  TEXT NOT NULL,
    UNIQUE(file_id, version)
);

CREATE INDEX IF NOT EXISTS idx_file_versions_file ON file_versions(file_id, version);

-- 为已有文件补一条初始版本快照（非空内容）。
INSERT OR IGNORE INTO file_versions (id, file_id, session_id, version, content, size_bytes, source, summary, created_at)
SELECT 'filv_' || lower(hex(randomblob(12))), id, session_id, 1, content, size_bytes, 'initial', '历史快照', created_at
FROM file_artifacts
WHERE content <> '';
