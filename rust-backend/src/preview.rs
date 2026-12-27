//! 路线 A 静态预览：把会话产物构建为静态站点，并由后端同源路径托管。
//!
//! - React / JSX 组件：套用内置 Vite + React 18 模板，在会话容器内执行 `npm install && npm run build`
//!   （预览场景启用容器网络），产物位于宿主机 `<sandbox_workdir>/<session>/.preview/app/dist`；
//! - HTML 产物：把会话文件复制到 `<session>/.preview/static` 并托管入口 HTML；
//! - 模拟运行时不执行构建；构建失败保留日志供前端展示。

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tokio::process::Command;

use crate::config::Config;
use crate::repo;
use crate::safe_fs;
use crate::sandbox::{self, Runtime};

pub const META_FILE: &str = "preview.json";
/// `npm install && npm run build` 的最长等待时间。
pub const BUILD_TIMEOUT: Duration = Duration::from_secs(240);
/// 预览构建内 `npm install` 的公共参数：限制重试次数与单次请求超时，避免网络不可用时长时间挂起。
const NPM_INSTALL_FLAGS: &str = "--no-audit --no-fund --prefer-offline --loglevel=error --fetch-retries=1 --fetch-retry-mintimeout=500 --fetch-retry-maxtimeout=2000 --fetch-timeout=20000";
const LOG_TAIL_CHARS: usize = 6000;

/// 预览状态：`status` 为 `idle | building | ready | failed`，`kind` 为 `react | static | ""`。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PreviewStatus {
    pub session_id: String,
    pub status: String,
    pub kind: String,
    pub entry: Option<String>,
    /// 构建输出目录（相对 `.preview/`，例如 `app/dist`）；静态预览为空。
    #[serde(default)]
    pub out_dir: Option<String>,
    pub log: String,
    pub error: Option<String>,
    pub runtime: String,
    pub updated_at: String,
}

/// 构造失败状态（供路由层在读取会话文件失败等场景复用）。
pub fn failed_status(
    session_id: &str,
    runtime: Runtime,
    error: String,
    log: String,
) -> PreviewStatus {
    PreviewStatus::failed(session_id, runtime_label(runtime), error, log)
}

impl PreviewStatus {
    pub fn idle(session_id: &str) -> Self {
        Self {
            session_id: session_id.to_string(),
            status: "idle".to_string(),
            kind: String::new(),
            entry: None,
            out_dir: None,
            log: String::new(),
            error: None,
            runtime: String::new(),
            updated_at: repo::now_iso(),
        }
    }

    pub fn building(session_id: &str, runtime: Runtime) -> Self {
        Self {
            session_id: session_id.to_string(),
            status: "building".to_string(),
            kind: String::new(),
            entry: None,
            out_dir: None,
            log: String::new(),
            error: None,
            runtime: runtime_label(runtime).to_string(),
            updated_at: repo::now_iso(),
        }
    }

    fn ready(session_id: &str, runtime: &str, kind: &str, entry: &str, log: String) -> Self {
        Self {
            session_id: session_id.to_string(),
            status: "ready".to_string(),
            kind: kind.to_string(),
            entry: Some(entry.to_string()),
            out_dir: None,
            log,
            error: None,
            runtime: runtime.to_string(),
            updated_at: repo::now_iso(),
        }
    }

    fn failed(session_id: &str, runtime: &str, error: String, log: String) -> Self {
        Self {
            session_id: session_id.to_string(),
            status: "failed".to_string(),
            kind: String::new(),
            entry: None,
            out_dir: None,
            log,
            error: Some(error),
            runtime: runtime.to_string(),
            updated_at: repo::now_iso(),
        }
    }
}

fn runtime_label(runtime: Runtime) -> &'static str {
    if runtime == Runtime::Simulated {
        "simulated"
    } else {
        runtime.as_str()
    }
}

/// 预览的静态产物来源：`root` 为宿主机目录，`entry` 为入口 HTML 的相对路径。
#[derive(Debug, Clone)]
pub struct PreviewAsset {
    pub root: PathBuf,
    pub entry: String,
}

pub fn preview_root(config: &Config, session_id: &str) -> PathBuf {
    sandbox::preview_root_dir(config, session_id)
}

/// 会话在宿主机上的沙箱根目录（所有预览写入 / 读取都必须限制在该目录内）。
fn session_root(config: &Config, session_id: &str) -> PathBuf {
    PathBuf::from(sandbox::host_workdir(config, session_id))
}

pub fn react_app_dir(config: &Config, session_id: &str) -> PathBuf {
    preview_root(config, session_id).join("app")
}

pub fn react_dist_dir(config: &Config, session_id: &str) -> PathBuf {
    react_app_dir(config, session_id).join("dist")
}

pub fn static_dir(config: &Config, session_id: &str) -> PathBuf {
    preview_root(config, session_id).join("static")
}

fn meta_path(config: &Config, session_id: &str) -> PathBuf {
    preview_root(config, session_id).join(META_FILE)
}

/// 预览根目录（`.preview`）必须是会话目录内的真实目录链，拒绝符号链接替换。
fn preview_boundary(config: &Config, session_id: &str) -> Option<PathBuf> {
    safe_fs::canonical_dir_within_no_symlink(
        &session_root(config, session_id),
        &preview_root(config, session_id),
    )
}

fn write_meta(config: &Config, session_id: &str, status: &PreviewStatus) {
    if let Ok(text) = serde_json::to_string_pretty(status) {
        let base = session_root(config, session_id);
        let root = preview_root(config, session_id);
        if let Err(err) = safe_fs::write_file_under(&base, &root, META_FILE, text.as_bytes()) {
            tracing::warn!("写入预览状态失败：{err}");
        }
    }
}

