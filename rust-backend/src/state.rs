use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Instant;

use adk_rust::prelude::Llm;
use sqlx::SqlitePool;

use crate::auth::AuthRuntime;
use crate::config::Config;
use crate::preview::PreviewStatus;
use crate::sandbox::Runtime;

/// `PRAGMA quick_check` 结果缓存条目（绑定当前 `AppState` 的数据库连接池）。
#[derive(Clone, Copy)]
pub struct QuickCheckCache {
    pub checked_at: Instant,
    pub db_ok: bool,
}

/// 全局共享状态：SQLite 连接池 + 运行时配置 + 可选的真实模型客户端 + 沙箱运行时。
#[derive(Clone)]
pub struct AppState {
    pub pool: SqlitePool,
    pub config: Arc<Config>,
    /// `Some` 表示真实模型已就绪；`None` 使用内置演示编排。
    pub llm: Option<Arc<dyn Llm>>,
    /// 检测到的容器运行时（`podman` / `docker` / `simulated`）。
    pub runtime: Runtime,
    /// 会话预览状态（building / ready / failed）；磁盘 `preview.json` 作为重启后的回退。
    pub previews: Arc<Mutex<HashMap<String, PreviewStatus>>>,
    /// 健康检查 `PRAGMA quick_check` 短 TTL 缓存；锁只保护缓存读写，不跨数据库查询持有。
    pub health_check: Arc<tokio::sync::Mutex<Option<QuickCheckCache>>>,
    /// 服务实例启动时间，用于 `/api/metrics` 计算运行时长。
    pub started_at: Instant,
    /// 管理员登录认证运行时：凭据校验、登录限流与会话 Cookie 校验共享同一实例。
    pub auth: Arc<AuthRuntime>,
}

impl AppState {
    pub fn new(
        pool: SqlitePool,
        config: Config,
        llm: Option<Arc<dyn Llm>>,
        runtime: Runtime,
    ) -> Self {
        let auth = Arc::new(AuthRuntime::from_config(&config, pool.clone()));
        Self {
            pool,
            config: Arc::new(config),
            llm,
            runtime,
            previews: Arc::new(Mutex::new(HashMap::new())),
            health_check: Arc::new(tokio::sync::Mutex::new(None)),
            started_at: Instant::now(),
            auth,
        }
    }
}
