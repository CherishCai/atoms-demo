-- 0023_search_fts_final_only.sql — 仅在消息 / 文件离开 streaming 态后写入 FTS 索引
-- 流式进度更新（约每 200ms / 512 字符一次）不再触发整行 FTS 删除 + 重建，避免长文本写入放大。
-- 应用层 LIKE / FTS 查询同样排除 streaming 行，保持两条检索路径结果一致。

DROP TRIGGER IF EXISTS messages_fts_ai;
DROP TRIGGER IF EXISTS messages_fts_ad;
DROP TRIGGER IF EXISTS messages_fts_au;

CREATE TRIGGER messages_fts_ai AFTER INSERT ON messages
WHEN new.status <> 'streaming'
BEGIN
    INSERT INTO messages_fts(rowid, content) VALUES (new.rowid, new.content);
END;

CREATE TRIGGER messages_fts_ad AFTER DELETE ON messages
WHEN old.status <> 'streaming'
BEGIN
    INSERT INTO messages_fts(messages_fts, rowid, content)
        VALUES ('delete', old.rowid, old.content);
END;

-- 终态之间的内容 / 状态更新：先删旧条目再写新条目。
CREATE TRIGGER messages_fts_au_final AFTER UPDATE OF content, status ON messages
WHEN old.status <> 'streaming' AND new.status <> 'streaming'
BEGIN
    INSERT INTO messages_fts(messages_fts, rowid, content)
        VALUES ('delete', old.rowid, old.content);
    INSERT INTO messages_fts(rowid, content) VALUES (new.rowid, new.content);
END;

-- 首次结束流式（streaming -> done/error）：旧内容未入索引，只写终态条目。
CREATE TRIGGER messages_fts_au_from_streaming AFTER UPDATE OF content, status ON messages
WHEN old.status = 'streaming' AND new.status <> 'streaming'
BEGIN
    INSERT INTO messages_fts(rowid, content) VALUES (new.rowid, new.content);
END;

-- 反向回到 streaming（异常路径）：移除已入索引的旧条目。
CREATE TRIGGER messages_fts_au_to_streaming AFTER UPDATE OF content, status ON messages
WHEN old.status <> 'streaming' AND new.status = 'streaming'
BEGIN
    INSERT INTO messages_fts(messages_fts, rowid, content)
        VALUES ('delete', old.rowid, old.content);
END;

DROP TRIGGER IF EXISTS file_artifacts_fts_ai;
DROP TRIGGER IF EXISTS file_artifacts_fts_ad;
DROP TRIGGER IF EXISTS file_artifacts_fts_au;

CREATE TRIGGER file_artifacts_fts_ai AFTER INSERT ON file_artifacts
WHEN new.status <> 'streaming'
BEGIN
    INSERT INTO file_artifacts_fts(rowid, content) VALUES (new.rowid, new.content);
END;

CREATE TRIGGER file_artifacts_fts_ad AFTER DELETE ON file_artifacts
WHEN old.status <> 'streaming'
BEGIN
    INSERT INTO file_artifacts_fts(file_artifacts_fts, rowid, content)
        VALUES ('delete', old.rowid, old.content);
END;

CREATE TRIGGER file_artifacts_fts_au_final AFTER UPDATE OF content, status ON file_artifacts
WHEN old.status <> 'streaming' AND new.status <> 'streaming'
BEGIN
    INSERT INTO file_artifacts_fts(file_artifacts_fts, rowid, content)
        VALUES ('delete', old.rowid, old.content);
    INSERT INTO file_artifacts_fts(rowid, content) VALUES (new.rowid, new.content);
END;

CREATE TRIGGER file_artifacts_fts_au_from_streaming AFTER UPDATE OF content, status ON file_artifacts
WHEN old.status = 'streaming' AND new.status <> 'streaming'
BEGIN
    INSERT INTO file_artifacts_fts(rowid, content) VALUES (new.rowid, new.content);
END;

CREATE TRIGGER file_artifacts_fts_au_to_streaming AFTER UPDATE OF content, status ON file_artifacts
WHEN old.status <> 'streaming' AND new.status = 'streaming'
BEGIN
    INSERT INTO file_artifacts_fts(file_artifacts_fts, rowid, content)
        VALUES ('delete', old.rowid, old.content);
END;

-- 重建索引并剔除仍在 streaming 中的行，保证存量数据与新的触发器口径一致。
INSERT INTO messages_fts(messages_fts) VALUES ('rebuild');
INSERT INTO messages_fts(messages_fts, rowid, content)
    SELECT 'delete', rowid, content FROM messages WHERE status = 'streaming';

INSERT INTO file_artifacts_fts(file_artifacts_fts) VALUES ('rebuild');
INSERT INTO file_artifacts_fts(file_artifacts_fts, rowid, content)
    SELECT 'delete', rowid, content FROM file_artifacts WHERE status = 'streaming';
