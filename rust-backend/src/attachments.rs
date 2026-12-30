//! 附件相关的纯函数辅助：文件名与 MIME 清洗、文本物化判定、下载响应头与模型上下文清单格式化。
//!
//! 字节统一存 SQLite `attachments.content`（BLOB），不按用户文件名拼接宿主机路径；
//! 文本附件物化为会话工作区 `file_artifacts`（`uploads/<安全唯一文件名>`），
//! 由现有安全物化流程通过 `safe_fs::write_file_under` 写入宿主机挂载目录。

use std::collections::HashSet;
use std::io::{Cursor, Read};
use std::time::Duration;

use crate::models::AttachmentMeta;
use crate::text::truncate_chars;

/// 单个附件允许物化的最大字符数（与代码面板 / 模型工具写文件上限一致）。
pub const MATERIALIZE_MAX_CHARS: usize = 500_000;
/// 清洗后文件名允许的最大字符数。
pub const MAX_FILENAME_CHARS: usize = 80;
/// 物化目录：所有文本附件写入 `uploads/`。
pub const UPLOAD_DIR: &str = "uploads";

fn is_safe_name_char(c: char) -> bool {
    c.is_alphanumeric() || matches!(c, '.' | '_' | '-' | ' ')
}

/// 清洗上传文件名：剥离目录（含 `..` 穿越）、控制字符与危险符号，限制长度并保留扩展名。
/// 空值 / 仅点号回退为 `file`；输出始终为单段安全文件名（不含路径分隔符）。
pub fn sanitize_filename(raw: &str) -> String {
    let normalized = raw.replace('\\', "/");
    let last = normalized
        .rsplit('/')
        .find(|segment| !segment.trim().is_empty())
        .unwrap_or("file");
    let cleaned: String = last
        .chars()
        .filter(|c| !c.is_control())
        .map(|c| if is_safe_name_char(c) { c } else { '_' })
        .collect();
    let trimmed = cleaned.trim().trim_matches(['.', ' ']).trim();
    let trimmed = if trimmed.is_empty() { "file" } else { trimmed };
    // 折叠连续空白为单个空格，避免异常长空白占满文件名。
    let mut collapsed = String::with_capacity(trimmed.len());
    let mut prev_space = false;
    for c in trimmed.chars() {
        if c == ' ' {
            if !prev_space {
                collapsed.push('_');
            }
            prev_space = true;
        } else {
            prev_space = false;
            collapsed.push(c);
        }
    }
    let collapsed = collapsed.trim_matches(['.', ' ']);
    let base = if collapsed.is_empty() {
        "file"
    } else {
        collapsed
    };
    truncate_filename(base, MAX_FILENAME_CHARS)
}

/// 按字符数截断文件名，尽量保留扩展名（扩展名最长 16 字符）。
fn truncate_filename(name: &str, max_chars: usize) -> String {
    let chars: Vec<char> = name.chars().collect();
    if chars.len() <= max_chars {
        return name.to_string();
    }
    let (stem, ext) = split_extension(name);
    let ext = if ext.chars().count() <= 16 { ext } else { "" };
    let ext_len = ext.chars().count();
    let stem_budget = max_chars.saturating_sub(ext_len).max(1);
    let truncated: String = stem.chars().take(stem_budget).collect();
    let result = format!("{truncated}{ext}");
    let result = result.trim_matches(['.', ' ']);
    if result.is_empty() {
        "file".to_string()
    } else {
        result.to_string()
    }
}

/// 拆分扩展名（返回值第二项带点，如 `.md`）；无有效扩展名时为空串。
fn split_extension(name: &str) -> (&str, &str) {
    match name.rsplit_once('.') {
        Some((stem, ext)) if !stem.is_empty() && !ext.is_empty() => {
            // 扩展名仅接受短字母数字，避免把长句中的点误当扩展名。
            if ext.chars().count() <= 16 && ext.chars().all(|c| c.is_ascii_alphanumeric()) {
                // 返回切片需要定位扩展名在原串中的字节偏移。
                let ext_with_dot = &name[stem.len()..];
                (stem, ext_with_dot)
            } else {
                (name, "")
            }
        }
        _ => (name, ""),
    }
}

/// 按文件名扩展名推断 MIME 类型（无法识别时返回 `application/octet-stream`）。
pub fn mime_from_filename(filename: &str) -> &'static str {
    let ext = filename
        .rsplit('.')
        .next()
        .unwrap_or("")
        .to_ascii_lowercase();
    match ext.as_str() {
        "txt" | "log" => "text/plain",
        "md" | "markdown" => "text/markdown",
        "csv" => "text/csv",
        "tsv" => "text/tab-separated-values",
        "html" | "htm" => "text/html",
        "css" => "text/css",
        "js" | "mjs" | "cjs" => "text/javascript",
        "ts" | "tsx" => "text/typescript",
        "jsx" => "text/jsx",
        "json" => "application/json",
        "xml" => "application/xml",
        "yaml" | "yml" => "application/yaml",
        "toml" => "application/toml",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "pdf" => "application/pdf",
        "docx" => "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        "zip" => "application/zip",
        "wasm" => "application/wasm",
        _ => "application/octet-stream",
    }
}

