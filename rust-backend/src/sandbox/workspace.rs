//! 会话级工作目录与锁：会话互斥锁与沙箱目录清理。
//!
//! 说明：从 `sandbox.rs` 拆出，保留原有实现与行为不变。

use std::collections::HashMap;
use std::sync::{Arc, Mutex, OnceLock, Weak};
use std::time::Duration;

use tokio::sync::Notify;

use crate::config::Config;

use super::container::{host_npm_cache_dir, host_workdir};

fn session_locks() -> &'static Mutex<HashMap<String, Weak<tokio::sync::Mutex<()>>>> {
    static LOCKS: OnceLock<Mutex<HashMap<String, Weak<tokio::sync::Mutex<()>>>>> = OnceLock::new();
    LOCKS.get_or_init(|| Mutex::new(HashMap::new()))
}

/// 获取会话级互斥锁：同一会话的容器准备、预览构建与运行/终端命令串行执行，避免互相 `rm -f` 重建容器。
///
/// 全局表只保存 `Weak` 引用：会话没有等待者 / 持有者时锁对象会被释放，并在后续获取时顺带清理失效条目，
/// 避免会话 id 在长期运行进程中无界累积。
pub async fn acquire_session_lock(session_id: &str) -> tokio::sync::OwnedMutexGuard<()> {
    let lock = {
        let mut map = session_locks().lock().unwrap_or_else(|e| e.into_inner());
        // 清理已失效条目（strong_count == 0）；已有强引用时保留条目，等待者会升级到同一把锁。
        map.retain(|_, weak| weak.strong_count() > 0);
        if let Some(existing) = map.get(session_id).and_then(Weak::upgrade) {
            existing
        } else {
            let lock = Arc::new(tokio::sync::Mutex::new(()));
            map.insert(session_id.to_string(), Arc::downgrade(&lock));
            lock
        }
    };
    lock.lock_owned().await
}

// ===================== Sandbox background task tracking =====================

/// 在途沙箱后台任务（run / terminal / 预览构建）计数、关闭闸门与通知。
#[derive(Default)]
struct BackgroundTaskState {
    active: usize,
    shutting_down: bool,
}

#[derive(Default)]
struct BackgroundTasks {
    state: Mutex<BackgroundTaskState>,
    notify: Notify,
}

/// 登记沙箱后台任务失败的原因（调用方据此区分 503 与 429）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BackgroundTaskError {
    /// 服务正在关闭，闸门已关闭（优先于上限判定）。
    ShuttingDown,
    /// 当前在途后台任务数已达配置上限。
    Busy,
}

impl BackgroundTasks {
    /// 关闭闸门：此后登记的守卫一律被拒绝，与计数共享同一把锁避免检查与登记竞态。
    fn begin_shutdown(&self) {
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        state.shutting_down = true;
    }

    fn track(self: &Arc<Self>, limit: usize) -> Result<BackgroundTaskGuard, BackgroundTaskError> {
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if state.shutting_down {
            return Err(BackgroundTaskError::ShuttingDown);
        }
        if limit > 0 && state.active >= limit {
            return Err(BackgroundTaskError::Busy);
        }
        state.active += 1;
        Ok(BackgroundTaskGuard {
            tasks: Arc::clone(self),
        })
    }

    fn active_count(&self) -> usize {
        self.state.lock().unwrap_or_else(|e| e.into_inner()).active
    }

    async fn wait(self: &Arc<Self>, timeout: Duration) -> bool {
        let deadline = tokio::time::Instant::now() + timeout;
        loop {
            // 先注册等待者再读取计数，避免读取后任务恰好结束导致通知丢失。
            let wait = self.notify.notified();
            tokio::pin!(wait);
            let _ = wait.as_mut().enable();
            if self.state.lock().unwrap_or_else(|e| e.into_inner()).active == 0 {
                return true;
            }
            let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
            if remaining.is_zero() {
                return false;
            }
            if tokio::time::timeout(remaining, wait).await.is_err() {
                return self.state.lock().unwrap_or_else(|e| e.into_inner()).active == 0;
            }
        }
    }
}

fn background_tasks() -> &'static Arc<BackgroundTasks> {
    static TASKS: OnceLock<Arc<BackgroundTasks>> = OnceLock::new();
    TASKS.get_or_init(|| Arc::new(BackgroundTasks::default()))
}

