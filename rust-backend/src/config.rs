use std::collections::HashMap;
use std::env;
use std::net::{IpAddr, Ipv4Addr};
use std::path::PathBuf;

/// 前端构建产物默认目录（在 `rust-backend/` 下启动时相对当前目录）。
pub const DEFAULT_FRONTEND_DIST: &str = "../app/frontend/dist";

/// 首轮子 Agent 并行执行默认并发数（`MAX_PARALLEL_SUBAGENTS`）。
pub const DEFAULT_MAX_PARALLEL_SUBAGENTS: usize = 4;
/// 首轮子 Agent 并行并发数上限；超过上限的配置会被夹紧到该值。
pub const MAX_PARALLEL_SUBAGENTS: usize = 8;

/// 解析 `MAX_PARALLEL_SUBAGENTS`：仅接受 1..=MAX_PARALLEL_SUBAGENTS，0 / 非数字 / 负数回退默认值。
fn parse_max_parallel_subagents(raw: Option<String>) -> usize {
    raw.as_deref()
        .map(str::trim)
        .and_then(|v| v.parse::<usize>().ok())
        .filter(|v| *v >= 1)
        .map(|v| v.min(MAX_PARALLEL_SUBAGENTS))
        .unwrap_or(DEFAULT_MAX_PARALLEL_SUBAGENTS)
}

/// 解析非负整数预算阈值（默认 / 非法 / 负数回退 0，表示不启用）。
fn parse_budget_i64(raw: Option<String>) -> i64 {
    raw.and_then(|v| v.trim().parse::<i64>().ok())
        .filter(|v| *v >= 0)
        .unwrap_or(0)
}

/// 解析非负费用预算阈值（默认 / 非法 / 负数 / 非有限值回退 0.0，表示不启用）。
fn parse_budget_f64(raw: Option<String>) -> f64 {
    raw.and_then(|v| v.trim().parse::<f64>().ok())
        .filter(|v| v.is_finite() && *v >= 0.0)
        .unwrap_or(0.0)
}

/// 把 IPv4-mapped IPv6 地址（如 `::ffff:127.0.0.1`）归一化为 IPv4，便于与可信代理配置匹配。
pub(crate) fn canonical_ip(ip: IpAddr) -> IpAddr {
    match ip {
        IpAddr::V6(v6) => match v6.to_ipv4_mapped() {
            Some(v4) => IpAddr::V4(v4),
            None => IpAddr::V6(v6),
        },
        v4 => v4,
    }
}

fn ipv4_mask(prefix: u8) -> u32 {
    if prefix == 0 {
        0
    } else {
        u32::MAX << (32 - u32::from(prefix))
    }
}

/// 可信反向代理条目：单个 IP 或 IPv4 CIDR 网段（如 `10.0.0.0/8`）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TrustedProxy {
    Ip(IpAddr),
    V4Cidr { network: u32, prefix: u8 },
}

impl TrustedProxy {
    /// 解析单个条目；非法值（含 IPv6 CIDR、越界前缀等）返回 `None`。
    pub fn parse(raw: &str) -> Option<Self> {
        let raw = raw.trim();
        if raw.is_empty() {
            return None;
        }
        if let Some((addr, prefix)) = raw.split_once('/') {
            let addr: Ipv4Addr = addr.trim().parse().ok()?;
            let prefix: u8 = prefix.trim().parse().ok()?;
            if prefix > 32 {
                return None;
            }
            return Some(Self::V4Cidr {
                network: u32::from(addr) & ipv4_mask(prefix),
                prefix,
            });
        }
        raw.parse::<IpAddr>()
            .ok()
            .map(|ip| Self::Ip(canonical_ip(ip)))
    }

    /// 判断给定 IP 是否命中该可信代理条目。
    pub fn matches(&self, ip: IpAddr) -> bool {
        match (self, canonical_ip(ip)) {
            (Self::Ip(expected), actual) => *expected == actual,
            (Self::V4Cidr { network, prefix }, IpAddr::V4(actual)) => {
                (u32::from(actual) & ipv4_mask(*prefix)) == *network
            }
            (Self::V4Cidr { .. }, IpAddr::V6(_)) => false,
        }
    }
}

/// 解析逗号分隔的 `TRUSTED_PROXIES`：支持单个 IPv4/IPv6 与 IPv4 CIDR，忽略空白和非法条目。
pub fn parse_trusted_proxies(raw: &str) -> Vec<TrustedProxy> {
    raw.split(',').filter_map(TrustedProxy::parse).collect()
}

