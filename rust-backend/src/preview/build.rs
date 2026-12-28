use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use tokio::process::Command;

use crate::config::Config;
use crate::safe_fs;
use crate::sandbox::{self, Runtime};

use super::plan::{PreviewPlan, choose_plan, write_react_project};
use super::{
    BUILD_TIMEOUT, META_FILE, PreviewStatus, finish, persist_status_async, preview_root,
    react_app_dir, react_dist_dir, runtime_label, session_root, static_dir,
};

// ===================== 构建流程 =====================

/// 预览构建内 `npm install` 的公共参数：限制重试次数与单次请求超时，避免网络不可用时长时间挂起。
///
/// 风险边界说明：`npm install` 默认会执行依赖包的生命周期脚本（preinstall / install / postinstall），
/// `npm run build` 会执行模型生成的 `package.json` 中的 build 脚本；二者都在临时预览容器内运行。
/// 可将 `SANDBOX_NPM_IGNORE_SCRIPTS` 设为 true 追加 `--ignore-scripts` 禁用安装脚本（默认 false：
/// 强制禁用可能破坏 Vite / esbuild 原生二进制安装，且无容器环境无法验证构建）。隔离仍依赖容器能力裁剪、
/// 只读根文件系统与 tmpfs、网络隔离、构建超时、仅挂载会话工作目录以及构建结束立即销毁临时预览容器。
const NPM_INSTALL_FLAGS: &str = "--no-audit --no-fund --prefer-offline --loglevel=error --fetch-retries=1 --fetch-retry-mintimeout=500 --fetch-retry-maxtimeout=2000 --fetch-timeout=20000";
const LOG_TAIL_CHARS: usize = 6000;

/// 组合本次 `npm install` 使用的参数：`SANDBOX_NPM_IGNORE_SCRIPTS=true` 时追加 `--ignore-scripts`，
/// 否则保持既有参数不变。
pub(super) fn npm_install_flags(config: &Config) -> String {
    if config.sandbox_npm_ignore_scripts {
        format!("{NPM_INSTALL_FLAGS} --ignore-scripts")
    } else {
        NPM_INSTALL_FLAGS.to_string()
    }
}

fn truncate_log(log: &str) -> String {
    let count = log.chars().count();
    if count <= LOG_TAIL_CHARS {
        return log.to_string();
    }
    let tail: String = log.chars().skip(count - LOG_TAIL_CHARS).collect();
    format!("…（日志已截断，仅显示末尾 {LOG_TAIL_CHARS} 字符）\n{tail}")
}

/// 预览构建输出在宿主机侧保留的最大字节数；超限后继续排空管道但不累积，防止内存被打满。
const MAX_BUILD_OUTPUT_BYTES: usize = 256 * 1024;

pub(super) async fn read_capped<R: tokio::io::AsyncRead + Unpin>(
    mut reader: R,
    cap: usize,
) -> (Vec<u8>, bool) {
    let mut out = Vec::new();
    let mut buf = [0u8; 8192];
    let mut truncated = false;
    loop {
        match tokio::io::AsyncReadExt::read(&mut reader, &mut buf).await {
            Ok(0) => break,
            Ok(n) => {
                if out.len() + n <= cap {
                    out.extend_from_slice(&buf[..n]);
                } else {
                    truncated = true;
                    // 保留末尾内容（构建报错通常在最后），丢弃更早的部分。
                    let keep = n.min(cap);
                    let overflow = (out.len() + keep).saturating_sub(cap);
                    if overflow >= out.len() {
                        out.clear();
                    } else {
                        out.drain(..overflow);
                    }
                    out.extend_from_slice(&buf[n - keep..n]);
                }
            }
            Err(err) if err.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(_) => {
                truncated = true;
                break;
            }
        }
    }
    (out, truncated)
}

