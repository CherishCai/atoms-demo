//! 工作区文件按需检索注入：确定性分词打分、Top-K 选择、正文摘录与总预算控制。
//!
//! - 中文按连续 CJK 字符的 bigram 切分（单字成词），英文 / 数字按连续字母数字单词切分并小写；
//! - 按文件名 / 路径加权，其次摘要，最后正文词频，得分相同按路径字典序与原始顺序稳定排序；
//! - 仅使用标准库，不引入外部依赖。

use std::collections::HashSet;

use crate::models::FileArtifact;

/// 单条文本摘录中为路径和摘要预留的固定开销估算（字符）。
const ENTRY_OVERHEAD_CHARS: usize = 160;
/// 未找到相关文件时的最大展示文件数说明上限。
const MAX_SUMMARY_IN_LIST: usize = 120;
const MAX_SUMMARY_IN_EXCERPT: usize = 160;

fn is_cjk(ch: char) -> bool {
    matches!(
        ch as u32,
        0x3040..=0x30ff | 0x3400..=0x4dbf | 0x4e00..=0x9fff | 0xac00..=0xd7af | 0xf900..=0xfaff
    )
}

fn flush_cjk(run: &mut Vec<char>, tokens: &mut Vec<String>) {
    if run.is_empty() {
        return;
    }
    if run.len() == 1 {
        tokens.push(run[0].to_string());
    } else {
        for pair in run.windows(2) {
            tokens.push(pair.iter().collect());
        }
    }
    run.clear();
}

fn flush_word(word: &mut String, tokens: &mut Vec<String>) {
    if !word.is_empty() {
        tokens.push(std::mem::take(word));
    }
}

/// 确定性分词：中文 CJK bigram（单字保留为 unigram），英文 / 数字连续串小写为单词。
pub fn tokenize(text: &str) -> Vec<String> {
    let mut tokens = Vec::new();
    let mut cjk_run: Vec<char> = Vec::new();
    let mut word = String::new();
    for ch in text.chars() {
        if is_cjk(ch) {
            flush_word(&mut word, &mut tokens);
            cjk_run.push(ch);
        } else if ch.is_alphanumeric() {
            flush_cjk(&mut cjk_run, &mut tokens);
            word.extend(ch.to_lowercase());
        } else {
            flush_cjk(&mut cjk_run, &mut tokens);
            flush_word(&mut word, &mut tokens);
        }
    }
    flush_cjk(&mut cjk_run, &mut tokens);
    flush_word(&mut word, &mut tokens);
    tokens
}

fn count_token(tokens: &[String], needle: &str) -> u32 {
    tokens.iter().filter(|t| t.as_str() == needle).count() as u32
}

/// 计算单个文件与查询的相关性得分：文件名 ×6、路径 ×4、摘要 ×3、正文 ×1（词频封顶避免堆词）。
pub fn score_file(query_tokens: &[String], file: &FileArtifact) -> u32 {
    if query_tokens.is_empty() {
        return 0;
    }
    let name_tokens = tokenize(&file.name);
    let path_tokens = tokenize(&file.path);
    let summary_tokens = tokenize(&file.summary);
    let content_tokens = tokenize(&file.content);
    let mut seen: HashSet<&str> = HashSet::new();
    let mut score: u32 = 0;
    for qt in query_tokens {
        if !seen.insert(qt.as_str()) {
            continue;
        }
        let name = count_token(&name_tokens, qt).min(3);
        let path = count_token(&path_tokens, qt).min(3);
        let summary = count_token(&summary_tokens, qt).min(5);
        let content = count_token(&content_tokens, qt).min(5);
        if name + path + summary + content == 0 {
            continue;
        }
        score += name * 6 + path * 4 + summary * 3 + content;
    }
    score
}

/// 按相关性对文件排序，返回命中的原始下标（仅得分 > 0），最多 `top_k` 个。
pub fn rank_files(query: &str, files: &[FileArtifact], top_k: usize) -> Vec<usize> {
    if top_k == 0 {
        return Vec::new();
    }
    let query_tokens = tokenize(query);
    if query_tokens.is_empty() {
        return Vec::new();
    }
    let mut scored: Vec<(usize, u32)> = files
        .iter()
        .enumerate()
        .filter_map(|(idx, file)| {
            let score = score_file(&query_tokens, file);
            (score > 0).then_some((idx, score))
        })
        .collect();
    scored.sort_by(|(ia, sa), (ib, sb)| {
        sb.cmp(sa)
            .then_with(|| files[*ia].path.cmp(&files[*ib].path))
            .then_with(|| ia.cmp(ib))
    });
    scored.into_iter().take(top_k).map(|(idx, _)| idx).collect()
}