/// 校验并规范化 MIME：去掉参数与首尾空白、转小写；非法字符回退 `application/octet-stream`；
/// 上传头缺失时按扩展名推断。
pub fn sanitize_mime(raw: Option<&str>, filename: &str) -> String {
    let candidate = raw
        .map(|value| {
            value
                .split(';')
                .next()
                .unwrap_or("")
                .trim()
                .to_ascii_lowercase()
        })
        .filter(|value| !value.is_empty());
    match candidate {
        Some(mime)
            if mime.len() <= 120
                && mime.contains('/')
                && !mime.contains('"')
                && mime.chars().all(|c| {
                    c.is_ascii_alphanumeric() || matches!(c, '/' | '+' | '.' | '-' | '_')
                }) =>
        {
            mime
        }
        Some(_) => "application/octet-stream".to_string(),
        None => mime_from_filename(filename).to_string(),
    }
}

/// 危险 MIME：仅作为数据存储，下载时强制以 `application/octet-stream` 附件形式返回，
/// 避免浏览器把上传内容当作 HTML / SVG / XML 等主动内容渲染。
pub fn is_dangerous_mime(mime: &str) -> bool {
    let mime = mime.to_ascii_lowercase();
    mime == "text/html"
        || mime == "application/xhtml+xml"
        || mime == "image/svg+xml"
        || mime == "text/xml"
        || mime == "application/xml"
        || mime == "text/javascript"
        || mime == "application/javascript"
        || mime == "application/x-javascript"
        || mime == "text/x-javascript"
        || mime.ends_with("+xml")
}

/// 下载响应使用的 Content-Type：危险类型降级为 `application/octet-stream`，其余保留原 MIME。
pub fn download_content_type(mime: &str) -> String {
    let mime = mime.trim();
    if mime.is_empty() || is_dangerous_mime(mime) {
        "application/octet-stream".to_string()
    } else {
        mime.to_string()
    }
}

fn is_text_extension(filename: &str) -> bool {
    let ext = filename
        .rsplit_once('.')
        .map(|(_, ext)| ext.to_ascii_lowercase())
        .unwrap_or_default();
    matches!(
        ext.as_str(),
        "txt"
            | "md"
            | "markdown"
            | "csv"
            | "tsv"
            | "json"
            | "yaml"
            | "yml"
            | "toml"
            | "xml"
            | "html"
            | "htm"
            | "css"
            | "scss"
            | "less"
            | "js"
            | "mjs"
            | "cjs"
            | "jsx"
            | "ts"
            | "tsx"
            | "py"
            | "rs"
            | "go"
            | "java"
            | "kt"
            | "c"
            | "h"
            | "cpp"
            | "hpp"
            | "rb"
            | "php"
            | "sh"
            | "bash"
            | "zsh"
            | "sql"
            | "ini"
            | "cfg"
            | "conf"
            | "env"
            | "log"
            | "tex"
    )
}

/// 是否应按文本物化到工作区：文本类 MIME 或未知二进制类型但扩展名属于常见文本格式。
pub fn is_textual(mime: &str, filename: &str) -> bool {
    let mime = mime.to_ascii_lowercase();
    if mime.starts_with("text/") {
        return true;
    }
    if mime == "application/octet-stream" || mime.is_empty() {
        return is_text_extension(filename);
    }
    matches!(
        mime.as_str(),
        "application/json"
            | "application/xml"
            | "application/yaml"
            | "application/x-yaml"
            | "application/toml"
            | "application/javascript"
            | "application/x-javascript"
            | "application/sql"
            | "application/x-sh"
            | "application/csv"
    ) || mime.ends_with("+json")
        || mime.ends_with("+xml")
}

/// 尝试把附件字节解码为可物化的工作区文本：非文本类型、含 NUL、非法 UTF-8 或超长时返回 `None`。
pub fn text_content_for_workspace(bytes: &[u8], mime: &str, filename: &str) -> Option<String> {
    if !is_textual(mime, filename) {
        return None;
    }
    if bytes.contains(&0) {
        return None;
    }
    let text = std::str::from_utf8(bytes).ok()?;
    if text.chars().count() > MATERIALIZE_MAX_CHARS {
        return None;
    }
    Some(text.to_string())
}

// ===================== 文档文本抽取（DOCX / PDF） =====================

/// DOCX `word/document.xml` 最多读取的字节数（防止超大/压缩炸弹占用内存）。
const MAX_DOCX_XML_BYTES: u64 = 8 * 1024 * 1024;
/// PDF 抽取允许的最大输入字节数（超过则告警并按二进制附件处理，不阻塞上传）。
pub const MAX_PDF_INPUT_BYTES: usize = 32 * 1024 * 1024;
/// DOCX / PDF 文本抽取的默认超时（异步调用路径使用；超时只告警并返回 `None`）。
pub const EXTRACT_TIMEOUT: Duration = Duration::from_secs(10);
/// DOCX 标准 MIME。
const DOCX_MIME: &str = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";

