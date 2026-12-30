//! 沙箱容器管理：路径与工作目录、冲突检测、标签、容器创建/复用、清理。
//!
//! 说明：从 `sandbox.rs` 拆出，保留原有实现与行为不变。

use std::collections::HashMap;
use std::time::Duration;

use tokio::process::Command;

use crate::config::Config;

use super::command::sandbox_rel_path;
use super::runtime::Runtime;

/// 对会话 id 做稳定哈希（FNV-1a 64 位）并取高 32 位，返回 8 位十六进制字符串。
/// 不依赖进程随机种子，保证同一会话在重启后映射到同一容器名。
fn stable_hash_hex(input: &str) -> String {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for byte in input.as_bytes() {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
    format!("{:08x}", (hash >> 32) as u32)
}

/// 容器名：`atoms-sbx-{仅含字母数字的会话前缀}-{Session id 的 8 位稳定哈希}`。
///
/// 只保留字母数字会让 `a_b` 与 `ab` 等不同会话 id 映射到同名容器并复用彼此的 `/workspace`；
/// 附加会话 id 的稳定短哈希后，只要哈希不同就不会碰撞（前缀同时限制长度，避免容器名过长）。
pub(super) fn container_name(session_id: &str) -> String {
    let sanitized: String = session_id
        .chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .take(32)
        .collect();
    let prefix = if sanitized.is_empty() {
        "s"
    } else {
        sanitized.as_str()
    };
    format!("atoms-sbx-{prefix}-{}", stable_hash_hex(session_id))
}

/// 容器复用校验所需的标签集合（创建容器时写入，复用时逐项比对）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct ContainerFingerprint {
    pub(super) image: String,
    pub(super) network: String,
    pub(super) npm_cache: String,
    pub(super) proxy_cleared: String,
    /// 隔离加固标记（`1` = 只读根文件系统，`0` = 可写根）；变化时重建旧容器。
    pub(super) hardened: String,
    pub(super) session: String,
    pub(super) workdir: String,
}

impl ContainerFingerprint {
    fn new(
        image: &str,
        network_mode: &str,
        npm_cache: &str,
        proxy_cleared: &str,
        hardened: &str,
        session_id: &str,
        workdir: &str,
    ) -> Self {
        Self {
            image: image.to_string(),
            network: network_mode.to_string(),
            npm_cache: npm_cache.to_string(),
            proxy_cleared: proxy_cleared.to_string(),
            hardened: hardened.to_string(),
            session: session_id.to_string(),
            workdir: workdir.to_string(),
        }
    }

    /// 创建容器时传给运行时的 `--label` 参数。
    pub(super) fn label_args(&self) -> Vec<String> {
        vec![
            "--label".to_string(),
            format!("atoms.image={}", self.image),
            "--label".to_string(),
            format!("atoms.network={}", self.network),
            "--label".to_string(),
            format!("atoms.npm_cache={}", self.npm_cache),
            "--label".to_string(),
            format!("atoms.proxy_cleared={}", self.proxy_cleared),
            "--label".to_string(),
            format!("atoms.hardened={}", self.hardened),
            "--label".to_string(),
            format!("atoms.session={}", self.session),
            "--label".to_string(),
            format!("atoms.workdir={}", self.workdir),
        ]
    }
}

/// 会话产物清单文件路径：置于沙箱工作根目录的 `.manifests/` 下（不在容器挂载目录内，
/// 容器进程无法读写），用于记录上一次写入 `/workspace` 的会话产物路径。
pub(super) fn manifest_path(config: &Config, session_id: &str) -> std::path::PathBuf {
    absolute_host_path(&config.sandbox_workdir)
        .join(".manifests")
        .join(format!("{}.json", container_name(session_id)))
}

