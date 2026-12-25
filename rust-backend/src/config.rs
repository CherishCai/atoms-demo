use std::env;
use std::path::PathBuf;

/// 前端构建产物默认目录（在 `rust-backend/` 下启动时相对当前目录）。
pub const DEFAULT_FRONTEND_DIST: &str = "../app/frontend/dist";

/// 运行时配置，全部来自环境变量（见 `.env.example`）。
#[derive(Debug, Clone)]
pub struct Config {
    pub host: String,
    pub port: u16,
    pub database_url: String,
    pub cors_origin: String,
    /// 流式输出每个分块之间的基准间隔（毫秒），同时用于演示编排与真实模型的文本分块节奏。
    pub demo_delay_ms: u64,
    /// 是否启用真实大模型（adk-rust，OpenAI 兼容 Chat Completions）。
    /// 默认 `false`：使用内置演示编排，不发起任何外部请求。
    pub llm_enabled: bool,
    /// 真实模型的 API Key（`LLM_ENABLED=true` 时必填）。
    pub llm_api_key: Option<String>,
    /// OpenAI 兼容接口的 Base URL，例如 `https://api.openai.com/v1`、`https://api.deepseek.com/v1`。
    pub llm_base_url: String,
    /// 模型名，例如 `gpt-4o-mini`、`deepseek-chat`。
    pub llm_model: String,
    /// 供应商显示名，用于日志与错误信息。
    pub llm_provider_name: String,
    /// 是否启用容器沙箱（`SANDBOX_ENABLED`，默认 true）。关闭或运行时不可用时回退为模拟运行。
    pub sandbox_enabled: bool,
    /// 容器运行时：`auto`（优先 podman，回退 docker）| `podman` | `docker` | `none`。
    pub sandbox_runtime: String,
    /// 沙箱默认镜像（默认 `rust:1-bookworm`：官方 Rust 镜像，自带 python3 与 rustc/cargo）。
    pub sandbox_image: String,
    /// 前端需求会话使用的 Node 沙箱镜像（默认 `node:24-bookworm`，需提前拉取）。
    pub sandbox_image_node: String,
    /// 是否允许沙箱容器使用默认网络（`SANDBOX_NETWORK_ENABLED`，默认 false，即 `--network none`）。
    pub sandbox_network_enabled: bool,
    /// 单条命令超时（毫秒）。
    pub sandbox_timeout_ms: u64,
    /// 容器内存限制（如 `512m`）。
    pub sandbox_memory: String,
    /// 容器 CPU 限制（如 `1`）。
    pub sandbox_cpus: String,
    /// 宿主机沙箱工作目录（按会话分子目录挂载到容器 /workspace）。
    pub sandbox_workdir: String,
    /// 共享 npm 缓存目录（挂载到所有沙箱容器 `/npm-cache` 并设置 `NPM_CONFIG_CACHE`，跨会话复用依赖缓存）。
    pub sandbox_npm_cache_dir: String,
    /// `/api/config` 下发给前端的 AG-UI 端点；托管前端且留空时按请求 Host 自动推导同源端点。
    pub agui_endpoint: String,
    /// 前端构建产物目录（`pnpm run build` 的 `dist/`）；目录下存在 `index.html` 时由后端直接托管。
    pub frontend_dist: String,
}

impl Config {
    /// 解析可用的前端构建产物目录：存在 `index.html` 时返回路径（托管静态文件），否则返回 `None`。
    pub fn frontend_dist_dir(&self) -> Option<PathBuf> {
        let raw = self.frontend_dist.trim();
        if raw.is_empty() {
            return None;
        }
        let mut candidates = vec![PathBuf::from(raw)];
        // 默认值按 `rust-backend/` 工作目录书写；也兼容从仓库根目录启动。
        if raw == DEFAULT_FRONTEND_DIST {
            candidates.push(PathBuf::from("app/frontend/dist"));
        }
        candidates
            .into_iter()
            .find(|dir| dir.join("index.html").is_file())
    }
}

fn lookup_or(lookup: &impl Fn(&str) -> Option<String>, key: &str, default: &str) -> String {
    lookup(key)
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
        .unwrap_or_else(|| default.to_string())
}

impl Config {
    pub fn from_env() -> Self {
        Self::from_lookup(|key| env::var(key).ok())
    }