fn find_first_match(content: &str, query_tokens: &[String]) -> Option<usize> {
    let lower: Vec<char> = content.chars().map(|c| c.to_ascii_lowercase()).collect();
    let mut best: Option<usize> = None;
    for token in query_tokens {
        let needle: Vec<char> = token.chars().collect();
        if needle.is_empty() || needle.len() > lower.len() {
            continue;
        }
        if let Some(pos) = lower
            .windows(needle.len())
            .position(|window| window == needle.as_slice())
        {
            best = Some(best.map_or(pos, |current| current.min(pos)));
        }
    }
    best
}

/// 在字符预算内截取正文摘录；命中查询词时优先围绕首个命中位置截取。
pub fn excerpt_for(content: &str, query_tokens: &[String], max_chars: usize) -> String {
    if max_chars == 0 {
        return String::new();
    }
    let trimmed = content.trim();
    let chars: Vec<char> = trimmed.chars().collect();
    if chars.len() <= max_chars {
        return chars.into_iter().collect();
    }
    let match_idx = find_first_match(trimmed, query_tokens);
    let start = match_idx
        .map(|pos| pos.saturating_sub(max_chars / 4))
        .unwrap_or(0)
        .min(chars.len().saturating_sub(max_chars));
    let slice: String = chars[start..start + max_chars].iter().collect();
    if start > 0 {
        let mut out = String::new();
        out.push('…');
        out.extend(slice.chars().skip(1).take(max_chars.saturating_sub(1)));
        out
    } else {
        slice
    }
}

fn clip(text: &str, max: usize) -> String {
    let trimmed = text.trim();
    if trimmed.chars().count() <= max {
        return trimmed.to_string();
    }
    if max == 0 {
        return String::new();
    }
    let mut out: String = trimmed.chars().take(max - 1).collect();
    out.push('…');
    out
}

/// 渲染按需检索的已产出文件区块：Top-K 相关文件 + 每条正文摘录，遵守总字符预算并提示省略数量。
///
/// 空工作区 / 无匹配时返回简洁说明。
pub fn render_file_context(
    query: &str,
    files: &[FileArtifact],
    top_k: usize,
    excerpt_chars: usize,
) -> String {
    if files.is_empty() {
        return "（工作区暂无文件）".to_string();
    }
    let query_tokens = tokenize(query);
    let ranked = rank_files(query, files, top_k);
    if ranked.is_empty() {
        return format!("（未找到与当前请求相关的文件，共 {} 个文件）", files.len());
    }
    let total_budget = top_k.max(1) * (excerpt_chars + ENTRY_OVERHEAD_CHARS);
    // 为末尾省略提示预留少量字符，确保正文条目 + 提示整体仍落在总预算附近。
    let entry_budget = total_budget.saturating_sub(32);
    let mut used = 0usize;
    let mut lines: Vec<String> = Vec::new();
    for idx in ranked {
        let file = &files[idx];
        let excerpt = excerpt_for(&file.content, &query_tokens, excerpt_chars);
        let summary = clip(&file.summary, MAX_SUMMARY_IN_EXCERPT);
        let entry = if excerpt.is_empty() {
            format!("- {}（{}）：{}", file.path, summary, "（暂无正文摘录）")
        } else {
            format!("- {}（{}）：{}", file.path, summary, excerpt)
        };
        let cost = entry.chars().count() + 1;
        if !lines.is_empty() && used + cost > entry_budget {
            break;
        }
        if lines.is_empty() && cost > entry_budget {
            // 单条超预算时按预算裁剪，保证整体不超限。
            lines.push(clip(&entry, entry_budget));
            break;
        }
        used += cost;
        lines.push(entry);
    }
    let rendered = lines.len();
    let omitted = files.len().saturating_sub(rendered);
    let mut out = lines.join("\n");
    if omitted > 0 {
        if !out.is_empty() {
            out.push('\n');
        }
        out.push_str(&format!("（因预算省略 {omitted} 个文件）"));
    }
    out
}

