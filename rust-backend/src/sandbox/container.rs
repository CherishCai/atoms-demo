//! 沙箱容器管理：路径与工作目录、冲突检测、标签、容器创建/复用、清理。
//!
//! 说明：从 `sandbox.rs` 拆出，保留原有实现与行为不变。

use std::time::Duration;

use tokio::process::Command;

use crate::config::Config;

use super::command::sandbox_rel_path;
use super::runtime::Runtime;

fn container_name(session_id: &str) -> String {
    format!(
        "atoms-sbx-{}",
        session_id.replace(|c: char| !c.is_ascii_alphanumeric(), "")
    )
}

fn absolute_host_path(raw: &str) -> std::path::PathBuf {
    let base = std::path::Path::new(raw.trim().trim_end_matches('/'));
    // 挂载源必须是宿主机绝对路径，否则 podman/docker 会把相对路径当作命名卷。
    if base.is_absolute() {
        base.to_path_buf()
    } else {
        std::env::current_dir()
            .map(|dir| dir.join(base))
            .unwrap_or_else(|_| base.to_path_buf())
    }
}

pub fn host_workdir(config: &Config, session_id: &str) -> String {
    absolute_host_path(&config.sandbox_workdir)
        .join(session_id)
        .to_string_lossy()
        .into_owned()
}

/// 会话级 npm 缓存目录（`SANDBOX_NPM_CACHE_DIR` 作为根目录，按会话隔离挂载为容器内 `/npm-cache`，留空时禁用）。
/// 按会话隔离可避免跨会话污染同一份可写缓存。
pub fn host_npm_cache_dir(config: &Config, session_id: &str) -> Option<String> {
    let raw = config.sandbox_npm_cache_dir.trim();
    if raw.is_empty() {
        None
    } else {
        Some(
            absolute_host_path(raw)
                .join(session_id)
                .to_string_lossy()
                .into_owned(),
        )
    }
}

/// 会话预览工作目录（宿主机侧，位于容器挂载目录内，容器内对应 `/workspace/.preview`）。
pub fn preview_root_dir(config: &Config, session_id: &str) -> std::path::PathBuf {
    std::path::PathBuf::from(host_workdir(config, session_id)).join(".preview")
}

/// 网络模式标签值：默认 `none`（`--network none`），开启 `SANDBOX_NETWORK_ENABLED` 后为 `default`（运行时默认网络）。
pub(super) fn network_mode_label(config: &Config) -> &'static str {
    if config.sandbox_network_enabled {
        "default"
    } else {
        "none"
    }
}

/// 同一批会话文件中，若某个文件路径同时是另一路径的目录前缀（如 `.tmp` 与 `.tmp/x`），
/// 文件系统无法同时容纳二者；写入 / 挂载时跳过这个冲突文件路径，保留更深层文件。
pub fn has_child_conflict(rel: &str, normalized_paths: &[String]) -> bool {
    normalized_paths.iter().any(|other| {
        other.len() > rel.len()
            && other.starts_with(rel)
            && other.as_bytes().get(rel.len()) == Some(&b'/')
    })
}

/// 预览容器需要临时联网拉取 npm 依赖；显式清空 Podman / 系统注入的代理变量，
/// 避免失效代理导致 `npm install` 长时间重试直至 240 秒超时。
pub(super) const PREVIEW_CLEAR_PROXY_ARGS: &[&str] = &[
    "--env",
    "HTTP_PROXY=",
    "--env",
    "HTTPS_PROXY=",
    "--env",
    "ALL_PROXY=",
    "--env",
    "http_proxy=",
    "--env",
    "https_proxy=",
    "--env",
    "all_proxy=",
];

