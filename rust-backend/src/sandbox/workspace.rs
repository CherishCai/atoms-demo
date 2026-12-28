//! 会话级工作目录与锁：会话互斥锁与沙箱目录清理。
//!
//! 说明：从 `sandbox.rs` 拆出，保留原有实现与行为不变。

use std::collections::HashMap;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use crate::config::Config;

use super::container::{host_npm_cache_dir, host_workdir};

fn session_locks() -> &'static Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>> {
    static LOCKS: OnceLock<Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>> = OnceLock::new();
    LOCKS.get_or_init(|| Mutex::new(HashMap::new()))
}

/// 获取会话级互斥锁：同一会话的容器准备、预览构建与运行/终端命令串行执行，避免互相 `rm -f` 重建容器。
pub async fn acquire_session_lock(session_id: &str) -> tokio::sync::OwnedMutexGuard<()> {
    let lock = {
        let mut map = session_locks().lock().unwrap_or_else(|e| e.into_inner());
        map.entry(session_id.to_string())
            .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(())))
            .clone()
    };
    lock.lock_owned().await
}

/// 在限时内尝试获取会话锁；超时返回 None（用于删除等需要快速失败的操作）。
pub async fn try_acquire_session_lock(
    session_id: &str,
    timeout: Duration,
) -> Option<tokio::sync::OwnedMutexGuard<()>> {
    tokio::time::timeout(timeout, acquire_session_lock(session_id))
        .await
        .ok()
}

/// 清理会话在宿主机上的沙箱与预览目录（含 `.preview` 与 node_modules）；非法会话 id 直接跳过。
///
/// 目标不存在视为清理完成；任一目录删除失败时返回汇总错误信息供调用方记录日志。
pub fn remove_session_workdir(config: &Config, session_id: &str) -> Result<(), String> {
    if session_id.is_empty()
        || session_id == "."
        || session_id == ".."
        || session_id.contains('/')
        || session_id.contains('\\')
    {
        return Ok(());
    }
    let mut failures = Vec::new();
    let target = std::path::PathBuf::from(host_workdir(config, session_id));
    if let Err(err) = crate::safe_fs::remove_entry_no_follow(&target) {
        failures.push(format!("工作目录 {}：{err}", target.display()));
    }
    // 同步清理会话级 npm 缓存目录，避免长期运行后缓存目录累积。
    if let Some(cache_dir) = host_npm_cache_dir(config, session_id)
        && let Err(err) = crate::safe_fs::remove_entry_no_follow(std::path::Path::new(&cache_dir))
    {
        failures.push(format!("npm 缓存目录 {cache_dir}：{err}"));
    }
    // 清理会话产物清单，避免删除会话后残留元数据。
    let manifest = crate::sandbox::manifest_path(config, session_id);
    if let Err(err) = crate::safe_fs::remove_entry_no_follow(&manifest) {
        failures.push(format!("产物清单 {}：{err}", manifest.display()));
    }
    if failures.is_empty() {
        Ok(())
    } else {
        Err(format!(
            "清理会话 {session_id} 目录失败：{}",
            failures.join("；")
        ))
    }
}

/// 异步清理会话在宿主机上的沙箱与预览目录：把完整同步删除操作移到 blocking 线程池，
/// 避免递归删除 node_modules 等大目录时阻塞 tokio worker。
pub async fn remove_session_workdir_async(config: &Config, session_id: &str) -> Result<(), String> {
    let config = config.clone();
    let session_id = session_id.to_string();
    tokio::task::spawn_blocking(move || remove_session_workdir(&config, &session_id))
        .await
        .map_err(|err| format!("清理会话工作目录任务失败：{err}"))?
}
