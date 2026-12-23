-- 0003_message_question.sql — 为消息增加 question（JSON 文本），承载主控的提问卡片（kind=question）
ALTER TABLE messages ADD COLUMN question TEXT;
