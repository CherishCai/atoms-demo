//! 跨会话搜索：优先走 FTS5（trigram tokenizer，短语匹配）检索消息正文与工作区文件正文，
//! 查询短于 3 个字符（trigram 不产生 token）或 FTS 不可用时回退参数化 LIKE 匹配
//! （转义 `%` / `_` / `\`）；返回带会话标题的命中条目与命中上下文片段。文件搜索忽略已软删除的文件。

use std::collections::VecDeque;

use sqlx::FromRow;
use sqlx::SqlitePool;

use crate::error::AppError;
use crate::models::{SearchFileHit, SearchMessageHit, SearchResponse};

/// 搜索命中的上下文片段：命中词前后各取约 60 个字符。
const SNIPPET_CONTEXT_CHARS: usize = 60;

/// trigram tokenizer 的最小查询长度（字符数）；更短的查询回退 LIKE 路径。
const FTS_MIN_QUERY_CHARS: usize = 3;

/// 将用户查询转为 FTS5 短语匹配表达式：双引号包裹并双写内部引号，避免 FTS 语法注入。
fn fts_phrase_query(query: &str) -> String {
    format!("\"{}\"", query.replace('"', "\"\""))
}

/// 查询长度是否达到 trigram 索引可命中的最小字符数。
fn should_try_fts(query: &str) -> bool {
    query.chars().count() >= FTS_MIN_QUERY_CHARS
}

/// 判断错误是否表示 FTS 索引 / tokenizer / 模块明确不可用（此时回退 LIKE 路径）。
/// 只匹配明确缺失错误，避免任意包含 `fts5` 的错误文本导致误判。
fn is_fts_unavailable(err: &sqlx::Error) -> bool {
    let message = err.to_string().to_ascii_lowercase();
    message.contains("no such table")
        || message.contains("no such module")
        || message.contains("no such tokenizer")
        || message.contains("unknown tokenizer")
}

/// 转义 LIKE 模式中的特殊字符（转义符使用反斜杠，配合 SQL 的 `ESCAPE '\'`）。
fn escape_like(term: &str) -> String {
    let mut escaped = String::with_capacity(term.len());
    for ch in term.chars() {
        match ch {
            '\\' | '%' | '_' => {
                escaped.push('\\');
                escaped.push(ch);
            }
            _ => escaped.push(ch),
        }
    }
    escaped
}

/// 在 `content` 中按 ASCII 大小写不敏感查找 `query`，返回命中的字节区间 `[start, end)`。
/// 使用固定大小滑动窗口单遍 `char_indices` 扫描，不分配整篇正文副本，可直接安全切片。
fn find_match_byte_range(content: &str, query: &str) -> Option<(usize, usize)> {
    let needle: Vec<char> = query.chars().map(|c| c.to_ascii_lowercase()).collect();
    if needle.is_empty() {
        return None;
    }
    let mut window: VecDeque<(usize, char)> = VecDeque::with_capacity(needle.len());
    for (byte_idx, ch) in content.char_indices() {
        if window.len() == needle.len() {
            window.pop_front();
        }
        window.push_back((byte_idx, ch.to_ascii_lowercase()));
        if window.len() == needle.len()
            && window.iter().map(|(_, ch)| *ch).eq(needle.iter().copied())
        {
            let start = window.front().map(|(idx, _)| *idx).unwrap_or(0);
            return Some((start, byte_idx + ch.len_utf8()));
        }
    }
    None
}

/// 生成命中上下文片段：保留命中词原始大小写，前后各最多 `SNIPPET_CONTEXT_CHARS` 个字符，
/// 截断处追加省略号；换行 / 制表符折叠为空格便于前端单行展示。
/// 单遍 `char_indices` 定位命中字节区间后直接切片，仅向前 / 向后各取最多 60 个字符，
/// 避免对整篇正文做多次字符扫描。
fn build_snippet(content: &str, query: &str) -> String {
    let (match_start, match_end) = find_match_byte_range(content, query).unwrap_or((0, 0));
    let prefix = &content[..match_start];
    let matched = &content[match_start..match_end];
    let suffix = &content[match_end..];

    let mut before_chars: Vec<char> = prefix.chars().rev().take(SNIPPET_CONTEXT_CHARS).collect();
    before_chars.reverse();
    let truncated_start = prefix.chars().rev().nth(SNIPPET_CONTEXT_CHARS).is_some();
    let after_chars: Vec<char> = suffix.chars().take(SNIPPET_CONTEXT_CHARS).collect();
    let truncated_end = suffix.chars().nth(SNIPPET_CONTEXT_CHARS).is_some();

    let mut snippet = String::new();
    if truncated_start {
        snippet.push('…');
    }
    for ch in before_chars
        .into_iter()
        .chain(matched.chars())
        .chain(after_chars)
    {
        snippet.push(if matches!(ch, '\n' | '\r' | '\t') {
            ' '
        } else {
            ch
        });
    }
    if truncated_end {
        snippet.push('…');
    }
    snippet.trim().to_string()
}