fn read_meta(config: &Config, session_id: &str) -> Option<PreviewStatus> {
    let boundary = preview_boundary(config, session_id)?;
    let path = safe_fs::canonical_within(&boundary, &meta_path(config, session_id))?;
    let text = safe_fs::read_to_string_no_follow(&path).ok()?;
    serde_json::from_str(&text).ok()
}

/// 将预览状态写入磁盘元数据（供路由层后台任务在异常分支复用）。
pub fn persist_status(config: &Config, session_id: &str, status: &PreviewStatus) {
    write_meta(config, session_id, status);
}

fn finish(config: &Config, session_id: &str, status: PreviewStatus) -> PreviewStatus {
    write_meta(config, session_id, &status);
    status
}

/// 按会话文件推断预览方式（与文件顺序无关：完整前端项目 → 单组件模板 → 静态 HTML）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PreviewPlan {
    /// 会话包含带 `build` 脚本的 `package.json` 与 `index.html`，按项目自身配置构建。
    Project {
        root: String,
        package_path: String,
    },
    /// 单个 React 组件文件，套用内置 Vite + React 模板构建。
    React {
        source_path: String,
        source_content: String,
    },
    Static {
        entry: String,
    },
}

fn ext_is(path: &str, ext: &str) -> bool {
    Path::new(path)
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e.eq_ignore_ascii_case(ext))
        .unwrap_or(false)
}

fn looks_like_react(content: &str) -> bool {
    let lower = content.to_lowercase();
    lower.contains("react")
        || lower.contains("jsx")
        || lower.contains("createroot")
        || lower.contains("reactdom")
}

fn pick_component(files: &[(String, String)]) -> Option<(String, String)> {
    let mut candidates: Vec<&(String, String)> = files
        .iter()
        .filter(|(p, _)| ext_is(p, "tsx") || ext_is(p, "jsx"))
        .collect();
    if candidates.is_empty() {
        candidates = files
            .iter()
            .filter(|(p, c)| (ext_is(p, "ts") || ext_is(p, "js")) && looks_like_react(c))
            .collect();
    }
    if candidates.is_empty() {
        return None;
    }
    let score = |(p, c): &&(String, String)| -> (u8, u8) {
        let lower = p.to_lowercase();
        let name_rank = if lower == "app.tsx"
            || lower == "app.jsx"
            || lower.ends_with("/app.tsx")
            || lower.ends_with("/app.jsx")
        {
            4
        } else if lower.contains("app.") {
            3
        } else if lower.contains("index.") {
            2
        } else {
            1
        };
        let export_rank = if c.contains("export default") { 2 } else { 1 };
        (name_rank, export_rank)
    };
    let mut best = candidates[0];
    for candidate in candidates.iter().skip(1) {
        if score(candidate) > score(&best) {
            best = candidate;
        }
    }
    Some((best.0.clone(), best.1.clone()))
}

/// 查找可自行构建的前端项目：`package.json` 含非空 `scripts.build`，且同目录存在 `index.html`。
fn find_project(files: &[(String, String)]) -> Option<PreviewPlan> {
    let mut candidates: Vec<&(String, String)> = files
        .iter()
        .filter(|(p, _)| p == "package.json" || p.ends_with("/package.json"))
        .collect();
    candidates.sort_by(|a, b| {
        let a_depth = a.0.matches('/').count();
        let b_depth = b.0.matches('/').count();
        a_depth.cmp(&b_depth).then_with(|| a.0.cmp(&b.0))
    });
    for (path, content) in candidates {
        let Ok(value) = serde_json::from_str::<serde_json::Value>(content) else {
            continue;
        };
        let has_build = value
            .get("scripts")
            .and_then(|scripts| scripts.get("build"))
            .and_then(|build| build.as_str())
            .map(|build| !build.trim().is_empty())
            .unwrap_or(false);
        if !has_build {
            continue;
        }
        let root = path
            .rsplit_once('/')
            .map(|(dir, _)| dir.to_string())
            .unwrap_or_default();
        let index_path = if root.is_empty() {
            "index.html".to_string()
        } else {
            format!("{root}/index.html")
        };
        if files.iter().any(|(p, _)| p == &index_path) {
            return Some(PreviewPlan::Project {
                root,
                package_path: path.clone(),
            });
        }
    }
    None
}

pub fn choose_plan(files: &[(String, String)]) -> Option<PreviewPlan> {
    let normalized: Vec<(String, String)> = files
        .iter()
        .map(|(p, c)| (sandbox::sandbox_rel_path(p), c.clone()))
        .collect();
    if let Some(project) = find_project(&normalized) {
        return Some(project);
    }
    if let Some((source_path, source_content)) = pick_component(&normalized) {
        return Some(PreviewPlan::React {
            source_path,
            source_content,
        });
    }
    let mut htmls: Vec<&(String, String)> = normalized
        .iter()
        .filter(|(p, _)| ext_is(p, "html"))
        .collect();
    if htmls.is_empty() {
        return None;
    }
    htmls.sort_by(|a, b| {
        let a_index = a.0.ends_with("index.html");
        let b_index = b.0.ends_with("index.html");
        b_index.cmp(&a_index).then_with(|| a.0.cmp(&b.0))
    });
    Some(PreviewPlan::Static {
        entry: htmls[0].0.clone(),
    })
}

// ===================== React 模板 =====================