async fn container_label(bin: &str, name: &str, label: &str) -> String {
    let format = format!(r#"{{{{index .Config.Labels "{label}"}}}}"#);
    Command::new(bin)
        .args(["inspect", "-f", format.as_str(), name])
        .output()
        .await
        .ok()
        .filter(|o| o.status.success())
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
        .unwrap_or_default()
}

/// 确保会话容器存在并处于运行状态；返回容器名。模拟模式下返回 None。
///
/// `image` 为本会话应使用的镜像；与已有容器记录的镜像或网络模式不一致时重建容器（产物挂载在宿主机，不会丢失）。
/// 非默认镜像启动失败时自动回退默认镜像 `config.sandbox_image`（例如 Node 镜像尚未拉取）。
pub async fn ensure_container(
    config: &Config,
    runtime: Runtime,
    session_id: &str,
    files: &[(String, String)],
    image: &str,
) -> Result<Option<String>, String> {
    ensure_container_with_network(
        config,
        runtime,
        session_id,
        files,
        image,
        config.sandbox_network_enabled,
    )
    .await
}

/// 预览构建专用：无论全局网络开关如何，都以默认网络创建/复用容器，供 `npm install` 拉取依赖。
pub async fn ensure_preview_container(
    config: &Config,
    runtime: Runtime,
    session_id: &str,
    files: &[(String, String)],
    image: &str,
) -> Result<Option<String>, String> {
    ensure_container_with_network(config, runtime, session_id, files, image, true).await
}

async fn ensure_container_with_network(
    config: &Config,
    runtime: Runtime,
    session_id: &str,
    files: &[(String, String)],
    image: &str,
    network_enabled: bool,
) -> Result<Option<String>, String> {
    if runtime == Runtime::Simulated {
        return Ok(None);
    }
    // 非默认镜像不存在时直接回退默认镜像，避免每次运行都尝试切换并重建容器。
    let effective_image =
        if image != config.sandbox_image.as_str() && !image_exists(runtime.as_str(), image).await {
            tracing::warn!(
                "沙箱镜像 {image} 不存在，回退默认镜像 {}",
                config.sandbox_image
            );
            config.sandbox_image.as_str()
        } else {
            image
        };
    match ensure_container_with_image(
        config,
        runtime,
        session_id,
        files,
        effective_image,
        network_enabled,
    )
    .await
    {
        Ok(container) => Ok(container),
        Err(err) if effective_image != config.sandbox_image.as_str() => {
            tracing::warn!(
                "沙箱镜像 {effective_image} 启动失败，回退默认镜像 {}：{err}",
                config.sandbox_image
            );
            ensure_container_with_image(
                config,
                runtime,
                session_id,
                files,
                config.sandbox_image.as_str(),
                network_enabled,
            )
            .await
        }
        Err(err) => Err(err),
    }
}

async fn image_exists(bin: &str, image: &str) -> bool {
    Command::new(bin)
        .args(["image", "inspect", image])
        .output()
        .await
        .map(|output| output.status.success())
        .unwrap_or(false)
}

async fn ensure_container_with_image(
    config: &Config,
    runtime: Runtime,
    session_id: &str,
    files: &[(String, String)],
    image: &str,
    network_enabled: bool,
) -> Result<Option<String>, String> {
    if runtime == Runtime::Simulated {
        return Ok(None);
    }
    let bin = runtime.as_str();
    let name = container_name(session_id);
    let host_dir = host_workdir(config, session_id);
    let host_root = std::path::PathBuf::from(&host_dir);
    std::fs::create_dir_all(&host_root).map_err(|e| format!("创建沙箱目录失败: {e}"))?;
    // 把会话产物写入宿主机挂载目录（保留原始相对路径与中文文件名，避免不同目录下的同名文件互相覆盖）；
    // 使用安全写入拒绝通过符号链接写到宿主机其他位置。
    let normalized_paths: Vec<String> = files
        .iter()
        .map(|(path, _)| sandbox_rel_path(path))
        .collect();
    for ((_, content), rel) in files.iter().zip(normalized_paths.iter()) {
        if has_child_conflict(rel, &normalized_paths) {
            tracing::warn!("会话 {session_id} 文件路径与目录冲突，跳过文件：{rel}");
            continue;
        }
        crate::safe_fs::write_file_under(&host_root, &host_root, rel, content.as_bytes())
            .map_err(|e| format!("写入会话产物失败: {e}"))?;
    }
    // 容器已存在：检查是否在运行，且创建时使用的镜像 / 网络模式 / 共享 npm 缓存 / 预览清代理标记是否与当前配置一致。
    let network_mode = if network_enabled {
        "default"
    } else {
        network_mode_label(config)
    };
    let proxy_cleared_label_value = if network_enabled { "1" } else { "" };
    let npm_cache_dir = host_npm_cache_dir(config, session_id);
    if let Some(dir) = npm_cache_dir.as_deref() {
        std::fs::create_dir_all(dir).map_err(|e| format!("创建共享 npm 缓存目录失败: {e}"))?;
    }
    let cache_label_value = npm_cache_dir.as_deref().unwrap_or("");
    let running = Command::new(bin)
        .args(["inspect", "-f", "{{.State.Running}}", name.as_str()])
        .output()
        .await
        .ok()
        .filter(|o| o.status.success())
        .map(|o| String::from_utf8_lossy(&o.stdout).trim() == "true")
        .unwrap_or(false);
    if running {
        let current_image = container_label(bin, &name, "atoms.image").await;
        let current_network = container_label(bin, &name, "atoms.network").await;
        let current_cache = container_label(bin, &name, "atoms.npm_cache").await;
        let current_proxy_cleared = container_label(bin, &name, "atoms.proxy_cleared").await;
        if current_image == image
            && current_network == network_mode
            && current_cache == cache_label_value
            && current_proxy_cleared == proxy_cleared_label_value
        {
            return Ok(Some(name));
        }
        tracing::info!(
            "会话 {session_id} 沙箱配置不一致（当前镜像 {:?} / 网络 {:?} / npm 缓存 {:?} / 预览清代理 {:?}，期望 {image} / {network_mode} / {:?} / {:?}），重建容器",
            current_image,
            current_network,
            current_cache,
            current_proxy_cleared,
            cache_label_value,
            proxy_cleared_label_value
        );
    }
    // 清理已停止或配置不一致的同名容器后重新创建。
    let _ = Command::new(bin)
        .args(["rm", "-f", name.as_str()])
        .output()
        .await;
    let mount = format!("{host_dir}:/workspace");
    let cache_mount = npm_cache_dir
        .as_deref()
        .map(|dir| format!("{dir}:/npm-cache"));
    let image_label = format!("atoms.image={image}");
    let network_label = format!("atoms.network={network_mode}");
    let cache_label = format!("atoms.npm_cache={cache_label_value}");
    let proxy_cleared_label = format!("atoms.proxy_cleared={proxy_cleared_label_value}");
    let workdir_label_value = absolute_host_path(&config.sandbox_workdir)
        .to_string_lossy()
        .into_owned();
    let workdir_label = format!("atoms.workdir={workdir_label_value}");
    let mut args: Vec<&str> = vec![
        "run",
        "-d",
        "--name",
        name.as_str(),
        "--workdir",
        "/workspace",
        "-v",
        mount.as_str(),
        "--memory",
        config.sandbox_memory.as_str(),
        "--cpus",
        config.sandbox_cpus.as_str(),
        "--pids-limit",
        "256",
        "--cap-drop=ALL",
        // 保留最小文件权限能力：Linux rootful 且后端以非 root 用户运行时，容器 root 需越过绑定挂载目录的
        // 宿主属主权限才能写入 /workspace 与 npm 缓存；其余能力（NET_RAW / SYS_ADMIN / SETUID 等）保持丢弃。
        "--cap-add=DAC_OVERRIDE",
        "--cap-add=FOWNER",
        "--security-opt=no-new-privileges",
    ];
    if let Some(cache_mount) = cache_mount.as_deref() {
        args.extend(["-v", cache_mount, "--env", "NPM_CONFIG_CACHE=/npm-cache"]);
    }
    if network_enabled {
        args.extend_from_slice(PREVIEW_CLEAR_PROXY_ARGS);
    }
    if network_mode == "none" {
        args.extend(["--network", "none"]);
    }
    args.extend([
        "--label",
        "atoms.sandbox=1",
        "--label",
        image_label.as_str(),
        "--label",
        network_label.as_str(),
        "--label",
        cache_label.as_str(),
        "--label",
        proxy_cleared_label.as_str(),
        "--label",
        workdir_label.as_str(),
        image,
        "sleep",
        "infinity",
    ]);
    let output = Command::new(bin)
        .args(&args)
        .output()
        .await
        .map_err(|e| format!("无法启动 {bin}：{e}"))?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(format!(
            "{bin} 启动容器失败（请确认镜像 {image} 已拉取）：{}",
            stderr.trim().chars().take(300).collect::<String>()
        ));
    }
    Ok(Some(name))
}
/// 销毁会话容器（删除项目 / 会话或显式清理时调用）；模拟模式无操作。
pub async fn remove_container(runtime: Runtime, session_id: &str) {
    if runtime == Runtime::Simulated {
        return;
    }
    let name = container_name(session_id);
    let _ = Command::new(runtime.as_str())
        .args(["rm", "-f", name.as_str()])
        .output()
        .await;
}

