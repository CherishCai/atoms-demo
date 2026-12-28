use std::path::{Path, PathBuf};

use crate::config::Config;
use crate::repo;
use crate::safe_fs;

use super::{PreviewStatus, preview_boundary, preview_root, react_dist_dir, read_meta, static_dir};

/// 预览的静态产物来源：`root` 为宿主机目录，`entry` 为入口 HTML 的相对路径。
#[derive(Debug, Clone)]
pub struct PreviewAsset {
    pub root: PathBuf,
    pub entry: String,
}

// ===================== 状态与静态文件解析 =====================

fn find_html_entry(dir: &Path) -> Option<String> {
    fn walk(root: &Path, dir: &Path, depth: usize, found: &mut Vec<String>) {
        if depth > 4 {
            return;
        }
        let Ok(entries) = std::fs::read_dir(dir) else {
            return;
        };
        for entry in entries.flatten() {
            let Ok(file_type) = entry.file_type() else {
                continue;
            };
            if file_type.is_symlink() {
                continue;
            }
            let path = entry.path();
            if file_type.is_dir() {
                walk(root, &path, depth + 1, found);
            } else if path
                .extension()
                .and_then(|e| e.to_str())
                .map(|e| e.eq_ignore_ascii_case("html"))
                .unwrap_or(false)
                && let Ok(rel) = path.strip_prefix(root)
            {
                found.push(rel.to_string_lossy().replace('\\', "/"));
            }
        }
    }
    let mut found = Vec::new();
    walk(dir, dir, 0, &mut found);
    found.sort_by(|a, b| {
        let a_index = a.ends_with("index.html");
        let b_index = b.ends_with("index.html");
        b_index.cmp(&a_index).then_with(|| a.cmp(b))
    });
    found.into_iter().next()
}

/// 定位当前可用的预览产物目录；react 构建产物优先（读取 `preview.json` 的 `out_dir`），其次静态 HTML 目录。
/// 所有候选根目录与入口文件都会做 canonical 校验，确保解析后仍位于会话沙箱目录内。
pub fn asset_for(config: &Config, session_id: &str) -> Option<PreviewAsset> {
    let boundary = preview_boundary(config, session_id)?;
    let meta = read_meta(config, session_id);
    let root_dir = preview_root(config, session_id);
    if let Some(out_dir) = meta
        .as_ref()
        .and_then(|meta| meta.out_dir.as_deref())
        .filter(|out_dir| !out_dir.is_empty())
        && let Some(dir) = resolve_relative_path(&root_dir, out_dir)
        && let Some(canon) = safe_fs::canonical_within(&boundary, &dir)
        && entry_within(&canon, "index.html")
    {
        return Some(PreviewAsset {
            root: canon,
            entry: "index.html".to_string(),
        });
    }
    let dist = react_dist_dir(config, session_id);
    if let Some(canon) = safe_fs::canonical_within(&boundary, &dist)
        && entry_within(&canon, "index.html")
    {
        return Some(PreviewAsset {
            root: canon,
            entry: "index.html".to_string(),
        });
    }
    let static_root = safe_fs::canonical_within(&boundary, &static_dir(config, session_id))?;
    if !static_root.is_dir() {
        return None;
    }
    if let Some(entry) = meta
        .and_then(|meta| meta.entry)
        .filter(|entry| !entry.is_empty())
        .filter(|entry| entry_within(&static_root, entry))
    {
        return Some(PreviewAsset {
            root: static_root,
            entry,
        });
    }
    find_html_entry(&static_root)
        .filter(|entry| entry_within(&static_root, entry))
        .map(|entry| PreviewAsset {
            root: static_root,
            entry,
        })
}

/// 校验相对入口路径解析后仍是 `root`（canonical）内的真实文件。
fn entry_within(root: &Path, rel: &str) -> bool {
    let Some(path) = resolve_relative_path(root, rel) else {
        return false;
    };
    safe_fs::canonical_within(root, &path).is_some_and(|canon| canon.is_file())
}