async fn run_in_container(
    runtime: Runtime,
    container: &str,
    command: &str,
    timeout: Duration,
) -> Result<(String, i64), String> {
    let mut cmd = Command::new(runtime.as_str());
    cmd.args(["exec", container, "sh", "-c", command])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    let mut child = cmd
        .spawn()
        .map_err(|e| format!("无法执行 {}：{e}", runtime.as_str()))?;
    let mut out_task = tokio::spawn(read_capped(
        child.stdout.take().expect("stdout piped"),
        MAX_BUILD_OUTPUT_BYTES,
    ));
    let mut err_task = tokio::spawn(read_capped(
        child.stderr.take().expect("stderr piped"),
        MAX_BUILD_OUTPUT_BYTES,
    ));
    let out_abort = out_task.abort_handle();
    let err_abort = err_task.abort_handle();
    let collect = async {
        let status = child.wait().await;
        let out = (&mut out_task).await.unwrap_or_default();
        let err = (&mut err_task).await.unwrap_or_default();
        (status, out, err)
    };
    // 超时覆盖子进程退出与管道读取完成（防止孙进程继承管道导致读取永久阻塞）。
    match tokio::time::timeout(timeout, collect).await {
        Ok((Ok(status), (stdout, out_truncated), (stderr, err_truncated))) => {
            let mut log = String::from_utf8_lossy(&stdout).to_string();
            let stderr = String::from_utf8_lossy(&stderr);
            if !stderr.trim().is_empty() {
                if !log.is_empty() && !log.ends_with('\n') {
                    log.push('\n');
                }
                log.push_str(&stderr);
            }
            if out_truncated || err_truncated {
                log.push_str(&format!(
                    "\n[构建输出超过 {} KB 上限，仅保留末尾内容]\n",
                    MAX_BUILD_OUTPUT_BYTES / 1024
                ));
            }
            Ok((log, status.code().unwrap_or(1) as i64))
        }
        Ok((Err(e), _, _)) => {
            let _ = child.kill().await;
            out_abort.abort();
            err_abort.abort();
            Err(format!("执行构建命令失败：{e}"))
        }
        Err(_) => {
            let _ = child.kill().await;
            let _ = tokio::time::timeout(Duration::from_secs(2), child.wait()).await;
            // 尽量回收已产生的输出再取消读取任务，让超时错误带上可诊断日志。
            let stdout = tokio::time::timeout(Duration::from_secs(2), &mut out_task)
                .await
                .ok()
                .and_then(|result| result.ok())
                .map(|(bytes, _)| String::from_utf8_lossy(&bytes).to_string())
                .unwrap_or_default();
            let stderr = tokio::time::timeout(Duration::from_secs(2), &mut err_task)
                .await
                .ok()
                .and_then(|result| result.ok())
                .map(|(bytes, _)| String::from_utf8_lossy(&bytes).to_string())
                .unwrap_or_default();
            out_abort.abort();
            err_abort.abort();
            let message = format!("预览构建超时（{} 秒）", timeout.as_secs());
            let mut log = stdout;
            if !stderr.trim().is_empty() {
                if !log.is_empty() && !log.ends_with('\n') {
                    log.push('\n');
                }
                log.push_str(&stderr);
            }
            if log.trim().is_empty() {
                Err(message)
            } else {
                Err(format!("{message}\n{}", truncate_log(&log)))
            }
        }
    }
}

/// 清理上一次构建的产物，但保留 `app/node_modules` 以复用 npm 缓存加速重建。
fn clean_old_outputs(config: &Config, session_id: &str) -> Result<(), String> {
    let base = session_root(config, session_id);
    let root = safe_fs::ensure_dir_within(&base, &preview_root(config, session_id))?;
    let _ = safe_fs::remove_entry_no_follow(&root.join("static"));
    // 仅保留 node_modules 以便复用缓存；任何被替换为符号链接的目录都会直接失败而不是越界写入。
    safe_fs::clear_dir_no_follow(&root.join("app"), &["node_modules"])?;
    let _ = safe_fs::remove_entry_no_follow(&root.join(META_FILE));
    Ok(())
}

fn shell_quote(value: &str) -> String {
    format!("'{}'", value.replace('\'', "'\\''"))
}

/// 把会话文件按原始相对路径写入 `.preview/app`（项目模式使用会话自带的工程文件）。
pub(super) fn write_project_files(
    config: &Config,
    session_id: &str,
    files: &[(String, String)],
) -> Result<(), String> {
    let base = session_root(config, session_id);
    let app_dir = react_app_dir(config, session_id);
    let normalized: Vec<String> = files
        .iter()
        .map(|(path, _)| sandbox::sandbox_rel_path(path))
        .collect();
    for ((_, content), rel) in files.iter().zip(normalized.iter()) {
        if sandbox::has_child_conflict(rel, &normalized) {
            tracing::warn!("会话 {session_id} 预览文件路径与目录冲突，跳过文件：{rel}");
            continue;
        }
        safe_fs::write_file_under(&base, &app_dir, rel, content.as_bytes())?;
    }
    Ok(())
}