/// 搜索目标：消息正文或未软删除的工作区文件正文，共用统一的查询与回退路径。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum SearchKind {
    Message,
    File,
}

#[derive(Debug, FromRow)]
struct SearchHitRow {
    session_id: String,
    session_title: String,
    entity_id: String,
    role: String,
    path: String,
    content: String,
    created_at: String,
}

const MESSAGE_LIKE_SQL: &str = "SELECT m.session_id, s.title AS session_title, m.id AS entity_id, m.role AS role, '' AS path, m.content, m.created_at \
     FROM messages m JOIN sessions s ON s.id = m.session_id \
     WHERE m.status <> 'streaming' AND m.content LIKE ? ESCAPE '\\' \
     ORDER BY m.created_at DESC, m.seq DESC LIMIT ?";

const MESSAGE_FTS_SQL: &str = "SELECT m.session_id, s.title AS session_title, m.id AS entity_id, m.role AS role, '' AS path, m.content, m.created_at \
     FROM messages m JOIN sessions s ON s.id = m.session_id \
     WHERE m.status <> 'streaming' AND m.rowid IN (SELECT rowid FROM messages_fts WHERE messages_fts MATCH ?) \
     ORDER BY m.created_at DESC, m.seq DESC LIMIT ?";

const FILE_LIKE_SQL: &str = "SELECT f.session_id, s.title AS session_title, f.id AS entity_id, '' AS role, f.path AS path, f.content, '' AS created_at \
     FROM file_artifacts f JOIN sessions s ON s.id = f.session_id \
     WHERE f.deleted_at IS NULL AND f.status <> 'streaming' AND f.content LIKE ? ESCAPE '\\' \
     ORDER BY f.created_at DESC, f.rowid DESC LIMIT ?";

const FILE_FTS_SQL: &str = "SELECT f.session_id, s.title AS session_title, f.id AS entity_id, '' AS role, f.path AS path, f.content, '' AS created_at \
     FROM file_artifacts f JOIN sessions s ON s.id = f.session_id \
     WHERE f.deleted_at IS NULL AND f.status <> 'streaming' \
       AND f.rowid IN (SELECT rowid FROM file_artifacts_fts WHERE file_artifacts_fts MATCH ?) \
     ORDER BY f.created_at DESC, f.rowid DESC LIMIT ?";

async fn fetch_hits_like(
    pool: &SqlitePool,
    kind: SearchKind,
    pattern: &str,
    limit: i64,
) -> Result<Vec<SearchHitRow>, sqlx::Error> {
    let sql = match kind {
        SearchKind::Message => MESSAGE_LIKE_SQL,
        SearchKind::File => FILE_LIKE_SQL,
    };
    sqlx::query_as::<_, SearchHitRow>(sql)
        .bind(pattern)
        .bind(limit)
        .fetch_all(pool)
        .await
}

async fn fetch_hits_fts(
    pool: &SqlitePool,
    kind: SearchKind,
    match_expr: &str,
    limit: i64,
) -> Result<Vec<SearchHitRow>, sqlx::Error> {
    let sql = match kind {
        SearchKind::Message => MESSAGE_FTS_SQL,
        SearchKind::File => FILE_FTS_SQL,
    };
    sqlx::query_as::<_, SearchHitRow>(sql)
        .bind(match_expr)
        .bind(limit)
        .fetch_all(pool)
        .await
}

/// 统一检索入口：短查询或 FTS 不可用时回退转义 LIKE。
/// 不再预查 `sqlite_master`：直接尝试 FTS，仅在明确的表 / 模块 / tokenizer 缺失错误时回退，
/// 也不使用全局永久负缓存，保证删表 / 重建后行为按当前数据库状态实时生效。
async fn search_hits(
    pool: &SqlitePool,
    kind: SearchKind,
    use_fts: bool,
    match_expr: &str,
    pattern: &str,
    limit: i64,
) -> Result<Vec<SearchHitRow>, AppError> {
    if use_fts {
        match fetch_hits_fts(pool, kind, match_expr, limit).await {
            Ok(rows) => return Ok(rows),
            Err(err) if is_fts_unavailable(&err) => {
                tracing::debug!("{:?} FTS 搜索不可用，回退 LIKE：{err}", kind);
            }
            Err(err) => return Err(err.into()),
        }
    }
    fetch_hits_like(pool, kind, pattern, limit)
        .await
        .map_err(Into::into)
}

