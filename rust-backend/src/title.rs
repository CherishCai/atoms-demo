//! 会话标题生成规则（与前端 `src/lib/sessionTitle.ts` 口径一致）：
//!
//! - **词数口径**：CJK 字符（汉字 / 假名 / 谚文）每个字符计 1 个词，其他语言的连续字母数字串
//!   （按空白与标点切分）每个片段计 1 个词；标点不计入词数。
//! - **≤ 10 个词**：规范化空白后直接作为标题（`source = "message"`）。
//! - **> 10 个词**：调用大模型总结（`source = "llm"`）；模型未启用或调用失败时回退本地规则
//!   （`source = "fallback"`）。
//! - **长度约束**：总结与回退生成的标题均 ≤ 9 个词且 ≤ 24 个字符，去掉引号与多余标点。

use std::future::Future;
use std::sync::Arc;
use std::time::Duration;

use adk_rust::prelude::{Content, Llm, LlmRequest};

/// 会话标题总结单次模型调用超时（20 秒），远短于通用模型调用，避免标题接口最坏长期阻塞。
pub const TITLE_LLM_TIMEOUT: Duration = Duration::from_secs(20);
/// 会话标题总结最多尝试次数：单次失败即回退本地规则，不重试。
pub const TITLE_LLM_ATTEMPTS: usize = 1;

/// 首条消息 ≤ 该词数时直接作为标题。
pub const MAX_DIRECT_WORDS: usize = 10;
/// 生成标题的最大词数（严格少于 10 个词）。
pub const MAX_TITLE_WORDS: usize = 9;
/// 生成标题的最大字符数。
pub const MAX_TITLE_CHARS: usize = 24;
/// 空消息或清洗后为空时的占位标题。
pub const TITLE_PLACEHOLDER: &str = "新的协作会话";

/// 标题来源：直接取首条消息。
pub const SOURCE_MESSAGE: &str = "message";
/// 标题来源：大模型总结。
pub const SOURCE_LLM: &str = "llm";
/// 标题来源：本地规则回退。
pub const SOURCE_FALLBACK: &str = "fallback";

const LEADING_FILLERS: [&str; 15] = [
    "请帮我",
    "帮我",
    "请你",
    "请",
    "我想",
    "我要",
    "给我",
    "做一个",
    "做个",
    "写一个",
    "写一份",
    "设计一个",
    "生成一个",
    "创建",
    "生成",
];

/// 多字功能词：切分前整词移除。
const MULTI_STOPWORDS: [&str; 4] = ["一个", "一份", "这个", "那个"];

/// 单字功能词：按 token 过滤。
const STOPWORDS: [&str; 12] = [
    "的", "了", "和", "与", "及", "把", "被", "在", "是", "我", "你", "请",
];

const QUOTE_PAIRS: [(char, char); 12] = [
    ('「', '」'),
    ('『', '』'),
    ('《', '》'),
    ('“', '”'),
    ('‘', '’'),
    ('"', '"'),
    ('\'', '\''),
    ('`', '`'),
    ('(', ')'),
    ('（', '）'),
    ('[', ']'),
    ('【', '】'),
];

/// 一个词（CJK 单字或连续字母数字片段）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Token {
    pub text: String,
    pub cjk: bool,
}