/// 会话上下文治理默认值（均可通过环境变量覆盖，非法值回退默认）。
pub const DEFAULT_CONTEXT_SUMMARY_MAX_CHARS: usize = 1200;
pub const DEFAULT_CONTEXT_SUMMARY_TRIGGER_CHARS: usize = 6000;
pub const DEFAULT_CONTEXT_RECENT_DIALOG_LIMIT: usize = 12;
pub const DEFAULT_CONTEXT_RECENT_TASK_LIMIT: usize = 6;
pub const DEFAULT_CONTEXT_FILE_TOP_K: usize = 4;
pub const DEFAULT_CONTEXT_FILE_EXCERPT_CHARS: usize = 500;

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
    /// 按角色覆盖的模型名（`LLM_MODEL_LEAD` / `LLM_MODEL_RESEARCH` / `LLM_MODEL_WRITER` /
    /// `LLM_MODEL_CODER` / `LLM_MODEL_REVIEWER`）；未设置或为空时回退 `llm_model`。
    pub llm_role_models: HashMap<String, String>,
    /// 供应商显示名，用于日志与错误信息。
    pub llm_provider_name: String,
    /// 全局模型 token 预算阈值（`LLM_BUDGET_TOKENS`，默认 0 表示不启用；非法 / 负数回退 0）。
    pub llm_budget_tokens: i64,
    /// 全局模型费用预算阈值（`LLM_BUDGET_COST_USD`，与 `llm_usage.cost` 同单位，默认 0 表示不启用；
    /// 非法 / 负数 / 非有限值回退 0。0 表示不启用该维度预算）。
    pub llm_budget_cost_usd: f64,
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
    /// npm 缓存根目录（按会话子目录挂载到容器 `/npm-cache` 并设置 `NPM_CONFIG_CACHE`，避免跨会话共享可写缓存）。
    pub sandbox_npm_cache_dir: String,
    /// 是否以只读根文件系统启动沙箱容器（`SANDBOX_READ_ONLY_ROOT`，默认 true）：
    /// 启用时追加 `--read-only`、`--tmpfs /tmp:rw,size=<SANDBOX_TMPFS_SIZE>,mode=1777`、
    /// `--env HOME=/tmp` 与 `--env CARGO_HOME=/tmp/cargo`；仅 `/workspace` 与 `/npm-cache` 绑定挂载可写。
    pub sandbox_read_only_root: bool,
    /// 只读根文件系统下容器内 `/tmp` tmpfs 的大小上限（`SANDBOX_TMPFS_SIZE`，默认 `64m`）。
    pub sandbox_tmpfs_size: String,
    /// 会话工作目录（宿主机 `SANDBOX_WORKDIR/<session_id>`）磁盘占用上限，单位 MB
    /// （`SANDBOX_DISK_LIMIT_MB`，默认 512；0 表示禁用）。超过上限时拒绝启动新的容器命令。
    pub sandbox_disk_limit_mb: u64,
    /// 预览构建容器使用的网络（`SANDBOX_PREVIEW_NETWORK`，默认空 = 运行时默认网络）。
    ///
    /// 仅在启网路径（`ensure_preview_container` / `SANDBOX_NETWORK_ENABLED=true`）生效。推荐运维做法：
    /// 创建一个专用内部网络（如 `podman network create --internal atoms-preview`），
    /// 仅允许访问 npm registry / 镜像源，不能访问局域网或云元数据地址（如 `169.254.169.254`），
    /// 再将本项配置为该网络名；设为 `none` 会禁用预览容器网络（`npm install` 将无法访问网络）。
    pub sandbox_preview_network: String,
    /// 是否在预览构建的 `npm install` 中追加 `--ignore-scripts`（`SANDBOX_NPM_IGNORE_SCRIPTS`，默认 true）。
    /// 默认禁用依赖包生命周期脚本以降低预览构建的供应链风险；如项目依赖原生二进制安装后脚本，可显式设为 false。
    pub sandbox_npm_ignore_scripts: bool,
    /// `/api/config` 下发给前端的 AG-UI 端点；托管前端且留空时按请求 Host 自动推导同源端点。
    pub agui_endpoint: String,
    /// 前端构建产物目录（`pnpm run build` 的 `dist/`）；目录下存在 `index.html` 时由后端直接托管。
    pub frontend_dist: String,
    /// 可选访问令牌（`API_TOKEN`，去空白；留空 / 未设置表示关闭鉴权，保持本地演示与测试可用）。
    /// 开启后除 `GET /api/health`（含 `/api/health/live`）、`GET /api/config`、`OPTIONS` 预检
    /// 与预览 iframe 只读静态资源 `GET /api/sessions/{id}/preview/...`（依赖高熵会话 id 作为
    /// 能力凭证，内容为 CSP sandbox 隔离的模型生成产物）外，所有 `/api/*` 请求都必须携带
    /// `Authorization: Bearer <token>`。
    pub api_token: Option<String>,
    /// 管理员登录认证开关（`AUTH_ENABLED`，默认 false）。开启后除公开端点外，
    /// 所有 `/api/*` 请求需要有效的管理员会话 Cookie（或配置的 `API_TOKEN` Bearer 令牌）。
    pub auth_enabled: bool,
    /// 管理员用户名（`ADMIN_USERNAME`，默认 `admin`）。
    pub admin_username: String,
    /// 管理员明文密码（`ADMIN_PASSWORD`，`AUTH_ENABLED=true` 时需提供，或改用 `ADMIN_PASSWORD_HASH`）。
    /// 启动时以 Argon2id 哈希后仅保存在内存中，不落盘、不写日志。
    pub admin_password: Option<String>,
    /// 管理员密码的 Argon2 PHC 哈希字符串（`ADMIN_PASSWORD_HASH`，优先级高于 `ADMIN_PASSWORD`）。
    pub admin_password_hash: Option<String>,
    /// 登录会话绝对有效期小时数（`AUTH_SESSION_TTL_HOURS`，默认 12，范围 1..=168）。
    pub auth_session_ttl_hours: u64,
    /// 会话 Cookie 是否强制带 `Secure`（`AUTH_COOKIE_SECURE`：true/false；留空 / auto 按请求是否 HTTPS 自动判定）。
    pub auth_cookie_secure: Option<bool>,
    /// 每个客户端 IP 每分钟允许的 `/api/*` 请求数（`RATE_LIMIT_PER_MINUTE`，默认 0 表示不限制）。
    pub rate_limit_per_minute: u32,
    /// 可信反向代理列表（`TRUSTED_PROXIES`，逗号分隔 IP 或 IPv4 CIDR，默认空 = 不信任任何代理）。
    /// 仅当直接 peer IP 命中该列表时才解析 `X-Forwarded-For` 作为限流客户端键。
    pub trusted_proxies: Vec<TrustedProxy>,
    /// 全局同时活跃协作会话上限（`MAX_ACTIVE_RUNS`，默认 0 表示不限制）。
    /// 超过上限时新会话的启动请求返回 HTTP 429；同会话已有活动运行仍返回 409。
    pub max_active_runs: usize,
    /// 全局同时运行中的沙箱后台任务（运行 / 终端 / 预览构建）上限
    /// （`MAX_CONCURRENT_SANDBOX_TASKS`，默认 0 表示不限制）。超过上限返回 HTTP 429。
    pub max_concurrent_sandbox_tasks: usize,
    /// Agent 写文件前审批（ask 模式）等待用户决定的最长时间（毫秒，`WRITE_APPROVAL_TIMEOUT_MS`，默认 300000）。
    /// 超时后自动将审批标记为 expired、跳过本次写入并把失败结果回传模型继续。
    pub write_approval_timeout_ms: u64,
    /// 首轮子 Agent 并行执行的最大并发数（`MAX_PARALLEL_SUBAGENTS`，默认 4，范围 1..=8；
    /// `1` 表示保持串行，`0` / 非法值回退默认值，超过上限按 8 处理）。
    pub max_parallel_subagents: usize,
    /// 会话滚动摘要的最大字符数（`CONTEXT_SUMMARY_MAX_CHARS`，默认 1200）。
    pub context_summary_max_chars: usize,
    /// 历史内容超过该字符数时触发滚动摘要压缩（`CONTEXT_SUMMARY_TRIGGER_CHARS`，默认 6000）。
    pub context_summary_trigger_chars: usize,
    /// 追问历史保留的最近对话条数（`CONTEXT_RECENT_DIALOG_LIMIT`，默认 12）。
    pub context_recent_dialog_limit: usize,
    /// 角色历史保留的最近任务数（`CONTEXT_RECENT_TASK_LIMIT`，默认 6）。
    pub context_recent_task_limit: usize,
    /// 按需检索注入的文件数量上限（`CONTEXT_FILE_TOP_K`，默认 4）。
    pub context_file_top_k: usize,
    /// 单个文件正文摘录的最大字符数（`CONTEXT_FILE_EXCERPT_CHARS`，默认 500）。
    pub context_file_excerpt_chars: usize,
    /// 单个附件上传大小上限（字节，`ATTACHMENT_MAX_BYTES`，默认 10 MiB；`0` 表示不限制，受请求体硬上限 256 MiB 约束）。
    pub attachment_max_bytes: u64,
    /// 单个会话允许的附件数量上限（`ATTACHMENT_MAX_PER_SESSION`，默认 20）。
    pub attachment_max_per_session: usize,
    /// 单个会话全部附件总大小上限（字节，`ATTACHMENT_MAX_TOTAL_BYTES`，默认 50 MiB）。
    pub attachment_max_total_bytes: u64,
}

