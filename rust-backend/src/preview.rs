//! 路线 A 静态预览：把会话产物构建为静态站点，并由后端同源路径托管。
//!
//! - React / JSX 组件：套用内置 Vite + React 18 模板，在会话容器内执行 `npm install && npm run build`
//!   （预览场景启用容器网络），产物位于宿主机 `<sandbox_workdir>/<session>/.preview/app/dist`；
//! - HTML 产物：把会话文件复制到 `<session>/.preview/static` 并托管入口 HTML；
//! - 模拟运行时不执行构建；构建失败保留日志供前端展示。

use std::path::PathBuf;
use std::time::Duration;

use serde::{Deserialize, Serialize};

use crate::config::Config;
use crate::repo;
use crate::safe_fs;
use crate::sandbox::{self, Runtime};

pub const META_FILE: &str = "preview.json";
/// `npm install && npm run build` 的最长等待时间。
pub const BUILD_TIMEOUT: Duration = Duration::from_secs(240);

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

/// 异步写入预览状态：把磁盘写入移到 blocking 线程池，避免阻塞 tokio worker。
pub async fn persist_status_async(config: &Config, session_id: &str, status: &PreviewStatus) {
    let config = config.clone();
    let session_id = session_id.to_string();
    let log_session = session_id.clone();
    let status = status.clone();
    if let Err(err) =
        tokio::task::spawn_blocking(move || write_meta(&config, &session_id, &status)).await
    {
        tracing::warn!("写入预览状态任务失败（{log_session}）：{err}");
    }
}

fn finish(_config: &Config, _session_id: &str, status: PreviewStatus) -> PreviewStatus {
    status
}

mod assets;
mod build;
mod plan;

pub use assets::{
    PreviewAsset, asset_for, asset_for_async, encode_path_for_url, inject_preview_shim, mime_for,
    preview_csp, resolve_relative_path, status_from_disk, status_from_disk_async,
};
pub use build::build_preview;
pub use plan::{PreviewPlan, choose_plan, ensure_default_export, react_project_files};

#[cfg(test)]
mod tests {
    use super::build::{is_vite_project, npm_install_flags, read_capped, write_project_files};
    use super::*;
    use std::path::Path;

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
    fn npm_install_flags_append_ignore_scripts_only_when_configured() {
        let default_cfg = Config::from_lookup(|_| None);
        let flags = npm_install_flags(&default_cfg);
        assert!(flags.contains("--no-audit"));
        assert!(flags.contains("--fetch-timeout=20000"));
        assert!(
            !flags.contains("--ignore-scripts"),
            "default must keep existing npm install behavior"
        );

        let ignore_cfg = Config::from_lookup(|key| {
            (key == "SANDBOX_NPM_IGNORE_SCRIPTS").then(|| "true".to_string())
        });
        let flags = npm_install_flags(&ignore_cfg);
        assert!(flags.contains("--no-audit"));
        assert!(flags.contains("--fetch-timeout=20000"));
        assert!(flags.ends_with("--ignore-scripts"), "flags={flags}");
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

    #[tokio::test]
    async fn async_preview_asset_wrappers_resolve_static_entry() {
        let dir = std::env::temp_dir().join(format!(
            "atoms-preview-async-asset-{}",
            crate::repo::new_id("t")
        ));
        let config = Config::from_lookup(|key| {
            (key == "SANDBOX_WORKDIR").then(|| dir.to_string_lossy().into_owned())
        });
        let static_root = static_dir(&config, "ses_assets_async");
        std::fs::create_dir_all(static_root.join("nested")).unwrap();
        std::fs::write(static_root.join("nested/landing.html"), "<h1>hi</h1>").unwrap();

        let asset = asset_for_async(&config, "ses_assets_async")
            .await
            .expect("static preview asset");
        assert_eq!(asset.entry, "nested/landing.html");
        assert!(asset.root.ends_with(".preview/static"));
        assert_eq!(
            status_from_disk_async(&config, "ses_assets_async")
                .await
                .status,
            "idle"
        );
        let _ = std::fs::remove_dir_all(&dir);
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
    fn preview_csp_has_conservative_resource_limits_and_keeps_frame_ancestors() {
        let csp = preview_csp("");
        assert!(
            csp.starts_with("sandbox allow-scripts allow-forms allow-modals;"),
            "sandbox behavior must stay unchanged: {csp}"
        );
        for directive in [
            "default-src 'self' data: blob:",
            "script-src 'self' 'unsafe-inline'",
            "style-src 'self' 'unsafe-inline'",
            "img-src 'self' data: blob:",
            "font-src 'self' data:",
            "connect-src 'self'",
            "form-action 'none'",
            "base-uri 'self'",
            "object-src 'none'",
        ] {
            assert!(csp.contains(directive), "missing `{directive}` in {csp}");
        }
        assert!(csp.ends_with("frame-ancestors 'self'"), "csp={csp}");

        let with_origins = preview_csp("http://localhost:3000,http://127.0.0.1:3000/");
        assert!(
            with_origins
                .ends_with("frame-ancestors 'self' http://localhost:3000 http://127.0.0.1:3000")
        );
        let invalid = preview_csp("javascript:alert(1)");
        assert!(!invalid.contains("javascript"));
        assert!(invalid.ends_with("frame-ancestors 'self'"));
    }

    #[test]
    fn preview_csp_never_allows_wildcard_frame_ancestors() {
        // CORS_ORIGIN=* 仅放开通用 CORS，不得让任意站点嵌入预览。
        assert_eq!(preview_csp("*"), preview_csp(""));
        assert!(preview_csp("*").ends_with("frame-ancestors 'self'"));
        assert!(!preview_csp("*").contains(" *"));

        // 通配符与显式来源混用时仅保留显式 http/https 来源。
        let mixed = preview_csp("*, http://localhost:3000, javascript:alert(1)");
        assert!(
            mixed.ends_with("frame-ancestors 'self' http://localhost:3000"),
            "csp={mixed}"
        );
        assert!(!mixed.contains("*"));
        assert!(!mixed.contains("javascript"));
    }
}
