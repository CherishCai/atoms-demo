-- 0007_message_segments.sql — 消息的有序过程分段（thinking / message / tool 按发生顺序存储）
-- 用于前端按时间线渲染 Agent 输出框，并在刷新 / 重连后保持顺序与思考过程。
ALTER TABLE messages ADD COLUMN segments TEXT;
