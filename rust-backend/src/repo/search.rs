//! 跨会话搜索：在消息正文与工作区文件正文中做参数化 LIKE 匹配（转义 `%` / `_` / `\`），
//! 返回带会话标题的命中条目与命中上下文片段。文件搜索忽略已软删除的文件。

use sqlx::FromRow;
use sqlx::SqlitePool;

use crate::error::AppError;
use crate::models::{SearchFileHit, SearchMessageHit, SearchResponse};

/// 搜索命中的上下文片段：命中词前后各取约 60 个字符。
const SNIPPET_CONTEXT_CHARS: usize = 60;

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

/// 在 `content` 中按 ASCII 大小写不敏感查找 `query`，返回命中的字符区间 `[start, end)`。
fn find_match_char_range(content: &str, query: &str) -> Option<(usize, usize)> {
    let haystack: Vec<char> = content.chars().map(|c| c.to_ascii_lowercase()).collect();
    let needle: Vec<char> = query.chars().map(|c| c.to_ascii_lowercase()).collect();
    if needle.is_empty() || needle.len() > haystack.len() {
        return None;
    }
    for start in 0..=(haystack.len() - needle.len()) {
        if haystack[start..start + needle.len()] == needle[..] {
            return Some((start, start + needle.len()));
        }
    }
    None
}

/// 生成命中上下文片段：保留命中词原始大小写，前后各最多 `SNIPPET_CONTEXT_CHARS` 个字符，
/// 截断处追加省略号；换行 / 制表符折叠为空格便于前端单行展示。
fn build_snippet(content: &str, query: &str) -> String {
    let chars: Vec<char> = content.chars().collect();
    let (match_start, match_end) = match find_match_char_range(content, query) {
        Some((start, end)) => (start, end),
        None => (0, 0),
    };
    let start = match_start.saturating_sub(SNIPPET_CONTEXT_CHARS);
    let end = (match_end + SNIPPET_CONTEXT_CHARS).min(chars.len());
    let mut snippet: String = chars[start..end]
        .iter()
        .map(|c| {
            if matches!(c, '\n' | '\r' | '\t') {
                ' '
            } else {
                *c
            }
        })
        .collect();
    if start > 0 {
        snippet.insert(0, '…');
    }
    if end < chars.len() {
        snippet.push('…');
    }
    snippet.trim().to_string()
}

#[derive(Debug, FromRow)]
struct MessageHitRow {
    session_id: String,
    session_title: String,
    message_id: String,
    role: String,
    content: String,
    created_at: String,
}

#[derive(Debug, FromRow)]
struct FileHitRow {
    session_id: String,
    session_title: String,
    file_id: String,
    path: String,
    content: String,
}

/// 跨会话搜索：`query` 去除空白后为空返回 400；`limit` 由调用方限制在 `1..=50`。
/// 同时匹配消息正文与未删除文件正文（SQLite LIKE 默认对 ASCII 大小写不敏感）。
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

    let message_rows = sqlx::query_as::<_, MessageHitRow>(
        "SELECT m.session_id, s.title AS session_title, m.id AS message_id, m.role, m.content, m.created_at \
         FROM messages m JOIN sessions s ON s.id = m.session_id \
         WHERE m.content LIKE ? ESCAPE '\\' \
         ORDER BY m.created_at DESC, m.seq DESC LIMIT ?",
    )
    .bind(&pattern)
    .bind(limit)
    .fetch_all(pool)
    .await?;
    let messages = message_rows
        .into_iter()
        .map(|row| SearchMessageHit {
            session_id: row.session_id,
            session_title: row.session_title,
            message_id: row.message_id,
            role: row.role,
            snippet: build_snippet(&row.content, &query),
            created_at: row.created_at,
        })
        .collect();

    let file_rows = sqlx::query_as::<_, FileHitRow>(
        "SELECT f.session_id, s.title AS session_title, f.id AS file_id, f.path, f.content \
         FROM file_artifacts f JOIN sessions s ON s.id = f.session_id \
         WHERE f.deleted_at IS NULL AND f.content LIKE ? ESCAPE '\\' \
         ORDER BY f.created_at DESC, f.rowid DESC LIMIT ?",
    )
    .bind(&pattern)
    .bind(limit)
    .fetch_all(pool)
    .await?;
    let files = file_rows
        .into_iter()
        .map(|row| SearchFileHit {
            session_id: row.session_id,
            session_title: row.session_title,
            file_id: row.file_id,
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
}