/// 读取上次会话产物清单；文件缺失 / 损坏 / 含非法路径时忽略对应项。
pub(super) fn read_manifest(path: &std::path::Path) -> Vec<String> {
    let Ok(raw) = std::fs::read_to_string(path) else {
        return Vec::new();
    };
    let Ok(entries) = serde_json::from_str::<Vec<String>>(&raw) else {
        tracing::warn!("会话产物清单损坏，忽略：{}", path.display());
        return Vec::new();
    };
    entries
        .into_iter()
        .map(|entry| sandbox_rel_path(&entry))
        .filter(|entry| !entry.is_empty() && entry != "artifact.txt")
        .collect()
}

/// 原子写入会话产物清单（先写临时文件再 rename）。
pub(super) fn write_manifest(path: &std::path::Path, entries: &[String]) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|e| format!("创建会话产物清单目录失败（{}）：{e}", parent.display()))?;
    }
    let tmp = path.with_extension("json.tmp");
    let payload = serde_json::to_string(entries).map_err(|e| format!("序列化清单失败：{e}"))?;
    std::fs::write(&tmp, payload).map_err(|e| format!("写入清单失败（{}）：{e}", tmp.display()))?;
    std::fs::rename(&tmp, path).map_err(|e| format!("替换清单失败（{}）：{e}", path.display()))
}