/// 预览响应 CSP：用 opaque origin 沙箱运行模型生成的页面，禁止其读取主应用存储 / 父页面 DOM。
/// `frame-ancestors` 仅允许同源与 `CORS_ORIGIN` 中显式配置的 http/https 前端来源（前后端分离开发场景）；
/// `CORS_ORIGIN=*` 不会扩展为通配嵌入，始终保持 `frame-ancestors 'self'`，避免任意站点可嵌入预览。
///
/// 资源限制（保守）：
/// - `default-src 'self' data: blob:` 作为兜底，只允许预览自身来源与内联 data/blob 资源；
/// - `script-src 'self' 'unsafe-inline'`：允许预览同源的 Vite module script 与注入的内联存储兜底脚本
///   （CSP 的 `'self'` 使用响应 URL 的 origin，即使文档被 `sandbox` 置为 opaque origin 仍可匹配自身资源）；
/// - `style-src 'self' 'unsafe-inline'`：允许 Vite 生成的样式表和页面内联样式；
/// - `connect-src 'self'` 禁止页面向外部发起 fetch / XHR / WebSocket 等连接；
/// - `img-src 'self' data: blob:`、`font-src 'self' data:` 限制图片与字体来源；
/// - `object-src 'none'` 禁用插件对象。
pub fn preview_csp(cors_origin: &str) -> String {
    let mut csp = String::from(
        "sandbox allow-scripts allow-forms allow-modals; \
         default-src 'self' data: blob:; \
         script-src 'self' 'unsafe-inline'; \
         style-src 'self' 'unsafe-inline'; \
         img-src 'self' data: blob:; \
         font-src 'self' data:; \
         connect-src 'self'; \
         form-action 'none'; \
         base-uri 'self'; \
         object-src 'none'; \
         frame-ancestors 'self'",
    );
    let trimmed = cors_origin.trim();
    for origin in trimmed.split(',').map(str::trim).filter(|o| !o.is_empty()) {
        if origin.starts_with("http://") || origin.starts_with("https://") {
            csp.push(' ');
            csp.push_str(origin.trim_end_matches('/'));
        }
    }
    csp
}

/// 预览页面在 opaque origin 下无法访问 localStorage / sessionStorage，注入内存版兜底实现。
const PREVIEW_STORAGE_SHIM: &str = r#"<script>/*__atoms_preview_storage_shim__*/(function () {
  function make() {
    var m = Object.create(null);
    return {
      getItem: function (k) { k = String(k); return k in m ? m[k] : null; },
      setItem: function (k, v) { m[String(k)] = String(v); },
      removeItem: function (k) { delete m[String(k)]; },
      clear: function () { m = Object.create(null); },
      key: function (i) { var ks = Object.keys(m); return i >= 0 && i < ks.length ? ks[i] : null; },
      get length() { return Object.keys(m).length; }
    };
  }
  ["localStorage", "sessionStorage"].forEach(function (n) {
    try { window[n].getItem("__atoms_probe__"); }
    catch (e) {
      try { Object.defineProperty(window, n, { configurable: true, value: make() }); } catch (_) {}
    }
  });
})();</script>"#;

/// 找到 `<head ...>` 开标签结束位置（`<header>` 等前缀相似的标签不会误匹配）。
fn head_open_end(lower: &str) -> Option<usize> {
    let bytes = lower.as_bytes();
    let mut from = 0;
    while let Some(found) = lower[from..].find("<head") {
        let idx = from + found;
        let after = idx + 5;
        match bytes.get(after).copied() {
            Some(b) if b == b'>' || b == b'/' || b.is_ascii_whitespace() => {
                return lower[after..].find('>').map(|rel| after + rel + 1);
            }
            _ => from = after,
        }
    }
    None
}

/// 在 HTML 文档最前面的 `<head>`（或 doctype）之后注入存储兜底脚本；重复注入保持幂等。
pub fn inject_preview_shim(html: &str) -> String {
    if html.contains("__atoms_preview_storage_shim__") {
        return html.to_string();
    }
    let lower = html.to_ascii_lowercase();
    let insert_at = head_open_end(&lower)
        .or_else(|| {
            lower
                .find("<!doctype")
                .and_then(|idx| lower[idx..].find('>').map(|rel| idx + rel + 1))
        })
        .unwrap_or(0);
    let mut out = String::with_capacity(html.len() + PREVIEW_STORAGE_SHIM.len());
    out.push_str(&html[..insert_at]);
    out.push_str(PREVIEW_STORAGE_SHIM);
    out.push_str(&html[insert_at..]);
    out
}