impl Config {
    /// 返回指定角色使用的模型名：优先按角色环境变量覆盖，未配置 / 为空时回退主模型。
    pub fn model_for_role(&self, role_id: &str) -> String {
        self.llm_role_models
            .get(role_id)
            .map(|model| model.trim().to_string())
            .filter(|model| !model.is_empty())
            .unwrap_or_else(|| self.llm_model.clone())
    }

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
        let llm_model = env_or("LLM_MODEL", "gpt-4o-mini");
        let mut llm_role_models = HashMap::new();
        for (role, key) in [
            ("lead", "LLM_MODEL_LEAD"),
            ("research", "LLM_MODEL_RESEARCH"),
            ("writer", "LLM_MODEL_WRITER"),
            ("coder", "LLM_MODEL_CODER"),
            ("reviewer", "LLM_MODEL_REVIEWER"),
        ] {
            if let Some(model) = lookup(key)
                .map(|v| v.trim().to_string())
                .filter(|v| !v.is_empty())
            {
                llm_role_models.insert(role.to_string(), model);
            }
        }
        Self {
            host: env_or("HOST", "127.0.0.1"),
            port: lookup("PORT")
                .and_then(|v| v.trim().parse().ok())
                .unwrap_or(8080),
            database_url: env_or("DATABASE_URL", "sqlite://data/multiagent.db"),
            cors_origin: env_or("CORS_ORIGIN", ""),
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
            llm_model,
            llm_role_models,
            llm_provider_name: env_or("LLM_PROVIDER_NAME", "openai-compatible"),
            llm_budget_tokens: parse_budget_i64(lookup("LLM_BUDGET_TOKENS")),
            llm_budget_cost_usd: parse_budget_f64(lookup("LLM_BUDGET_COST_USD")),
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
            sandbox_read_only_root: lookup("SANDBOX_READ_ONLY_ROOT")
                .map(|v| {
                    !matches!(
                        v.trim().to_ascii_lowercase().as_str(),
                        "0" | "false" | "no" | "off"
                    )
                })
                .unwrap_or(true),
            sandbox_tmpfs_size: env_or("SANDBOX_TMPFS_SIZE", "64m"),
            sandbox_disk_limit_mb: lookup("SANDBOX_DISK_LIMIT_MB")
                .and_then(|v| v.trim().parse().ok())
                .unwrap_or(512),
            sandbox_preview_network: lookup("SANDBOX_PREVIEW_NETWORK")
                .map(|v| v.trim().to_string())
                .unwrap_or_default(),
            // 安全开关 fail-closed：仅明确设为 false 类值时才放开安装脚本，其余值（含拼写错误）保持禁用。
            sandbox_npm_ignore_scripts: lookup("SANDBOX_NPM_IGNORE_SCRIPTS")
                .map(|v| {
                    let v = v.trim().to_ascii_lowercase();
                    !matches!(v.as_str(), "0" | "false" | "no" | "off")
                })
                .unwrap_or(true),
            agui_endpoint: env_or("AGUI_ENDPOINT", ""),
            frontend_dist: env_or("FRONTEND_DIST", DEFAULT_FRONTEND_DIST),
            api_token: lookup("API_TOKEN")
                .map(|v| v.trim().to_string())
                .filter(|v| !v.is_empty()),
            auth_enabled: lookup("AUTH_ENABLED")
                .map(|v| {
                    matches!(
                        v.trim().to_ascii_lowercase().as_str(),
                        "1" | "true" | "yes" | "on"
                    )
                })
                .unwrap_or(false),
            admin_username: env_or("ADMIN_USERNAME", "admin"),
            admin_password: lookup("ADMIN_PASSWORD")
                .map(|v| v.trim().to_string())
                .filter(|v| !v.is_empty()),
            admin_password_hash: lookup("ADMIN_PASSWORD_HASH")
                .map(|v| v.trim().to_string())
                .filter(|v| !v.is_empty()),
            auth_session_ttl_hours: lookup("AUTH_SESSION_TTL_HOURS")
                .and_then(|v| v.trim().parse::<u64>().ok())
                .filter(|v| *v >= 1)
                .map(|v| v.min(168))
                .unwrap_or(12),
            auth_cookie_secure: lookup("AUTH_COOKIE_SECURE")
                .map(|v| v.trim().to_ascii_lowercase())
                .and_then(|v| match v.as_str() {
                    "1" | "true" | "yes" | "on" => Some(true),
                    "0" | "false" | "no" | "off" => Some(false),
                    _ => None,
                }),
            rate_limit_per_minute: lookup("RATE_LIMIT_PER_MINUTE")
                .and_then(|v| v.trim().parse().ok())
                .unwrap_or(0),
            trusted_proxies: lookup("TRUSTED_PROXIES")
                .map(|v| parse_trusted_proxies(&v))
                .unwrap_or_default(),
            max_active_runs: lookup("MAX_ACTIVE_RUNS")
                .and_then(|v| v.trim().parse().ok())
                .unwrap_or(0),
            max_concurrent_sandbox_tasks: lookup("MAX_CONCURRENT_SANDBOX_TASKS")
                .and_then(|v| v.trim().parse().ok())
                .unwrap_or(0),
            write_approval_timeout_ms: lookup("WRITE_APPROVAL_TIMEOUT_MS")
                .and_then(|v| v.trim().parse().ok())
                .unwrap_or(300_000),
            max_parallel_subagents: parse_max_parallel_subagents(lookup("MAX_PARALLEL_SUBAGENTS")),
            context_summary_max_chars: lookup("CONTEXT_SUMMARY_MAX_CHARS")
                .and_then(|v| v.trim().parse().ok())
                .unwrap_or(DEFAULT_CONTEXT_SUMMARY_MAX_CHARS),
            context_summary_trigger_chars: lookup("CONTEXT_SUMMARY_TRIGGER_CHARS")
                .and_then(|v| v.trim().parse().ok())
                .unwrap_or(DEFAULT_CONTEXT_SUMMARY_TRIGGER_CHARS),
            context_recent_dialog_limit: lookup("CONTEXT_RECENT_DIALOG_LIMIT")
                .and_then(|v| v.trim().parse().ok())
                .unwrap_or(DEFAULT_CONTEXT_RECENT_DIALOG_LIMIT),
            context_recent_task_limit: lookup("CONTEXT_RECENT_TASK_LIMIT")
                .and_then(|v| v.trim().parse().ok())
                .unwrap_or(DEFAULT_CONTEXT_RECENT_TASK_LIMIT),
            context_file_top_k: lookup("CONTEXT_FILE_TOP_K")
                .and_then(|v| v.trim().parse().ok())
                .unwrap_or(DEFAULT_CONTEXT_FILE_TOP_K),
            context_file_excerpt_chars: lookup("CONTEXT_FILE_EXCERPT_CHARS")
                .and_then(|v| v.trim().parse().ok())
                .unwrap_or(DEFAULT_CONTEXT_FILE_EXCERPT_CHARS),
            attachment_max_bytes: lookup("ATTACHMENT_MAX_BYTES")
                .and_then(|v| v.trim().parse().ok())
                .unwrap_or(10 * 1024 * 1024),
            attachment_max_per_session: lookup("ATTACHMENT_MAX_PER_SESSION")
                .and_then(|v| v.trim().parse().ok())
                .unwrap_or(20),
            attachment_max_total_bytes: lookup("ATTACHMENT_MAX_TOTAL_BYTES")
                .and_then(|v| v.trim().parse().ok())
                .unwrap_or(50 * 1024 * 1024),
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
        assert_eq!(cfg.cors_origin, "");
        assert_eq!(cfg.demo_delay_ms, 30);
        assert!(!cfg.llm_enabled);
        assert!(cfg.llm_api_key.is_none());
        assert_eq!(cfg.llm_base_url, "https://api.openai.com/v1");
        assert_eq!(cfg.llm_model, "gpt-4o-mini");
        assert_eq!(cfg.llm_provider_name, "openai-compatible");
        assert_eq!(cfg.llm_budget_tokens, 0);
        assert_eq!(cfg.llm_budget_cost_usd, 0.0);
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
        assert!(cfg.sandbox_read_only_root);
        assert_eq!(cfg.sandbox_tmpfs_size, "64m");
        assert_eq!(cfg.sandbox_disk_limit_mb, 512);
        assert_eq!(cfg.sandbox_preview_network, "");
        assert!(cfg.sandbox_npm_ignore_scripts);
        assert_eq!(cfg.agui_endpoint, "");
        assert_eq!(cfg.frontend_dist, "../app/frontend/dist");
        assert!(cfg.api_token.is_none());
        assert_eq!(cfg.rate_limit_per_minute, 0);
        assert!(cfg.trusted_proxies.is_empty());
        assert_eq!(cfg.max_active_runs, 0);
        assert_eq!(cfg.max_concurrent_sandbox_tasks, 0);
        assert_eq!(cfg.max_parallel_subagents, DEFAULT_MAX_PARALLEL_SUBAGENTS);
        assert_eq!(cfg.attachment_max_bytes, 10 * 1024 * 1024);
        assert_eq!(cfg.attachment_max_per_session, 20);
        assert_eq!(cfg.attachment_max_total_bytes, 50 * 1024 * 1024);
    }

