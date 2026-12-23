-- 0005_file_streaming.sql — 文件产物支持流式生成与归属 Agent
-- agent_id：产出该文件的子 Agent（research / writer / coder / reviewer）
-- status：streaming（正在写入，代码面板实时刷新）| done（已完成）
ALTER TABLE file_artifacts ADD COLUMN agent_id TEXT;
ALTER TABLE file_artifacts ADD COLUMN status TEXT NOT NULL DEFAULT 'done';
