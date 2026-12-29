-- 0016_perf_indexes.sql — 性能索引新增与冗余索引清理
-- 设置页审批审计面板按 status 过滤并按 requested_at DESC（同值按 rowid DESC）分页；
-- (status, requested_at DESC) 可同时完成 status 过滤与 requested_at DESC 排序（索引内的 rowid 为隐式升序键）；
-- 当 requested_at 存在相同值且需要按 rowid DESC 排序时，SQLite 仍会使用临时排序兜底，
-- 因此该索引不保证完全消除 temp sort。
CREATE INDEX IF NOT EXISTS idx_write_approvals_status_time
    ON write_approvals(status, requested_at DESC);

-- file_versions 已有 UNIQUE(file_id, version) 自动索引，idx_file_versions_file 完全冗余。
DROP INDEX IF EXISTS idx_file_versions_file;

-- session_summaries 主键 (session_id, scope) 已覆盖按 session_id 查询，idx_session_summaries_session 冗余。
DROP INDEX IF EXISTS idx_session_summaries_session;