    #[test]
    fn blank_values_fall_back_to_defaults() {
        let cfg = config_from(&[
            ("HOST", "   "),
            ("CORS_ORIGIN", ""),
            ("LLM_MODEL", "  "),
            ("LLM_API_KEY", "   "),
            ("SANDBOX_WORKDIR", ""),
            ("SANDBOX_READ_ONLY_ROOT", "  "),
            ("SANDBOX_TMPFS_SIZE", "   "),
            ("SANDBOX_DISK_LIMIT_MB", " "),
            ("SANDBOX_PREVIEW_NETWORK", "   "),
            ("SANDBOX_NPM_IGNORE_SCRIPTS", " "),
            ("API_TOKEN", "   "),
            ("RATE_LIMIT_PER_MINUTE", "  "),
            ("TRUSTED_PROXIES", " , "),
            ("MAX_ACTIVE_RUNS", "  "),
            ("MAX_CONCURRENT_SANDBOX_TASKS", "  "),
            ("MAX_PARALLEL_SUBAGENTS", "  "),
        ]);
        assert_eq!(cfg.host, "127.0.0.1");
        assert_eq!(cfg.cors_origin, "");
        assert_eq!(cfg.llm_model, "gpt-4o-mini");
        assert!(cfg.llm_api_key.is_none());
        assert_eq!(cfg.sandbox_workdir, "data/sandboxes");
        assert!(cfg.sandbox_read_only_root);
        assert_eq!(cfg.sandbox_tmpfs_size, "64m");
        assert_eq!(cfg.sandbox_disk_limit_mb, 512);
        assert_eq!(cfg.sandbox_preview_network, "");
        assert!(cfg.sandbox_npm_ignore_scripts);
        assert!(cfg.api_token.is_none());
        assert_eq!(cfg.rate_limit_per_minute, 0);
        assert!(cfg.trusted_proxies.is_empty());
        assert_eq!(cfg.max_active_runs, 0);
        assert_eq!(cfg.max_concurrent_sandbox_tasks, 0);
        assert_eq!(cfg.max_parallel_subagents, DEFAULT_MAX_PARALLEL_SUBAGENTS);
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
            ("LLM_BUDGET_TOKENS", " 50000 "),
            ("LLM_BUDGET_COST_USD", " 2.5 "),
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
            ("SANDBOX_READ_ONLY_ROOT", "false"),
            ("SANDBOX_TMPFS_SIZE", "128m"),
            ("SANDBOX_DISK_LIMIT_MB", "1024"),
            ("SANDBOX_PREVIEW_NETWORK", " atoms-preview "),
            ("SANDBOX_NPM_IGNORE_SCRIPTS", "true"),
            ("AGUI_ENDPOINT", "http://127.0.0.1:8080/api/ag-ui/"),
            ("FRONTEND_DIST", "/srv/atoms/dist"),
            ("API_TOKEN", "  secret-token  "),
            ("RATE_LIMIT_PER_MINUTE", "60"),
            ("TRUSTED_PROXIES", " 127.0.0.1, 10.0.0.0/8 "),
            ("MAX_ACTIVE_RUNS", " 4 "),
            ("MAX_CONCURRENT_SANDBOX_TASKS", "8"),
            ("MAX_PARALLEL_SUBAGENTS", " 6 "),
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
        assert_eq!(cfg.llm_budget_tokens, 50_000);
        assert_eq!(cfg.llm_budget_cost_usd, 2.5);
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
        assert!(!cfg.sandbox_read_only_root);
        assert_eq!(cfg.sandbox_tmpfs_size, "128m");
        assert_eq!(cfg.sandbox_disk_limit_mb, 1024);
        assert_eq!(cfg.sandbox_preview_network, "atoms-preview");
        assert!(cfg.sandbox_npm_ignore_scripts);
        assert_eq!(cfg.agui_endpoint, "http://127.0.0.1:8080/api/ag-ui/");
        assert_eq!(cfg.frontend_dist, "/srv/atoms/dist");
        assert_eq!(cfg.api_token.as_deref(), Some("secret-token"));
        assert_eq!(cfg.rate_limit_per_minute, 60);
        assert_eq!(cfg.trusted_proxies.len(), 2);
        assert!(cfg.trusted_proxies[0].matches("127.0.0.1".parse().unwrap()));
        assert!(cfg.trusted_proxies[1].matches("10.9.8.7".parse().unwrap()));
        assert_eq!(cfg.max_active_runs, 4);
        assert_eq!(cfg.max_concurrent_sandbox_tasks, 8);
        assert_eq!(cfg.max_parallel_subagents, 6);
    }

