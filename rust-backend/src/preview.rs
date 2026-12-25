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
use crate::sandbox::{self, Runtime};

pub const META_FILE: &str = "preview.json";
/// `npm install && npm run build` 的最长等待时间。
pub const BUILD_TIMEOUT: Duration = Duration::from_secs(240);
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

fn write_meta(config: &Config, session_id: &str, status: &PreviewStatus) {
    let path = meta_path(config, session_id);
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    if let Ok(text) = serde_json::to_string_pretty(status) {
        let _ = std::fs::write(path, text);
    }
}

fn read_meta(config: &Config, session_id: &str) -> Option<PreviewStatus> {
    let text = std::fs::read_to_string(meta_path(config, session_id)).ok()?;
    serde_json::from_str(&text).ok()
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
    let app_dir = react_app_dir(config, session_id);
    for (rel, content) in react_project_files(source_content) {
        let target = app_dir.join(&rel);
        if let Some(parent) = target.parent() {
            std::fs::create_dir_all(parent).map_err(|e| format!("创建预览工程失败：{e}"))?;
        }
        std::fs::write(&target, content).map_err(|e| format!("写入预览工程失败：{e}"))?;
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
    let child = cmd
        .spawn()
        .map_err(|e| format!("无法执行 {}：{e}", runtime.as_str()))?;
    match tokio::time::timeout(timeout, child.wait_with_output()).await {
        Ok(Ok(output)) => {
            let mut log = String::from_utf8_lossy(&output.stdout).to_string();
            let stderr = String::from_utf8_lossy(&output.stderr);
            if !stderr.trim().is_empty() {
                if !log.is_empty() && !log.ends_with('\n') {
                    log.push('\n');
                }
                log.push_str(&stderr);
            }
            Ok((log, output.status.code().unwrap_or(1) as i64))
        }
        Ok(Err(e)) => Err(format!("执行构建命令失败：{e}")),
        Err(_) => Err(format!("预览构建超时（{} 秒）", timeout.as_secs())),
    }
}

/// 清理上一次构建的产物，但保留 `app/node_modules` 以复用 npm 缓存加速重建。
fn clean_old_outputs(config: &Config, session_id: &str) -> Result<(), String> {
    let root = preview_root(config, session_id);
    std::fs::create_dir_all(&root).map_err(|e| format!("创建预览目录失败：{e}"))?;
    let _ = std::fs::remove_dir_all(static_dir(config, session_id));
    let app = react_app_dir(config, session_id);
    if let Ok(entries) = std::fs::read_dir(&app) {
        for entry in entries.flatten() {
            if entry.file_name() == "node_modules" {
                continue;
            }
            let path = entry.path();
            if path.is_dir() {
                let _ = std::fs::remove_dir_all(path);
            } else {
                let _ = std::fs::remove_file(path);
            }
        }
    }
    let _ = std::fs::remove_file(meta_path(config, session_id));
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
    let app_dir = react_app_dir(config, session_id);
    for (path, content) in files {
        let rel = sandbox::sandbox_rel_path(path);
        let target = app_dir.join(&rel);
        if let Some(parent) = target.parent() {
            std::fs::create_dir_all(parent).map_err(|e| format!("创建预览工程失败：{e}"))?;
        }
        std::fs::write(&target, content).map_err(|e| format!("写入预览工程失败：{e}"))?;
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
    run_in_container(runtime, &container, command, BUILD_TIMEOUT).await
}

fn detect_project_output(project_root: &Path) -> Option<PathBuf> {
    ["dist", "build", "out"]
        .iter()
        .map(|name| project_root.join(name))
        .find(|dir| dir.join("index.html").is_file())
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
            let dir = static_dir(config, session_id);
            let result = (|| -> Result<String, String> {
                std::fs::create_dir_all(&dir).map_err(|e| format!("创建预览目录失败：{e}"))?;
                for (path, content) in files {
                    let rel = sandbox::sandbox_rel_path(path);
                    let target = dir.join(&rel);
                    if let Some(parent) = target.parent() {
                        std::fs::create_dir_all(parent)
                            .map_err(|e| format!("创建预览文件目录失败：{e}"))?;
                    }
                    std::fs::write(&target, content)
                        .map_err(|e| format!("写入预览文件失败：{e}"))?;
                }
                if !dir.join(&entry).is_file() {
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
                "cd {} && npm install --no-audit --no-fund --prefer-offline && npm run build",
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
            // 容器内 NPM_CONFIG_CACHE 指向共享挂载 /npm-cache；prefer-offline 优先命中缓存，减少重复下载。
            let command = "cd '/workspace/.preview/app' && npm install --no-audit --no-fund --prefer-offline && npm run build";
            let (log, exit_code) = match build_in_preview_container(
                config, runtime, session_id, files, image, command,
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
            if !dist.join("index.html").is_file() {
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
            let path = entry.path();
            if path.is_dir() {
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
pub fn asset_for(config: &Config, session_id: &str) -> Option<PreviewAsset> {
    let meta = read_meta(config, session_id);
    let root_dir = preview_root(config, session_id);
    if let Some(out_dir) = meta
        .as_ref()
        .and_then(|meta| meta.out_dir.as_deref())
        .filter(|out_dir| !out_dir.is_empty())
        && let Some(dir) = resolve_relative_path(&root_dir, out_dir)
        && dir.join("index.html").is_file()
    {
        return Some(PreviewAsset {
            root: dir,
            entry: "index.html".to_string(),
        });
    }
    let dist = react_dist_dir(config, session_id);
    if dist.join("index.html").is_file() {
        return Some(PreviewAsset {
            root: dist,
            entry: "index.html".to_string(),
        });
    }
    let static_root = static_dir(config, session_id);
    if !static_root.is_dir() {
        return None;
    }
    if let Some(entry) = meta
        .and_then(|meta| meta.entry)
        .filter(|entry| !entry.is_empty())
        .filter(|entry| static_root.join(sandbox::sandbox_rel_path(entry)).is_file())
    {
        return Some(PreviewAsset {
            root: static_root,
            entry,
        });
    }
    find_html_entry(&static_root).map(|entry| PreviewAsset {
        root: static_root,
        entry,
    })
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
}
