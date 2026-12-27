use std::collections::HashMap;
use std::path::Path;

use crate::config::Config;
use crate::safe_fs;
use crate::sandbox;

use super::{react_app_dir, session_root};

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

pub(super) fn write_react_project(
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