/// 只删除上一次清单中记录、但本次已不在会话文件集合里的产物文件。
/// 容器内命令生成的其它文件（touch / tee / 构建产物等）不受影响，`.preview` 目录始终保留。
/// 删除不跟随符号链接（只移除链接本身），并清理因此变空的旧目录。
pub(super) fn remove_stale_manifest_entries(
    root: &std::path::Path,
    previous: &[String],
    current: &std::collections::HashSet<String>,
) -> Result<(), String> {
    let mut stale: Vec<&String> = previous
        .iter()
        .filter(|path| !current.contains(*path))
        .collect();
    // 深路径先删，便于随后清理空父目录。
    stale.sort_by_key(|path| std::cmp::Reverse(path.matches('/').count()));
    for rel in stale {
        let rel = sandbox_rel_path(rel);
        if rel.is_empty()
            || rel == "artifact.txt"
            || rel == ".preview"
            || rel.starts_with(".preview/")
        {
            continue;
        }
        let target = root.join(&rel);
        match std::fs::symlink_metadata(&target) {
            Ok(meta) if meta.is_file() || meta.file_type().is_symlink() => {
                if let Err(err) = crate::safe_fs::remove_entry_under(root, &target) {
                    tracing::warn!("清理旧会话产物失败（{}）：{err}", target.display());
                }
            }
            Ok(meta) if meta.is_dir() => {
                // 容器可能在旧产物路径上创建了目录；仅当为真实空目录时移除（不跟随符号链接）。
                match crate::safe_fs::remove_empty_dir_under(root, &target) {
                    Ok(true) => {}
                    Ok(false) => {
                        tracing::warn!(
                            "旧会话产物路径已是非空目录或被替换，保留不删除：{}",
                            target.display()
                        );
                        continue;
                    }
                    Err(err) => {
                        tracing::warn!("清理旧会话产物目录失败（{}）：{err}", target.display());
                        continue;
                    }
                }
            }
            _ => continue,
        }
        let mut parent = target.parent().map(std::path::Path::to_path_buf);
        while let Some(dir) = parent {
            if dir == root || !dir.starts_with(root) {
                break;
            }
            match crate::safe_fs::remove_empty_dir_under(root, &dir) {
                Ok(true) => parent = dir.parent().map(std::path::Path::to_path_buf),
                Ok(false) => break,
                Err(err) => {
                    tracing::warn!("回收空目录失败（{}）：{err}", dir.display());
                    break;
                }
            }
        }
    }
    Ok(())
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

/// 实际生效的容器网络标签值：`none` / `default` / `net:<name>`。
///
/// `network_enabled == true`（预览容器路径，或 `SANDBOX_NETWORK_ENABLED=true`）时，
/// 若配置了非空 `SANDBOX_PREVIEW_NETWORK` 则使用 `net:<name>`，否则为运行时默认网络 `default`。
pub(super) fn effective_network_label(config: &Config, network_enabled: bool) -> String {
    if !network_enabled {
        return network_mode_label(config).to_string();
    }
    let custom = config.sandbox_preview_network.trim();
    if custom.is_empty() {
        "default".to_string()
    } else {
        format!("net:{custom}")
    }
}

/// 由网络标签值得到传给容器的 `--network` 参数；`None` 表示不传（使用运行时默认网络）。
pub(super) fn network_arg_value(label: &str) -> Option<&str> {
    if label == "none" {
        Some("none")
    } else {
        label.strip_prefix("net:").filter(|name| !name.is_empty())
    }
}

/// 有界递归统计目录（不跟随符号链接、跳过符号链接自身与不可读条目）的总字节数，
/// 一旦超过 `limit_bytes` 立即返回 `true`（用于命令执行前的磁盘占用保护，避免全量遍历大目录）。
/// `limit_bytes == 0` 表示禁用，始终返回 `false`。
pub fn workspace_size_exceeds(root: &std::path::Path, limit_bytes: u64) -> bool {
    if limit_bytes == 0 {
        return false;
    }
    let mut total: u64 = 0;
    let mut stack = vec![root.to_path_buf()];
    while let Some(dir) = stack.pop() {
        let Ok(entries) = std::fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let Ok(file_type) = entry.file_type() else {
                continue;
            };
            // 不跟随符号链接：既不计入链接目标大小，也不进入链接指向的目录。
            if file_type.is_symlink() {
                continue;
            }
            if file_type.is_dir() {
                stack.push(entry.path());
            } else if file_type.is_file()
                && let Ok(meta) = entry.metadata()
            {
                total = total.saturating_add(meta.len());
                if total > limit_bytes {
                    return true;
                }
            }
        }
    }
    false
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

/// 容器运行时 CLI 单次调用的默认超时（避免运行时卡住长期占用会话锁与并发名额）。
const CLI_TIMEOUT: Duration = Duration::from_secs(15);
/// `container run` 创建容器可能较慢，给更长的超时。
const CONTAINER_RUN_TIMEOUT: Duration = Duration::from_secs(30);

async fn cli_output<I, S>(
    bin: &str,
    args: I,
    timeout: Duration,
) -> std::io::Result<std::process::Output>
where
    I: IntoIterator<Item = S>,
    S: AsRef<std::ffi::OsStr>,
{
    match tokio::time::timeout(
        timeout,
        Command::new(bin).kill_on_drop(true).args(args).output(),
    )
    .await
    {
        Ok(result) => result,
        Err(_) => Err(std::io::Error::new(
            std::io::ErrorKind::TimedOut,
            format!("{bin} 调用超时（{}s）", timeout.as_secs()),
        )),
    }
}

/// 一次 `inspect` 读取容器全部标签 JSON（`{{json .Config.Labels}}`），避免逐标签调用 7 次 CLI。
async fn container_labels_raw(bin: &str, name: &str) -> String {
    cli_output(
        bin,
        ["inspect", "-f", "{{json .Config.Labels}}", name],
        CLI_TIMEOUT,
    )
    .await
    .ok()
    .filter(|o| o.status.success())
    .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
    .unwrap_or_default()
}

/// 解析 `inspect -f '{{json .Config.Labels}}'` 输出为标签表；空输出 / `null` / 非法 JSON 返回空表
/// （缺失标签按空字符串比对，触发容器重建保持安全默认）。
fn parse_container_labels(raw: &str) -> HashMap<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed == "null" {
        return HashMap::new();
    }
    serde_json::from_str::<HashMap<String, Option<String>>>(trimmed)
        .unwrap_or_default()
        .into_iter()
        .map(|(key, value)| (key, value.unwrap_or_default()))
        .collect()
}