/// 折叠空白并去掉首尾空白。
pub fn normalize_prompt(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn is_cjk(ch: char) -> bool {
    matches!(
        ch as u32,
        0x3040..=0x30ff | 0x3400..=0x4dbf | 0x4e00..=0x9fff | 0xac00..=0xd7af | 0xf900..=0xfaff
    )
}

fn is_word_char(ch: char) -> bool {
    ch.is_alphanumeric()
}

/// 切词：CJK 每字符一个 token；其他字母数字串按空白 / 标点切分；标点丢弃。
pub fn tokenize(text: &str) -> Vec<Token> {
    let mut tokens = Vec::new();
    let mut buf = String::new();
    for ch in normalize_prompt(text).chars() {
        if is_cjk(ch) {
            if !buf.is_empty() {
                tokens.push(Token {
                    text: std::mem::take(&mut buf),
                    cjk: false,
                });
            }
            tokens.push(Token {
                text: ch.to_string(),
                cjk: true,
            });
        } else if is_word_char(ch) {
            buf.push(ch);
        } else if !buf.is_empty() {
            tokens.push(Token {
                text: std::mem::take(&mut buf),
                cjk: false,
            });
        }
    }
    if !buf.is_empty() {
        tokens.push(Token {
            text: buf,
            cjk: false,
        });
    }
    tokens
}

/// 词数：CJK 按字符计，其他语言按空白 / 标点分词计。
pub fn count_words(text: &str) -> usize {
    tokenize(text).len()
}

/// CJK 相邻不加空格，其余相邻加一个空格。
fn join_tokens(tokens: &[Token]) -> String {
    let mut out = String::new();
    for (i, tk) in tokens.iter().enumerate() {
        if i == 0 || (tokens[i - 1].cjk && tk.cjk) {
            out.push_str(&tk.text);
        } else {
            out.push(' ');
            out.push_str(&tk.text);
        }
    }
    out
}

fn limit_with(text: &str, max_words: usize, max_chars: usize) -> String {
    let mut kept: Vec<Token> = Vec::new();
    let mut len = 0usize;
    for (words, tk) in tokenize(text).into_iter().enumerate() {
        if words >= max_words {
            break;
        }
        let sep = match kept.last() {
            None => 0,
            Some(prev) if prev.cjk && tk.cjk => 0,
            Some(_) => 1,
        };
        let tk_len = tk.text.chars().count();
        if len + sep + tk_len > max_chars {
            break;
        }
        kept.push(tk);
        len += sep + tk_len;
    }
    join_tokens(&kept)
}

/// 截断到 ≤ 9 个词且 ≤ 24 个字符。
pub fn limit_title(text: &str) -> String {
    limit_with(text, MAX_TITLE_WORDS, MAX_TITLE_CHARS)
}

fn strip_leading_filler(text: &str) -> String {
    let mut current = normalize_prompt(text);
    loop {
        let Some(filler) = LEADING_FILLERS.iter().find(|f| current.starts_with(**f)) else {
            return current;
        };
        let rest = current[filler.len()..].trim();
        if rest.is_empty() {
            return current;
        }
        current = rest.to_string();
    }
}

fn is_edge_punct(ch: char) -> bool {
    matches!(
        ch,
        ' ' | '.'
            | '。'
            | '!'
            | '！'
            | '?'
            | '？'
            | ','
            | '，'
            | ';'
            | '；'
            | ':'
            | '：'
            | '、'
            | '-'
            | '—'
    )
}

fn strip_edges(text: &str) -> String {
    let mut chars: Vec<char> = normalize_prompt(text).chars().collect();
    loop {
        let before = chars.clone();
        while chars.first().copied().is_some_and(is_edge_punct) {
            chars.remove(0);
        }
        while chars.last().copied().is_some_and(is_edge_punct) {
            chars.pop();
        }
        for (open, close) in QUOTE_PAIRS {
            if chars.len() > 2 && chars.first() == Some(&open) && chars.last() == Some(&close) {
                chars.remove(0);
                chars.pop();
                while chars.first().copied() == Some(' ') {
                    chars.remove(0);
                }
                while chars.last().copied() == Some(' ') {
                    chars.pop();
                }
            }
        }
        if chars == before {
            break;
        }
    }
    chars.into_iter().collect()
}

/// 清理模型返回的标题：去「标题：」前缀、去首尾引号与标点，并做词数 / 字符数截断兜底。
/// 清理后为空字符串表示输出不可用，由调用方回退到本地规则。
pub fn clean_title(raw: &str) -> String {
    let mut text = normalize_prompt(raw);
    loop {
        let before = text.clone();
        text = strip_edges(&text);
        for prefix in [
            "标题:",
            "标题：",
            "title:",
            "title：",
            "Title:",
            "Title：",
            "TITLE:",
            "TITLE：",
        ] {
            if let Some(rest) = text.strip_prefix(prefix) {
                text = rest.trim_start().to_string();
                break;
            }
        }
        if text == before {
            break;
        }
    }
    limit_title(&text)
}

/// 本地规则标题：去客套前缀与功能词后取前若干词；超长时按词数 / 字符数上限截断（不加省略号）。
pub fn local_title(prompt: &str) -> String {
    let normalized = normalize_prompt(prompt);
    let mut stripped = strip_leading_filler(&normalized);
    for word in MULTI_STOPWORDS {
        stripped = stripped.replace(word, " ");
    }
    let tokens: Vec<Token> = tokenize(&stripped)
        .into_iter()
        .filter(|tk| !STOPWORDS.contains(&tk.text.as_str()))
        .collect();
    let full = join_tokens(&tokens);
    let limited = limit_title(&full);
    if limited.is_empty() {
        let fallback = crate::text::truncate_without_ellipsis(&normalized, MAX_TITLE_CHARS);
        return if fallback.is_empty() {
            TITLE_PLACEHOLDER.to_string()
        } else {
            fallback
        };
    }
    // 截断后的标题与直接清洗口径一致，都不带省略号。
    limited
}

/// 首条用户消息为长句时的占位标题（等待 `session_title` 事件替换）。
pub fn provisional_title(prompt: &str) -> String {
    let normalized = normalize_prompt(prompt);
    if normalized.is_empty() {
        return TITLE_PLACEHOLDER.to_string();
    }
    if count_words(&normalized) <= MAX_DIRECT_WORDS {
        return normalized;
    }
    crate::text::truncate_without_ellipsis(&normalized, MAX_TITLE_CHARS)
}

/// 首条用户消息是否需要调用模型总结。
pub fn should_summarize(prompt: &str) -> bool {
    count_words(&normalize_prompt(prompt)) > MAX_DIRECT_WORDS
}

/// 标题生成结果：标题文本与来源（`message` / `llm` / `fallback`）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TitleResult {
    pub title: String,
    pub source: String,
}

