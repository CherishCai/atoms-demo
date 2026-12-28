-- 0012_workspace_checkpoints.sql — 会话级工作区 checkpoint 与 Agent 写文件前审批策略/记录
-- 兼容旧数据：新表均为 CREATE TABLE IF NOT EXISTS；file_artifacts 仅追加可空列 deleted_at。

-- 会话工作区快照元数据：kind = manual（手动）/ auto（自动），reason 为说明文本。
CREATE TABLE IF NOT EXISTS workspace_checkpoints (
    id          TEXT PRIMARY KEY,
    session_id  TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    kind        TEXT NOT NULL DEFAULT 'manual',
    reason      TEXT NOT NULL DEFAULT '',
    file_count  INTEGER NOT NULL DEFAULT 0,
    total_bytes INTEGER NOT NULL DEFAULT 0,
    created_at  TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_workspace_checkpoints_session
    ON workspace_checkpoints(session_id, created_at DESC);

-- 快照内每个文件的工作区快照（按 path 维度保存完整内容与元信息）。
CREATE TABLE IF NOT EXISTS checkpoint_files (
    checkpoint_id TEXT NOT NULL REFERENCES workspace_checkpoints(id) ON DELETE CASCADE,
    file_id       TEXT NOT NULL DEFAULT '',
    path          TEXT NOT NULL,
    name          TEXT NOT NULL,
    language      TEXT NOT NULL DEFAULT 'text',
    summary       TEXT NOT NULL DEFAULT '',
    size_bytes    INTEGER NOT NULL DEFAULT 0,
    content       TEXT NOT NULL DEFAULT '',
    agent_id      TEXT,
    task_id       TEXT,
    status        TEXT NOT NULL DEFAULT 'done',
    created_at    TEXT NOT NULL,
    PRIMARY KEY (checkpoint_id, path)
);

-- 会话级写文件审批策略：auto（默认，自动应用）| ask（写前审批）；缺少记录视为 auto。
CREATE TABLE IF NOT EXISTS session_write_policies (
    session_id  TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
    policy      TEXT NOT NULL DEFAULT 'auto',
    updated_at  TEXT NOT NULL
);

-- Agent 写文件审批记录（审计 + 刷新后恢复未决审批）：status = pending | approved | rejected | expired | cancelled。
CREATE TABLE IF NOT EXISTS write_approvals (
    id           TEXT PRIMARY KEY,
    session_id   TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    message_id   TEXT,
    tool_id      TEXT,
    tool_name    TEXT NOT NULL,
    agent_id     TEXT NOT NULL DEFAULT '',
    path         TEXT NOT NULL,
    change_type  TEXT NOT NULL DEFAULT 'update', -- create | update
    old_content  TEXT NOT NULL DEFAULT '',
    new_content  TEXT NOT NULL DEFAULT '',
    diff         TEXT NOT NULL DEFAULT '',
    status       TEXT NOT NULL DEFAULT 'pending',
    reason       TEXT NOT NULL DEFAULT '',
    requested_at TEXT NOT NULL,
    decided_at   TEXT,
    decided_by   TEXT NOT NULL DEFAULT ''
);

CREATE INDEX IF NOT EXISTS idx_write_approvals_session
    ON write_approvals(session_id, requested_at DESC);
CREATE INDEX IF NOT EXISTS idx_write_approvals_status
    ON write_approvals(session_id, status);

-- 软删除标记：快照恢复时移除「快照之后新增」的文件不物理删除行与版本历史，仅标记 deleted_at 并从工作区列表隐藏。
ALTER TABLE file_artifacts ADD COLUMN deleted_at TEXT;

CREATE INDEX IF NOT EXISTS idx_files_session_active
    ON file_artifacts(session_id, deleted_at);