async fn build_in_preview_container(
    config: &Config,
    runtime: Runtime,
    session_id: &str,
    files: &[(String, String)],
    image: &str,
    command: &str,
) -> Result<(String, i64), String> {
    let container =
        match sandbox::ensure_preview_container(config, runtime, session_id, files, image).await? {
            Some(container) => container,
            None => return Err("预览容器不可用（运行时未返回容器）".to_string()),
        };
    let result = run_in_container(runtime, &container, command, BUILD_TIMEOUT).await;
    // 预览构建需要临时开放网络；构建结束后立即销毁容器，避免常驻联网容器被后续命令复用。
    if let Err(err) = sandbox::remove_container(runtime, session_id).await {
        tracing::warn!("清理会话 {session_id} 预览构建容器失败：{err}");
    }
    result
}

/// 路径是普通文件且本身不是符号链接（仅应在 blocking 线程或测试中调用）。
fn is_regular_file(path: &Path) -> bool {
    std::fs::symlink_metadata(path)
        .map(|meta| meta.is_file() && !meta.file_type().is_symlink())
        .unwrap_or(false)
}

async fn is_regular_file_async(path: &Path) -> bool {
    tokio::fs::symlink_metadata(path)
        .await
        .map(|meta| meta.is_file() && !meta.file_type().is_symlink())
        .unwrap_or(false)
}

async fn detect_project_output(project_root: &Path) -> Option<PathBuf> {
    for name in ["dist", "build", "out"] {
        let dir = project_root.join(name);
        let is_dir = tokio::fs::symlink_metadata(&dir)
            .await
            .map(|meta| meta.is_dir() && !meta.file_type().is_symlink())
            .unwrap_or(false);
        if is_dir && is_regular_file_async(&dir.join("index.html")).await {
            return Some(dir);
        }
    }
    None
}

/// 是否 Vite 工程（package.json 依赖 / build 脚本提及 vite，或存在 `vite.config.*`）。
pub(super) fn is_vite_project(files: &[(String, String)], root: &str, package_path: &str) -> bool {
    if let Some((_, content)) = files
        .iter()
        .find(|(path, _)| sandbox::sandbox_rel_path(path) == package_path)
        && let Ok(value) = serde_json::from_str::<serde_json::Value>(content)
    {
        let has_dep = ["dependencies", "devDependencies"]
            .iter()
            .any(|key| value.get(*key).and_then(|deps| deps.get("vite")).is_some());
        let has_script = value
            .get("scripts")
            .and_then(|scripts| scripts.get("build"))
            .and_then(|build| build.as_str())
            .map(|build| build.contains("vite"))
            .unwrap_or(false);
        if has_dep || has_script {
            return true;
        }
    }
    let prefix = if root.is_empty() {
        "vite.config.".to_string()
    } else {
        format!("{root}/vite.config.")
    };
    files
        .iter()
        .any(|(path, _)| sandbox::sandbox_rel_path(path).starts_with(&prefix))
}

/// 执行一次预览构建并持久化最终状态。
pub async fn build_preview(
    config: &Config,
    runtime: Runtime,
    session_id: &str,
    files: &[(String, String)],
    image: &str,
) -> PreviewStatus {
    let status = build_preview_inner(config, runtime, session_id, files, image).await;
    persist_status_async(config, session_id, &status).await;
    status
}