impl TitleResult {
    fn new(title: impl Into<String>, source: &str) -> Self {
        Self {
            title: title.into(),
            source: source.to_string(),
        }
    }
}

/// 用任意「总结函数」生成标题（便于测试与替换模型）：≤ 10 个词直接返回，> 10 个词调用总结，
/// 总结失败或清洗后为空时回退本地规则。
pub async fn generate_title_with<F, Fut>(prompt: &str, summarize: F) -> TitleResult
where
    F: FnOnce(String) -> Fut,
    Fut: Future<Output = Result<String, String>>,
{
    let clean = normalize_prompt(prompt);
    if clean.is_empty() {
        return TitleResult::new(TITLE_PLACEHOLDER, SOURCE_MESSAGE);
    }
    if !should_summarize(&clean) {
        return TitleResult::new(clean, SOURCE_MESSAGE);
    }
    if let Ok(raw) = summarize(clean.clone()).await {
        let title = clean_title(&raw);
        if !title.is_empty() {
            return TitleResult::new(title, SOURCE_LLM);
        }
    }
    TitleResult::new(local_title(&clean), SOURCE_FALLBACK)
}

/// 调用 adk-rust OpenAI 兼容客户端总结标题（非流式，一次请求；20 秒超时、单次尝试）。
pub async fn summarize_with_llm(
    client: &Arc<dyn Llm>,
    model: &str,
    prompt: &str,
) -> Result<String, String> {
    summarize_with_llm_with_options(
        client,
        model,
        prompt,
        TITLE_LLM_TIMEOUT,
        TITLE_LLM_ATTEMPTS,
        None,
    )
    .await
}

/// 可指定超时与尝试次数的标题总结实现（供测试短超时回退路径复用）；
/// 提供用量上下文时尽力落库标题生成调用的 token 用量。
async fn summarize_with_llm_with_options(
    client: &Arc<dyn Llm>,
    model: &str,
    prompt: &str,
    timeout: Duration,
    max_attempts: usize,
    usage: Option<crate::agents::UsageContext<'_>>,
) -> Result<String, String> {
    let system = "你是会话标题生成器。根据用户的第一条需求总结一个少于 10 个词的中文会话标题。\
                  只返回标题文本本身，不要引号、书名号、序号、解释或标点。";
    let user = format!("用户需求：{prompt}\n\n请输出一个少于 10 个词的会话标题：");
    let request = LlmRequest::new(
        model.to_string(),
        vec![
            Content::new("system").with_text(system),
            Content::new("user").with_text(user),
        ],
    );
    let collected = crate::agents::collect_text_with_options_and_usage(
        client,
        request,
        timeout,
        max_attempts,
        usage,
    )
    .await?;
    if let Some(reason) = collected.truncation_reason() {
        // 标题总结被截断时回退本地规则，避免把半截标题展示给用户。
        return Err(reason);
    }
    if collected.text.trim().is_empty() {
        Err("模型返回了空标题".to_string())
    } else {
        Ok(collected.text)
    }
}

/// 生成会话标题：`llm = None` 或调用失败时回退本地规则，并在日志中体现来源。
pub async fn generate_title(prompt: &str, llm: Option<&Arc<dyn Llm>>, model: &str) -> TitleResult {
    generate_title_with_usage(prompt, llm, model, None).await
}