const PACKAGE_JSON: &str = r#"{
  "name": "atoms-preview-app",
  "private": true,
  "version": "0.0.0",
  "type": "module",
  "scripts": {
    "dev": "vite",
    "build": "vite build",
    "preview": "vite preview"
  },
  "dependencies": {
    "react": "^18.3.1",
    "react-dom": "^18.3.1"
  },
  "devDependencies": {
    "@vitejs/plugin-react": "^4.3.4",
    "vite": "^5.4.11"
  }
}
"#;

const VITE_CONFIG: &str = r#"import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  base: './',
  build: { outDir: 'dist', emptyOutDir: true },
});
"#;

const INDEX_HTML: &str = r#"<!doctype html>
<html lang="zh-CN">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>Atoms Preview</title>
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="/src/main.tsx"></script>
  </body>
</html>
"#;

const MAIN_TSX: &str = r#"import React from 'react';
import ReactDOM from 'react-dom/client';
import App from './App';
import './index.css';

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
"#;

const BASE_CSS: &str = r#"* { box-sizing: border-box; }
body { margin: 0; font-family: system-ui, -apple-system, 'Segoe UI', sans-serif; }
#root { min-height: 100vh; }
"#;

const APP_SHIM: &str = "export { default } from './GeneratedApp';\n";

/// 找到组件声明的 PascalCase 标识符（用于没有 `export default` 的源码补齐默认导出）。
fn find_component_name(content: &str) -> Option<String> {
    let mut candidate = None;
    for line in content.lines() {
        let line = line.trim_start();
        let rest = line
            .strip_prefix("export ")
            .map(str::trim_start)
            .unwrap_or(line);
        for keyword in ["function ", "const ", "class "] {
            if let Some(after) = rest.strip_prefix(keyword) {
                let name: String = after
                    .chars()
                    .take_while(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '$')
                    .collect();
                if name
                    .chars()
                    .next()
                    .map(|c| c.is_ascii_uppercase())
                    .unwrap_or(false)
                {
                    candidate = Some(name);
                }
            }
        }
    }
    candidate
}

/// 保证组件文件可被 `App.tsx` 默认导入；无法识别组件时退化为展示源码的静态组件。
pub fn ensure_default_export(content: &str) -> String {
    let trimmed = content.trim();
    if trimmed.contains("export default") {
        return format!("{trimmed}\n");
    }
    if let Some(name) = find_component_name(trimmed) {
        return format!("{trimmed}\n\nexport default {name};\n");
    }
    let literal = serde_json::to_string(trimmed).unwrap_or_else(|_| "\"\"".to_string());
    format!(
        "export default function GeneratedFallback() {{\n  return <pre style={{{{ whiteSpace: 'pre-wrap', padding: 16, textAlign: 'left' }}}}>{{{literal}}}</pre>;\n}}\n"
    )
}

/// 提取源码里的相对 CSS 导入（`import './App.css'`），模板会补齐缺失的空样式文件避免构建失败。
fn css_imports(content: &str) -> Vec<String> {
    let mut specs = Vec::new();
    for line in content.lines() {
        let line = line.trim();
        let Some(rest) = line.strip_prefix("import ") else {
            continue;
        };
        let rest = rest.trim_start();
        let Some(quote) = rest.chars().next().filter(|c| *c == '\'' || *c == '"') else {
            continue;
        };
        if let Some(end) = rest[1..].find(quote) {
            let spec = &rest[1..1 + end];
            if spec.ends_with(".css") && (spec.starts_with("./") || spec.starts_with("../")) {
                specs.push(spec.to_string());
            }
        }
    }
    specs
}

fn normalize_rel(base: &str, spec: &str) -> Option<String> {
    let mut parts: Vec<&str> = base.split('/').filter(|s| !s.is_empty()).collect();
    for segment in spec.split('/') {
        match segment {
            "" | "." => {}
            ".." => {
                parts.pop()?;
            }
            other => parts.push(other),
        }
    }
    if parts.is_empty() {
        None
    } else {
        Some(parts.join("/"))
    }
}

/// 组装写入 `.preview/app` 的 React 工程文件（相对工程根目录）。
pub fn react_project_files(source_content: &str) -> HashMap<String, String> {
    let mut files = HashMap::new();
    files.insert("package.json".to_string(), PACKAGE_JSON.to_string());
    files.insert("vite.config.ts".to_string(), VITE_CONFIG.to_string());
    files.insert("index.html".to_string(), INDEX_HTML.to_string());
    files.insert("src/main.tsx".to_string(), MAIN_TSX.to_string());
    files.insert("src/index.css".to_string(), BASE_CSS.to_string());
    files.insert("src/App.tsx".to_string(), APP_SHIM.to_string());
    files.insert(
        "src/GeneratedApp.tsx".to_string(),
        ensure_default_export(source_content),
    );
    for spec in css_imports(source_content) {
        if let Some(rel) = normalize_rel("src", &spec) {
            files.entry(rel).or_insert_with(String::new);
        }
    }
    files
}

fn write_react_project(
    config: &Config,
    session_id: &str,
    source_content: &str,
) -> Result<(), String> {
    let base = session_root(config, session_id);
    let app_dir = react_app_dir(config, session_id);
    for (rel, content) in react_project_files(source_content) {
        safe_fs::write_file_under(&base, &app_dir, &rel, content.as_bytes())?;
    }
    Ok(())
}

// ===================== 构建流程 =====================

fn truncate_log(log: &str) -> String {
    let count = log.chars().count();
    if count <= LOG_TAIL_CHARS {
        return log.to_string();
    }
    let tail: String = log.chars().skip(count - LOG_TAIL_CHARS).collect();
    format!("…（日志已截断，仅显示末尾 {LOG_TAIL_CHARS} 字符）\n{tail}")
}