    #[test]
    fn concurrency_limits_default_to_zero_and_invalid_values_fall_back() {
        let cfg = config_from(&[]);
        assert_eq!(cfg.max_active_runs, 0);
        assert_eq!(cfg.max_concurrent_sandbox_tasks, 0);

        for (key, value) in [
            ("MAX_ACTIVE_RUNS", "lots"),
            ("MAX_ACTIVE_RUNS", "-1"),
            ("MAX_ACTIVE_RUNS", "1.5"),
            ("MAX_CONCURRENT_SANDBOX_TASKS", "many"),
            ("MAX_CONCURRENT_SANDBOX_TASKS", "-3"),
        ] {
            let cfg = config_from(&[(key, value)]);
            assert_eq!(
                cfg.max_active_runs, 0,
                "key={key} value={value} should fall back"
            );
            assert_eq!(
                cfg.max_concurrent_sandbox_tasks, 0,
                "key={key} value={value} should fall back"
            );
        }

        let cfg = config_from(&[
            ("MAX_ACTIVE_RUNS", "2"),
            ("MAX_CONCURRENT_SANDBOX_TASKS", "5"),
        ]);
        assert_eq!(cfg.max_active_runs, 2);
        assert_eq!(cfg.max_concurrent_sandbox_tasks, 5);
    }

