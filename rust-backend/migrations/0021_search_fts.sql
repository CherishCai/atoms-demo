-- 0021_search_fts.sql — 跨会话搜索 FTS5 全文索引（trigram tokenizer，支持中文 / 英文子串匹配）
-- 外部内容表（content=原表, content_rowid='rowid'）+ 同步触发器 + 存量数据回填；全部语句可重入。
-- 短于 3 个字符的查询（trigram 不产生 token）在应用层回退 LIKE 路径。

-- 消息正文全文索引
CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
    content,
    content='messages',
    content_rowid='rowid',
    tokenize='trigram'
);

CREATE TRIGGER IF NOT EXISTS messages_fts_ai AFTER INSERT ON messages BEGIN
    INSERT INTO messages_fts(rowid, content) VALUES (new.rowid, new.content);
END;

CREATE TRIGGER IF NOT EXISTS messages_fts_ad AFTER DELETE ON messages BEGIN
    INSERT INTO messages_fts(messages_fts, rowid, content)
        VALUES ('delete', old.rowid, old.content);
END;

CREATE TRIGGER IF NOT EXISTS messages_fts_au AFTER UPDATE OF content ON messages BEGIN
    INSERT INTO messages_fts(messages_fts, rowid, content)
        VALUES ('delete', old.rowid, old.content);
    INSERT INTO messages_fts(rowid, content) VALUES (new.rowid, new.content);
END;

-- 工作区文件正文全文索引（软删除通过 deleted_at 过滤，无需从索引移除）
CREATE VIRTUAL TABLE IF NOT EXISTS file_artifacts_fts USING fts5(
    content,
    content='file_artifacts',
    content_rowid='rowid',
    tokenize='trigram'
);

CREATE TRIGGER IF NOT EXISTS file_artifacts_fts_ai AFTER INSERT ON file_artifacts BEGIN
    INSERT INTO file_artifacts_fts(rowid, content) VALUES (new.rowid, new.content);
END;

CREATE TRIGGER IF NOT EXISTS file_artifacts_fts_ad AFTER DELETE ON file_artifacts BEGIN
    INSERT INTO file_artifacts_fts(file_artifacts_fts, rowid, content)
        VALUES ('delete', old.rowid, old.content);
END;

CREATE TRIGGER IF NOT EXISTS file_artifacts_fts_au AFTER UPDATE OF content ON file_artifacts BEGIN
    INSERT INTO file_artifacts_fts(file_artifacts_fts, rowid, content)
        VALUES ('delete', old.rowid, old.content);
    INSERT INTO file_artifacts_fts(rowid, content) VALUES (new.rowid, new.content);
END;

-- 回填存量数据（rebuild 基于外部内容表重建索引，可重复执行）
INSERT INTO messages_fts(messages_fts) VALUES ('rebuild');
INSERT INTO file_artifacts_fts(file_artifacts_fts) VALUES ('rebuild');