/// 渲染仅含元信息的文件清单（按相关性 Top-K 选择），用于需要轻量清单的模型提示词。
pub fn render_file_list(query: &str, files: &[FileArtifact], top_k: usize) -> String {
    if files.is_empty() {
        return "（工作区暂无文件）".to_string();
    }
    let ranked = rank_files(query, files, top_k);
    if ranked.is_empty() {
        return format!("（未找到与当前请求相关的文件，共 {} 个文件）", files.len());
    }
    let rendered = ranked.len();
    let mut lines: Vec<String> = ranked
        .into_iter()
        .map(|idx| {
            let file = &files[idx];
            format!(
                "- {}（{}，{} 字符）：{}",
                file.path,
                file.language,
                file.content.chars().count(),
                clip(&file.summary, MAX_SUMMARY_IN_LIST)
            )
        })
        .collect();
    let omitted = files.len().saturating_sub(rendered);
    if omitted > 0 {
        lines.push(format!("（因预算省略 {omitted} 个文件）"));
    }
    lines.join("\n")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn file(id: &str, path: &str, name: &str, summary: &str, content: &str) -> FileArtifact {
        FileArtifact {
            id: id.to_string(),
            session_id: "ses".to_string(),
            task_id: None,
            agent_id: Some("coder".to_string()),
            name: name.to_string(),
            path: path.to_string(),
            language: "rust".to_string(),
            size_bytes: content.len() as i64,
            summary: summary.to_string(),
            content: content.to_string(),
            status: "done".to_string(),
            created_at: "2026-01-01T00:00:00.000Z".to_string(),
        }
    }

    #[test]
    fn tokenize_handles_cjk_bigrams_and_english_words() {
        assert_eq!(
            tokenize("待办工具 TodoApp v2"),
            vec!["待办", "办工", "工具", "todoapp", "v2"]
        );
        assert_eq!(tokenize("货"), vec!["货"]);
        assert_eq!(
            tokenize("Hello, WORLD! 你好，world"),
            vec!["hello", "world", "你好", "world"]
        );
        assert!(tokenize("，。！？ \n").is_empty());
    }

    #[test]
    fn rank_weights_path_and_name_over_content() {
        let files = vec![
            file(
                "f1",
                "src/report.rs",
                "report.rs",
                "项目报告",
                "todo 待办 工具 待办 工具",
            ),
            file(
                "f2",
                "scripts/todo_tool.py",
                "todo_tool.py",
                "待办脚本",
                "print('ok')",
            ),
            file("f3", "docs/notes.md", "notes.md", "会议记录", "无关内容"),
        ];
        let ranked = rank_files("请修改待办工具 todo_tool", &files, 2);
        assert_eq!(ranked, vec![1, 0]);
        assert!(rank_files("量子纠缠", &files, 4).is_empty());
        assert!(rank_files("todo", &files, 0).is_empty());
    }

    #[test]
    fn rank_supports_chinese_content_match() {
        let files = vec![
            file("f1", "docs/a.md", "a.md", "说明", "这是一份部署手册"),
            file("f2", "docs/b.md", "b.md", "说明", "实现用户登录与鉴权流程"),
        ];
        let ranked = rank_files("登录鉴权", &files, 4);
        assert_eq!(ranked, vec![1]);
    }

    #[test]
    fn excerpt_respects_budget_and_centers_on_match() {
        let content = format!("{}关键片段{}", "前".repeat(500), "后".repeat(500));
        let tokens = tokenize("关键片段");
        let out = excerpt_for(&content, &tokens, 100);
        assert!(out.chars().count() <= 100);
        assert!(out.contains("关键片段"));
        assert!(out.starts_with('…'));

        let short = excerpt_for("短正文", &tokens, 100);
        assert_eq!(short, "短正文");
        assert_eq!(excerpt_for("abc", &tokens, 0), "");
    }

    #[test]
    fn render_context_selects_relevant_files_and_notes_budget_omissions() {
        let files = vec![
            file(
                "f1",
                "scripts/todo.py",
                "todo.py",
                "待办脚本",
                "todo 待办 工具",
            ),
            file("f2", "docs/guide.md", "guide.md", "使用指南", "与需求无关"),
            file(
                "f3",
                "docs/todo_guide.md",
                "todo_guide.md",
                "待办指南",
                "todo 使用说明",
            ),
        ];
        let out = render_file_context("修改待办 todo 脚本", &files, 1, 8);
        assert!(out.contains("scripts/todo.py"));
        assert!(!out.contains("docs/guide.md"));
        assert!(out.contains("因预算省略 2 个文件"));
        // 摘录预算生效：条目总长受预算约束。
        assert!(out.chars().count() <= 8 + ENTRY_OVERHEAD_CHARS + 30);
    }

    #[test]
    fn render_context_handles_empty_and_no_match() {
        let files = vec![file("f1", "a.py", "a.py", "摘要", "print(1)")];
        assert_eq!(
            render_file_context("todo", &[], 4, 100),
            "（工作区暂无文件）"
        );
        assert!(render_file_context("量子纠缠", &files, 4, 100).contains("未找到"));
        // 完整列出时（无省略）保留所有命中文件交集。
        let out = render_file_context("print", &files, 4, 100);
        assert!(out.contains("a.py") && out.contains("print(1)"));
        assert!(!out.contains("省略"));
    }

    #[test]
    fn render_file_list_uses_ranking_and_omission_hint() {
        let files = vec![
            file("f1", "scripts/todo.py", "todo.py", "待办脚本", "print(1)"),
            file("f2", "docs/a.md", "a.md", "说明", "无关"),
        ];
        let out = render_file_list("todo 脚本", &files, 1);
        assert!(out.contains("scripts/todo.py"));
        assert!(out.contains("因预算省略 1 个文件"));
        assert_eq!(render_file_list("x", &[], 4), "（工作区暂无文件）");
        assert!(render_file_list("量子纠缠", &files, 4).contains("未找到"));
    }
}