/// 跨会话搜索：`query` 去除空白后为空返回 400；`limit` 由调用方限制在 `1..=50`。
/// 同时匹配消息正文与未删除文件正文：优先 FTS5 trigram 子串匹配（安全短语转义），
/// 查询短于 3 个字符或 FTS 不可用时回退 LIKE（默认对 ASCII 大小写不敏感）。
pub async fn search_all(
    pool: &SqlitePool,
    query: &str,
    limit: i64,
) -> Result<SearchResponse, AppError> {
    let trimmed = query.trim();
    if trimmed.is_empty() {
        return Err(AppError::BadRequest("搜索关键词不能为空".into()));
    }
    let query = trimmed.to_string();
    let pattern = format!("%{}%", escape_like(&query));
    let use_fts = should_try_fts(&query);
    let match_expr = fts_phrase_query(&query);

    // 消息与文件检索互不依赖：同一连接池下并行执行（单连接池由 sqlx 自动串行）。
    let (message_rows, file_rows) = tokio::try_join!(
        search_hits(
            pool,
            SearchKind::Message,
            use_fts,
            &match_expr,
            &pattern,
            limit
        ),
        search_hits(
            pool,
            SearchKind::File,
            use_fts,
            &match_expr,
            &pattern,
            limit
        ),
    )?;
    let messages = message_rows
        .into_iter()
        .map(|row| SearchMessageHit {
            session_id: row.session_id,
            session_title: row.session_title,
            message_id: row.entity_id,
            role: row.role,
            snippet: build_snippet(&row.content, &query),
            created_at: row.created_at,
        })
        .collect();

    let files = file_rows
        .into_iter()
        .map(|row| SearchFileHit {
            session_id: row.session_id,
            session_title: row.session_title,
            file_id: row.entity_id,
            path: row.path,
            snippet: build_snippet(&row.content, &query),
        })
        .collect();

    Ok(SearchResponse {
        query,
        messages,
        files,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn escape_like_neutralizes_wildcards_and_escape_char() {
        assert_eq!(escape_like("100%_done\\x"), "100\\%\\_done\\\\x");
        assert_eq!(escape_like("普通关键词"), "普通关键词");
    }

    #[test]
    fn snippet_focuses_on_match_with_context_and_case_insensitive_search() {
        let long = format!("{}NEEDLE{}", "a".repeat(80), "b".repeat(80));
        let snippet = build_snippet(&long, "needle");
        assert!(snippet.contains("NEEDLE"), "snippet={snippet}");
        assert!(snippet.starts_with('…'), "snippet={snippet}");
        assert!(snippet.ends_with('…'), "snippet={snippet}");
        assert!(snippet.chars().count() <= SNIPPET_CONTEXT_CHARS * 2 + "needle".len() + 2);

        let short = "hello\nworld needle end";
        let snippet = build_snippet(short, "NEEDLE");
        assert_eq!(snippet, "hello world needle end");
        // 未找到命中词时仍返回开头片段，避免空串。
        assert!(!build_snippet("没有命中内容", "needle").is_empty());
    }

    #[test]
    fn fts_query_is_escaped_phrase_and_short_queries_fall_back() {
        assert_eq!(fts_phrase_query("needle"), "\"needle\"");
        assert_eq!(fts_phrase_query("a\"b"), "\"a\"\"b\"");
        assert_eq!(
            fts_phrase_query("needle\" OR \"*"),
            "\"needle\"\" OR \"\"*\""
        );

        // trigram 需要至少 3 个字符；中文按字符计数。
        assert!(!should_try_fts("ab"));
        assert!(!should_try_fts("中文"));
        assert!(should_try_fts("abc"));
        assert!(should_try_fts("中文搜"));
    }
    #[test]
    fn snippet_handles_unicode_boundaries_long_content_and_missing_match() {
        let long = format!("{}needle{}", "前".repeat(200_000), "后".repeat(200_000));
        let snippet = build_snippet(&long, "NEEDLE");
        assert!(snippet.contains("needle"), "snippet={snippet}");
        assert!(snippet.starts_with('…'), "snippet={snippet}");
        assert!(snippet.ends_with('…'), "snippet={snippet}");
        assert!(snippet.chars().count() <= SNIPPET_CONTEXT_CHARS * 2 + 6 + 2);

        // 命中位于开头 / 结尾：不追加多余省略号。
        let start_match = build_snippet(&format!("needle{}", "x".repeat(100)), "needle");
        assert!(start_match.starts_with("needle"), "snippet={start_match}");
        assert!(start_match.ends_with('…'), "snippet={start_match}");
        let end_match = build_snippet(&format!("{}needle", "y".repeat(100)), "needle");
        assert!(end_match.ends_with("needle"), "snippet={end_match}");
        assert!(end_match.starts_with('…'), "snippet={end_match}");

        // 多字节字符与 emoji 不破坏切片边界；查询长于正文时返回开头片段。
        let unicode = "😀中文命中🎯".repeat(30);
        let snippet = build_snippet(&unicode, "命中🎯");
        assert!(snippet.contains("命中🎯"), "snippet={snippet}");
        assert!(!build_snippet("短文本", "远长于正文的查询词").is_empty());
    }

    #[tokio::test]
    async fn only_explicit_missing_fts_errors_trigger_like_fallback() {
        let pool = sqlx::SqlitePool::connect("sqlite::memory:")
            .await
            .expect("connect in-memory sqlite");
        let missing = sqlx::query("SELECT 1 FROM missing_fts_table")
            .fetch_one(&pool)
            .await
            .expect_err("missing table must error");
        assert!(is_fts_unavailable(&missing), "{missing}");
        let generic = sqlx::query("SELECT no_such_function_xyz()")
            .fetch_one(&pool)
            .await
            .expect_err("unknown function must error");
        assert!(!is_fts_unavailable(&generic), "{generic}");
    }

    #[tokio::test]
    async fn search_falls_back_to_like_when_fts_table_missing_and_recovers_after_recreate() {
        use std::str::FromStr;

        use sqlx::sqlite::{SqliteConnectOptions, SqlitePoolOptions};

        let options = SqliteConnectOptions::from_str("sqlite::memory:")
            .expect("valid sqlite url")
            .create_if_missing(true)
            .foreign_keys(true);
        let pool = SqlitePoolOptions::new()
            .max_connections(1)
            .connect_with(options)
            .await
            .expect("connect in-memory sqlite");
        sqlx::migrate!("./migrations")
            .run(&pool)
            .await
            .expect("run migrations");
        sqlx::query(
            "INSERT INTO projects (id, name, description, created_at, updated_at) VALUES ('prj_s', 's', '', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')",
        )
        .execute(&pool)
        .await
        .expect("insert project");
        sqlx::query(
            "INSERT INTO sessions (id, project_id, title, status, created_at, updated_at) VALUES ('ses_s', 'prj_s', 's', 'idle', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')",
        )
        .execute(&pool)
        .await
        .expect("insert session");
        sqlx::query(
            "INSERT INTO messages (id, session_id, seq, role, agent_id, content, status, kind, created_at) \
             VALUES ('msg_s', 'ses_s', 1, 'user', NULL, 'needle content', 'done', 'normal', '2026-01-01T00:00:00Z')",
        )
        .execute(&pool)
        .await
        .expect("insert message");
        sqlx::query(
            "INSERT INTO file_artifacts (id, session_id, task_id, agent_id, name, path, language, size_bytes, summary, content, status, created_at) \
             VALUES ('fil_s', 'ses_s', NULL, NULL, 'a.md', 'a.md', 'markdown', 7, '', 'needle file', 'done', '2026-01-01T00:00:00Z')",
        )
        .execute(&pool)
        .await
        .expect("insert file");

        // FTS 正常路径同时命中消息与文件（单连接池下 try_join 自动串行）。
        let response = search_all(&pool, "needle", 10).await.expect("fts search");
        assert_eq!(response.messages.len(), 1);
        assert_eq!(response.files.len(), 1);

        // 删除 FTS 虚表后直接尝试 FTS 报 no such table，自动回退 LIKE 仍能命中。
        sqlx::query("DROP TABLE messages_fts")
            .execute(&pool)
            .await
            .expect("drop messages fts");
        let response = search_all(&pool, "needle", 10)
            .await
            .expect("like fallback");
        assert_eq!(response.messages.len(), 1);
        assert_eq!(response.files.len(), 1);

        // 同进程重建虚表并回填后恢复 FTS 路径（证明不存在永久负缓存）。
        sqlx::query(
            "CREATE VIRTUAL TABLE messages_fts USING fts5(content, content='messages', content_rowid='rowid', tokenize='trigram')",
        )
        .execute(&pool)
        .await
        .expect("recreate messages fts");
        sqlx::query("INSERT INTO messages_fts(messages_fts) VALUES ('rebuild')")
            .execute(&pool)
            .await
            .expect("rebuild messages fts");
        let response = search_all(&pool, "needle", 10).await.expect("fts restored");
        assert_eq!(response.messages.len(), 1);

        // 短查询仍回退 LIKE，转义通配符后不误匹配。
        let response = search_all(&pool, "need", 10).await.expect("like search");
        assert_eq!(response.messages.len(), 1);
        let response = search_all(&pool, "%", 10).await.expect("escaped search");
        assert!(response.messages.is_empty() && response.files.is_empty());
    }
}
