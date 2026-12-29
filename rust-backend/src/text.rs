//! 共享文本截断工具：收拢各模块重复实现，同时保留空白处理与省略号预算的语义差异。
//!
//! 各调用点原有行为差异：
//! - `truncate_chars`：不做空白处理，超长截取 `max` 字符后追加 `…`；
//! - `truncate_collapsed`：折叠连续空白后再截断并追加 `…`（演示文案）；
//! - `truncate_trimmed`：先去除首尾空白，省略号占用 `max` 预算（摘要 / 检索摘录）；
//! - `truncate_trimmed_after`：超长时追加 `…` 后再去除首尾空白（角色历史）；
//! - `truncate_without_ellipsis`：不追加省略号，仅按字符上限截断并去除尾部空白（标题兜底）。

/// 省略号字符。
pub const ELLIPSIS: char = '…';

/// 按字符数截断文本：超长时截取前 `max` 个字符，`ellipsis` 为 true 时在末尾追加 `…`。
///
/// 不做空白处理；未超限时原样返回（输出最多 `max + 1` 个字符）。
pub fn truncate_chars(text: &str, max: usize, ellipsis: bool) -> String {
    if text.chars().count() <= max {
        return text.to_string();
    }
    let mut clipped: String = text.chars().take(max).collect();
    if ellipsis {
        clipped.push(ELLIPSIS);
    }
    clipped
}

/// 折叠空白后截断到 `max` 个字符，超长部分以省略号结尾（不占用 `max` 预算）。
pub fn truncate_collapsed(text: &str, max: usize) -> String {
    let clean = text.split_whitespace().collect::<Vec<_>>().join(" ");
    truncate_chars(&clean, max, true)
}

/// 去除首尾空白后截断到不超过 `max` 个字符（省略号占用预算；`max == 0` 返回空串）。
pub fn truncate_trimmed(text: &str, max: usize) -> String {
    let trimmed = text.trim();
    if trimmed.chars().count() <= max {
        return trimmed.to_string();
    }
    if max == 0 {
        return String::new();
    }
    let mut out: String = trimmed.chars().take(max - 1).collect();
    out.push(ELLIPSIS);
    out
}

/// 截断并追加省略号后再去除首尾空白（未超限时仅去除首尾空白）。
pub fn truncate_trimmed_after(text: &str, max: usize) -> String {
    if text.chars().count() <= max {
        return text.trim().to_string();
    }
    truncate_chars(text, max, true).trim().to_string()
}

/// 不追加省略号：未超限时原样返回，超长时截取前 `max` 个字符并去除尾部空白。
pub fn truncate_without_ellipsis(text: &str, max: usize) -> String {
    if text.chars().count() <= max {
        return text.to_string();
    }
    text.chars()
        .take(max)
        .collect::<String>()
        .trim()
        .to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn truncate_chars_keeps_whitespace_and_appends_ellipsis_after_budget() {
        assert_eq!(truncate_chars("  a   b  ", 20, true), "  a   b  ");
        assert_eq!(truncate_chars("abcdef", 4, true), "abcd…");
        assert_eq!(truncate_chars("abcdef", 4, false), "abcd");
        assert_eq!(truncate_chars("abcd", 4, true), "abcd");
        assert_eq!(truncate_chars("多智能体协作工作台", 4, true), "多智能体…");
        assert_eq!(truncate_chars("", 4, true), "");
        assert_eq!(truncate_chars("abc", 0, true), "…");
    }

    #[test]
    fn truncate_collapsed_folds_whitespace_before_clipping() {
        assert_eq!(truncate_collapsed("  a   b\n c  ", 10), "a b c");
        assert_eq!(truncate_collapsed("abcdef", 4), "abcd…");
        assert_eq!(truncate_collapsed("abcd", 4), "abcd");
        assert_eq!(truncate_collapsed("", 4), "");
    }

    #[test]
    fn truncate_trimmed_counts_ellipsis_within_budget() {
        assert_eq!(truncate_trimmed("  abc  ", 5), "abc");
        assert_eq!(truncate_trimmed("abcdef", 4), "abc…");
        assert_eq!(truncate_trimmed("abcdef", 1), "…");
        assert_eq!(truncate_trimmed("abcdef", 0), "");
        assert_eq!(truncate_trimmed("   ", 0), "");
        assert_eq!(truncate_trimmed("多智能体协作工作台", 4), "多智能…");
    }

    #[test]
    fn truncate_trimmed_after_trims_result_but_keeps_ellipsis() {
        // 未超限时仅去除首尾空白；超限时先按原始字符截断追加省略号再 trim。
        assert_eq!(truncate_trimmed_after("  ab  ", 10), "ab");
        assert_eq!(truncate_trimmed_after("  abc  ", 5), "abc…");
        assert_eq!(truncate_trimmed_after("  abcdef  ", 4), "ab…");
        assert_eq!(truncate_trimmed_after("abcdef", 4), "abcd…");
    }

    #[test]
    fn truncate_without_ellipsis_trims_tail_only_when_clipping() {
        assert_eq!(truncate_without_ellipsis("  abc  ", 10), "  abc  ");
        assert_eq!(truncate_without_ellipsis("abcdef", 4), "abcd");
        assert_eq!(truncate_without_ellipsis("ab   cdef", 4), "ab");
        assert_eq!(
            truncate_without_ellipsis(&"一".repeat(40), 24)
                .chars()
                .count(),
            24
        );
    }
}