/// 读取预览状态：优先内存无状态时的磁盘元数据，磁盘也没有则返回 idle；产物失效时降级为 failed。
pub fn status_from_disk(config: &Config, session_id: &str) -> PreviewStatus {
    let Some(mut meta) = read_meta(config, session_id) else {
        return PreviewStatus::idle(session_id);
    };
    if meta.status == "building" {
        meta.status = "idle".to_string();
        meta.updated_at = repo::now_iso();
    } else if meta.status == "ready" && asset_for(config, session_id).is_none() {
        meta.status = "failed".to_string();
        meta.error = Some("预览产物已失效，请重新构建".to_string());
        meta.updated_at = repo::now_iso();
    }
    meta
}

/// 异步包装：把预览产物目录解析（canonical / 元数据 / 目录扫描）移到 blocking 线程池。
pub async fn asset_for_async(config: &Config, session_id: &str) -> Option<PreviewAsset> {
    let config = config.clone();
    let session_id = session_id.to_string();
    let log_id = session_id.clone();
    match tokio::task::spawn_blocking(move || asset_for(&config, &session_id)).await {
        Ok(asset) => asset,
        Err(err) => {
            tracing::warn!("解析预览产物任务失败（{log_id}）：{err}");
            None
        }
    }
}

/// 异步包装：把预览磁盘元数据读取与产物校验移到 blocking 线程池。
pub async fn status_from_disk_async(config: &Config, session_id: &str) -> PreviewStatus {
    let config = config.clone();
    let session_id = session_id.to_string();
    let log_id = session_id.clone();
    match tokio::task::spawn_blocking(move || status_from_disk(&config, &session_id)).await {
        Ok(status) => status,
        Err(err) => {
            tracing::warn!("读取预览状态任务失败（{log_id}）：{err}");
            PreviewStatus::idle(&log_id)
        }
    }
}

/// 对预览路径逐段做百分号编码（保留 `/`），用于中文 / 空格入口的 Location 响应头。
pub fn encode_path_for_url(path: &str) -> String {
    let mut out = String::new();
    for (index, segment) in path.split('/').enumerate() {
        if index > 0 {
            out.push('/');
        }
        for byte in segment.bytes() {
            match byte {
                b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                    out.push(byte as char);
                }
                other => out.push_str(&format!("%{other:02X}")),
            }
        }
    }
    out
}

/// 解析预览静态资源的相对路径：拒绝 `..`、反斜杠等路径穿越；空路径返回 None（由调用方按入口处理）。
pub fn resolve_relative_path(root: &Path, rel: &str) -> Option<PathBuf> {
    let rel = rel.trim_start_matches('/');
    if rel.contains('\\') {
        return None;
    }
    let mut path = root.to_path_buf();
    let mut pushed = false;
    for segment in rel.split('/') {
        if segment.is_empty() || segment == "." {
            continue;
        }
        if segment == ".." {
            return None;
        }
        path.push(segment);
        pushed = true;
    }
    if pushed { Some(path) } else { None }
}

/// 预览静态资源的 MIME 类型（覆盖 Vite 构建产物与常见前端资源）。
pub fn mime_for(path: &str) -> &'static str {
    let ext = Path::new(path)
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e.to_ascii_lowercase())
        .unwrap_or_default();
    match ext.as_str() {
        "html" | "htm" => "text/html; charset=utf-8",
        "js" | "mjs" | "cjs" => "text/javascript; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "json" | "map" => "application/json; charset=utf-8",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "ico" => "image/x-icon",
        "woff" => "font/woff",
        "woff2" => "font/woff2",
        "ttf" => "font/ttf",
        "wasm" => "application/wasm",
        "xml" => "application/xml",
        "txt" => "text/plain; charset=utf-8",
        _ => "application/octet-stream",
    }
}