/// 由标签表构造容器指纹；缺失标签统一按空字符串处理。
fn fingerprint_from_labels(labels: &HashMap<String, String>) -> ContainerFingerprint {
    let read = |key: &str| labels.get(key).cloned().unwrap_or_default();
    ContainerFingerprint {
        image: read("atoms.image"),
        network: read("atoms.network"),
        npm_cache: read("atoms.npm_cache"),
        proxy_cleared: read("atoms.proxy_cleared"),
        hardened: read("atoms.hardened"),
        session: read("atoms.session"),
        workdir: read("atoms.workdir"),
    }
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

/// 预览构建专用：无论全局网络开关如何都以启网方式创建/复用容器，供 `npm install` 拉取依赖。
/// 若配置了 `SANDBOX_PREVIEW_NETWORK`（或 `none`），则使用该指定网络（网络名写入 `atoms.network` 标签）。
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
    cli_output(bin, ["image", "inspect", image], CLI_TIMEOUT)
        .await
        .map(|output| output.status.success())
        .unwrap_or(false)
}

/// 同步准备宿主机会话工作目录：创建目录、按清单清理旧产物、写入本次会话文件并更新清单、准备 npm 缓存目录。
/// 仅应在 blocking 线程中调用（由 `prepare_container_workdir_async` 调度）。
fn prepare_container_workdir(
    config: &Config,
    session_id: &str,
    files: &[(String, String)],
) -> Result<(String, Option<String>), String> {
    let host_dir = host_workdir(config, session_id);
    let host_root = std::path::PathBuf::from(&host_dir);
    std::fs::create_dir_all(&host_root).map_err(|e| format!("创建沙箱目录失败: {e}"))?;
    // 把会话产物写入宿主机挂载目录（保留原始相对路径与中文文件名，避免不同目录下的同名文件互相覆盖）；
    // 使用安全写入拒绝通过符号链接写到宿主机其他位置。
    let normalized_paths: Vec<String> = files
        .iter()
        .map(|(path, _)| sandbox_rel_path(path))
        .collect();
    let writable_paths: Vec<String> = normalized_paths
        .iter()
        .filter(|rel| !has_child_conflict(rel, &normalized_paths))
        .cloned()
        .collect();
    let current_set: std::collections::HashSet<String> = writable_paths.iter().cloned().collect();
    // 只清理上一次清单记录、本次已删除 / 改名的会话产物；容器内命令生成的文件与 `.preview`
    // 目录不会被误删，且删除不跟随符号链接。
    let manifest = manifest_path(config, session_id);
    let previous_entries = read_manifest(&manifest);
    remove_stale_manifest_entries(&host_root, &previous_entries, &current_set)
        .map_err(|e| format!("清理会话旧文件失败: {e}"))?;
    let mut written_paths: Vec<String> = Vec::new();
    for ((_, content), rel) in files.iter().zip(normalized_paths.iter()) {
        if has_child_conflict(rel, &normalized_paths) {
            tracing::warn!("会话 {session_id} 文件路径与目录冲突，跳过文件：{rel}");
            continue;
        }
        // 需要的目录路径若被旧文件 / 符号链接占据，先移除该条目（不跟随链接）再重建目录。
        let parts: Vec<&str> = rel.split('/').collect();
        if parts.len() > 1 {
            let mut ancestor = host_root.clone();
            for dir in &parts[..parts.len() - 1] {
                ancestor.push(dir);
                match std::fs::symlink_metadata(&ancestor) {
                    Ok(meta) if meta.file_type().is_symlink() || meta.is_file() => {
                        crate::safe_fs::remove_entry_under(&host_root, &ancestor)?;
                    }
                    _ => {}
                }
            }
        }
        // 旧产物路径若被容器改成了目录（非符号链接），需先移除才能写入同名文件。
        let target = host_root.join(rel);
        if let Ok(meta) = std::fs::symlink_metadata(&target)
            && meta.is_dir()
            && !meta.file_type().is_symlink()
        {
            crate::safe_fs::remove_entry_under(&host_root, &target)?;
        }
        crate::safe_fs::write_file_under(&host_root, &host_root, rel, content.as_bytes())
            .map_err(|e| format!("写入会话产物失败: {e}"))?;
        written_paths.push(rel.clone());
    }
    write_manifest(&manifest, &written_paths)?;
    let npm_cache_dir = host_npm_cache_dir(config, session_id);
    if let Some(dir) = npm_cache_dir.as_deref() {
        std::fs::create_dir_all(dir).map_err(|e| format!("创建共享 npm 缓存目录失败: {e}"))?;
    }
    Ok((host_dir, npm_cache_dir))
}

