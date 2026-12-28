use std::str::FromStr;
use std::time::Duration;

use sqlx::SqlitePool;
use sqlx::sqlite::{SqliteConnectOptions, SqliteJournalMode, SqlitePoolOptions, SqliteSynchronous};

use crate::config::Config;
use crate::error::AppError;

/// Unix 下收紧数据目录 / 数据库文件权限，避免同机其他用户读取会话与产物数据。
#[cfg(unix)]
fn restrict_permissions(path: &std::path::Path, mode: u32) {
    use std::os::unix::fs::PermissionsExt;
    if let Ok(meta) = std::fs::metadata(path) {
        let mut permissions = meta.permissions();
        permissions.set_mode(mode);
        let _ = std::fs::set_permissions(path, permissions);
    }
}

#[cfg(not(unix))]
fn restrict_permissions(_path: &std::path::Path, _mode: u32) {}

fn sqlite_file_path(url: &str) -> Option<&str> {
    let path = url.strip_prefix("sqlite://")?;
    if path == ":memory:" || path.starts_with("file:") || path.is_empty() {
        return None;
    }
    Some(path)
}

/// 打开（必要时创建）SQLite 数据库并执行 `migrations/` 下的迁移。
pub async fn init_pool(config: &Config) -> Result<SqlitePool, AppError> {
    let url = &config.database_url;

    // 本地文件库：确保父目录存在（sqlite::memory: 不需要）。
    if let Some(path) = sqlite_file_path(url)
        && let Some(parent) = std::path::Path::new(path).parent()
        && !parent.as_os_str().is_empty()
    {
        std::fs::create_dir_all(parent)
            .map_err(|e| AppError::internal(format!("create data dir: {e}")))?;
        restrict_permissions(parent, 0o700);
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

    if let Some(path) = sqlite_file_path(url) {
        restrict_permissions(std::path::Path::new(path), 0o600);
    }

    Ok(pool)
}