/// 预览构建输出在宿主机侧保留的最大字节数；超限后继续排空管道但不累积，防止内存被打满。
const MAX_BUILD_OUTPUT_BYTES: usize = 256 * 1024;

async fn read_capped<R: tokio::io::AsyncRead + Unpin>(
    mut reader: R,
    cap: usize,
) -> (Vec<u8>, bool) {
    let mut out = Vec::new();
    let mut buf = [0u8; 8192];
    let mut truncated = false;
    loop {
        match tokio::io::AsyncReadExt::read(&mut reader, &mut buf).await {
            Ok(0) => break,
            Ok(n) => {
                if out.len() + n <= cap {
                    out.extend_from_slice(&buf[..n]);
                } else {
                    truncated = true;
                    // 保留末尾内容（构建报错通常在最后），丢弃更早的部分。
                    let keep = n.min(cap);
                    let overflow = (out.len() + keep).saturating_sub(cap);
                    if overflow >= out.len() {
                        out.clear();
                    } else {
                        out.drain(..overflow);
                    }
                    out.extend_from_slice(&buf[n - keep..n]);
                }
            }
            Err(err) if err.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(_) => {
                truncated = true;
                break;
            }
        }
    }
    (out, truncated)
}

async fn run_in_container(
    runtime: Runtime,
    container: &str,
    command: &str,
    timeout: Duration,
) -> Result<(String, i64), String> {
    let mut cmd = Command::new(runtime.as_str());
    cmd.args(["exec", container, "sh", "-c", command])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    let mut child = cmd
        .spawn()
        .map_err(|e| format!("无法执行 {}：{e}", runtime.as_str()))?;
    let mut out_task = tokio::spawn(read_capped(
        child.stdout.take().expect("stdout piped"),
        MAX_BUILD_OUTPUT_BYTES,
    ));
    let mut err_task = tokio::spawn(read_capped(
        child.stderr.take().expect("stderr piped"),
        MAX_BUILD_OUTPUT_BYTES,
    ));
    let out_abort = out_task.abort_handle();
    let err_abort = err_task.abort_handle();
    let collect = async {
        let status = child.wait().await;
        let out = (&mut out_task).await.unwrap_or_default();
        let err = (&mut err_task).await.unwrap_or_default();
        (status, out, err)
    };
    // 超时覆盖子进程退出与管道读取完成（防止孙进程继承管道导致读取永久阻塞）。
    match tokio::time::timeout(timeout, collect).await {
        Ok((Ok(status), (stdout, out_truncated), (stderr, err_truncated))) => {
            let mut log = String::from_utf8_lossy(&stdout).to_string();
            let stderr = String::from_utf8_lossy(&stderr);
            if !stderr.trim().is_empty() {
                if !log.is_empty() && !log.ends_with('\n') {
                    log.push('\n');
                }
                log.push_str(&stderr);
            }
            if out_truncated || err_truncated {
                log.push_str(&format!(
                    "\n[构建输出超过 {} KB 上限，仅保留末尾内容]\n",
                    MAX_BUILD_OUTPUT_BYTES / 1024
                ));
            }
            Ok((log, status.code().unwrap_or(1) as i64))
        }
        Ok((Err(e), _, _)) => {
            let _ = child.kill().await;
            out_abort.abort();
            err_abort.abort();
            Err(format!("执行构建命令失败：{e}"))
        }
        Err(_) => {
            let _ = child.kill().await;
            let _ = tokio::time::timeout(Duration::from_secs(2), child.wait()).await;
            // 尽量回收已产生的输出再取消读取任务，让超时错误带上可诊断日志。
            let stdout = tokio::time::timeout(Duration::from_secs(2), &mut out_task)
                .await
                .ok()
                .and_then(|result| result.ok())
                .map(|(bytes, _)| String::from_utf8_lossy(&bytes).to_string())
                .unwrap_or_default();
            let stderr = tokio::time::timeout(Duration::from_secs(2), &mut err_task)
                .await
                .ok()
                .and_then(|result| result.ok())
                .map(|(bytes, _)| String::from_utf8_lossy(&bytes).to_string())
                .unwrap_or_default();
            out_abort.abort();
            err_abort.abort();
            let message = format!("预览构建超时（{} 秒）", timeout.as_secs());
            let mut log = stdout;
            if !stderr.trim().is_empty() {
                if !log.is_empty() && !log.ends_with('\n') {
                    log.push('\n');
                }
                log.push_str(&stderr);
            }
            if log.trim().is_empty() {
                Err(message)
            } else {
                Err(format!("{message}\n{}", truncate_log(&log)))
            }
        }
    }
}

/// 清理上一次构建的产物，但保留 `app/node_modules` 以复用 npm 缓存加速重建。
fn clean_old_outputs(config: &Config, session_id: &str) -> Result<(), String> {
    let base = session_root(config, session_id);
    let root = safe_fs::ensure_dir_within(&base, &preview_root(config, session_id))?;
    let _ = safe_fs::remove_entry_no_follow(&root.join("static"));
    // 仅保留 node_modules 以便复用缓存；任何被替换为符号链接的目录都会直接失败而不是越界写入。
    safe_fs::clear_dir_no_follow(&root.join("app"), &["node_modules"])?;
    let _ = safe_fs::remove_entry_no_follow(&root.join(META_FILE));
    Ok(())
}

fn shell_quote(value: &str) -> String {
    format!("'{}'", value.replace('\'', "'\\''"))
}