    /// 从任意键值查询闭包构建配置（便于在测试中注入配置，避免修改进程环境变量）。
    pub fn from_lookup<F: Fn(&str) -> Option<String>>(lookup: F) -> Self {
        let env_or = |key: &str, default: &str| lookup_or(&lookup, key, default);
        Self {
            host: env_or("HOST", "127.0.0.1"),
            port: lookup("PORT")
                .and_then(|v| v.trim().parse().ok())
                .unwrap_or(8080),
            database_url: env_or("DATABASE_URL", "sqlite://data/multiagent.db"),
            cors_origin: env_or("CORS_ORIGIN", "*"),
            demo_delay_ms: lookup("DEMO_DELAY_MS")
                .and_then(|v| v.trim().parse().ok())
                .unwrap_or(30),
            llm_enabled: lookup("LLM_ENABLED")
                .map(|v| {
                    matches!(
                        v.trim().to_ascii_lowercase().as_str(),
                        "1" | "true" | "yes" | "on"
                    )
                })
                .unwrap_or(false),
            llm_api_key: lookup("LLM_API_KEY")
                .map(|v| v.trim().to_string())
                .filter(|v| !v.is_empty()),
            llm_base_url: env_or("LLM_BASE_URL", "https://api.openai.com/v1"),
            llm_model: env_or("LLM_MODEL", "gpt-4o-mini"),
            llm_provider_name: env_or("LLM_PROVIDER_NAME", "openai-compatible"),
            sandbox_enabled: lookup("SANDBOX_ENABLED")
                .map(|v| {
                    !matches!(
                        v.trim().to_ascii_lowercase().as_str(),
                        "0" | "false" | "no" | "off"
                    )
                })
                .unwrap_or(true),
            sandbox_runtime: env_or("SANDBOX_RUNTIME", "auto"),
            sandbox_image: env_or("SANDBOX_IMAGE", "rust:1-bookworm"),
            sandbox_image_node: env_or("SANDBOX_IMAGE_NODE", "node:24-bookworm"),
            sandbox_network_enabled: lookup("SANDBOX_NETWORK_ENABLED")
                .map(|v| {
                    matches!(
                        v.trim().to_ascii_lowercase().as_str(),
                        "1" | "true" | "yes" | "on"
                    )
                })
                .unwrap_or(false),
            sandbox_timeout_ms: lookup("SANDBOX_TIMEOUT_MS")
                .and_then(|v| v.trim().parse().ok())
                .unwrap_or(20_000),
            sandbox_memory: env_or("SANDBOX_MEMORY", "512m"),
            sandbox_cpus: env_or("SANDBOX_CPUS", "1"),
            sandbox_workdir: env_or("SANDBOX_WORKDIR", "data/sandboxes"),
            // 显式留空可禁用共享缓存；未设置时使用默认目录。
            sandbox_npm_cache_dir: lookup("SANDBOX_NPM_CACHE_DIR")
                .map(|v| v.trim().to_string())
                .unwrap_or_else(|| "data/npm-cache".to_string()),
            agui_endpoint: env_or("AGUI_ENDPOINT", ""),
            frontend_dist: env_or("FRONTEND_DIST", DEFAULT_FRONTEND_DIST),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;

    fn config_from(pairs: &[(&str, &str)]) -> Config {
        let map: HashMap<String, String> = pairs
            .iter()
            .map(|(k, v)| ((*k).to_string(), (*v).to_string()))
            .collect();
        Config::from_lookup(move |key| map.get(key).cloned())
    }

    #[test]
    fn defaults_match_documented_values() {
        let cfg = config_from(&[]);
        assert_eq!(cfg.host, "127.0.0.1");
        assert_eq!(cfg.port, 8080);
        assert_eq!(cfg.database_url, "sqlite://data/multiagent.db");
        assert_eq!(cfg.cors_origin, "*");
        assert_eq!(cfg.demo_delay_ms, 30);
        assert!(!cfg.llm_enabled);
        assert!(cfg.llm_api_key.is_none());
        assert_eq!(cfg.llm_base_url, "https://api.openai.com/v1");
        assert_eq!(cfg.llm_model, "gpt-4o-mini");
        assert_eq!(cfg.llm_provider_name, "openai-compatible");
        assert!(cfg.sandbox_enabled);
        assert_eq!(cfg.sandbox_runtime, "auto");
        assert_eq!(cfg.sandbox_image, "rust:1-bookworm");
        assert_eq!(cfg.sandbox_image_node, "node:24-bookworm");
        assert!(!cfg.sandbox_network_enabled);
        assert_eq!(cfg.sandbox_timeout_ms, 20_000);
        assert_eq!(cfg.sandbox_memory, "512m");
        assert_eq!(cfg.sandbox_cpus, "1");
        assert_eq!(cfg.sandbox_workdir, "data/sandboxes");
        assert_eq!(cfg.sandbox_npm_cache_dir, "data/npm-cache");
        assert_eq!(cfg.agui_endpoint, "");
        assert_eq!(cfg.frontend_dist, "../app/frontend/dist");
    }

    #[test]
    fn blank_values_fall_back_to_defaults() {
        let cfg = config_from(&[
            ("HOST", "   "),
            ("CORS_ORIGIN", ""),
            ("LLM_MODEL", "  "),
            ("LLM_API_KEY", "   "),
            ("SANDBOX_WORKDIR", ""),
        ]);
        assert_eq!(cfg.host, "127.0.0.1");
        assert_eq!(cfg.cors_origin, "*");
        assert_eq!(cfg.llm_model, "gpt-4o-mini");
        assert!(cfg.llm_api_key.is_none());
        assert_eq!(cfg.sandbox_workdir, "data/sandboxes");
    }

    #[test]
    fn explicit_values_override_defaults_and_are_trimmed() {
        let cfg = config_from(&[
            ("HOST", " 0.0.0.0 "),
            ("PORT", "9090"),
            ("DATABASE_URL", "sqlite://tmp/test.db"),
            ("CORS_ORIGIN", "http://a.test,http://b.test"),
            ("DEMO_DELAY_MS", "0"),
            ("LLM_ENABLED", "true"),
            ("LLM_API_KEY", "  sk-test  "),
            ("LLM_BASE_URL", "https://example.test/v1"),
            ("LLM_MODEL", "model-x"),
            ("LLM_PROVIDER_NAME", "custom"),
            ("SANDBOX_ENABLED", "false"),
            ("SANDBOX_RUNTIME", "docker"),
            ("SANDBOX_IMAGE", "node:20"),
            ("SANDBOX_IMAGE_NODE", "node:22-bookworm-slim"),
            ("SANDBOX_NETWORK_ENABLED", "true"),
            ("SANDBOX_TIMEOUT_MS", "1500"),
            ("SANDBOX_MEMORY", "256m"),
            ("SANDBOX_CPUS", "2"),
            ("SANDBOX_WORKDIR", "/tmp/sandboxes"),
            ("SANDBOX_NPM_CACHE_DIR", "/tmp/atoms-npm-cache"),
            ("AGUI_ENDPOINT", "http://127.0.0.1:8080/api/ag-ui/"),
            ("FRONTEND_DIST", "/srv/atoms/dist"),
        ]);
        assert_eq!(cfg.host, "0.0.0.0");
        assert_eq!(cfg.port, 9090);
        assert_eq!(cfg.database_url, "sqlite://tmp/test.db");
        assert_eq!(cfg.cors_origin, "http://a.test,http://b.test");
        assert_eq!(cfg.demo_delay_ms, 0);
        assert!(cfg.llm_enabled);
        assert_eq!(cfg.llm_api_key.as_deref(), Some("sk-test"));
        assert_eq!(cfg.llm_base_url, "https://example.test/v1");
        assert_eq!(cfg.llm_model, "model-x");
        assert_eq!(cfg.llm_provider_name, "custom");
        assert!(!cfg.sandbox_enabled);
        assert_eq!(cfg.sandbox_runtime, "docker");
        assert_eq!(cfg.sandbox_image, "node:20");
        assert_eq!(cfg.sandbox_image_node, "node:22-bookworm-slim");
        assert!(cfg.sandbox_network_enabled);
        assert_eq!(cfg.sandbox_timeout_ms, 1500);
        assert_eq!(cfg.sandbox_memory, "256m");
        assert_eq!(cfg.sandbox_cpus, "2");
        assert_eq!(cfg.sandbox_workdir, "/tmp/sandboxes");
        assert_eq!(cfg.sandbox_npm_cache_dir, "/tmp/atoms-npm-cache");
        assert_eq!(cfg.agui_endpoint, "http://127.0.0.1:8080/api/ag-ui/");
        assert_eq!(cfg.frontend_dist, "/srv/atoms/dist");
    }

    #[test]
    fn llm_enabled_accepts_truthy_tokens_only() {
        for token in ["1", "true", "TRUE", "yes", "On", " on "] {
            assert!(
                config_from(&[("LLM_ENABLED", token)]).llm_enabled,
                "token={token}"
            );
        }
        for token in ["0", "false", "no", "off", "maybe", ""] {
            assert!(
                !config_from(&[("LLM_ENABLED", token)]).llm_enabled,
                "token={token}"
            );
        }
    }

    #[test]
    fn sandbox_enabled_defaults_true_and_accepts_false_tokens() {
        for token in ["0", "false", "FALSE", "no", "Off", " off "] {
            assert!(
                !config_from(&[("SANDBOX_ENABLED", token)]).sandbox_enabled,
                "token={token}"
            );
        }
        for token in ["1", "true", "yes", "on", "anything"] {
            assert!(
                config_from(&[("SANDBOX_ENABLED", token)]).sandbox_enabled,
                "token={token}"
            );
        }
    }

    #[test]
    fn sandbox_network_enabled_accepts_truthy_tokens_only() {
        for token in ["1", "true", "TRUE", "yes", "On", " on "] {
            assert!(
                config_from(&[("SANDBOX_NETWORK_ENABLED", token)]).sandbox_network_enabled,
                "token={token}"
            );
        }
        for token in ["0", "false", "no", "off", "maybe", ""] {
            assert!(
                !config_from(&[("SANDBOX_NETWORK_ENABLED", token)]).sandbox_network_enabled,
                "token={token}"
            );
        }
    }

    #[test]
    fn invalid_numbers_fall_back_to_defaults() {
        let cfg = config_from(&[
            ("PORT", "not-a-number"),
            ("DEMO_DELAY_MS", "fast"),
            ("SANDBOX_TIMEOUT_MS", "-1"),
        ]);
        assert_eq!(cfg.port, 8080);
        assert_eq!(cfg.demo_delay_ms, 30);
        assert_eq!(cfg.sandbox_timeout_ms, 20_000);
    }
}
