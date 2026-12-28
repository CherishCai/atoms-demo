//! 附件相关的纯函数辅助：文件名与 MIME 清洗、文本物化判定、下载响应头与模型上下文清单格式化。
//!
//! 字节统一存 SQLite `attachments.content`（BLOB），不按用户文件名拼接宿主机路径；
//! 文本附件物化为会话工作区 `file_artifacts`（`uploads/<安全唯一文件名>`），
//! 由现有安全物化流程通过 `safe_fs::write_file_under` 写入宿主机挂载目录。

use std::collections::HashSet;

use crate::models::AttachmentMeta;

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
