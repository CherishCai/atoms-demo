use std::str::FromStr;
use std::time::Duration;

use sqlx::SqlitePool;
use sqlx::sqlite::{SqliteConnectOptions, SqliteJournalMode, SqlitePoolOptions, SqliteSynchronous};

use crate::config::Config;
use crate::error::AppError;

/// 打开（必要时创建）SQLite 数据库并执行 `migrations/` 下的迁移。
pub async fn init_pool(config: &Config) -> Result<SqlitePool, AppError> {
    let url = &config.database_url;

    // 本地文件库：确保父目录存在（sqlite::memory: 不需要）。
    if let Some(path) = url.strip_prefix("sqlite://")
        && path != ":memory:"
        && !path.starts_with("file:")
        && let Some(parent) = std::path::Path::new(path).parent()
        && !parent.as_os_str().is_empty()
    {
        std::fs::create_dir_all(parent)
            .map_err(|e| AppError::internal(format!("create data dir: {e}")))?;
    }

    let options = SqliteConnectOptions::from_str(url)
        .map_err(|e| AppError::internal(format!("invalid DATABASE_URL: {e}")))?
        .create_if_missing(true)
        .foreign_keys(true)
        .journal_mode(SqliteJournalMode::Wal)
        .busy_timeout(Duration::from_secs(5))
        .synchronous(SqliteSynchronous::Normal);

    let pool = SqlitePoolOptions::new()
        .max_connections(5)
        .connect_with(options)
        .await?;

    sqlx::migrate!("./migrations")
        .run(&pool)
        .await
        .map_err(|e| AppError::internal(format!("run migrations: {e}")))?;

    Ok(pool)
}
