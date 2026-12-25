use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use adk_rust::prelude::Llm;
use sqlx::SqlitePool;

use crate::config::Config;
use crate::preview::PreviewStatus;
use crate::sandbox::Runtime;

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
}

impl AppState {
    pub fn new(
        pool: SqlitePool,
        config: Config,
        llm: Option<Arc<dyn Llm>>,
        runtime: Runtime,
    ) -> Self {
        Self {
            pool,
            config: Arc::new(config),
            llm,
            runtime,
            previews: Arc::new(Mutex::new(HashMap::new())),
        }
    }
}