    #[test]
    fn trusted_proxies_parse_ips_and_ipv4_cidrs_and_ignore_invalid_entries() {
        assert!(config_from(&[]).trusted_proxies.is_empty());
        assert!(
            config_from(&[("TRUSTED_PROXIES", "  , , ")])
                .trusted_proxies
                .is_empty()
        );

        let cfg = config_from(&[(
            "TRUSTED_PROXIES",
            " 127.0.0.1, 10.0.0.0/8, not-an-ip, 192.168.1.0/33, 2001:db8::1, 172.16.0.0/12, ",
        )]);
        let proxies = &cfg.trusted_proxies;
        assert_eq!(proxies.len(), 4);
        let matches = |ip: &str| {
            let ip: IpAddr = ip.parse().expect("valid ip");
            proxies.iter().any(|proxy| proxy.matches(ip))
        };
        assert!(matches("127.0.0.1"));
        assert!(!matches("127.0.0.2"));
        assert!(matches("10.1.2.3"));
        assert!(matches("10.255.255.255"));
        assert!(!matches("11.0.0.1"));
        assert!(matches("172.16.5.4"));
        assert!(!matches("172.32.0.1"));
        assert!(matches("2001:db8::1"));
        assert!(!matches("2001:db8::2"));
        assert!(matches("::ffff:127.0.0.1"));
    }