/// 启动时清理会话已不存在的孤儿沙箱容器（进程崩溃 / 删除会话时未回收），返回清理数量。
///
/// 只处理带 `atoms.workdir=<当前 SANDBOX_WORKDIR 根目录>` 标签的容器，避免多个后端实例 / 不同数据库共用
/// 同一容器运行时配置时误删其他实例的容器；所有容器运行时命令都带超时，且由调用方放到后台执行，不阻塞启动。
pub async fn cleanup_orphan_containers(
    pool: &sqlx::SqlitePool,
    config: &Config,
    runtime: Runtime,
) -> usize {
    if runtime == Runtime::Simulated {
        return 0;
    }
    let output = tokio::time::timeout(
        Duration::from_secs(5),
        Command::new(runtime.as_str())
            .args([
                "ps",
                "-a",
                "--filter",
                "label=atoms.sandbox=1",
                "--format",
                "{{.Names}}\t{{.Labels}}",
            ])
            .output(),
    )
    .await;
    let output = match output {
        Ok(Ok(out)) if out.status.success() => out,
        _ => return 0,
    };
    // 先列出容器再查询会话：若在两步之间新建了会话，其容器不会出现在上面的列表里，不会被误删。
    let Ok(sessions) = crate::repo::list_sessions(pool, None).await else {
        return 0;
    };
    let known: Vec<String> = sessions.iter().map(|s| container_name(&s.id)).collect();
    let workdir = absolute_host_path(&config.sandbox_workdir)
        .to_string_lossy()
        .into_owned();
    let names = orphan_container_names_for_workdir(
        &String::from_utf8_lossy(&output.stdout),
        &workdir,
        &known,
    );
    let mut removed = 0;
    for name in names {
        let result = tokio::time::timeout(
            Duration::from_secs(15),
            Command::new(runtime.as_str())
                .args(["rm", "-f", name.as_str()])
                .output(),
        )
        .await;
        match result {
            Ok(Ok(out)) if out.status.success() => removed += 1,
            _ => tracing::warn!("清理孤儿沙箱容器失败或超时：{name}"),
        }
    }
    if removed > 0 {
        tracing::warn!("已清理 {removed} 个失联会话的孤儿沙箱容器");
    }
    removed
}

/// 从 `ps --format "{{.Names}}\t{{.Labels}}"` 输出中挑出属于当前 workdir、且会话已不存在的容器名。
pub(super) fn orphan_container_names_for_workdir(
    ps_output: &str,
    workdir: &str,
    known: &[String],
) -> Vec<String> {
    let expected = format!("atoms.workdir={workdir}");
    let mut orphans = Vec::new();
    for line in ps_output.lines() {
        let Some((name, labels)) = line.split_once('\t') else {
            continue;
        };
        let name = name.trim();
        if name.is_empty() || known.iter().any(|k| k == name) {
            continue;
        }
        if labels.split(',').any(|label| label.trim() == expected) {
            orphans.push(name.to_string());
        }
    }
    orphans
}