/// 在途后台任务守卫（RAII）：创建时计数 +1，Drop 时计数 -1 并唤醒等待退出收尾的一方。
pub struct BackgroundTaskGuard {
    tasks: Arc<BackgroundTasks>,
}

/// 登记一个在途沙箱后台任务（无并发上限，兼容旧调用）；服务正在关闭时返回 `None`。
pub fn track_background_task() -> Option<BackgroundTaskGuard> {
    track_background_task_with_limit(0).ok()
}

/// 登记一个在途沙箱后台任务并应用并发上限：`limit = 0` 表示不限制；
/// 关闭闸门返回 [`BackgroundTaskError::ShuttingDown`]，超过上限返回 [`BackgroundTaskError::Busy`]。
pub fn track_background_task_with_limit(
    limit: usize,
) -> Result<BackgroundTaskGuard, BackgroundTaskError> {
    background_tasks().track(limit)
}

/// 当前在途沙箱后台任务数量（供 `/api/metrics` 与测试查询）。
pub fn background_task_count() -> usize {
    background_tasks().active_count()
}

impl Drop for BackgroundTaskGuard {
    fn drop(&mut self) {
        let mut state = self.tasks.state.lock().unwrap_or_else(|e| e.into_inner());
        debug_assert!(state.active > 0, "background task counter underflow");
        state.active = state.active.saturating_sub(1);
        drop(state);
        self.tasks.notify.notify_waiters();
    }
}

/// 关闭后台任务闸门（优雅退出时在等待前调用），阻止新任务在退出等待期间登记。
pub fn begin_background_shutdown() {
    background_tasks().begin_shutdown();
}