/// 与 [`generate_title`] 相同，并在提供用量上下文时记录标题生成调用用量（role 建议为 `title`）。
pub async fn generate_title_with_usage(
    prompt: &str,
    llm: Option<&Arc<dyn Llm>>,
    model: &str,
    usage: Option<crate::agents::UsageContext<'_>>,
) -> TitleResult {
    match llm {
        Some(client) => {
            let client = client.clone();
            let model = model.to_string();
            let result = generate_title_with(prompt, move |p| async move {
                summarize_with_llm_with_options(
                    &client,
                    &model,
                    &p,
                    TITLE_LLM_TIMEOUT,
                    TITLE_LLM_ATTEMPTS,
                    usage,
                )
                .await
            })
            .await;
            if result.source == SOURCE_FALLBACK {
                tracing::warn!("会话标题总结不可用，已回退本地规则：{}", result.title);
            }
            result
        }
        None => generate_title_with(prompt, |_| async { Err("LLM 未启用".to_string()) }).await,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use adk_rust::prelude::LlmResponse;

    /// 永不返回的假模型：验证标题总结在短超时后回退本地规则且不重试。
    struct HangingTitleLlm;

    #[adk_rust::async_trait]
    impl Llm for HangingTitleLlm {
        fn name(&self) -> &str {
            "hanging-title-llm"
        }

        async fn generate_content(
            &self,
            _req: LlmRequest,
            _stream: bool,
        ) -> adk_rust::Result<adk_rust::LlmResponseStream> {
            std::future::pending::<adk_rust::Result<adk_rust::LlmResponseStream>>().await
        }
    }

    /// 返回固定文本的假模型：验证真实标题总结链路仍能正常产出标题。
    struct StaticTitleLlm(&'static str);

    #[adk_rust::async_trait]
    impl Llm for StaticTitleLlm {
        fn name(&self) -> &str {
            "static-title-llm"
        }

        async fn generate_content(
            &self,
            _req: LlmRequest,
            _stream: bool,
        ) -> adk_rust::Result<adk_rust::LlmResponseStream> {
            let text = self.0;
            let stream = futures_util::stream::iter(vec![Ok(LlmResponse {
                content: Some(Content::new("model").with_text(text)),
                partial: false,
                turn_complete: true,
                ..Default::default()
            })]);
            Ok(Box::pin(stream))
        }
    }

    #[tokio::test]
    async fn counts_cjk_chars_and_english_words() {
        assert_eq!(count_words("帮我做一个协作工作台"), 10);
        assert_eq!(count_words("hello world from rust"), 4);
        assert_eq!(
            count_words("  帮我做一个  Rust + React 的协作工作台！ "),
            13
        );
        assert_eq!(count_words("，。！？"), 0);
    }

    #[tokio::test]
    async fn direct_title_when_message_has_at_most_ten_words() {
        let prompt = "帮我做一个协作工作台";
        assert_eq!(count_words(prompt), 10);
        assert!(!should_summarize(prompt));
        let result = generate_title_with(prompt, |_| async {
            Err::<String, String>("不应调用总结".to_string())
        })
        .await;
        assert_eq!(result.source, SOURCE_MESSAGE);
        assert_eq!(result.title, prompt);

        // 首尾空白与换行被规范化。
        let multiline = "  帮我做\n一个工作台  ";
        let result = generate_title_with(multiline, |_| async {
            Err::<String, String>(String::new())
        })
        .await;
        assert_eq!(result.title, "帮我做 一个工作台");
        assert_eq!(result.source, SOURCE_MESSAGE);
    }

    #[tokio::test]
    async fn long_message_is_summarized_and_cleaned() {
        let prompt = "帮我做一个 Rust + React 的多智能体协作工作台，支持流式输出与提问卡片";
        assert!(should_summarize(prompt));
        let result = generate_title_with(prompt, |p| async move {
            assert!(p.contains("多智能体协作工作台"));
            Ok("「标题：多智能体协作方案」。".to_string())
        })
        .await;
        assert_eq!(result.source, SOURCE_LLM);
        assert_eq!(result.title, "多智能体协作方案");
    }

    #[tokio::test]
    async fn summary_output_is_truncated_to_word_and_char_limits() {
        let prompt = "帮我做一个 Rust + React 的多智能体协作工作台，支持流式输出与提问卡片";
        let long = "one two three four five six seven eight nine ten eleven";
        let result = generate_title_with(prompt, |_| async move { Ok(long.to_string()) }).await;
        assert_eq!(result.source, SOURCE_LLM);
        assert_eq!(result.title, "one two three four five");
        assert!(count_words(&result.title) <= MAX_TITLE_WORDS);
        assert!(result.title.chars().count() <= MAX_TITLE_CHARS);

        let long_cjk = "一二三四五六七八九十甲乙丙丁戊己庚辛壬癸子丑寅卯辰巳";
        let result = generate_title_with(prompt, |_| async move { Ok(long_cjk.to_string()) }).await;
        assert!(result.title.chars().count() <= MAX_TITLE_CHARS);
        assert!(count_words(&result.title) <= MAX_TITLE_WORDS);

        // 清洗后为空：回退本地规则。
        let result = generate_title_with(prompt, |_| async move { Ok("「」。".to_string()) }).await;
        assert_eq!(result.source, SOURCE_FALLBACK);
        assert!(!result.title.is_empty());
    }

    #[tokio::test]
    async fn llm_failure_or_disabled_falls_back_to_local_rule() {
        let prompt = "帮我做一个 Rust + React 的多智能体协作工作台";
        assert!(should_summarize(prompt));

        let failed = generate_title_with(prompt, |_| async {
            Err::<String, String>("network down".to_string())
        })
        .await;
        assert_eq!(failed.source, SOURCE_FALLBACK);
        assert_eq!(failed.title, "Rust React 多智能体协作工");

        let disabled = generate_title(prompt, None, "gpt-4o-mini").await;
        assert_eq!(disabled.source, SOURCE_FALLBACK);
        assert_eq!(disabled.title, "Rust React 多智能体协作工");
        assert!(count_words(&disabled.title) <= MAX_TITLE_WORDS);
        assert!(disabled.title.chars().count() <= MAX_TITLE_CHARS);
    }

    #[tokio::test]
    async fn title_summary_uses_short_timeout_and_falls_back_without_retry() {
        assert_eq!(TITLE_LLM_TIMEOUT, Duration::from_secs(20));
        assert_eq!(TITLE_LLM_ATTEMPTS, 1);

        let prompt = "帮我做一个 Rust + React 的多智能体协作工作台";
        assert!(should_summarize(prompt));
        let client: Arc<dyn Llm> = Arc::new(HangingTitleLlm);
        let result = generate_title_with(prompt, |p| {
            let client = client.clone();
            async move {
                summarize_with_llm_with_options(
                    &client,
                    "fake-model",
                    &p,
                    Duration::from_millis(40),
                    TITLE_LLM_ATTEMPTS,
                    None,
                )
                .await
            }
        })
        .await;
        assert_eq!(result.source, SOURCE_FALLBACK);
        assert_eq!(result.title, local_title(prompt));

        // 通过 generate_title 的真实入口（挂起模型使用默认 20 秒超时，这里仅验证静态成功路径）。
        let ok_client: Arc<dyn Llm> = Arc::new(StaticTitleLlm("「标题：多智能体协作方案」。"));
        let ok = generate_title(prompt, Some(&ok_client), "fake-model").await;
        assert_eq!(ok.source, SOURCE_LLM);
        assert_eq!(ok.title, "多智能体协作方案");
    }

    #[tokio::test]
    async fn empty_prompt_yields_placeholder() {
        let result =
            generate_title_with("   ", |_| async { Err::<String, String>(String::new()) }).await;
        assert_eq!(result.title, TITLE_PLACEHOLDER);
        assert_eq!(result.source, SOURCE_MESSAGE);
    }

    #[test]
    fn provisional_title_truncates_long_messages_and_keeps_short_ones() {
        assert_eq!(provisional_title("做一个工作台"), "做一个工作台");
        assert_eq!(provisional_title("  "), TITLE_PLACEHOLDER);
        let long = "一".repeat(40);
        let provisional = provisional_title(&long);
        assert_eq!(provisional.chars().count(), MAX_TITLE_CHARS);
    }

    #[test]
    fn clean_title_strips_quotes_prefixes_and_edge_punctuation() {
        assert_eq!(clean_title("  「产品路线图」 "), "产品路线图");
        assert_eq!(clean_title("标题: \"Q4 增长计划\"。"), "Q4 增长计划");
        assert_eq!(clean_title("Title：发布清单"), "发布清单");
        assert_eq!(clean_title("《团队协作方案》"), "团队协作方案");
    }

    #[test]
    fn local_title_drops_fillers_and_stopwords() {
        assert_eq!(
            local_title("请帮我设计一个多智能体协作工作台"),
            "多智能体协作工作台"
        );
        assert_eq!(local_title("帮我写一个 API 文档"), "API 文档");
        // 截断不带省略号，并保持词数 / 字符数约束。
        let title = local_title("帮我做一个 Rust + React 的多智能体协作工作台");
        assert_eq!(title, "Rust React 多智能体协作工");
        assert!(count_words(&title) <= MAX_TITLE_WORDS);
        assert!(title.chars().count() <= MAX_TITLE_CHARS);
    }
}