fn file_extension_lower(filename: &str) -> String {
    filename
        .rsplit_once('.')
        .map(|(_, ext)| ext.to_ascii_lowercase())
        .unwrap_or_default()
}

/// XML 1.0 合法字符：拒绝 `\0` 与其他 C0 控制字符（保留 `\t` / `\n` / `\r`）。
fn is_xml_legal_char(ch: char) -> bool {
    ch >= ' ' || matches!(ch, '\t' | '\n' | '\r')
}

/// 解码常见 XML 实体（`&amp;` / `&lt;` / `&gt;` / `&quot;` / `&apos;` 与十进制 / 十六进制数字实体）。
/// 单次扫描避免二次解码（如 `&amp;lt;` 只解为 `&lt;`）。
///
/// 分号最多向后续查看 13 个字符，避免大量 `&` 且无 `;` 时 `find(';')` 扫描到字符串末尾
/// 造成的 O(n²) 拒绝服务；数字实体解码出 XML 1.0 非法控制字符（如 `&#0;`）时直接丢弃该实体。
fn decode_xml_entities(input: &str) -> String {
    // 实体名最长约 `#x10FFFF`（8 字符），13 个字符足以覆盖并留有余量。
    const MAX_ENTITY_LOOKAHEAD_CHARS: usize = 13;
    let mut out = String::with_capacity(input.len());
    let mut rest = input;
    while let Some(amp) = rest.find('&') {
        out.push_str(&rest[..amp]);
        let after = &rest[amp + 1..];
        // 仅在有限窗口内寻找分号：避免把普通文本中远处的 `;` 误当实体结尾，也保证线性复杂度。
        let semi = after
            .char_indices()
            .take(MAX_ENTITY_LOOKAHEAD_CHARS)
            .find_map(|(idx, c)| (c == ';').then_some(idx));
        let Some(semi) = semi else {
            out.push('&');
            rest = after;
            continue;
        };
        let entity = &after[..semi];
        let named = match entity {
            "amp" => Some('&'),
            "lt" => Some('<'),
            "gt" => Some('>'),
            "quot" => Some('"'),
            "apos" => Some('\''),
            _ => None,
        };
        if let Some(ch) = named {
            out.push(ch);
            rest = &after[semi + 1..];
            continue;
        }
        let numeric = if let Some(hex) = entity
            .strip_prefix("#x")
            .or_else(|| entity.strip_prefix("#X"))
        {
            u32::from_str_radix(hex, 16).ok()
        } else if let Some(dec) = entity.strip_prefix('#') {
            dec.parse::<u32>().ok()
        } else {
            None
        };
        match numeric.and_then(char::from_u32) {
            Some(ch) => {
                // 合法数字实体整体消费；非法控制字符（如 `&#0;`）直接剔除，不输出也不保留字面量。
                if is_xml_legal_char(ch) {
                    out.push(ch);
                }
                rest = &after[semi + 1..];
            }
            None => {
                // 未知或无法解析的实体保持原样（仅输出已见到的 `&`，后续文本在下一轮处理）。
                out.push('&');
                rest = after;
            }
        }
    }
    out.push_str(rest);
    out
}

/// 判断标签是否为真正的 `w:br` 换行元素：允许自闭合 `<w:br/>`、无属性 `<w:br>`，
/// 以及带属性的 `<w:br w:type="page"/>`；本地名必须精确为 `w:br`，避免误匹配前缀相同元素。
fn is_docx_break_tag(tag: &str) -> bool {
    let head = tag.strip_suffix('/').unwrap_or(tag);
    head.split_whitespace().next() == Some("w:br")
}

/// 判断标签是否为真正的 run 制表符元素 `<w:tab/>` / `<w:tab>`。
/// 仅接受精确本地名且不带属性：`<w:tabs>` 容器与 `<w:tab w:val="left" w:pos="..."/>`
/// 制表位定义都不是制表符，不能输出 `\t`。
fn is_docx_tab_tag(tag: &str) -> bool {
    let head = tag.strip_suffix('/').unwrap_or(tag).trim_end();
    head == "w:tab"
}

/// 把 DOCX `word/document.xml` 转为纯文本：剥离所有 XML 标签，精确匹配的 `</w:p>` / `</w:tr>`
/// 与 `<w:br/>` 转换行、`<w:tab/>` 转制表符，标签之间的文本解码 XML 实体。
fn docx_xml_to_text(xml: &str) -> String {
    let mut out = String::with_capacity(xml.len() / 2);
    let mut rest = xml;
    while let Some(lt) = rest.find('<') {
        if lt > 0 {
            out.push_str(&decode_xml_entities(&rest[..lt]));
        }
        rest = &rest[lt..];
        let Some(gt) = rest.find('>') else {
            break;
        };
        let tag = rest[1..gt].trim();
        // 段落 / 表格行结束标签按完整本地名精确匹配，避免把 `</w:pPr>` / `</w:trPr>` 误判为换行。
        if tag == "/w:p" || tag == "/w:tr" || is_docx_break_tag(tag) {
            out.push('\n');
        } else if is_docx_tab_tag(tag) {
            out.push('\t');
        }
        rest = &rest[gt + 1..];
    }
    if !rest.is_empty() {
        out.push_str(&decode_xml_entities(rest));
    }
    out
}