/// 等待所有在途沙箱后台任务结束（最多 `timeout`）；全部结束返回 true，超时返回 false。
pub async fn wait_for_background_tasks(timeout: Duration) -> bool {
    background_tasks().wait(timeout).await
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
    let workdir_root = target
        .parent()
        .map(std::path::Path::to_path_buf)
        .unwrap_or_else(|| target.clone());
    if let Err(err) = crate::safe_fs::remove_entry_under(&workdir_root, &target) {
        failures.push(format!("工作目录 {}：{err}", target.display()));
    }
    // 同步清理会话级 npm 缓存目录，避免长期运行后缓存目录累积。
    if let Some(cache_dir) = host_npm_cache_dir(config, session_id) {
        let cache_path = std::path::Path::new(&cache_dir);
        let cache_root = cache_path
            .parent()
            .map(std::path::Path::to_path_buf)
            .unwrap_or_else(|| cache_path.to_path_buf());
        if let Err(err) = crate::safe_fs::remove_entry_under(&cache_root, cache_path) {
            failures.push(format!("npm 缓存目录 {cache_dir}：{err}"));
        }
    }
    // 清理会话产物清单，避免删除会话后残留元数据。
    let manifest = crate::sandbox::manifest_path(config, session_id);
    let manifest_root = manifest
        .parent()
        .and_then(|p| p.parent())
        .map(std::path::Path::to_path_buf)
        .unwrap_or_else(|| std::path::PathBuf::from(&config.sandbox_workdir));
    if let Err(err) = crate::safe_fs::remove_entry_under(&manifest_root, &manifest) {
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

#[cfg(test)]
mod tests {
    use super::*;

    fn weak_for(session_id: &str) -> Option<Weak<tokio::sync::Mutex<()>>> {
        let map = session_locks().lock().unwrap_or_else(|e| e.into_inner());
        map.get(session_id).cloned()
    }

    #[tokio::test]
    async fn session_lock_weak_entry_is_released_and_reclaimed() {
        let sid = "lock_weak_cleanup_a";
        let other = "lock_weak_cleanup_b";
        let guard = acquire_session_lock(sid).await;
        let weak = weak_for(sid).expect("lock entry should exist while held");
        assert!(weak.strong_count() >= 1);
        assert!(weak.upgrade().is_some());

        // 同会话等待者与持有者共享同一 Arc；未释放前等待者阻塞，而其他会话不受影响。
        let waiter_sid = sid.to_string();
        let waiter = tokio::spawn(async move { acquire_session_lock(&waiter_sid).await });
        let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
        while weak.strong_count() < 2 {
            assert!(
                tokio::time::Instant::now() < deadline,
                "waiter should attempt to acquire the shared lock"
            );
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        assert!(
            !waiter.is_finished(),
            "same session waiter must block while lock is held"
        );
        let other_guard =
            tokio::time::timeout(Duration::from_millis(100), acquire_session_lock(other))
                .await
                .expect("different sessions should not block each other");
        drop(other_guard);

        drop(guard);
        let waiter_guard = waiter.await.expect("waiter should finish after release");
        drop(waiter_guard);

        // 释放后全局表不再持有强引用（仅剩 Weak，upgrade 失败）。
        assert_eq!(weak.strong_count(), 0, "no strong reference should remain");
        assert!(weak.upgrade().is_none());

        // 下一次获取锁时清理已失效条目。
        let trigger = acquire_session_lock("lock_weak_cleanup_trigger").await;
        assert!(
            weak_for(sid).is_none(),
            "stale weak entry should be reclaimed"
        );
        assert!(
            weak_for(other).is_none(),
            "stale weak entry should be reclaimed"
        );
        drop(trigger);
    }

    #[tokio::test]
    async fn session_lock_serializes_same_session_and_reacquires_after_drop() {
        let sid = "lock_behavior_same";
        let first = acquire_session_lock(sid).await;
        let blocked =
            tokio::time::timeout(Duration::from_millis(60), acquire_session_lock(sid)).await;
        assert!(blocked.is_err(), "same session must wait for the held lock");
        drop(first);
        let reacquired =
            tokio::time::timeout(Duration::from_millis(100), acquire_session_lock(sid)).await;
        assert!(reacquired.is_ok(), "lock should be available after release");
    }

    #[tokio::test]
    async fn background_task_gate_rejects_new_tasks_after_shutdown_and_waits_for_inflight() {
        // 使用局部实例测试，避免污染进程级全局闸门影响并行单测。
        let tasks = Arc::new(BackgroundTasks::default());
        let guard = tasks
            .track(0)
            .expect("tracking should succeed before shutdown");
        tasks.begin_shutdown();
        assert_eq!(
            tasks.track(0).err(),
            Some(BackgroundTaskError::ShuttingDown),
            "new background tasks must be rejected once shutdown begins"
        );
        assert!(
            !tasks.wait(Duration::from_millis(20)).await,
            "in-flight guard must keep shutdown waiting"
        );
        drop(guard);
        let started = tokio::time::Instant::now();
        assert!(
            tasks.wait(Duration::from_secs(5)).await,
            "wait should complete once the tracked task finishes"
        );
        assert!(
            started.elapsed() < Duration::from_secs(1),
            "dropping the last guard must wake the waiter immediately"
        );
    }

    #[test]
    fn background_task_limit_returns_busy_and_zero_is_unlimited() {
        let tasks = Arc::new(BackgroundTasks::default());
        assert_eq!(tasks.active_count(), 0);

        // limit = 0 不限流：可同时登记多个任务。
        let unlimited_a = tasks.track(0).expect("unlimited track a");
        let unlimited_b = tasks.track(0).expect("unlimited track b");
        assert_eq!(tasks.active_count(), 2);
        drop(unlimited_a);
        drop(unlimited_b);
        assert_eq!(tasks.active_count(), 0);

        // limit = 2：前两个成功，第三个返回 Busy 且计数不增加。
        let first = tasks.track(2).expect("first within limit");
        let second = tasks.track(2).expect("second within limit");
        assert_eq!(tasks.active_count(), 2);
        assert_eq!(tasks.track(2).err(), Some(BackgroundTaskError::Busy));
        assert_eq!(tasks.active_count(), 2, "rejected task must not be counted");

        // 释放一个后可重新登记。
        drop(first);
        assert_eq!(tasks.active_count(), 1);
        let third = tasks.track(2).expect("slot freed after drop");
        assert_eq!(tasks.active_count(), 2);
        drop(second);
        drop(third);
        assert_eq!(tasks.active_count(), 0);
    }

    #[test]
    fn background_task_shutdown_takes_precedence_over_busy() {
        let tasks = Arc::new(BackgroundTasks::default());
        let guard = tasks.track(1).expect("track within limit");
        // 达到上限时返回 Busy；关闭闸门后即使仍满额也优先返回 ShuttingDown。
        assert_eq!(tasks.track(1).err(), Some(BackgroundTaskError::Busy));
        tasks.begin_shutdown();
        assert_eq!(
            tasks.track(1).err(),
            Some(BackgroundTaskError::ShuttingDown)
        );
        drop(guard);
        assert_eq!(
            tasks.track(1).err(),
            Some(BackgroundTaskError::ShuttingDown),
            "shutdown gate must remain closed after tasks drain"
        );
    }
}
