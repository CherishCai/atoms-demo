-- 0010_indexes.sql — 补充高频查询缺失的普通索引（不使用 UNIQUE 约束，兼容已有重复数据）
-- file_versions 按会话查询文件版本历史
CREATE INDEX IF NOT EXISTS idx_file_versions_session ON file_versions(session_id);
-- run_records 按产物文件查询运行记录
CREATE INDEX IF NOT EXISTS idx_run_records_file ON run_records(file_id);
-- file_artifacts 按会话 + 路径定位文件（工具读写 / 版本更新）
CREATE INDEX IF NOT EXISTS idx_files_session_path ON file_artifacts(session_id, path);