/// 把会话文件按原始相对路径写入 `.preview/app`（项目模式使用会话自带的工程文件）。
fn write_project_files(
    config: &Config,
    session_id: &str,
    files: &[(String, String)],
) -> Result<(), String> {
    let base = session_root(config, session_id);
    let app_dir = react_app_dir(config, session_id);
    let normalized: Vec<String> = files
        .iter()
        .map(|(path, _)| sandbox::sandbox_rel_path(path))
        .collect();
    for ((_, content), rel) in files.iter().zip(normalized.iter()) {
        if sandbox::has_child_conflict(rel, &normalized) {
            tracing::warn!("会话 {session_id} 预览文件路径与目录冲突，跳过文件：{rel}");
            continue;
        }
        safe_fs::write_file_under(&base, &app_dir, rel, content.as_bytes())?;
    }
    Ok(())
}

async fn build_in_preview_container(
    config: &Config,
    runtime: Runtime,
    session_id: &str,
    files: &[(String, String)],
    image: &str,
    command: &str,
) -> Result<(String, i64), String> {
    let container =
        match sandbox::ensure_preview_container(config, runtime, session_id, files, image).await? {
            Some(container) => container,
            None => return Err("预览容器不可用（运行时未返回容器）".to_string()),
        };
    let result = run_in_container(runtime, &container, command, BUILD_TIMEOUT).await;
    // 预览构建需要临时开放网络；构建结束后立即销毁容器，避免常驻联网容器被后续命令复用。
    sandbox::remove_container(runtime, session_id).await;
    result
}

/// 路径是普通文件且本身不是符号链接。
fn is_regular_file(path: &Path) -> bool {
    std::fs::symlink_metadata(path)
        .map(|meta| meta.is_file() && !meta.file_type().is_symlink())
        .unwrap_or(false)
}

fn detect_project_output(project_root: &Path) -> Option<PathBuf> {
    ["dist", "build", "out"]
        .iter()
        .map(|name| project_root.join(name))
        .find(|dir| {
            std::fs::symlink_metadata(dir)
                .map(|meta| meta.is_dir() && !meta.file_type().is_symlink())
                .unwrap_or(false)
                && is_regular_file(&dir.join("index.html"))
        })
}

/// 是否 Vite 工程（package.json 依赖 / build 脚本提及 vite，或存在 `vite.config.*`）。
fn is_vite_project(files: &[(String, String)], root: &str, package_path: &str) -> bool {
    if let Some((_, content)) = files
        .iter()
        .find(|(path, _)| sandbox::sandbox_rel_path(path) == package_path)
        && let Ok(value) = serde_json::from_str::<serde_json::Value>(content)
    {
        let has_dep = ["dependencies", "devDependencies"]
            .iter()
            .any(|key| value.get(*key).and_then(|deps| deps.get("vite")).is_some());
        let has_script = value
            .get("scripts")
            .and_then(|scripts| scripts.get("build"))
            .and_then(|build| build.as_str())
            .map(|build| build.contains("vite"))
            .unwrap_or(false);
        if has_dep || has_script {
            return true;
        }
    }
    let prefix = if root.is_empty() {
        "vite.config.".to_string()
    } else {
        format!("{root}/vite.config.")
    };
    files
        .iter()
        .any(|(path, _)| sandbox::sandbox_rel_path(path).starts_with(&prefix))
}