/// 构建主体：清理旧产物 → 写入项目/模板/静态文件 →（Node 场景）启网容器内 `npm install && npm run build`。
async fn build_preview_inner(
    config: &Config,
    runtime: Runtime,
    session_id: &str,
    files: &[(String, String)],
    image: &str,
) -> PreviewStatus {
    let rt = runtime_label(runtime);
    let clean = {
        let config = config.clone();
        let session_id = session_id.to_string();
        tokio::task::spawn_blocking(move || clean_old_outputs(&config, &session_id))
            .await
            .unwrap_or_else(|err| Err(format!("清理旧预览产物任务失败：{err}")))
    };
    if let Err(err) = clean {
        return finish(
            config,
            session_id,
            PreviewStatus::failed(session_id, rt, err, String::new()),
        );
    }
    let Some(plan) = choose_plan(files) else {
        return finish(
            config,
            session_id,
            PreviewStatus::failed(
                session_id,
                rt,
                "未找到可预览的前端产物：需要带 build 脚本的 package.json 项目、.tsx / .jsx 组件或 .html 页面".to_string(),
                String::new(),
            ),
        );
    };

    match plan {
        PreviewPlan::Static { entry } => {
            let result = {
                let config = config.clone();
                let session_id = session_id.to_string();
                let files = files.to_vec();
                let entry = entry.clone();
                tokio::task::spawn_blocking(move || -> Result<String, String> {
                    let base = session_root(&config, &session_id);
                    let dir = static_dir(&config, &session_id);
                    let normalized: Vec<String> = files
                        .iter()
                        .map(|(path, _)| sandbox::sandbox_rel_path(path))
                        .collect();
                    for ((_, content), rel) in files.iter().zip(normalized.iter()) {
                        if sandbox::has_child_conflict(rel, &normalized) {
                            tracing::warn!(
                                "会话 {session_id} 静态预览文件路径与目录冲突，跳过文件：{rel}"
                            );
                            continue;
                        }
                        safe_fs::write_file_under(&base, &dir, rel, content.as_bytes())?;
                    }
                    if !is_regular_file(&dir.join(&entry)) {
                        return Err(format!("入口文件不存在：{entry}"));
                    }
                    Ok(format!(
                        "静态预览已就绪：{} 个文件，入口 {entry}",
                        files.len()
                    ))
                })
                .await
                .unwrap_or_else(|err| Err(format!("写入静态预览文件任务失败：{err}")))
            };
            match result {
                Ok(log) => finish(
                    config,
                    session_id,
                    PreviewStatus::ready(session_id, rt, "static", &entry, log),
                ),
                Err(err) => finish(
                    config,
                    session_id,
                    PreviewStatus::failed(session_id, rt, err, String::new()),
                ),
            }
        }
        PreviewPlan::Project { root, package_path } => {
            if runtime == Runtime::Simulated {
                return finish(
                    config,
                    session_id,
                    PreviewStatus::failed(
                        session_id,
                        rt,
                        format!(
                            "检测到前端项目 `{package_path}`，但当前为模拟沙箱运行时，无法执行 npm install / npm run build；请启用 Podman / Docker（或提供静态 .html 产物）"
                        ),
                        String::new(),
                    ),
                );
            }
            let write_result = {
                let config = config.clone();
                let session_id = session_id.to_string();
                let files = files.to_vec();
                tokio::task::spawn_blocking(move || {
                    write_project_files(&config, &session_id, &files)
                })
                .await
                .unwrap_or_else(|err| Err(format!("写入项目预览文件任务失败：{err}")))
            };
            if let Err(err) = write_result {
                return finish(
                    config,
                    session_id,
                    PreviewStatus::failed(session_id, rt, err, String::new()),
                );
            }
            let container_dir = if root.is_empty() {
                "/workspace/.preview/app".to_string()
            } else {
                format!("/workspace/.preview/app/{root}")
            };
            let install_flags = npm_install_flags(config);
            let command = format!(
                "cd {} && npm install {install_flags} && npm run build",
                shell_quote(&container_dir)
            );
            let (mut log, mut exit_code) = match build_in_preview_container(
                config, runtime, session_id, files, image, &command,
            )
            .await
            {
                Ok(value) => value,
                Err(err) => {
                    return finish(
                        config,
                        session_id,
                        PreviewStatus::failed(session_id, rt, err, String::new()),
                    );
                }
            };
            // 生成项目的 build 脚本常包含 tsc --noEmit；类型检查失败但 Vite 可正常打包时回退到直接 vite build。
            if exit_code != 0 && is_vite_project(files, &root, &package_path) {
                let retry = format!(
                    "cd {} && ./node_modules/.bin/vite build",
                    shell_quote(&container_dir)
                );
                match build_in_preview_container(config, runtime, session_id, files, image, &retry)
                    .await
                {
                    Ok((retry_log, retry_code)) => {
                        log.push_str(&format!(
                            "\n[preview] npm run build 失败（退出码 {exit_code}），已回退直接执行 vite build（跳过类型检查）\n{retry_log}"
                        ));
                        exit_code = retry_code;
                    }
                    Err(err) => {
                        log.push_str(&format!("\n[preview] 回退 vite build 失败：{err}\n"));
                    }
                }
            }
            let log = truncate_log(&log);
            if exit_code != 0 {
                let error = format!("预览构建失败（退出码 {exit_code}）");
                return finish(
                    config,
                    session_id,
                    PreviewStatus::failed(session_id, rt, error, log),
                );
            }
            let project_root = if root.is_empty() {
                react_app_dir(config, session_id)
            } else {
                react_app_dir(config, session_id).join(&root)
            };
            let Some(out_dir_abs) = detect_project_output(&project_root).await else {
                return finish(
                    config,
                    session_id,
                    PreviewStatus::failed(
                        session_id,
                        rt,
                        "构建完成但未生成 dist/index.html（已检查 dist / build / out）".to_string(),
                        log,
                    ),
                );
            };
            let preview_root_path = preview_root(config, session_id);
            let out_dir = out_dir_abs
                .strip_prefix(&preview_root_path)
                .map(|path| path.to_string_lossy().replace('\\', "/"))
                .unwrap_or_else(|_| "app/dist".to_string());
            let log = format!("[preview] React 项目 `{package_path}` 构建完成\n{log}");
            let mut status = PreviewStatus::ready(session_id, rt, "react", "index.html", log);
            status.out_dir = Some(out_dir);
            finish(config, session_id, status)
        }
        PreviewPlan::React {
            source_path,
            source_content,
        } => {
            if runtime == Runtime::Simulated {
                return finish(
                    config,
                    session_id,
                    PreviewStatus::failed(
                        session_id,
                        rt,
                        format!(
                            "检测到 React 组件 `{source_path}`，但当前为模拟沙箱运行时，无法执行 npm install / vite build；请启用 Podman / Docker（或提供静态 .html 产物）"
                        ),
                        String::new(),
                    ),
                );
            }
            let write_result = {
                let config = config.clone();
                let session_id = session_id.to_string();
                let source_content = source_content.clone();
                tokio::task::spawn_blocking(move || {
                    write_react_project(&config, &session_id, &source_content)
                })
                .await
                .unwrap_or_else(|err| Err(format!("写入 React 模板任务失败：{err}")))
            };
            if let Err(err) = write_result {
                return finish(
                    config,
                    session_id,
                    PreviewStatus::failed(session_id, rt, err, String::new()),
                );
            }
            // 容器内 NPM_CONFIG_CACHE 指向会话级缓存挂载 /npm-cache；prefer-offline 优先命中缓存，减少重复下载。
            let install_flags = npm_install_flags(config);
            let command = format!(
                "cd '/workspace/.preview/app' && npm install {install_flags} && npm run build"
            );
            let (log, exit_code) = match build_in_preview_container(
                config, runtime, session_id, files, image, &command,
            )
            .await
            {
                Ok(value) => value,
                Err(err) => {
                    return finish(
                        config,
                        session_id,
                        PreviewStatus::failed(session_id, rt, err, String::new()),
                    );
                }
            };
            let log = truncate_log(&log);
            if exit_code != 0 {
                let error = format!("预览构建失败（退出码 {exit_code}）");
                return finish(
                    config,
                    session_id,
                    PreviewStatus::failed(session_id, rt, error, log),
                );
            }
            let dist = react_dist_dir(config, session_id);
            if !is_regular_file_async(&dist.join("index.html")).await {
                return finish(
                    config,
                    session_id,
                    PreviewStatus::failed(
                        session_id,
                        rt,
                        "构建完成但未生成 dist/index.html".to_string(),
                        log,
                    ),
                );
            }
            let entry = "index.html";
            let log = format!("[preview] {source_path} → React 模板（vite build 完成）\n{log}");
            let mut status = PreviewStatus::ready(session_id, rt, "react", entry, log);
            status.out_dir = Some("app/dist".to_string());
            finish(config, session_id, status)
        }
    }
}