/// 从 DOCX 字节抽取 `word/document.xml` 文本；不是合法 zip、缺少正文或解析异常时返回空串。
fn extract_docx_text(bytes: &[u8]) -> String {
    let run = || -> Option<String> {
        let mut archive = zip::ZipArchive::new(Cursor::new(bytes)).ok()?;
        let mut doc = archive.by_name("word/document.xml").ok()?;
        let mut raw = Vec::new();
        doc.by_ref()
            .take(MAX_DOCX_XML_BYTES)
            .read_to_end(&mut raw)
            .ok()?;
        let xml = String::from_utf8_lossy(&raw);
        Some(docx_xml_to_text(&xml))
    };
    match std::panic::catch_unwind(std::panic::AssertUnwindSafe(run)) {
        Ok(Some(text)) => text,
        Ok(None) => String::new(),
        Err(_) => {
            tracing::warn!("DOCX 文本抽取异常，按二进制附件处理");
            String::new()
        }
    }
}

/// 从 PDF 字节抽取文本；输入超过 [`MAX_PDF_INPUT_BYTES`]、解析失败或 panic
/// 只记录告警并返回空串（不阻塞上传）。
fn extract_pdf_text(bytes: &[u8]) -> String {
    if bytes.len() > MAX_PDF_INPUT_BYTES {
        tracing::warn!(
            "PDF 附件大小 {} 字节超过抽取上限 {} 字节，按二进制附件处理",
            bytes.len(),
            MAX_PDF_INPUT_BYTES
        );
        return String::new();
    }
    match std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        pdf_extract::extract_text_from_mem(bytes)
    })) {
        Ok(Ok(text)) => text,
        Ok(Err(err)) => {
            tracing::warn!("PDF 文本抽取失败，按二进制附件处理：{err}");
            String::new()
        }
        Err(_) => {
            tracing::warn!("PDF 文本抽取异常，按二进制附件处理");
            String::new()
        }
    }
}

/// 可抽取文本的文档类型（仅 DOCX / PDF）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ExtractableDocument {
    Docx,
    Pdf,
}

/// 按文件名（扩展名）与 MIME 判断是否属于可抽取文本的 DOCX / PDF；非文档类返回 `None`。
fn extractable_document_kind(filename: &str, mime: &str) -> Option<ExtractableDocument> {
    let ext = file_extension_lower(filename);
    let mime_lower = mime.trim().to_ascii_lowercase();
    if ext == "docx" || mime_lower == DOCX_MIME {
        Some(ExtractableDocument::Docx)
    } else if ext == "pdf" || mime_lower == "application/pdf" {
        Some(ExtractableDocument::Pdf)
    } else {
        None
    }
}

/// 从 DOCX / PDF 附件字节抽取可读文本，供物化到会话工作区。
///
/// - DOCX（`.docx` 或 DOCX MIME）：用 zip 读取 `word/document.xml`，剥离标签并解码 XML 实体；
/// - PDF（`.pdf` 或 `application/pdf`）：用 `pdf-extract` 抽取文本，失败告警返回 `None`；
/// - 其他格式、空结果或解析失败返回 `None`；输出截断到 `MATERIALIZE_MAX_CHARS`。
pub fn extract_text_from_attachment(filename: &str, mime: &str, bytes: &[u8]) -> Option<String> {
    let text = match extractable_document_kind(filename, mime)? {
        ExtractableDocument::Docx => extract_docx_text(bytes),
        ExtractableDocument::Pdf => extract_pdf_text(bytes),
    };
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return None;
    }
    // 复用共享截断实现：不追加省略号，超出时仅保留前 `MATERIALIZE_MAX_CHARS` 个字符。
    Some(truncate_chars(trimmed, MATERIALIZE_MAX_CHARS, false))
}

/// 把阻塞解析任务调度到 blocking 线程池并施加超时；超时 / 任务失败只告警返回 `None`。
///
/// 超时后底层 blocking 任务无法被强制取消，会自行运行结束并丢弃结果，但调用方立即返回。
async fn run_extract_blocking<T, F>(label: &str, timeout: Duration, task: F) -> Option<T>
where
    T: Send + 'static,
    F: FnOnce() -> T + Send + 'static,
{
    match tokio::time::timeout(timeout, tokio::task::spawn_blocking(task)).await {
        Ok(Ok(value)) => Some(value),
        Ok(Err(err)) => {
            tracing::warn!("{label} 任务失败，按二进制附件处理：{err}");
            None
        }
        Err(_) => {
            tracing::warn!(
                "{label} 超时（{} ms），按二进制附件处理",
                timeout.as_millis()
            );
            None
        }
    }
}

