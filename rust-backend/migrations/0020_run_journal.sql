-- 0020_run_journal.sql — 运行事件日志（run journal）
-- 每会话持久化最近一轮运行的 EngineEvent（AG-UI 事件源），供进程重启 / 刷新后 attach 重放。
-- 可重入写法：全部使用 IF NOT EXISTS，重复执行安全。
CREATE TABLE IF NOT EXISTS run_events (
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    seq        INTEGER NOT NULL,
    run_id     TEXT NOT NULL DEFAULT '',
    event_json TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (session_id, seq)
);

-- 主键 (session_id, seq) 已覆盖按会话顺序重放与按 seq 修剪的查询；
-- 额外补充按 run_id 定位最近一轮运行的索引（启动恢复扫描）。
CREATE INDEX IF NOT EXISTS idx_run_events_session_run
    ON run_events(session_id, run_id, seq);