/// 执行一次预览构建：清理旧产物 → 写入项目/模板/静态文件 →（Node 场景）启网容器内 `npm install && npm run build`。
pub async fn build_preview(
    config: &Config,
    runtime: Runtime,
    session_id: &str,
    files: &[(String, String)],
    image: &str,
) -> PreviewStatus {
    let rt = runtime_label(runtime);
    if let Err(err) = clean_old_outputs(config, session_id) {
        return finish(
            config,
            session_id,
            PreviewStatus::failed(session_id, rt, err, String::new()),
        );
    }
    let Some(plan) = choose_plan(files) else {
        return finish(
            config,
            session_id,
            PreviewStatus::failed(
                session_id,
                rt,
                "未找到可预览的前端产物：需要带 build 脚本的 package.json 项目、.tsx / .jsx 组件或 .html 页面".to_string(),
                String::new(),
            ),
        );
    };

    match plan {
        PreviewPlan::Static { entry } => {
            let base = session_root(config, session_id);
            let dir = static_dir(config, session_id);
            let normalized: Vec<String> = files
                .iter()
                .map(|(path, _)| sandbox::sandbox_rel_path(path))
                .collect();
            let result = (|| -> Result<String, String> {
                for ((_, content), rel) in files.iter().zip(normalized.iter()) {
                    if sandbox::has_child_conflict(rel, &normalized) {
                        tracing::warn!(
                            "会话 {session_id} 静态预览文件路径与目录冲突，跳过文件：{rel}"
                        );
                        continue;
                    }
                    safe_fs::write_file_under(&base, &dir, rel, content.as_bytes())?;
                }
                if !is_regular_file(&dir.join(&entry)) {
                    return Err(format!("入口文件不存在：{entry}"));
                }
                Ok(format!(
                    "静态预览已就绪：{} 个文件，入口 {entry}",
                    files.len()
                ))
            })();
            match result {
                Ok(log) => finish(
                    config,
                    session_id,
                    PreviewStatus::ready(session_id, rt, "static", &entry, log),
                ),
                Err(err) => finish(
                    config,
                    session_id,
                    PreviewStatus::failed(session_id, rt, err, String::new()),
                ),
            }
        }
        PreviewPlan::Project { root, package_path } => {
            if runtime == Runtime::Simulated {
                return finish(
                    config,
                    session_id,
                    PreviewStatus::failed(
                        session_id,
                        rt,
                        format!(
                            "检测到前端项目 `{package_path}`，但当前为模拟沙箱运行时，无法执行 npm install / npm run build；请启用 Podman / Docker（或提供静态 .html 产物）"
                        ),
                        String::new(),
                    ),
                );
            }
            if let Err(err) = write_project_files(config, session_id, files) {
                return finish(
                    config,
                    session_id,
                    PreviewStatus::failed(session_id, rt, err, String::new()),
                );
            }
            let container_dir = if root.is_empty() {
                "/workspace/.preview/app".to_string()
            } else {
                format!("/workspace/.preview/app/{root}")
            };
            let command = format!(
                "cd {} && npm install {NPM_INSTALL_FLAGS} && npm run build",
                shell_quote(&container_dir)
            );
            let (mut log, mut exit_code) = match build_in_preview_container(
                config, runtime, session_id, files, image, &command,
            )
            .await
            {
                Ok(value) => value,
                Err(err) => {
                    return finish(
                        config,
                        session_id,
                        PreviewStatus::failed(session_id, rt, err, String::new()),
                    );
                }
            };
            // 生成项目的 build 脚本常包含 tsc --noEmit；类型检查失败但 Vite 可正常打包时回退到直接 vite build。
            if exit_code != 0 && is_vite_project(files, &root, &package_path) {
                let retry = format!(
                    "cd {} && ./node_modules/.bin/vite build",
                    shell_quote(&container_dir)
                );
                match build_in_preview_container(config, runtime, session_id, files, image, &retry)
                    .await
                {
                    Ok((retry_log, retry_code)) => {
                        log.push_str(&format!(
                            "\n[preview] npm run build 失败（退出码 {exit_code}），已回退直接执行 vite build（跳过类型检查）\n{retry_log}"
                        ));
                        exit_code = retry_code;
                    }
                    Err(err) => {
                        log.push_str(&format!("\n[preview] 回退 vite build 失败：{err}\n"));
                    }
                }
            }
            let log = truncate_log(&log);
            if exit_code != 0 {
                let error = format!("预览构建失败（退出码 {exit_code}）");
                return finish(
                    config,
                    session_id,
                    PreviewStatus::failed(session_id, rt, error, log),
                );
            }
            let project_root = if root.is_empty() {
                react_app_dir(config, session_id)
            } else {
                react_app_dir(config, session_id).join(&root)
            };
            let Some(out_dir_abs) = detect_project_output(&project_root) else {
                return finish(
                    config,
                    session_id,
                    PreviewStatus::failed(
                        session_id,
                        rt,
                        "构建完成但未生成 dist/index.html（已检查 dist / build / out）".to_string(),
                        log,
                    ),
                );
            };
            let preview_root_path = preview_root(config, session_id);
            let out_dir = out_dir_abs
                .strip_prefix(&preview_root_path)
                .map(|path| path.to_string_lossy().replace('\\', "/"))
                .unwrap_or_else(|_| "app/dist".to_string());
            let log = format!("[preview] React 项目 `{package_path}` 构建完成\n{log}");
            let mut status = PreviewStatus::ready(session_id, rt, "react", "index.html", log);
            status.out_dir = Some(out_dir);
            finish(config, session_id, status)
        }
        PreviewPlan::React {
            source_path,
            source_content,
        } => {
            if runtime == Runtime::Simulated {
                return finish(
                    config,
                    session_id,
                    PreviewStatus::failed(
                        session_id,
                        rt,
                        format!(
                            "检测到 React 组件 `{source_path}`，但当前为模拟沙箱运行时，无法执行 npm install / vite build；请启用 Podman / Docker（或提供静态 .html 产物）"
                        ),
                        String::new(),
                    ),
                );
            }
            if let Err(err) = write_react_project(config, session_id, &source_content) {
                return finish(
                    config,
                    session_id,
                    PreviewStatus::failed(session_id, rt, err, String::new()),
                );
            }
            // 容器内 NPM_CONFIG_CACHE 指向会话级缓存挂载 /npm-cache；prefer-offline 优先命中缓存，减少重复下载。
            let command = format!(
                "cd '/workspace/.preview/app' && npm install {NPM_INSTALL_FLAGS} && npm run build"
            );
            let (log, exit_code) = match build_in_preview_container(
                config, runtime, session_id, files, image, &command,
            )
            .await
            {
                Ok(value) => value,
                Err(err) => {
                    return finish(
                        config,
                        session_id,
                        PreviewStatus::failed(session_id, rt, err, String::new()),
                    );
                }
            };
            let log = truncate_log(&log);
            if exit_code != 0 {
                let error = format!("预览构建失败（退出码 {exit_code}）");
                return finish(
                    config,
                    session_id,
                    PreviewStatus::failed(session_id, rt, error, log),
                );
            }
            let dist = react_dist_dir(config, session_id);
            if !is_regular_file(&dist.join("index.html")) {
                return finish(
                    config,
                    session_id,
                    PreviewStatus::failed(
                        session_id,
                        rt,
                        "构建完成但未生成 dist/index.html".to_string(),
                        log,
                    ),
                );
            }
            let entry = "index.html";
            let log = format!("[preview] {source_path} → React 模板（vite build 完成）\n{log}");
            let mut status = PreviewStatus::ready(session_id, rt, "react", entry, log);
            status.out_dir = Some("app/dist".to_string());
            finish(config, session_id, status)
        }
    }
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
/// `frame-ancestors` 允许同源与 `CORS_ORIGIN` 中显式配置的前端来源（前后端分离开发场景）。
pub fn preview_csp(cors_origin: &str) -> String {
    let mut csp =
        String::from("sandbox allow-scripts allow-forms allow-modals; frame-ancestors 'self'");
    let trimmed = cors_origin.trim();
    if trimmed == "*" {
        csp.push_str(" *");
    } else {
        for origin in trimmed.split(',').map(str::trim).filter(|o| !o.is_empty()) {
            if origin.starts_with("http://") || origin.starts_with("https://") {
                csp.push(' ');
                csp.push_str(origin.trim_end_matches('/'));
            }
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

#[cfg(test)]
mod tests {
    use super::*;

    fn pairs(items: &[(&str, &str)]) -> Vec<(String, String)> {
        items
            .iter()
            .map(|(p, c)| ((*p).to_string(), (*c).to_string()))
            .collect()
    }

    #[test]
    fn write_project_files_skips_file_that_conflicts_with_child_directory() {
        let dir = std::env::temp_dir().join(format!(
            "atoms-preview-conflict-{}",
            crate::repo::new_id("t")
        ));
        let config = Config::from_lookup(|key| {
            (key == "SANDBOX_WORKDIR").then(|| dir.to_string_lossy().into_owned())
        });
        let files = pairs(&[
            (".tmp", "430"),
            (".tmp/ssr-entry.tsx", "export {};"),
            (
                "src/App.tsx",
                "export default function App() { return <div/>; }",
            ),
            ("package.json", r#"{"scripts":{"build":"vite build"}}"#),
        ]);
        write_project_files(&config, "ses_conflict", &files).expect("write project files");
        let app_dir = react_app_dir(&config, "ses_conflict");
        assert!(app_dir.join(".tmp/ssr-entry.tsx").is_file());
        assert!(app_dir.join("src/App.tsx").is_file());
        assert!(app_dir.join("package.json").is_file());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn static_preview_skips_file_that_conflicts_with_child_directory() {
        let dir = std::env::temp_dir().join(format!(
            "atoms-preview-static-conflict-{}",
            crate::repo::new_id("t")
        ));
        let config = Config::from_lookup(|key| {
            (key == "SANDBOX_WORKDIR").then(|| dir.to_string_lossy().into_owned())
        });
        let files = pairs(&[(".tmp", "430"), (".tmp/page.html", "<h1>static ok</h1>")]);
        let status = build_preview(
            &config,
            sandbox::Runtime::Simulated,
            "ses_static_conflict",
            &files,
            "rust:1-bookworm",
        )
        .await;
        assert_eq!(status.status, "ready", "{:?}", status.error);
        assert!(
            static_dir(&config, "ses_static_conflict")
                .join(".tmp/page.html")
                .is_file()
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn choose_plan_prefers_component_over_html() {
        let files = pairs(&[
            ("docs/设计.md", "# 设计"),
            ("web/index.html", "<!doctype html><div id=root></div>"),
            (
                "app/App.tsx",
                "export default function App() { return <div>hi</div>; }",
            ),
        ]);
        match choose_plan(&files).expect("plan") {
            PreviewPlan::React { source_path, .. } => assert_eq!(source_path, "app/App.tsx"),
            other => panic!("expected react plan, got {other:?}"),
        }
        let html_only = pairs(&[
            ("docs/设计.md", "# 设计"),
            ("demo/landing.html", "<h1>Landing</h1>"),
        ]);
        assert_eq!(
            choose_plan(&html_only),
            Some(PreviewPlan::Static {
                entry: "demo/landing.html".to_string()
            })
        );
    }

    #[test]
    fn choose_plan_detects_full_vite_project_before_single_component() {
        let root_project = pairs(&[
            ("package.json", r#"{"scripts":{"build":"vite build"}}"#),
            ("index.html", "<!doctype html><div id=\"root\"></div>"),
            (
                "src/App.tsx",
                "export default function App() { return <div/>; }",
            ),
        ]);
        assert_eq!(
            choose_plan(&root_project),
            Some(PreviewPlan::Project {
                root: String::new(),
                package_path: "package.json".to_string(),
            })
        );
        let nested_project = pairs(&[
            ("web/package.json", r#"{"scripts":{"build":"vite build"}}"#),
            ("web/index.html", "<!doctype html>"),
            (
                "src/App.tsx",
                "export default function App() { return <div/>; }",
            ),
        ]);
        assert_eq!(
            choose_plan(&nested_project),
            Some(PreviewPlan::Project {
                root: "web".to_string(),
                package_path: "web/package.json".to_string(),
            })
        );
        // 没有 build 脚本或缺少 index.html 时退回单组件模板。
        let no_build = pairs(&[
            ("package.json", r#"{"name":"no-build"}"#),
            (
                "src/App.tsx",
                "export default function App() { return <div/>; }",
            ),
        ]);
        assert!(matches!(
            choose_plan(&no_build),
            Some(PreviewPlan::React { .. })
        ));
        let no_index = pairs(&[
            ("package.json", r#"{"scripts":{"build":"vite build"}}"#),
            (
                "src/App.tsx",
                "export default function App() { return <div/>; }",
            ),
        ]);
        assert!(matches!(
            choose_plan(&no_index),
            Some(PreviewPlan::React { .. })
        ));
    }

    #[test]
    fn detects_vite_projects_for_build_fallback() {
        let dep = pairs(&[("package.json", r#"{"devDependencies":{"vite":"^5.4.11"}}"#)]);
        assert!(is_vite_project(&dep, "", "package.json"));
        let config = pairs(&[("web/vite.config.ts", "export default {};")]);
        assert!(is_vite_project(&config, "web", "web/package.json"));
        let plain = pairs(&[("package.json", r#"{"scripts":{"build":"node build.js"}}"#)]);
        assert!(!is_vite_project(&plain, "", "package.json"));
    }

    #[test]
    fn choose_plan_prefers_app_and_default_export_and_detects_js_react() {
        let files = pairs(&[
            ("src/Todo.tsx", "function Todo() { return <ul/>; }"),
            (
                "src/App.tsx",
                "export default function App() { return <main/>; }",
            ),
        ]);
        match choose_plan(&files).expect("plan") {
            PreviewPlan::React { source_path, .. } => assert_eq!(source_path, "src/App.tsx"),
            other => panic!("unexpected {other:?}"),
        }
        let js = pairs(&[(
            "web/main.js",
            "import React from 'react'; import ReactDOM from 'react-dom/client';",
        )]);
        assert!(matches!(choose_plan(&js), Some(PreviewPlan::React { .. })));
        assert_eq!(choose_plan(&pairs(&[("app/main.py", "print(1)")])), None);
    }

    #[test]
    fn ensure_default_export_handles_missing_default_and_named_components() {
        assert!(
            ensure_default_export("export default function App() { return <div/>; }")
                .contains("export default")
        );
        let named = ensure_default_export("export function Widget() { return <div/>; }");
        assert!(named.contains("export default Widget;"));
        let fallback = ensure_default_export("console.log('not a component');");
        assert!(fallback.contains("GeneratedFallback"));
    }

    #[test]
    fn react_project_adds_missing_css_imports_and_ignores_escape_paths() {
        let files = react_project_files(
            "import './App.css';\nimport '../../outside.css';\nexport default function App() { return <div className=\"x\">ok</div>; }\n",
        );
        assert!(files.contains_key("src/App.css"));
        assert_eq!(files.get("src/App.css").map(String::as_str), Some(""));
        assert!(files.contains_key("package.json"));
        assert!(files.contains_key("vite.config.ts"));
        assert!(!files.keys().any(|k| k.contains("..")));
    }

    #[test]
    fn resolve_relative_path_blocks_traversal() {
        let root = Path::new("/tmp/preview-root");
        assert_eq!(
            resolve_relative_path(root, "/assets/app.js"),
            Some(root.join("assets/app.js"))
        );
        assert_eq!(resolve_relative_path(root, ""), None);
        assert_eq!(resolve_relative_path(root, "/"), None);
        assert_eq!(resolve_relative_path(root, "../secret.txt"), None);
        assert_eq!(resolve_relative_path(root, "a/../../secret.txt"), None);
        assert_eq!(resolve_relative_path(root, "a\\b.js"), None);
    }

    #[test]
    fn mime_types_cover_built_assets() {
        assert!(mime_for("index.html").starts_with("text/html"));
        assert!(mime_for("assets/index-abc.js").contains("javascript"));
        assert!(mime_for("assets/app.css").starts_with("text/css"));
        assert_eq!(mime_for("logo.svg"), "image/svg+xml");
        assert_eq!(mime_for("data.unknown"), "application/octet-stream");
    }

    #[test]
    fn encode_path_for_url_escapes_non_ascii_and_spaces() {
        assert_eq!(encode_path_for_url("web/index.html"), "web/index.html");
        assert_eq!(
            encode_path_for_url("页面/我的 应用.html"),
            "%E9%A1%B5%E9%9D%A2/%E6%88%91%E7%9A%84%20%E5%BA%94%E7%94%A8.html"
        );
    }

    #[test]
    fn inject_preview_shim_inserts_after_head_and_is_idempotent() {
        let html =
            "<!doctype html><html><head><meta charset=\"utf-8\"></head><body>ok</body></html>";
        let out = inject_preview_shim(html);
        assert!(out.contains("<head><script>/*__atoms_preview_storage_shim__*/"));
        assert!(out.contains("</script><meta charset"));
        assert_eq!(inject_preview_shim(&out), out);

        let no_head = "<!doctype html><body>ok</body>";
        let out = inject_preview_shim(no_head);
        assert!(out.starts_with("<!doctype html><script>"));
        assert!(out.contains("<body>ok</body>"));

        let plain = "<div>fragment</div>";
        assert!(inject_preview_shim(plain).starts_with("<script>"));

        // `<header>` 不应被误当成 `<head>`。
        let header_only = "<!doctype html><html><body><header>title</header></body></html>";
        let out = inject_preview_shim(header_only);
        assert!(out.starts_with("<!doctype html><script>"));
    }

    #[tokio::test]
    async fn read_capped_truncates_large_build_output() {
        let data: Vec<u8> = (0..1000u32).map(|i| (i % 251) as u8).collect();
        let (bytes, truncated) = read_capped(std::io::Cursor::new(data.clone()), 100).await;
        assert_eq!(bytes, &data[data.len() - 100..]);
        assert!(truncated);
        let (bytes, truncated) = read_capped(std::io::Cursor::new(b"hello".to_vec()), 100).await;
        assert_eq!(bytes, b"hello");
        assert!(!truncated);
    }

    #[test]
    fn preview_csp_includes_configured_origins_only() {
        assert_eq!(
            preview_csp(""),
            "sandbox allow-scripts allow-forms allow-modals; frame-ancestors 'self'"
        );
        assert_eq!(
            preview_csp("http://localhost:3000,http://127.0.0.1:3000/"),
            "sandbox allow-scripts allow-forms allow-modals; frame-ancestors 'self' http://localhost:3000 http://127.0.0.1:3000"
        );
        assert!(preview_csp("*").ends_with("frame-ancestors 'self' *"));
        assert!(!preview_csp("javascript:alert(1)").contains("javascript"));
    }
}