    #[test]
    fn trusted_proxy_cidr_boundaries_and_invalid_forms() {
        let any_v4 = TrustedProxy::parse("0.0.0.0/0").expect("parse /0");
        assert!(any_v4.matches("203.0.113.9".parse().unwrap()));
        assert!(!any_v4.matches("2001:db8::1".parse().unwrap()));

        let single = TrustedProxy::parse("192.0.2.7/32").expect("parse /32");
        assert!(single.matches("192.0.2.7".parse().unwrap()));
        assert!(!single.matches("192.0.2.8".parse().unwrap()));

        // IPv6 CIDR 不支持，作为非法条目忽略
        assert!(TrustedProxy::parse("2001:db8::/32").is_none());
        assert!(TrustedProxy::parse("10.0.0.0/-1").is_none());
        assert!(TrustedProxy::parse("10.0.0.0/").is_none());
        assert!(TrustedProxy::parse("not-an-ip").is_none());
        assert!(TrustedProxy::parse("   ").is_none());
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
    fn auth_env_defaults_and_parsing_rules() {
        let cfg = config_from(&[]);
        assert!(!cfg.auth_enabled);
        assert_eq!(cfg.admin_username, "admin");
        assert!(cfg.admin_password.is_none());
        assert!(cfg.admin_password_hash.is_none());
        assert_eq!(cfg.auth_session_ttl_hours, 12);
        assert!(cfg.auth_cookie_secure.is_none());

        let cfg = config_from(&[
            ("AUTH_ENABLED", "TRUE"),
            ("ADMIN_USERNAME", "  root  "),
            ("ADMIN_PASSWORD", "  Secret-Password-1!  "),
            (
                "ADMIN_PASSWORD_HASH",
                "  $argon2id$v=19$m=65536,t=3,p=1$abc$def  ",
            ),
            ("AUTH_SESSION_TTL_HOURS", "24"),
            ("AUTH_COOKIE_SECURE", "1"),
        ]);
        assert!(cfg.auth_enabled);
        assert_eq!(cfg.admin_username, "root");
        assert_eq!(cfg.admin_password.as_deref(), Some("Secret-Password-1!"));
        assert_eq!(
            cfg.admin_password_hash.as_deref(),
            Some("$argon2id$v=19$m=65536,t=3,p=1$abc$def")
        );
        assert_eq!(cfg.auth_session_ttl_hours, 24);
        assert_eq!(cfg.auth_cookie_secure, Some(true));

        for raw in ["0", "false", "off"] {
            assert_eq!(
                config_from(&[("AUTH_COOKIE_SECURE", raw)]).auth_cookie_secure,
                Some(false)
            );
        }
        assert_eq!(
            config_from(&[("AUTH_COOKIE_SECURE", "auto")]).auth_cookie_secure,
            None
        );
        // 有效值夹紧到 1..=168，非法值回退默认 12
        assert_eq!(
            config_from(&[("AUTH_SESSION_TTL_HOURS", "9999")]).auth_session_ttl_hours,
            168
        );
        assert_eq!(
            config_from(&[("AUTH_SESSION_TTL_HOURS", "0")]).auth_session_ttl_hours,
            12
        );
        assert_eq!(
            config_from(&[("AUTH_SESSION_TTL_HOURS", "-5")]).auth_session_ttl_hours,
            12
        );
        let blank = config_from(&[
            ("ADMIN_PASSWORD", "   "),
            ("ADMIN_PASSWORD_HASH", "  "),
            ("ADMIN_USERNAME", "   "),
            ("AUTH_COOKIE_SECURE", "  "),
        ]);
        assert!(blank.admin_password.is_none());
        assert!(blank.admin_password_hash.is_none());
        assert_eq!(blank.admin_username, "admin");
        assert!(blank.auth_cookie_secure.is_none());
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
    fn sandbox_read_only_root_defaults_true_and_accepts_false_tokens() {
        for token in ["0", "false", "FALSE", "no", "Off", " off "] {
            assert!(
                !config_from(&[("SANDBOX_READ_ONLY_ROOT", token)]).sandbox_read_only_root,
                "token={token}"
            );
        }
        for token in ["1", "true", "yes", "on", "anything"] {
            assert!(
                config_from(&[("SANDBOX_READ_ONLY_ROOT", token)]).sandbox_read_only_root,
                "token={token}"
            );
        }
    }

    #[test]
    fn sandbox_npm_ignore_scripts_fails_closed_and_accepts_false_tokens() {
        for token in [
            "1", "true", "TRUE", "yes", "On", " on ", " ", "maybe", "ture",
        ] {
            assert!(
                config_from(&[("SANDBOX_NPM_IGNORE_SCRIPTS", token)]).sandbox_npm_ignore_scripts,
                "token={token}"
            );
        }
        for token in ["0", "false", "FALSE", "no", "off"] {
            assert!(
                !config_from(&[("SANDBOX_NPM_IGNORE_SCRIPTS", token)]).sandbox_npm_ignore_scripts,
                "token={token}"
            );
        }
    }

    #[test]
    fn sandbox_disk_limit_zero_disables_and_invalid_falls_back() {
        assert_eq!(
            config_from(&[("SANDBOX_DISK_LIMIT_MB", "0")]).sandbox_disk_limit_mb,
            0
        );
        assert_eq!(
            config_from(&[("SANDBOX_DISK_LIMIT_MB", " 2048 ")]).sandbox_disk_limit_mb,
            2048
        );
        assert_eq!(
            config_from(&[("SANDBOX_DISK_LIMIT_MB", "lots")]).sandbox_disk_limit_mb,
            512
        );
        assert_eq!(
            config_from(&[("SANDBOX_DISK_LIMIT_MB", "-1")]).sandbox_disk_limit_mb,
            512
        );
    }

    #[test]
    fn invalid_numbers_fall_back_to_defaults() {
        let cfg = config_from(&[
            ("PORT", "not-a-number"),
            ("DEMO_DELAY_MS", "fast"),
            ("SANDBOX_TIMEOUT_MS", "-1"),
            ("RATE_LIMIT_PER_MINUTE", "often"),
            ("MAX_ACTIVE_RUNS", "many"),
            ("MAX_CONCURRENT_SANDBOX_TASKS", "lots"),
        ]);
        assert_eq!(cfg.port, 8080);
        assert_eq!(cfg.demo_delay_ms, 30);
        assert_eq!(cfg.sandbox_timeout_ms, 20_000);
        assert_eq!(cfg.rate_limit_per_minute, 0);
        assert_eq!(cfg.max_active_runs, 0);
        assert_eq!(cfg.max_concurrent_sandbox_tasks, 0);
    }
    #[test]
    fn llm_budget_env_defaults_zero_and_invalid_values_fall_back() {
        let cfg = config_from(&[]);
        assert_eq!(cfg.llm_budget_tokens, 0);
        assert_eq!(cfg.llm_budget_cost_usd, 0.0);

        let blank = config_from(&[("LLM_BUDGET_TOKENS", "  "), ("LLM_BUDGET_COST_USD", "   ")]);
        assert_eq!(blank.llm_budget_tokens, 0);
        assert_eq!(blank.llm_budget_cost_usd, 0.0);

        for (key, value) in [
            ("LLM_BUDGET_TOKENS", "lots"),
            ("LLM_BUDGET_TOKENS", "-1"),
            ("LLM_BUDGET_TOKENS", "1.5"),
            ("LLM_BUDGET_COST_USD", "nan"),
            ("LLM_BUDGET_COST_USD", "inf"),
            ("LLM_BUDGET_COST_USD", "-0.5"),
            ("LLM_BUDGET_COST_USD", "expensive"),
        ] {
            let cfg = config_from(&[(key, value)]);
            assert_eq!(cfg.llm_budget_tokens, 0, "key={key} value={value}");
            assert_eq!(cfg.llm_budget_cost_usd, 0.0, "key={key} value={value}");
        }

        let zero = config_from(&[("LLM_BUDGET_TOKENS", "0"), ("LLM_BUDGET_COST_USD", "0")]);
        assert_eq!(zero.llm_budget_tokens, 0);
        assert_eq!(zero.llm_budget_cost_usd, 0.0);

        let custom = config_from(&[
            ("LLM_BUDGET_TOKENS", " 12345 "),
            ("LLM_BUDGET_COST_USD", " 0.75 "),
        ]);
        assert_eq!(custom.llm_budget_tokens, 12_345);
        assert_eq!(custom.llm_budget_cost_usd, 0.75);
    }

    #[test]
    fn max_parallel_subagents_bounds_and_fallbacks() {
        assert_eq!(
            config_from(&[]).max_parallel_subagents,
            DEFAULT_MAX_PARALLEL_SUBAGENTS
        );
        for raw in ["0", "-1", "lots", "1.5", ""] {
            assert_eq!(
                config_from(&[("MAX_PARALLEL_SUBAGENTS", raw)]).max_parallel_subagents,
                DEFAULT_MAX_PARALLEL_SUBAGENTS,
                "raw={raw} should fall back to default"
            );
        }
        assert_eq!(
            config_from(&[("MAX_PARALLEL_SUBAGENTS", "1")]).max_parallel_subagents,
            1
        );
        assert_eq!(
            config_from(&[("MAX_PARALLEL_SUBAGENTS", "3")]).max_parallel_subagents,
            3
        );
        assert_eq!(
            config_from(&[("MAX_PARALLEL_SUBAGENTS", "99")]).max_parallel_subagents,
            MAX_PARALLEL_SUBAGENTS
        );
    }

    #[test]
    fn context_governance_env_defaults_and_safe_parse() {
        let cfg = config_from(&[]);
        assert_eq!(cfg.context_summary_max_chars, 1200);
        assert_eq!(cfg.context_summary_trigger_chars, 6000);
        assert_eq!(cfg.context_recent_dialog_limit, 12);
        assert_eq!(cfg.context_recent_task_limit, 6);
        assert_eq!(cfg.context_file_top_k, 4);
        assert_eq!(cfg.context_file_excerpt_chars, 500);

        let invalid = config_from(&[
            ("CONTEXT_SUMMARY_MAX_CHARS", "bad"),
            ("CONTEXT_SUMMARY_TRIGGER_CHARS", "-1"),
            ("CONTEXT_RECENT_DIALOG_LIMIT", " "),
            ("CONTEXT_RECENT_TASK_LIMIT", "x"),
            ("CONTEXT_FILE_TOP_K", "nan"),
            ("CONTEXT_FILE_EXCERPT_CHARS", "0.5"),
        ]);
        assert_eq!(invalid.context_summary_max_chars, 1200);
        assert_eq!(invalid.context_summary_trigger_chars, 6000);
        assert_eq!(invalid.context_recent_dialog_limit, 12);
        assert_eq!(invalid.context_recent_task_limit, 6);
        assert_eq!(invalid.context_file_top_k, 4);
        assert_eq!(invalid.context_file_excerpt_chars, 500);

        let custom = config_from(&[
            ("CONTEXT_SUMMARY_MAX_CHARS", " 800 "),
            ("CONTEXT_SUMMARY_TRIGGER_CHARS", "3000"),
            ("CONTEXT_RECENT_DIALOG_LIMIT", "8"),
            ("CONTEXT_RECENT_TASK_LIMIT", "3"),
            ("CONTEXT_FILE_TOP_K", "2"),
            ("CONTEXT_FILE_EXCERPT_CHARS", "200"),
        ]);
        assert_eq!(custom.context_summary_max_chars, 800);
        assert_eq!(custom.context_summary_trigger_chars, 3000);
        assert_eq!(custom.context_recent_dialog_limit, 8);
        assert_eq!(custom.context_recent_task_limit, 3);
        assert_eq!(custom.context_file_top_k, 2);
        assert_eq!(custom.context_file_excerpt_chars, 200);
    }

    #[test]
    fn role_models_default_to_primary_and_can_be_overridden_per_role() {
        let cfg = config_from(&[("LLM_MODEL", "main-model")]);
        assert!(cfg.llm_role_models.is_empty());
        for role in ["lead", "research", "writer", "coder", "reviewer", "unknown"] {
            assert_eq!(cfg.model_for_role(role), "main-model", "role={role}");
        }

        let cfg = config_from(&[
            ("LLM_MODEL", "main-model"),
            ("LLM_MODEL_LEAD", " lead-model "),
            ("LLM_MODEL_RESEARCH", "research-model"),
            ("LLM_MODEL_WRITER", "   "),
            ("LLM_MODEL_CODER", "coder-model"),
            ("LLM_MODEL_REVIEWER", "reviewer-model"),
        ]);
        assert_eq!(cfg.model_for_role("lead"), "lead-model");
        assert_eq!(cfg.model_for_role("research"), "research-model");
        // 空白值不写入覆盖表，回退主模型
        assert!(!cfg.llm_role_models.contains_key("writer"));
        assert_eq!(cfg.model_for_role("writer"), "main-model");
        assert_eq!(cfg.model_for_role("coder"), "coder-model");
        assert_eq!(cfg.model_for_role("reviewer"), "reviewer-model");
        assert_eq!(cfg.model_for_role("unknown"), "main-model");

        let cfg = config_from(&[("LLM_MODEL_LEAD", "lead-only")]);
        assert_eq!(cfg.model_for_role("lead"), "lead-only");
        assert_eq!(cfg.model_for_role("coder"), "gpt-4o-mini");
    }
}