/// 异步版 [`extract_text_from_attachment`]：在 blocking 线程池执行 PDF / DOCX 解析并限制耗时。
///
/// 供异步请求路径（上传、删除回收等）调用，避免阻塞 Tokio 工作线程；超时 / 失败只告警并返回 `None`，
/// 不影响上传本身。同步版本保持签名兼容供纯同步逻辑与测试使用。
pub async fn extract_text_from_attachment_async(
    filename: &str,
    mime: &str,
    bytes: &[u8],
) -> Option<String> {
    // 先按文件名 / MIME 过滤非文档类附件，避免为大数据（图片 / 压缩包等）做无谓拷贝。
    let kind = extractable_document_kind(filename, mime)?;
    // PDF 超过输入上限时直接拒绝，避免在 to_vec 前复制大块内存。
    if matches!(kind, ExtractableDocument::Pdf) && bytes.len() > MAX_PDF_INPUT_BYTES {
        tracing::warn!(
            "PDF 附件大小 {} 字节超过抽取上限 {} 字节，按二进制附件处理",
            bytes.len(),
            MAX_PDF_INPUT_BYTES
        );
        return None;
    }
    let filename = filename.to_string();
    let mime = mime.to_string();
    let bytes = bytes.to_vec();
    run_extract_blocking("附件文本抽取", EXTRACT_TIMEOUT, move || {
        extract_text_from_attachment(&filename, &mime, &bytes)
    })
    .await
    .flatten()
}

/// 基于会话现有工作区路径为附件生成不重名的 `uploads/<name>` 路径（重名时追加 `-2`、`-3`…）。
/// 返回 `(文件名, 相对路径)`；只做字符串路径生成，真正写入由 `file_artifacts` + 安全物化完成。
pub fn unique_upload_path(existing: &HashSet<String>, filename: &str) -> (String, String) {
    let candidate = format!("{UPLOAD_DIR}/{filename}");
    if !existing.contains(&candidate) {
        return (filename.to_string(), candidate);
    }
    let (stem, ext) = split_extension(filename);
    let mut counter = 2u32;
    loop {
        let name = format!("{stem}-{counter}{ext}");
        let path = format!("{UPLOAD_DIR}/{name}");
        if !existing.contains(&path) {
            return (name, path);
        }
        counter += 1;
    }
}

/// 生成安全的 `Content-Disposition: attachment` 响应头值：
/// ASCII 回退文件名 + RFC 5987 `filename*=UTF-8''...` 编码，始终以附件下载（不内联渲染）。
pub fn content_disposition(filename: &str) -> String {
    let fallback: String = filename
        .chars()
        .map(|c| {
            if c.is_ascii() && !c.is_ascii_control() && c != '"' && c != '\\' {
                c
            } else {
                '_'
            }
        })
        .collect();
    let fallback = fallback.trim();
    let fallback = if fallback.is_empty() {
        "file"
    } else {
        fallback
    };
    let mut encoded = String::new();
    for byte in filename.as_bytes() {
        let b = *byte;
        if b.is_ascii_alphanumeric()
            || matches!(
                b,
                b'!' | b'#' | b'$' | b'&' | b'+' | b'-' | b'.' | b'^' | b'_' | b'`' | b'|' | b'~'
            )
        {
            encoded.push(b as char);
        } else {
            encoded.push_str(&format!("%{b:02X}"));
        }
    }
    format!("attachment; filename=\"{fallback}\"; filename*=UTF-8''{encoded}")
}