/// 异步包装：把工作目录准备（大批量文件写入 / 清单清理 / 创建缓存目录）移到 blocking 线程池。
async fn prepare_container_workdir_async(
    config: &Config,
    session_id: &str,
    files: &[(String, String)],
) -> Result<(String, Option<String>), String> {
    let config = config.clone();
    let session_id = session_id.to_string();
    let files = files.to_vec();
    tokio::task::spawn_blocking(move || prepare_container_workdir(&config, &session_id, &files))
        .await
        .map_err(|e| format!("准备沙箱目录任务失败：{e}"))?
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
    let (host_dir, npm_cache_dir) =
        prepare_container_workdir_async(config, session_id, files).await?;
    // 容器已存在：检查是否在运行，且创建时使用的镜像 / 网络模式 / 共享 npm 缓存 /
    // 预览清代理标记 / 只读根加固标记 / 会话归属标签是否与当前配置一致。
    let network_mode = effective_network_label(config, network_enabled);
    let proxy_cleared_label_value = if network_enabled { "1" } else { "" };
    let hardened_label_value = if config.sandbox_read_only_root {
        "1"
    } else {
        "0"
    };
    let cache_label_value = npm_cache_dir.as_deref().unwrap_or("");
    let workdir_label_value = absolute_host_path(&config.sandbox_workdir)
        .to_string_lossy()
        .into_owned();
    let expected_fingerprint = ContainerFingerprint::new(
        image,
        &network_mode,
        cache_label_value,
        proxy_cleared_label_value,
        hardened_label_value,
        session_id,
        &workdir_label_value,
    );
    let running = cli_output(
        bin,
        ["inspect", "-f", "{{.State.Running}}", name.as_str()],
        CLI_TIMEOUT,
    )
    .await
    .ok()
    .filter(|o| o.status.success())
    .map(|o| String::from_utf8_lossy(&o.stdout).trim() == "true")
    .unwrap_or(false);
    if running {
        let raw_labels = container_labels_raw(bin, &name).await;
        let current = fingerprint_from_labels(&parse_container_labels(&raw_labels));
        if current == expected_fingerprint {
            return Ok(Some(name));
        }
        tracing::info!(
            "会话 {session_id} 沙箱配置不一致（当前镜像 {:?} / 网络 {:?} / npm 缓存 {:?} / 预览清代理 {:?} / 加固 {:?} / 会话 {:?} / 工作目录 {:?}，期望 {image} / {network_mode} / {:?} / {:?} / {:?} / {session_id} / {:?}），重建容器",
            current.image,
            current.network,
            current.npm_cache,
            current.proxy_cleared,
            current.hardened,
            current.session,
            current.workdir,
            cache_label_value,
            proxy_cleared_label_value,
            hardened_label_value,
            workdir_label_value
        );
    }
    // 清理已停止或配置不一致的同名容器后重新创建。
    let _ = cli_output(bin, ["rm", "-f", name.as_str()], CLI_TIMEOUT).await;
    let args = build_run_args(
        config,
        &name,
        image,
        &network_mode,
        &host_dir,
        npm_cache_dir.as_deref(),
        network_enabled,
        &expected_fingerprint,
    );
    let output = cli_output(bin, &args, CONTAINER_RUN_TIMEOUT)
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

/// 构造容器 `run` 启动参数（纯函数，便于单元测试断言隔离参数而不实际启动容器）。
///
/// 安全基线：保留既有能力裁剪（`--cap-drop=ALL` + 仅 `DAC_OVERRIDE` / `FOWNER`、`no-new-privileges`、
/// 内存 / CPU / 进程数限制）与 `/workspace`、`/npm-cache` 可写绑定挂载。`SANDBOX_READ_ONLY_ROOT=true`
/// （默认）时额外启用只读根文件系统、`/tmp` tmpfs 与安全 HOME：
/// - `--read-only`：根文件系统只读，只允许绑定挂载目录与 tmpfs 写入；
/// - `--tmpfs /tmp:rw,size=<SANDBOX_TMPFS_SIZE>,mode=1777`：为临时文件 / 编译中间产物提供有界可写空间；
/// - `--env HOME=/tmp`：工具链写入 `$HOME` 缓存（如 `.npm`、`.cache`）时落到 tmpfs；
/// - `--env CARGO_HOME=/tmp/cargo`：rust 镜像默认 `CARGO_HOME=/usr/local/cargo` 在只读根下不可写；
///   仅依赖镜像内已有缓存时 rustc / cargo 可用，需要下载新 crate 的 `cargo build` 仍可能失败（已知取舍）。
#[allow(clippy::too_many_arguments)]
pub(super) fn build_run_args(
    config: &Config,
    name: &str,
    image: &str,
    network_label: &str,
    host_dir: &str,
    npm_cache_dir: Option<&str>,
    network_enabled: bool,
    fingerprint: &ContainerFingerprint,
) -> Vec<String> {
    let mut args: Vec<String> = vec![
        "run".to_string(),
        "-d".to_string(),
        "--name".to_string(),
        name.to_string(),
        "--workdir".to_string(),
        "/workspace".to_string(),
        "-v".to_string(),
        format!("{host_dir}:/workspace"),
        "--memory".to_string(),
        config.sandbox_memory.clone(),
        "--cpus".to_string(),
        config.sandbox_cpus.clone(),
        "--pids-limit".to_string(),
        "256".to_string(),
        "--cap-drop=ALL".to_string(),
        // 保留最小文件权限能力：Linux rootful 且后端以非 root 用户运行时，容器 root 需越过绑定挂载目录的
        // 宿主属主权限才能写入 /workspace 与 npm 缓存；其余能力（NET_RAW / SYS_ADMIN / SETUID 等）保持丢弃。
        "--cap-add=DAC_OVERRIDE".to_string(),
        "--cap-add=FOWNER".to_string(),
        "--security-opt=no-new-privileges".to_string(),
    ];
    if config.sandbox_read_only_root {
        let tmpfs_size = config.sandbox_tmpfs_size.trim();
        let tmpfs_size = if tmpfs_size.is_empty() {
            "64m"
        } else {
            tmpfs_size
        };
        args.extend([
            "--read-only".to_string(),
            "--tmpfs".to_string(),
            format!("/tmp:rw,size={tmpfs_size},mode=1777"),
            "--env".to_string(),
            "HOME=/tmp".to_string(),
            "--env".to_string(),
            "CARGO_HOME=/tmp/cargo".to_string(),
        ]);
    }
    if let Some(cache_dir) = npm_cache_dir {
        args.extend([
            "-v".to_string(),
            format!("{cache_dir}:/npm-cache"),
            "--env".to_string(),
            "NPM_CONFIG_CACHE=/npm-cache".to_string(),
        ]);
    }
    if network_enabled {
        args.extend(PREVIEW_CLEAR_PROXY_ARGS.iter().map(|arg| arg.to_string()));
    }
    if let Some(network) = network_arg_value(network_label) {
        args.extend(["--network".to_string(), network.to_string()]);
    }
    args.push("--label".to_string());
    args.push("atoms.sandbox=1".to_string());
    args.extend(fingerprint.label_args());
    args.extend([
        image.to_string(),
        "sleep".to_string(),
        "infinity".to_string(),
    ]);
    args
}

/// 销毁会话容器（删除项目 / 会话或显式清理时调用）；模拟模式无操作。
///
/// 返回 `Ok(())` 表示容器已清理或本就不存在；执行失败 / 非零退出返回可记录的错误描述。
pub async fn remove_container(runtime: Runtime, session_id: &str) -> Result<(), String> {
    if runtime == Runtime::Simulated {
        return Ok(());
    }
    let name = container_name(session_id);
    let output = cli_output(runtime.as_str(), ["rm", "-f", name.as_str()], CLI_TIMEOUT)
        .await
        .map_err(|err| {
            format!(
                "清理会话 {session_id} 容器失败（执行 {}）：{err}",
                runtime.as_str()
            )
        })?;
    if output.status.success() {
        return Ok(());
    }
    let stderr = String::from_utf8_lossy(&output.stderr);
    let stderr = stderr.trim();
    // 容器不存在视为已清理（例如会话从未启动过容器），避免删除会话时产生误导性告警。
    if stderr.to_ascii_lowercase().contains("no such container") {
        return Ok(());
    }
    Err(format!(
        "清理会话 {session_id} 容器失败（{}，状态 {}）：{stderr}",
        runtime.as_str(),
        output.status
    ))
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
    let output = cli_output(
        runtime.as_str(),
        [
            "ps",
            "-a",
            "--filter",
            "label=atoms.sandbox=1",
            "--format",
            "{{.Names}}\t{{.Labels}}",
        ],
        Duration::from_secs(5),
    )
    .await;
    let output = match output {
        Ok(out) if out.status.success() => out,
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
        match cli_output(
            runtime.as_str(),
            ["rm", "-f", name.as_str()],
            Duration::from_secs(15),
        )
        .await
        {
            Ok(out) if out.status.success() => removed += 1,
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::Config;

    #[tokio::test]
    async fn prepare_container_workdir_async_writes_files_cleans_stale_and_prepares_cache() {
        let base =
            std::env::temp_dir().join(format!("atoms-container-prep-{}", crate::repo::new_id("t")));
        let workdir = base.join("sandboxes");
        let cache = base.join("npm-cache");
        let workdir_str = workdir.to_string_lossy().into_owned();
        let cache_str = cache.to_string_lossy().into_owned();
        let config = Config::from_lookup(move |key| match key {
            "SANDBOX_WORKDIR" => Some(workdir_str.clone()),
            "SANDBOX_NPM_CACHE_DIR" => Some(cache_str.clone()),
            _ => None,
        });
        let session_id = "ses_prep";
        let host_dir = host_workdir(&config, session_id);
        let host_root = std::path::PathBuf::from(&host_dir);
        std::fs::create_dir_all(&host_root).unwrap();
        std::fs::write(host_root.join("stale.txt"), "old").unwrap();
        let manifest = manifest_path(&config, session_id);
        write_manifest(&manifest, &["stale.txt".to_string()]).unwrap();

        let files = vec![
            ("src/main.rs".to_string(), "fn main() {}".to_string()),
            ("docs/设计.md".to_string(), "# 设计".to_string()),
        ];
        let (returned_dir, cache_dir) =
            prepare_container_workdir_async(&config, session_id, &files)
                .await
                .expect("prepare workdir");
        assert_eq!(returned_dir, host_dir);
        assert!(
            !host_root.join("stale.txt").exists(),
            "stale manifest entry should be removed"
        );
        assert_eq!(
            std::fs::read_to_string(host_root.join("src/main.rs")).unwrap(),
            "fn main() {}"
        );
        assert_eq!(
            std::fs::read_to_string(host_root.join("docs/设计.md")).unwrap(),
            "# 设计"
        );
        let entries = read_manifest(&manifest);
        assert!(entries.contains(&"src/main.rs".to_string()));
        assert!(entries.contains(&"docs/设计.md".to_string()));
        assert!(!entries.contains(&"stale.txt".to_string()));
        let cache_dir = cache_dir.expect("npm cache dir");
        assert_eq!(cache_dir, host_npm_cache_dir(&config, session_id).unwrap());
        assert!(std::path::Path::new(&cache_dir).is_dir());
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn parse_container_labels_reads_fingerprint_from_single_inspect_json() {
        let expected = ContainerFingerprint::new(
            "rust:1-bookworm",
            "none",
            "/cache/ses_1",
            "",
            "1",
            "ses_1",
            "/host/sandboxes",
        );
        let raw = serde_json::json!({
            "atoms.image": expected.image,
            "atoms.network": expected.network,
            "atoms.npm_cache": expected.npm_cache,
            "atoms.proxy_cleared": expected.proxy_cleared,
            "atoms.hardened": expected.hardened,
            "atoms.session": expected.session,
            "atoms.workdir": expected.workdir,
            "unrelated.label": "ignored",
        })
        .to_string();
        let parsed = fingerprint_from_labels(&parse_container_labels(&raw));
        assert_eq!(parsed, expected);
        assert_eq!(parsed.image, "rust:1-bookworm");
        assert_eq!(parsed.proxy_cleared, "");
        assert_eq!(parsed.workdir, "/host/sandboxes");
    }

    #[test]
    fn parse_container_labels_handles_null_missing_and_invalid_output() {
        for raw in ["", "  ", "null", "{invalid", "[]"] {
            let labels = parse_container_labels(raw);
            assert!(labels.is_empty(), "raw={raw:?} should yield empty labels");
            let fp = fingerprint_from_labels(&labels);
            assert_eq!(fp.image, "");
            assert_eq!(fp.network, "");
            assert_eq!(fp.session, "");
        }
        // 缺失字段与 null 值都按空字符串处理，不与正常指纹误判相等。
        let parsed = fingerprint_from_labels(&parse_container_labels(
            r#"{"atoms.image":"rust:1-bookworm","atoms.network":null}"#,
        ));
        assert_eq!(parsed.image, "rust:1-bookworm");
        assert_eq!(parsed.network, "");
        assert_eq!(parsed.hardened, "");
        assert_eq!(
            parsed,
            ContainerFingerprint::new("rust:1-bookworm", "", "", "", "", "", "")
        );
    }

    #[test]
    fn build_run_args_always_drops_capabilities_and_blocks_privilege_escalation() {
        for (read_only, network_enabled, network_label) in [
            ("true", false, "none"),
            ("true", true, "default"),
            ("false", false, "none"),
            ("false", true, "net:atoms-preview"),
        ] {
            let read_only = read_only.to_string();
            let config = Config::from_lookup(move |key| {
                (key == "SANDBOX_READ_ONLY_ROOT").then(|| read_only.clone())
            });
            let hardened = if config.sandbox_read_only_root {
                "1"
            } else {
                "0"
            };
            let fingerprint = ContainerFingerprint::new(
                "node:24-bookworm",
                network_label,
                "",
                "",
                hardened,
                "ses_a",
                "/host/sandboxes",
            );
            let args = build_run_args(
                &config,
                "atoms-sbx-ses_a-12345678",
                "node:24-bookworm",
                network_label,
                "/host/sandboxes/ses_a",
                None,
                network_enabled,
                &fingerprint,
            );
            assert!(
                args.iter().any(|arg| arg == "--cap-drop=ALL"),
                "missing --cap-drop=ALL in {args:?}"
            );
            assert!(
                args.iter()
                    .any(|arg| arg == "--security-opt=no-new-privileges"),
                "missing --security-opt=no-new-privileges in {args:?}"
            );
            // 仅保留写挂载目录所需的最小能力，其余能力保持丢弃。
            assert!(args.iter().any(|arg| arg == "--cap-add=DAC_OVERRIDE"));
            assert!(args.iter().any(|arg| arg == "--cap-add=FOWNER"));
        }
    }
}