/// 把附件列表格式化为模型可读的上下文清单（文件名、大小、类型、工作区路径 / 仅附件说明）。
pub fn format_manifest(attachments: &[AttachmentMeta]) -> String {
    if attachments.is_empty() {
        return String::new();
    }
    let mut lines = vec!["【用户上传的附件】".to_string()];
    for a in attachments {
        match a.materialized_path.as_deref() {
            Some(path) => lines.push(format!(
                "- 文件名：{}（类型：{}，大小：{} 字节）；已物化到工作区：{}（沙箱内 /workspace/{}），可用 list_files / read_file 读取。",
                a.filename, a.mime, a.size_bytes, path, path
            )),
            None => lines.push(format!(
                "- 文件名：{}（类型：{}，大小：{} 字节）；仅作为附件存储（二进制或非文本），未物化到工作区，不能当作文本直接读取。",
                a.filename, a.mime, a.size_bytes
            )),
        }
    }
    lines.join("\n")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn meta(filename: &str, path: Option<&str>) -> AttachmentMeta {
        AttachmentMeta {
            id: "att_1".into(),
            session_id: "ses_1".into(),
            message_id: None,
            filename: filename.into(),
            mime: "text/plain".into(),
            size_bytes: 12,
            materialized_path: path.map(str::to_string),
            created_at: "2026-01-01T00:00:00Z".into(),
        }
    }

    #[test]
    fn sanitize_filename_strips_paths_traversal_and_bad_chars() {
        assert_eq!(sanitize_filename("../../etc/passwd"), "passwd");
        assert_eq!(sanitize_filename("..\\..\\secret.txt"), "secret.txt");
        assert_eq!(sanitize_filename("/abs/path/report.md"), "report.md");
        assert_eq!(sanitize_filename("a/b/"), "b");
        assert_eq!(sanitize_filename("bad\x00name\n.txt"), "badname.txt");
        assert_eq!(sanitize_filename("报告 2026.docx"), "报告_2026.docx");
        assert_eq!(sanitize_filename(".."), "file");
        assert_eq!(sanitize_filename("   "), "file");
        assert_eq!(sanitize_filename("a<b>c:d?e*f|g.txt"), "a_b_c_d_e_f_g.txt");
        let long = format!("{}.txt", "x".repeat(200));
        let cleaned = sanitize_filename(&long);
        assert!(cleaned.chars().count() <= MAX_FILENAME_CHARS);
        assert!(cleaned.ends_with(".txt"));
        assert!(!cleaned.contains('/'));
        assert!(!cleaned.contains(".."));
    }

    #[test]
    fn mime_sanitization_and_dangerous_types() {
        assert_eq!(
            sanitize_mime(Some("Text/Plain; charset=utf-8"), "a.bin"),
            "text/plain"
        );
        assert_eq!(
            sanitize_mime(Some("bad mime\n"), "a.bin"),
            "application/octet-stream"
        );
        assert_eq!(sanitize_mime(None, "note.md"), "text/markdown");
        assert_eq!(sanitize_mime(None, "noext"), "application/octet-stream");
        assert_eq!(download_content_type("text/plain"), "text/plain");
        assert_eq!(download_content_type("image/png"), "image/png");
        assert_eq!(
            download_content_type("text/html"),
            "application/octet-stream"
        );
        assert_eq!(
            download_content_type("image/svg+xml"),
            "application/octet-stream"
        );
        assert_eq!(
            download_content_type("application/xhtml+xml"),
            "application/octet-stream"
        );
    }

    #[test]
    fn textual_detection_and_workspace_materialization_rules() {
        assert!(is_textual("text/markdown", "x"));
        assert!(is_textual("application/json", "x"));
        assert!(is_textual("application/octet-stream", "notes.md"));
        assert!(!is_textual("image/png", "photo.png"));
        assert!(!is_textual("application/octet-stream", "blob.bin"));
        assert_eq!(
            text_content_for_workspace("hello 世界".as_bytes(), "text/plain", "a.txt").as_deref(),
            Some("hello 世界")
        );
        // 含 NUL / 非法 UTF-8 / 二进制类型不物化。
        assert!(text_content_for_workspace(&[0x68, 0x00, 0x69], "text/plain", "a.txt").is_none());
        assert!(text_content_for_workspace(&[0xff, 0xfe], "text/plain", "a.txt").is_none());
        assert!(text_content_for_workspace(b"abc", "image/png", "a.png").is_none());
    }

    #[test]
    fn unique_upload_path_appends_counter_and_keeps_extension() {
        let mut existing = HashSet::new();
        assert_eq!(
            unique_upload_path(&existing, "report.md"),
            ("report.md".into(), "uploads/report.md".into())
        );
        existing.insert("uploads/report.md".into());
        assert_eq!(
            unique_upload_path(&existing, "report.md"),
            ("report-2.md".into(), "uploads/report-2.md".into())
        );
        existing.insert("uploads/report-2.md".into());
        assert_eq!(
            unique_upload_path(&existing, "report.md"),
            ("report-3.md".into(), "uploads/report-3.md".into())
        );
        existing.insert("uploads/README".into());
        assert_eq!(
            unique_upload_path(&existing, "README"),
            ("README-2".into(), "uploads/README-2".into())
        );
    }

    #[test]
    fn content_disposition_encodes_unicode_and_quotes() {
        let header = content_disposition("报告 \"final\".md");
        assert!(header.starts_with("attachment; filename=\""));
        assert!(header.contains("filename*=UTF-8''"));
        assert!(header.contains("%E6%8A%A5%E5%91%8A"));
        assert!(!header.contains('\n'));
        let ascii = content_disposition("a.txt");
        assert_eq!(
            ascii,
            "attachment; filename=\"a.txt\"; filename*=UTF-8''a.txt"
        );
    }

    fn docx_fixture(document_xml: &str) -> Vec<u8> {
        use std::io::Write;
        let mut cursor = Cursor::new(Vec::new());
        {
            let mut writer = zip::ZipWriter::new(&mut cursor);
            let options = zip::write::SimpleFileOptions::default()
                .compression_method(zip::CompressionMethod::Deflated);
            writer
                .start_file("word/document.xml", options)
                .expect("start document.xml");
            writer
                .write_all(document_xml.as_bytes())
                .expect("write document.xml");
            writer.finish().expect("finish docx zip");
        }
        cursor.into_inner()
    }

    #[test]
    fn docx_extraction_strips_tags_converts_paragraphs_and_decodes_entities() {
        let xml = r#"<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Hello &amp; welcome</w:t></w:r></w:p><w:p><w:r><w:t>Second &lt;tag&gt; &quot;quoted&quot; &#x4E2D;&#25991; &apos;ok&apos;</w:t></w:r><w:r><w:tab/><w:t>tail</w:t></w:r></w:p></w:body></w:document>"#;
        let bytes = docx_fixture(xml);
        let text = extract_text_from_attachment("report.docx", "application/octet-stream", &bytes)
            .expect("docx text extracted");
        assert_eq!(
            text,
            "Hello & welcome\nSecond <tag> \"quoted\" 中文 'ok'\ttail"
        );
        // 仅按 DOCX MIME、无扩展名时同样可抽取。
        assert!(
            extract_text_from_attachment("upload", DOCX_MIME, &bytes)
                .as_deref()
                .is_some_and(|t| t.starts_with("Hello & welcome"))
        );
    }

    #[test]
    fn docx_extraction_matches_exact_tags_for_breaks_and_tabs() {
        // `</w:pPr>` / `</w:trPr>` 是属性结束标签，不应额外插入换行；
        // `<w:tabs>` 容器与 `<w:tab w:val="left" w:pos="720"/>` 制表位定义不应输出制表符；
        // 真正的 `<w:tab/>` 输出 `\t`，`<w:br/>` 与带属性的 `<w:br w:type="page"/>` 输出换行。
        let xml = r#"<w:document><w:body><w:p><w:pPr><w:tabs><w:tab w:val="left" w:pos="720"/></w:tabs></w:pPr><w:r><w:t>Styled</w:t><w:tab/><w:t>tabbed</w:t></w:r></w:p><w:p><w:r><w:t>First</w:t><w:br/><w:t>Second</w:t><w:br w:type="page"/><w:t>Third</w:t></w:r></w:p><w:tbl><w:tr><w:trPr><w:trHeight w:val="400"/></w:trPr><w:tc><w:tcPr><w:tcW w:w="100"/></w:tcPr><w:p><w:r><w:t>Cell</w:t></w:r></w:p></w:tc></w:tr></w:tbl></w:body></w:document>"#;
        let text = docx_xml_to_text(xml);
        assert_eq!(text.trim(), "Styled\ttabbed\nFirst\nSecond\nThird\nCell");
    }

    #[test]
    fn xml_entity_decode_is_linear_and_filters_illegal_control_chars() {
        // 大量 `&` 且无 `;`：分号只在 13 字符窗口内查找，线性完成而非 O(n²) 扫描。
        let many_amps = "&".repeat(200_000);
        let start = std::time::Instant::now();
        let decoded = decode_xml_entities(&many_amps);
        let elapsed = start.elapsed();
        assert_eq!(decoded, many_amps);
        assert!(
            elapsed < std::time::Duration::from_secs(2),
            "entity decode took {elapsed:?}, expected linear time"
        );

        // `&#0;` / 其他 C0 控制字符被剔除；合法空白 `\t` / `\n` / `\r` 保留。
        assert_eq!(
            decode_xml_entities("a&#0;b&#x0;c&#1;d&#x1F;e&#9;f&#xA;g"),
            "abcde\tf\ng"
        );
        // 单次扫描防二次解码；未知实体与超出窗口的 `;` 保持字面量。
        assert_eq!(decode_xml_entities("&amp;lt;"), "&lt;");
        assert_eq!(
            decode_xml_entities("&unknown; &abcdefghijklmno;"),
            "&unknown; &abcdefghijklmno;"
        );
    }

    #[test]
    fn docx_extraction_truncates_to_materialize_max_chars() {
        let long = "a".repeat(MATERIALIZE_MAX_CHARS + 128);
        let xml = format!("<w:document><w:body><w:p><w:t>{long}</w:t></w:p></w:body></w:document>");
        let bytes = docx_fixture(&xml);
        let text = extract_text_from_attachment("long.docx", DOCX_MIME, &bytes).expect("extract");
        assert_eq!(text.chars().count(), MATERIALIZE_MAX_CHARS);
        assert!(text.chars().all(|c| c == 'a'));
    }

    #[test]
    fn extraction_failures_return_none_without_panicking() {
        // 非法 DOCX / 缺少 word/document.xml 的 zip / 非法 PDF / 不支持的扩展名均返回 None。
        assert!(extract_text_from_attachment("bad.docx", DOCX_MIME, b"not a zip").is_none());
        assert!(extract_text_from_attachment("gone.docx", DOCX_MIME, b"PK\x03\x04").is_none());
        assert!(
            extract_text_from_attachment("broken.pdf", "application/pdf", b"not a pdf").is_none()
        );
        assert!(extract_text_from_attachment("empty.pdf", "application/pdf", b"").is_none());
        assert!(extract_text_from_attachment("notes.txt", "text/plain", b"plain").is_none());
        // DOCX 正文为空（无文本）也不物化。
        let empty = docx_fixture("<w:document><w:body><w:p/></w:body></w:document>");
        assert!(extract_text_from_attachment("empty.docx", DOCX_MIME, &empty).is_none());
    }

    #[test]
    fn pdf_extraction_skips_inputs_over_size_limit() {
        // 恰好等于上限不因大小被拒绝（非合法 PDF 仍按解析失败返回 None）。
        assert!(
            extract_text_from_attachment(
                "at_limit.pdf",
                "application/pdf",
                &vec![0u8; MAX_PDF_INPUT_BYTES]
            )
            .is_none()
        );
        // 超过上限直接告警并按二进制附件处理，不进入 PDF 解析。
        let oversized = vec![0u8; MAX_PDF_INPUT_BYTES + 1];
        assert!(extract_text_from_attachment("huge.pdf", "application/pdf", &oversized).is_none());
    }

    #[tokio::test]
    async fn blocking_extract_helper_times_out_and_returns_none() {
        let timed_out = run_extract_blocking("测试抽取", Duration::from_millis(10), || {
            std::thread::sleep(Duration::from_millis(200));
            "late".to_string()
        })
        .await;
        assert!(timed_out.is_none());

        // 正常完成时返回结果；panic 由任务捕获为 JoinError 返回 None。
        let ok = run_extract_blocking("测试抽取", Duration::from_secs(1), || 42u8).await;
        assert_eq!(ok, Some(42));
        let panicked = run_extract_blocking("测试抽取", Duration::from_secs(1), || -> u8 {
            panic!("boom");
        })
        .await;
        assert!(panicked.is_none());
    }

    #[tokio::test]
    async fn async_extraction_wrapper_matches_sync_results_and_handles_failures() {
        let pdf = minimal_pdf_fixture("Async PDF");
        let extracted = extract_text_from_attachment_async("async.pdf", "application/pdf", &pdf)
            .await
            .expect("async pdf extracted");
        assert!(extracted.contains("Async PDF"), "text={extracted}");
        // 异常 / 超限路径只返回 None，不 panic。
        assert!(
            extract_text_from_attachment_async("broken.pdf", "application/pdf", b"not a pdf")
                .await
                .is_none()
        );
        let oversized = vec![0u8; MAX_PDF_INPUT_BYTES + 1];
        assert!(
            extract_text_from_attachment_async("huge.pdf", "application/pdf", &oversized)
                .await
                .is_none()
        );
    }

    /// 构造包含单页 Helvetica 文本的最小 PDF（xref 偏移精确计算）。
    fn minimal_pdf_fixture(text: &str) -> Vec<u8> {
        let stream = format!("BT /F1 12 Tf 72 100 Td ({text}) Tj ET\n");
        let objects = [
            "<< /Type /Catalog /Pages 2 0 R >>".to_string(),
            "<< /Type /Pages /Kids [3 0 R] /Count 1 >>".to_string(),
            "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 144] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>".to_string(),
            format!(
                "<< /Length {} >>\nstream\n{stream}endstream",
                stream.len()
            ),
            "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>"
                .to_string(),
        ];
        let mut pdf = b"%PDF-1.4\n".to_vec();
        let mut offsets = Vec::new();
        for (index, body) in objects.iter().enumerate() {
            offsets.push(pdf.len());
            pdf.extend_from_slice(format!("{} 0 obj\n{body}\nendobj\n", index + 1).as_bytes());
        }
        let xref_offset = pdf.len();
        pdf.extend_from_slice(format!("xref\n0 {}\n", objects.len() + 1).as_bytes());
        pdf.extend_from_slice(b"0000000000 65535 f \n");
        for offset in offsets {
            pdf.extend_from_slice(format!("{offset:010} 00000 n \n").as_bytes());
        }
        pdf.extend_from_slice(
            format!(
                "trailer\n<< /Size {} /Root 1 0 R >>\nstartxref\n{xref_offset}\n%%EOF\n",
                objects.len() + 1
            )
            .as_bytes(),
        );
        pdf
    }

    #[test]
    fn pdf_extraction_reads_text_and_truncates_long_output() {
        let pdf = minimal_pdf_fixture("Hello PDF 123");
        let text = extract_text_from_attachment("report.pdf", "application/pdf", &pdf)
            .expect("pdf text extracted");
        assert!(text.contains("Hello PDF 123"), "text={text}");
        // 仅提供 PDF MIME、无扩展名时也能抽取。
        let by_mime = extract_text_from_attachment("upload", "application/pdf", &pdf);
        assert!(by_mime.is_some(), "by_mime={by_mime:?}");

        // 超长 PDF 文本截断到 MATERIALIZE_MAX_CHARS。
        let long_text = "x".repeat(MATERIALIZE_MAX_CHARS + 64);
        let long_pdf = minimal_pdf_fixture(&long_text);
        let truncated = extract_text_from_attachment("long.pdf", "application/pdf", &long_pdf)
            .expect("long pdf extracted");
        assert_eq!(truncated.chars().count(), MATERIALIZE_MAX_CHARS);
    }

    #[test]
    fn manifest_lists_materialized_and_binary_attachments() {
        let manifest = format_manifest(&[
            meta("report.md", Some("uploads/report.md")),
            meta("pic.png", None),
        ]);
        assert!(manifest.contains("【用户上传的附件】"));
        assert!(manifest.contains("report.md"));
        assert!(manifest.contains("uploads/report.md"));
        assert!(manifest.contains("/workspace/uploads/report.md"));
        assert!(manifest.contains("pic.png"));
        assert!(manifest.contains("仅作为附件存储"));
        assert!(format_manifest(&[]).is_empty());
    }
}
