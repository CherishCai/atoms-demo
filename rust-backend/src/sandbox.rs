//! 容器沙箱：通过 podman / docker CLI 管理会话级容器并执行命令。
//!
//! 说明（adk-rust 能力核实）：`adk-rust 3.0.0` 的 `full` 特性档虽然包含 `sandbox` / `code` /
//! `code-tools`（其 `adk-code` 的 `docker` 特性依赖 `bollard 0.18`），但当前工程只启用 `openai`
//! 特性，且该层没有面向「会话级容器 + 交互式终端」的稳定 API；因此这里直接封装容器运行时 CLI
//! （优先 podman，回退 docker），保持零新依赖。运行时不可用时回退为「模拟运行」，接口行为一致。

use std::collections::HashMap;
use std::process::Stdio;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use tokio::io::{AsyncRead, AsyncReadExt};
use tokio::process::Command;
use tokio::sync::mpsc;

use crate::config::Config;
use crate::models::EngineEvent;

/// 实际选用的沙箱运行时。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Runtime {
    Podman,
    Docker,
    Simulated,
}

impl Runtime {
    pub fn as_str(&self) -> &'static str {
        match self {
            Runtime::Podman => "podman",
            Runtime::Docker => "docker",
            Runtime::Simulated => "simulated",
        }
    }
}

/// 终端 / 运行命令白名单（首词）与危险模式黑名单。
///
/// 说明：白名单按「首词」过滤（组合命令按 shell 语义拆分后逐段校验，见 `shell_commands`），并叠加黑名单、
/// 命令替换拦截与容器隔离（`--network none`、`--pids-limit`、`--memory`、`--cpus`）形成多层防护；
/// `sh`/`bash` 这类 shell 解释器可执行任意子命令，因此不在白名单内。单用户演示期该防护足够；
/// 若面向多人共享环境，应改为命令模板白名单。
const ALLOWED: &[&str] = &[
    "ls", "cat", "pwd", "echo", "whoami", "id", "uname", "head", "tail", "wc", "grep", "sed",
    "find", "env", "date", "tree", "file", "stat", "df", "du", "free", "ps", "which", "rustc",
    "cargo", "node", "npm", "pnpm", "npx", "python", "python3", "go", "sqlite3", "git", "jq",
    "diff", "cmp", "sort", "uniq", "cut", "tr", "tee", "nl", "seq", "basename", "dirname",
    "realpath", "readlink", "printf", "touch", "mkdir", "patch", "gcc", "g++", "clang", "javac",
    "java", "true", "false",
];
const FORBIDDEN: &[&str] = &[
    "rm -rf /", ":(){", "mkfs", "dd if=", "shutdown", "reboot", "sudo ",
];
/// 禁止通过环境变量注入代码或动态库加载路径。
const BLOCKED_ENV_NAMES: &[&str] = &[
    "LD_PRELOAD",
    "LD_LIBRARY_PATH",
    "DYLD_INSERT_LIBRARIES",
    "BASH_ENV",
    "ENV",
    "NODE_OPTIONS",
    "PYTHONSTARTUP",
    "PYTHONPATH",
    "PYTHONHOME",
    "PERL5OPT",
    "RUBYOPT",
    "JAVA_TOOL_OPTIONS",
    "_JAVA_OPTIONS",
    "RUSTC_WRAPPER",
    "RUSTC_WORKSPACE_WRAPPER",
    "GIT_EXTERNAL_DIFF",
    "GIT_SSH_COMMAND",
    "GIT_PAGER",
    "GIT_EDITOR",
    "PAGER",
    "EDITOR",
    "VISUAL",
];
/// `find` 中可执行任意子命令或删除文件的参数。
const BLOCKED_FIND_FLAGS: &[&str] = &["-exec", "-execdir", "-ok", "-okdir", "-delete"];
/// 默认 Rust 运行产物路径；仅允许在同一条命令中由 `rustc -o` 生成后执行。
const RUST_ARTIFACT_PATH: &str = "/tmp/app";

/// 拒绝未转义的命令替换 / 进程替换，避免借助 `$(...)`、反引号或 `<(...)` 绕过首词白名单。
fn has_shell_substitution(cmd: &str) -> bool {
    let mut chars = cmd.chars().peekable();
    let mut quote: Option<char> = None;
    while let Some(ch) = chars.next() {
        match quote {
            Some('\'') => {
                if ch == '\'' {
                    quote = None;
                }
            }
            Some('"') => match ch {
                '"' => quote = None,
                '\\' => {
                    chars.next();
                }
                '`' => return true,
                '$' if chars.peek() == Some(&'(') => return true,
                _ => {}
            },
            Some(_) => unreachable!(),
            None => match ch {
                '\'' => quote = Some('\''),
                '"' => quote = Some('"'),
                '\\' => {
                    chars.next();
                }
                '`' => return true,
                '$' if chars.peek() == Some(&'(') => return true,
                '<' | '>' if chars.peek() == Some(&'(') => return true,
                _ => {}
            },
        }
    }
    false
}

fn env_assignment_name(word: &str) -> Option<&str> {
    is_env_assignment(word).then(|| word.split_once('=').map(|(name, _)| name))?
}

fn check_env_assignment(word: &str) -> Result<(), String> {
    let Some(name) = env_assignment_name(word) else {
        return Ok(());
    };
    if BLOCKED_ENV_NAMES
        .iter()
        .any(|blocked| name.eq_ignore_ascii_case(blocked))
    {
        return Err(format!("环境变量 `{name}` 被沙箱安全策略禁止"));
    }
    Ok(())
}

fn whitelist_error(base: &str) -> String {
    format!("命令 `{base}` 不在白名单内（允许：ls/cat/rustc/cargo/node 等）")
}

/// 判断当前简单命令是否由 `rustc -o /tmp/app` 生成了默认运行产物。
fn builds_rust_artifact(base: &str, rest: &[String]) -> bool {
    base == "rustc"
        && rest
            .windows(2)
            .any(|pair| pair[0] == "-o" && pair[1] == RUST_ARTIFACT_PATH)
}

/// 检测 `sed` 脚本中的 GNU `e` 命令 / `s///e` 执行标志，以及 `-f` 脚本文件参数。
fn validate_sed_command(rest: &[String]) -> Result<(), String> {
    let mut scripts: Vec<&str> = Vec::new();
    let mut explicit_expr = false;
    let mut index = 0;
    while index < rest.len() {
        let arg = rest[index].as_str();
        if arg == "-e" || arg == "--expression" {
            explicit_expr = true;
            if let Some(script) = rest.get(index + 1) {
                scripts.push(script);
            }
            index += 2;
            continue;
        }
        if let Some(script) = arg.strip_prefix("--expression=") {
            explicit_expr = true;
            scripts.push(script);
            index += 1;
            continue;
        }
        if arg.starts_with("-e") && arg.len() > 2 {
            explicit_expr = true;
            scripts.push(&arg[2..]);
            index += 1;
            continue;
        }
        if arg == "-f"
            || arg.starts_with("-f")
            || arg.starts_with("--file")
            || (arg.starts_with('-') && !arg.starts_with("--") && arg[1..].contains('f'))
        {
            return Err("sed 的 -f 脚本文件参数被沙箱安全策略禁止".into());
        }
        if !arg.starts_with('-') && !explicit_expr && scripts.is_empty() {
            scripts.push(arg);
        }
        index += 1;
    }
    if scripts.iter().any(|script| sed_script_runs_command(script)) {
        return Err("sed 的 e 执行命令被沙箱安全策略禁止".into());
    }
    Ok(())
}

fn consume_sed_regex(chars: &[char], mut i: usize, delimiter: char) -> usize {
    i += 1;
    let mut escaped = false;
    while i < chars.len() {
        let ch = chars[i];
        i += 1;
        if escaped {
            escaped = false;
        } else if ch == '\\' {
            escaped = true;
        } else if ch == delimiter {
            break;
        }
    }
    i
}

fn sed_script_runs_command(script: &str) -> bool {
    let chars: Vec<char> = script.chars().collect();
    let mut i = 0;
    while i < chars.len() {
        while i < chars.len() && matches!(chars[i], ' ' | '\t' | '\r' | '\n' | ';') {
            i += 1;
        }
        if i >= chars.len() {
            break;
        }
        // 解析零到两个地址（行号、`$`、/regex/、\c regex c），随后读取命令字符。
        let mut addresses = 0;
        loop {
            let start = i;
            match chars[i] {
                '$' => i += 1,
                '0'..='9' => {
                    i += 1;
                    while i < chars.len() && (chars[i].is_ascii_digit() || chars[i] == '~') {
                        i += 1;
                    }
                }
                '/' => i = consume_sed_regex(&chars, i, '/'),
                '\\' if i + 1 < chars.len() => {
                    let delimiter = chars[i + 1];
                    i = consume_sed_regex(&chars, i + 1, delimiter);
                }
                _ => {}
            }
            if i == start {
                break;
            }
            addresses += 1;
            while i < chars.len() && chars[i].is_whitespace() {
                i += 1;
            }
            if addresses == 1 && i < chars.len() && chars[i] == ',' {
                i += 1;
                continue;
            }
            while i < chars.len() && (chars[i] == '!' || chars[i].is_whitespace()) {
                i += 1;
            }
            break;
        }
        if i >= chars.len() {
            break;
        }
        let command = chars[i];
        if command == '{' || command == '}' {
            i += 1;
            continue;
        }
        if command == 'e' {
            let next = chars.get(i + 1).copied();
            if next.is_none_or(|c| c.is_whitespace() || c == ';' || c == '}') {
                return true;
            }
        }
        if command == 's' {
            i += 1;
            if i >= chars.len() {
                continue;
            }
            let delimiter = chars[i];
            i += 1;
            if delimiter == '\\' || delimiter.is_alphanumeric() || delimiter.is_whitespace() {
                continue;
            }
            let mut sections = 0usize;
            let mut escaped = false;
            while i < chars.len() {
                let ch = chars[i];
                if escaped {
                    escaped = false;
                    i += 1;
                    continue;
                }
                if ch == '\\' {
                    escaped = true;
                    i += 1;
                    continue;
                }
                if ch == '\n' {
                    break;
                }
                if ch == delimiter {
                    sections += 1;
                    i += 1;
                    if sections == 2 {
                        while i < chars.len()
                            && !matches!(chars[i], ';' | '\n' | '}' | ' ' | '\t' | '\r')
                        {
                            if chars[i] == 'e' {
                                return true;
                            }
                            i += 1;
                        }
                        break;
                    }
                    continue;
                }
                i += 1;
            }
            continue;
        }
        while i < chars.len() && !matches!(chars[i], ';' | '\n' | '}') {
            i += 1;
        }
    }
    false
}

/// 校验单段简单命令（含 `env` 嵌套命令、`find` / `sed` 危险参数限制）。
fn validate_simple_command(
    words: &[String],
    depth: usize,
    rust_artifact_ready: bool,
) -> Result<(), String> {
    if depth > 4 {
        return Err("命令嵌套过深".into());
    }
    let mut index = 0;
    while index < words.len() && is_env_assignment(&words[index]) {
        check_env_assignment(&words[index])?;
        index += 1;
    }
    let Some(head) = words.get(index) else {
        return Ok(());
    };
    let base = head.rsplit('/').next().unwrap_or(head);
    let rest = &words[index + 1..];
    if base == "env" {
        let mut pos = 0;
        while pos < rest.len() {
            let word = &rest[pos];
            if word == "--" {
                pos += 1;
                break;
            }
            match word.as_str() {
                "-i" | "-0" | "-v" | "--ignore-environment" | "--null" | "--debug" => pos += 1,
                "-u" | "-C" | "--unset" | "--chdir" => pos += 2,
                _ if word.starts_with("--unset=") || word.starts_with("--chdir=") => pos += 1,
                _ if is_env_assignment(word) => {
                    check_env_assignment(word)?;
                    pos += 1;
                }
                _ if word.starts_with('-') => return Err(format!("env 参数 `{word}` 不被允许")),
                _ => break,
            }
        }
        if pos >= rest.len() {
            return Ok(());
        }
        return validate_simple_command(&rest[pos..], depth + 1, rust_artifact_ready);
    }
    if head == RUST_ARTIFACT_PATH {
        return if rust_artifact_ready {
            Ok(())
        } else {
            Err(format!(
                "命令 `{RUST_ARTIFACT_PATH}` 只能在同一条命令中由 rustc -o 构建后执行"
            ))
        };
    }
    if base == "find"
        && rest
            .iter()
            .any(|arg| BLOCKED_FIND_FLAGS.contains(&arg.as_str()))
    {
        return Err("find 的 -exec / -delete 参数被沙箱安全策略禁止".into());
    }
    if base == "sed" {
        validate_sed_command(rest)?;
    }
    if ALLOWED.contains(&base) {
        return Ok(());
    }
    Err(whitelist_error(base))
}

/// 按 shell 语义拆分组合命令：`;`、`&&`、`||`、`|`、`&`（后台）与换行作为分隔符；
/// 引号（`'...'` / `"..."`）与反斜杠转义内的分隔符视为普通参数，重定向 `2>&1` / `&>` 不拆分。
fn shell_commands(cmd: &str) -> Vec<Vec<String>> {
    let mut commands: Vec<Vec<String>> = Vec::new();
    let mut words: Vec<String> = Vec::new();
    let mut word = String::new();
    let mut word_started = false;
    let mut quote: Option<char> = None;
    let mut chars = cmd.chars().peekable();
    let mut prev_char: Option<char> = None;

    fn flush_word(words: &mut Vec<String>, word: &mut String, word_started: &mut bool) {
        if *word_started {
            words.push(std::mem::take(word));
            *word_started = false;
        }
    }
    fn flush_command(commands: &mut Vec<Vec<String>>, words: &mut Vec<String>) {
        if !words.is_empty() {
            commands.push(std::mem::take(words));
        }
    }

    while let Some(ch) = chars.next() {
        match quote {
            Some('\'') => {
                if ch == '\'' {
                    quote = None;
                } else {
                    word.push(ch);
                }
            }
            Some('"') => {
                if ch == '"' {
                    quote = None;
                } else if ch == '\\' {
                    if let Some(next) = chars.next() {
                        word.push(next);
                    }
                } else {
                    word.push(ch);
                }
            }
            Some(_) => unreachable!(),
            None => match ch {
                '\'' => {
                    quote = Some('\'');
                    word_started = true;
                }
                '"' => {
                    quote = Some('"');
                    word_started = true;
                }
                '\\' => {
                    if let Some(next) = chars.next() {
                        word.push(next);
                        word_started = true;
                    }
                }
                ' ' | '\t' | '\r' => flush_word(&mut words, &mut word, &mut word_started),
                '\n' | ';' => {
                    flush_word(&mut words, &mut word, &mut word_started);
                    flush_command(&mut commands, &mut words);
                }
                '|' => {
                    if chars.peek() == Some(&'|') {
                        chars.next();
                    }
                    flush_word(&mut words, &mut word, &mut word_started);
                    flush_command(&mut commands, &mut words);
                }
                '&' => {
                    let next = chars.peek().copied();
                    if next == Some('&') {
                        chars.next();
                        flush_word(&mut words, &mut word, &mut word_started);
                        flush_command(&mut commands, &mut words);
                    } else if next == Some('>') || prev_char == Some('>') {
                        // 重定向（`2>&1`、`&>file`）不是命令分隔符。
                        word.push('&');
                        word_started = true;
                    } else {
                        flush_word(&mut words, &mut word, &mut word_started);
                        flush_command(&mut commands, &mut words);
                    }
                }
                other => {
                    word.push(other);
                    word_started = true;
                }
            },
        }
        prev_char = Some(ch);
    }
    flush_word(&mut words, &mut word, &mut word_started);
    flush_command(&mut commands, &mut words);
    commands
}

fn is_env_assignment(word: &str) -> bool {
    let Some((name, _value)) = word.split_once('=') else {
        return false;
    };
    let mut chars = name.chars();
    match chars.next() {
        Some(first) if first.is_ascii_alphabetic() || first == '_' => {}
        _ => return false,
    }
    chars.all(|c| c.is_ascii_alphanumeric() || c == '_')
}

/// 校验终端命令：白名单 + 黑名单 + 长度限制。
pub fn validate_terminal_command(raw: &str) -> Result<String, String> {
    let cmd = raw.trim();
    if cmd.is_empty() {
        return Err("命令不能为空".into());
    }
    if cmd.chars().count() > 400 {
        return Err("命令过长（最多 400 字符）".into());
    }
    let lower = cmd.to_ascii_lowercase();
    if FORBIDDEN.iter().any(|f| lower.contains(*f)) {
        return Err("该命令被沙箱安全策略禁止".into());
    }
    if has_shell_substitution(cmd) {
        return Err("命令包含不允许的命令替换".into());
    }
    // 组合命令按 shell 语义拆分（引号 / 转义内的 ; | & 属于参数），逐个校验简单命令（支持 env 嵌套与 VAR=value 前缀）。
    let mut checked = 0usize;
    let mut rust_artifact_ready = false;
    for words in shell_commands(cmd) {
        let Some(start) = words.iter().position(|word| !is_env_assignment(word)) else {
            continue;
        };
        validate_simple_command(&words, 0, rust_artifact_ready)?;
        checked += 1;
        let head = words[start].as_str();
        let base = head.rsplit('/').next().unwrap_or(head);
        rust_artifact_ready = builds_rust_artifact(base, &words[start + 1..]);
    }
    if checked == 0 {
        return Err("命令不能为空".into());
    }
    Ok(cmd.to_string())
}

/// 把产物路径规范化为容器 `/workspace` 下的安全相对路径：
/// 保留中文、空格等原始文件名（避免同名覆盖），只移除路径穿越（`..`、`.`）与绝对路径前缀。
pub fn sandbox_rel_path(path: &str) -> String {
    let normalized = path.replace('\\', "/");
    let mut parts: Vec<&str> = Vec::new();
    for segment in normalized.split('/') {
        let seg = segment.trim();
        if seg.is_empty() || seg == "." || seg == ".." {
            continue;
        }
        parts.push(seg);
    }
    if parts.is_empty() {
        "artifact.txt".to_string()
    } else {
        parts.join("/")
    }
}

/// 单引号 shell 转义：把内部 `'` 写成 `'\''`，避免路径中的引号截断命令。
fn shell_single_quote(value: &str) -> String {
    format!("'{}'", value.replace('\'', "'\\''"))
}

/// 按文件类型推导默认运行命令（使用容器内完整相对路径，与写入路径保持一致）。
pub fn default_command_for(path: &str) -> String {
    let rel = sandbox_rel_path(path);
    let quoted = shell_single_quote(&rel);
    if rel.ends_with(".rs") {
        format!("rustc --crate-type bin -o /tmp/app {quoted} && /tmp/app")
    } else if rel.ends_with(".py") {
        format!("python3 {quoted}")
    } else if rel.ends_with(".js") || rel.ends_with(".mjs") || rel.ends_with(".cjs") {
        format!("node {quoted}")
    } else if rel.ends_with(".md") {
        format!("wc -l {quoted} && head -n 20 {quoted}")
    } else if rel.ends_with(".json") {
        format!("cat {quoted} | head -n 40")
    } else {
        format!("ls -la && head -n 30 {quoted}")
    }
}

/// 检测可用运行时：`auto` 优先 podman，回退 docker；`none` 或未启用沙箱 → 模拟。
pub async fn detect_runtime(config: &Config) -> Runtime {
    if !config.sandbox_enabled {
        return Runtime::Simulated;
    }
    let pref = config.sandbox_runtime.trim().to_ascii_lowercase();
    let mut order: Vec<Runtime> = Vec::new();
    match pref.as_str() {
        "podman" => order.push(Runtime::Podman),
        "docker" => order.push(Runtime::Docker),
        "none" | "simulated" => return Runtime::Simulated,
        _ => {
            order.push(Runtime::Podman);
            order.push(Runtime::Docker);
        }
    }
    for rt in order {
        let bin = rt.as_str();
        let ok = Command::new(bin)
            .arg("version")
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .await
            .map(|s| s.success())
            .unwrap_or(false);
        if ok {
            return rt;
        }
    }
    Runtime::Simulated
}

/// 前端需求关键词（小写匹配）：命中后沙箱选用 Node 镜像，便于直接运行前端 / Node 产物。
const FRONTEND_KEYWORDS: &[&str] = &[
    "前端",
    "react",
    "vue",
    "angular",
    "svelte",
    "页面",
    "界面",
    "组件",
    "网页",
    "小程序",
    "node",
    "nodejs",
    "javascript",
    "typescript",
    "html",
    "css",
    "vite",
    "next.js",
    "nuxt",
];

/// 判断需求是否为前端方向（演示级关键词匹配，与演示编排共用）。
pub fn is_frontend_prompt(prompt: &str) -> bool {
    let kw = prompt.to_lowercase();
    FRONTEND_KEYWORDS.iter().any(|keyword| kw.contains(keyword))
}

/// 按需求选择沙箱镜像：前端需求使用 `SANDBOX_IMAGE_NODE`，其余使用默认 `SANDBOX_IMAGE`。
pub fn image_for_prompt<'a>(config: &'a Config, prompt: &str) -> &'a str {
    let node_image = config.sandbox_image_node.trim();
    if !node_image.is_empty() && is_frontend_prompt(prompt) {
        node_image
    } else {
        config.sandbox_image.as_str()
    }
}

/// 读取会话首条用户消息判断需求方向，返回本会话应使用的沙箱镜像。
pub async fn resolve_session_image(
    pool: &sqlx::SqlitePool,
    config: &Config,
    session_id: &str,
) -> String {
    let prompt = crate::repo::list_messages(pool, session_id)
        .await
        .ok()
        .and_then(|messages| {
            messages
                .into_iter()
                .find(|message| message.role == "user")
                .map(|message| message.content)
        })
        .unwrap_or_default();
    image_for_prompt(config, &prompt).to_string()
}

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
fn network_mode_label(config: &Config) -> &'static str {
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
const PREVIEW_CLEAR_PROXY_ARGS: &[&str] = &[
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

/// 单次命令在宿主机侧保留 / 回传的最大输出字符数；超限后继续排空管道但不再累积或转发，避免内存被打满。
const MAX_CAPTURED_OUTPUT_CHARS: usize = 64 * 1024;

/// 从管道分块读取输出：既流式发送给前端，又限制累积与发送量；单行超长也不会无界分配，
/// 超限后继续排空管道（防止子进程阻塞）但不再累积或转发。
async fn pump_pipe<R: AsyncRead + Unpin>(
    mut pipe: R,
    tx: mpsc::Sender<EngineEvent>,
    kind: String,
    session_id: String,
    run_id: String,
    stream: &'static str,
) -> String {
    let mut acc = String::new();
    let mut chars = 0usize;
    let mut truncated = false;
    let mut pending: Vec<u8> = Vec::new();
    let mut buf = [0u8; 4096];
    loop {
        let n = match pipe.read(&mut buf).await {
            Ok(0) => break,
            Ok(n) => n,
            Err(err) if err.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(_) => break,
        };
        if truncated {
            continue;
        }
        let mut text = String::new();
        pending.extend_from_slice(&buf[..n]);
        loop {
            match std::str::from_utf8(&pending) {
                Ok(valid) => {
                    text.push_str(valid);
                    pending.clear();
                    break;
                }
                Err(err) => {
                    let valid = err.valid_up_to();
                    if valid > 0
                        && let Ok(prefix) = std::str::from_utf8(&pending[..valid])
                    {
                        text.push_str(prefix);
                    }
                    match err.error_len() {
                        Some(bad) => {
                            text.push('\u{FFFD}');
                            pending.drain(..valid + bad);
                        }
                        None => {
                            pending.drain(..valid);
                            break;
                        }
                    }
                }
            }
        }
        if text.is_empty() {
            continue;
        }
        let len = text.chars().count();
        if chars + len <= MAX_CAPTURED_OUTPUT_CHARS {
            acc.push_str(&text);
            chars += len;
            let _ = send_chunk(&tx, &kind, &session_id, &run_id, stream, &text).await;
        } else {
            let remaining = MAX_CAPTURED_OUTPUT_CHARS.saturating_sub(chars);
            if remaining > 0 {
                let clipped: String = text.chars().take(remaining).collect();
                acc.push_str(&clipped);
                let _ = send_chunk(&tx, &kind, &session_id, &run_id, stream, &clipped).await;
            }
            let notice = format!(
                "\n[输出超过 {} 字符上限，后续内容已截断]\n",
                MAX_CAPTURED_OUTPUT_CHARS
            );
            acc.push_str(&notice);
            let _ = send_chunk(&tx, &kind, &session_id, &run_id, stream, &notice).await;
            truncated = true;
        }
    }
    acc
}

/// 在容器内执行命令并流式发送 `EngineEvent`（`RunOutput` / `TerminalOutput`）。
/// 返回 (完整输出, 退出码)。`kind`: `run` | `terminal`。
#[allow(clippy::too_many_arguments)]
pub async fn exec_stream(
    config: &Config,
    runtime: Runtime,
    container: Option<&str>,
    session_id: &str,
    run_id: &str,
    command: &str,
    kind: &str,
    tx: mpsc::Sender<EngineEvent>,
) -> (String, i64) {
    if runtime == Runtime::Simulated || container.is_none() {
        return simulate_exec(config, session_id, run_id, command, kind, tx).await;
    }
    let bin = runtime.as_str();
    let name = container.unwrap_or_default();
    let timeout_ms = config.sandbox_timeout_ms.max(1000);
    let inner_secs = timeout_ms.div_ceil(1000);
    let inner_timeout = format!("{inner_secs}s");
    // 用非登录 shell：`sh -lc` 会读 /etc/profile 重置 PATH，丢掉镜像 ENV 里的工具链路径（如 rust 镜像的 /usr/local/cargo/bin）。
    // 容器内套一层 `timeout`：超时时终止容器内整个进程组，避免只杀 CLI 客户端而让命令继续占用容器。
    let mut child = match Command::new(bin)
        .args([
            "exec",
            name,
            "timeout",
            "-s",
            "TERM",
            "-k",
            "2",
            inner_timeout.as_str(),
            "sh",
            "-c",
            command,
        ])
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
    {
        Ok(c) => c,
        Err(e) => {
            let msg = format!("{bin} exec 启动失败: {e}\n");
            let _ = send_chunk(&tx, kind, session_id, run_id, "stderr", &msg).await;
            return (msg, 127);
        }
    };
    let stdout = child.stdout.take();
    let stderr = child.stderr.take();
    let tx_out = tx.clone();
    let sid = session_id.to_string();
    let rid = run_id.to_string();
    let k = kind.to_string();
    let out_task = tokio::spawn(async move {
        match stdout {
            Some(pipe) => pump_pipe(pipe, tx_out, k, sid, rid, "stdout").await,
            None => String::new(),
        }
    });
    let tx_err = tx.clone();
    let sid2 = session_id.to_string();
    let rid2 = run_id.to_string();
    let k2 = kind.to_string();
    let err_task = tokio::spawn(async move {
        match stderr {
            Some(pipe) => pump_pipe(pipe, tx_err, k2, sid2, rid2, "stderr").await,
            None => String::new(),
        }
    });
    let timeout = Duration::from_millis(timeout_ms);
    // 给容器内 timeout 留出 TERM → KILL 的收尾时间，等待其自行返回退出码。
    let wait_limit = Duration::from_secs(inner_secs + 3);
    let code = match tokio::time::timeout(wait_limit, child.wait()).await {
        Ok(Ok(s)) => s.code().unwrap_or(1) as i64,
        Ok(Err(_)) => {
            let _ = child.kill().await;
            // 回收子进程，避免留下僵尸进程。
            let _ = tokio::time::timeout(Duration::from_secs(2), child.wait()).await;
            return ("命令执行失败".into(), 1);
        }
        Err(_) => {
            let _ = child.kill().await;
            // 兜底：容器内 timeout 未生效（如镜像缺少 timeout）时至少回收 CLI 子进程。
            let _ = tokio::time::timeout(Duration::from_secs(2), child.wait()).await;
            let msg = format!("命令超时（超过 {} ms），已终止。\n", timeout.as_millis());
            let _ = send_chunk(&tx, kind, session_id, run_id, "stderr", &msg).await;
            return (msg, 124);
        }
    };
    let out = out_task.await.unwrap_or_default();
    let err = err_task.await.unwrap_or_default();
    let mut combined = format!("{out}{err}");
    if code == 124 {
        let msg = format!("命令超时（超过 {} ms），已终止。\n", timeout.as_millis());
        let _ = send_chunk(&tx, kind, session_id, run_id, "stderr", &msg).await;
        combined.push_str(&msg);
    }
    (combined, code)
}

async fn send_chunk(
    tx: &mpsc::Sender<EngineEvent>,
    kind: &str,
    session_id: &str,
    run_id: &str,
    stream: &str,
    delta: &str,
) -> Result<(), ()> {
    let event = if kind == "terminal" {
        EngineEvent::TerminalOutput {
            session_id: session_id.to_string(),
            stream: stream.to_string(),
            delta: delta.to_string(),
        }
    } else {
        EngineEvent::RunOutput {
            run_id: run_id.to_string(),
            stream: stream.to_string(),
            delta: delta.to_string(),
        }
    };
    tx.send(event).await.map_err(|_| ())
}

/// 模拟运行：按命令类型产出贴近真实的输出并流式发送，保证无容器环境也可完整演示。
async fn simulate_exec(
    config: &Config,
    session_id: &str,
    run_id: &str,
    command: &str,
    kind: &str,
    tx: mpsc::Sender<EngineEvent>,
) -> (String, i64) {
    let delay = config.demo_delay_ms.clamp(10, 120);
    let (lines, code): (Vec<String>, i64) = if command.contains("rustc") {
        (
            vec![
                "   Compiling sandbox output v0.1.0 (/workspace)".to_string(),
                "    Finished `dev` profile [unoptimized + debuginfo] target(s) in 0.84s"
                    .to_string(),
                "     Running `/tmp/app`".to_string(),
                "sandbox check ok: 1 artifact compiled and executed".to_string(),
                "[simulated] 容器运行时不可用，以上为模拟输出".to_string(),
            ],
            0,
        )
    } else if command.contains("ls") {
        (
            vec![
                "总用量 8".to_string(),
                "drwxr-xr-x 2 root root 4096 docs".to_string(),
                "-rw-r--r-- 1 root root  512 models.rs".to_string(),
                "[simulated] 容器运行时不可用，以上为模拟输出".to_string(),
            ],
            0,
        )
    } else if command.contains("fail") || command.contains("exit 1") {
        (
            vec![
                "error: build failed with 1 previous error".to_string(),
                "[simulated] 退出码 1".to_string(),
            ],
            1,
        )
    } else {
        (
            vec![
                "[simulated] 沙箱未连接容器运行时（podman / docker 不可用）".to_string(),
                "已按演示模式返回结果，退出码 0".to_string(),
            ],
            0,
        )
    };
    let mut acc = String::new();
    for line in lines {
        let chunk = format!("{line}\n");
        acc.push_str(&chunk);
        let _ = send_chunk(&tx, kind, session_id, run_id, "stdout", &chunk).await;
        tokio::time::sleep(Duration::from_millis(delay * 6)).await;
    }
    (acc, code)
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
fn orphan_container_names_for_workdir(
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
pub fn remove_session_workdir(config: &Config, session_id: &str) {
    if session_id.is_empty()
        || session_id == "."
        || session_id == ".."
        || session_id.contains('/')
        || session_id.contains('\\')
    {
        return;
    }
    let target = std::path::PathBuf::from(host_workdir(config, session_id));
    let _ = crate::safe_fs::remove_entry_no_follow(&target);
    // 同步清理会话级 npm 缓存目录，避免长期运行后缓存目录累积。
    if let Some(cache_dir) = host_npm_cache_dir(config, session_id) {
        let _ = crate::safe_fs::remove_entry_no_follow(std::path::Path::new(&cache_dir));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::Config;

    fn config_from(pairs: &[(&str, &str)]) -> Config {
        let owned: Vec<(String, String)> = pairs
            .iter()
            .map(|(k, v)| ((*k).to_string(), (*v).to_string()))
            .collect();
        Config::from_lookup(move |key| {
            owned
                .iter()
                .find(|(k, _)| k.as_str() == key)
                .map(|(_, v)| v.clone())
        })
    }

    fn simulated_config() -> Config {
        config_from(&[
            ("SANDBOX_ENABLED", "false"),
            ("SANDBOX_RUNTIME", "simulated"),
            ("DEMO_DELAY_MS", "10"),
        ])
    }

    #[test]
    fn runtime_as_str_matches_cli_names() {
        assert_eq!(Runtime::Podman.as_str(), "podman");
        assert_eq!(Runtime::Docker.as_str(), "docker");
        assert_eq!(Runtime::Simulated.as_str(), "simulated");
    }

    #[test]
    fn validate_trims_and_accepts_allowed_commands() {
        assert_eq!(validate_terminal_command("  ls -la  ").unwrap(), "ls -la");
        assert_eq!(
            validate_terminal_command("echo hello").unwrap(),
            "echo hello"
        );
        assert_eq!(
            validate_terminal_command("cat docs/调研报告.md | head -n 20").unwrap(),
            "cat docs/调研报告.md | head -n 20"
        );
        assert_eq!(
            validate_terminal_command("cargo check && rustc --version").unwrap(),
            "cargo check && rustc --version"
        );
        assert_eq!(
            validate_terminal_command("/usr/bin/env node -v").unwrap(),
            "/usr/bin/env node -v"
        );
    }

    #[test]
    fn validate_handles_quotes_escapes_redirections_and_env_prefix() {
        // 引号 / 转义里的 `|`、`;`、`&` 是参数而非命令分隔符。
        for raw in [
            r#"grep -rn "run_demo.sh\|rust_core\|py_client" /workspace --include=*.py --include=*.md"#,
            "grep -E 'foo|bar' notes.md",
            r"grep foo\|bar notes.md",
            r#"grep "a;b&c" notes.md"#,
            "python3 app.py 2>&1 | head -n 5",
            r#"ls "a & b""#,
            "TODO_FILE=/tmp/todo.json python3 scripts/todo.py list",
            "sed -n '1,20p' docs/research.md",
            "sed -i 's/foo/bar/g' scripts/example.py",
            r#"python3 -c "import os; [os.remove('/workspace/scripts/'+f) for f in ('_patch.py','_check.py','_del.py','_rm.py','_tool.py','_cleanup.py') if os.path.exists('/workspace/scripts/'+f)]; print(sorted(os.listdir('/workspace/scripts')))""#,
        ] {
            assert_eq!(validate_terminal_command(raw).unwrap(), raw, "raw={raw}");
        }
        // 真实分隔符后的非法命令仍然拒绝。
        let err = validate_terminal_command("ls | curl http://example.com").unwrap_err();
        assert!(err.contains("`curl`"), "unexpected error: {err}");
        let err = validate_terminal_command("echo ok; sh -c id").unwrap_err();
        assert!(err.contains("`sh`"), "unexpected error: {err}");
        let err = validate_terminal_command("ls && sudo id").unwrap_err();
        assert!(
            err.contains("该命令被沙箱安全策略禁止"),
            "unexpected error: {err}"
        );
        assert!(validate_terminal_command(" ; ").is_err());
    }

    #[test]
    fn validate_rejects_empty_command() {
        assert_eq!(validate_terminal_command("").unwrap_err(), "命令不能为空");
        assert_eq!(
            validate_terminal_command("   \t ").unwrap_err(),
            "命令不能为空"
        );
    }

    #[test]
    fn validate_rejects_overlong_command() {
        let long = "a".repeat(401);
        assert_eq!(
            validate_terminal_command(&long).unwrap_err(),
            "命令过长（最多 400 字符）"
        );
        let edge = format!("echo {}", "b".repeat(395));
        assert!(validate_terminal_command(&edge).is_ok());
    }

    #[test]
    fn validate_rejects_forbidden_patterns() {
        for raw in [
            "rm -rf /",
            "ls; rm -rf / ",
            ":(){ :|:& };:",
            "mkfs.ext4 /dev/sda",
            "dd if=/dev/zero of=/dev/sda",
            "shutdown -h now",
            "reboot",
            "sudo cat /etc/shadow",
        ] {
            assert_eq!(
                validate_terminal_command(raw).unwrap_err(),
                "该命令被沙箱安全策略禁止",
                "raw={raw}"
            );
        }
    }

    #[test]
    fn validate_rejects_commands_outside_allowlist() {
        assert_eq!(
            validate_terminal_command("curl http://example.com").unwrap_err(),
            "命令 `curl` 不在白名单内（允许：ls/cat/rustc/cargo/node 等）"
        );
        assert_eq!(
            validate_terminal_command("ls && foobar --x").unwrap_err(),
            "命令 `foobar` 不在白名单内（允许：ls/cat/rustc/cargo/node 等）"
        );
        // basename 参与白名单校验：路径有效时仍放行；无效路径则拒绝。
        assert_eq!(
            validate_terminal_command("/opt/custom/tool").unwrap_err(),
            "命令 `tool` 不在白名单内（允许：ls/cat/rustc/cargo/node 等）"
        );
        assert!(validate_terminal_command("/bin/ls -la").is_ok());
    }

    #[test]
    fn default_command_for_matches_file_type() {
        assert_eq!(
            default_command_for("rust-backend/src/main.rs"),
            "rustc --crate-type bin -o /tmp/app 'rust-backend/src/main.rs' && /tmp/app"
        );
        assert_eq!(
            default_command_for("docs/调研报告.md"),
            "wc -l 'docs/调研报告.md' && head -n 20 'docs/调研报告.md'"
        );
        assert_eq!(default_command_for("app/main.py"), "python3 'app/main.py'");
        assert_eq!(default_command_for("web/index.js"), "node 'web/index.js'");
        assert_eq!(
            default_command_for("data/config.json"),
            "cat 'data/config.json' | head -n 40"
        );
        assert_eq!(
            default_command_for("notes/readme.txt"),
            "ls -la && head -n 30 'notes/readme.txt'"
        );
        assert_eq!(default_command_for("plain"), "ls -la && head -n 30 'plain'");
    }

    #[test]
    fn validate_accepts_default_run_commands_and_extended_tools() {
        for path in [
            "rust-backend/src/main.rs",
            "app/main.py",
            "web/index.js",
            "docs/调研报告.md",
            "data/config.json",
            "notes/readme.txt",
            "plain",
        ] {
            let command = default_command_for(path);
            assert_eq!(
                validate_terminal_command(&command).unwrap(),
                command,
                "path={path}"
            );
        }
        for raw in [
            "rustc --crate-type bin -o /tmp/app 'main.rs' && /tmp/app --flag",
            "npx vite build",
            "jq '.scripts' package.json",
            "grep -rn TODO . | sort | uniq -c | sort -rn | head -n 10",
            "diff a.txt b.txt || true",
            "find . -name '*.rs' -not -path './target/*'",
            "sed -E 's/foo/bar/g' notes.md",
            "sed 's/a;b/c/g' notes.md",
            "sed 's/1e/2/' notes.md",
            "env FOO=1 node -v",
            "echo '$(curl http://example.com)'",
        ] {
            assert_eq!(validate_terminal_command(raw).unwrap(), raw, "raw={raw}");
        }
    }

    #[test]
    fn validate_rejects_shell_substitution_and_privileged_bypasses() {
        for raw in [
            "echo $(curl http://example.com)",
            "echo `curl http://example.com`",
            r#"echo "$(curl http://example.com)""#,
            "cat <(curl http://example.com)",
            "echo ok && /usr/bin/env sh -c id",
            "env curl http://example.com",
            "env -S 'sh -c id'",
            "LD_PRELOAD=/tmp/x.so ls",
            "NODE_OPTIONS=--require=/tmp/x.js node app.js",
            "RUSTC_WRAPPER=/bin/sh cargo build",
            "PYTHONPATH=/workspace python3 app.py",
            "find . -name '*.rs' -exec sh -c id \\;",
            "find . -delete",
            "sed -n '1e id' file.txt",
            "sed -e 's/foo/bar/e' file.txt",
            "sed '/x/e id' file.txt",
            "sed '/a;b/e id' file.txt",
            "sed '1{e id}' file.txt",
            "sed -f script.sed file.txt",
            "sed -nf script.sed file.txt",
            "sed -fn script.sed file.txt",
            "cp /bin/sh /tmp/app",
            "mv /bin/sh ./app",
            "/tmp/app",
            "echo '#!/bin/sh' > /tmp/app && /tmp/app",
            "rustc -o /tmp/app main.rs && echo hi > /tmp/app && /tmp/app",
            "./sh -c id",
            "./app --port 3000",
            "/workspace/scripts/run.sh",
            "/tmp/other-binary",
            "/opt/custom/tool",
        ] {
            let err = validate_terminal_command(raw).unwrap_err();
            assert!(
                !err.is_empty(),
                "raw={raw} should be rejected with a readable message"
            );
        }
    }

    #[test]
    fn sandbox_rel_path_preserves_chinese_names_and_blocks_traversal() {
        assert_eq!(sandbox_rel_path("docs/调研报告.md"), "docs/调研报告.md");
        assert_eq!(
            sandbox_rel_path("docs/协作方案说明.md"),
            "docs/协作方案说明.md"
        );
        assert_eq!(sandbox_rel_path("docs/评审报告.md"), "docs/评审报告.md");
        assert_eq!(
            sandbox_rel_path("/rust-backend/src/models.rs"),
            "rust-backend/src/models.rs"
        );
        assert_eq!(sandbox_rel_path("../../etc/passwd"), "etc/passwd");
        assert_eq!(sandbox_rel_path("a/./b/../c.txt"), "a/b/c.txt");
        assert_eq!(sandbox_rel_path("a\\b\\c.txt"), "a/b/c.txt");
        assert_eq!(sandbox_rel_path(""), "artifact.txt");
        // 三份中文文档不再互相覆盖，默认命令与写入路径一致。
        assert_ne!(
            sandbox_rel_path("docs/调研报告.md"),
            sandbox_rel_path("docs/评审报告.md")
        );
    }

    #[tokio::test]
    async fn detect_runtime_returns_simulated_when_disabled_or_explicit() {
        let disabled = config_from(&[("SANDBOX_ENABLED", "false"), ("SANDBOX_RUNTIME", "podman")]);
        assert_eq!(detect_runtime(&disabled).await, Runtime::Simulated);

        let explicit_none =
            config_from(&[("SANDBOX_ENABLED", "true"), ("SANDBOX_RUNTIME", "none")]);
        assert_eq!(detect_runtime(&explicit_none).await, Runtime::Simulated);

        let explicit_sim = config_from(&[
            ("SANDBOX_ENABLED", "true"),
            ("SANDBOX_RUNTIME", "simulated"),
        ]);
        assert_eq!(detect_runtime(&explicit_sim).await, Runtime::Simulated);
    }

    #[test]
    fn image_for_prompt_selects_node_only_for_frontend_requirements() {
        let cfg = config_from(&[
            ("SANDBOX_IMAGE", "rust:1-bookworm"),
            ("SANDBOX_IMAGE_NODE", "node:24-bookworm"),
        ]);
        for prompt in [
            "帮我写一个 React 前端页面",
            "用 Node 写一个脚本",
            "做一个 HTML + CSS 网页",
        ] {
            assert!(is_frontend_prompt(prompt), "prompt={prompt}");
            assert_eq!(image_for_prompt(&cfg, prompt), "node:24-bookworm");
        }
        for prompt in [
            "写一个 Python 数据分析脚本",
            "用 Rust 实现命令行工具",
            "帮我做一份方案文档",
        ] {
            assert!(!is_frontend_prompt(prompt), "prompt={prompt}");
            assert_eq!(image_for_prompt(&cfg, prompt), "rust:1-bookworm");
        }

        // 未配置 Node 镜像时始终回退默认镜像。
        let mut no_node = cfg.clone();
        no_node.sandbox_image_node.clear();
        assert_eq!(
            image_for_prompt(&no_node, "帮我写一个前端页面"),
            "rust:1-bookworm"
        );
    }

    #[test]
    fn preview_container_clears_injected_proxies() {
        for key in [
            "HTTP_PROXY=",
            "HTTPS_PROXY=",
            "ALL_PROXY=",
            "http_proxy=",
            "https_proxy=",
            "all_proxy=",
        ] {
            assert!(PREVIEW_CLEAR_PROXY_ARGS.contains(&key), "missing {key}");
        }
        assert!(
            PREVIEW_CLEAR_PROXY_ARGS
                .chunks(2)
                .all(|pair| pair[0] == "--env" && pair[1].ends_with('='))
        );
    }

    #[test]
    fn has_child_conflict_detects_file_vs_directory_paths() {
        let paths = vec![
            ".tmp".to_string(),
            ".tmp/ssr-entry.tsx".to_string(),
            "src/main.tsx".to_string(),
        ];
        assert!(has_child_conflict(".tmp", &paths));
        assert!(!has_child_conflict(".tmp/ssr-entry.tsx", &paths));
        assert!(has_child_conflict("src", &paths));
        assert!(!has_child_conflict("src/main", &paths));
    }

    #[test]
    fn network_mode_label_defaults_to_none_and_follows_config() {
        assert_eq!(network_mode_label(&config_from(&[])), "none");
        assert_eq!(
            network_mode_label(&config_from(&[("SANDBOX_NETWORK_ENABLED", "true")])),
            "default"
        );
        assert_eq!(
            network_mode_label(&config_from(&[("SANDBOX_NETWORK_ENABLED", "false")])),
            "none"
        );
    }

    #[test]
    fn host_npm_cache_dir_is_per_session_absolute_and_optional() {
        let explicit = config_from(&[("SANDBOX_NPM_CACHE_DIR", "/tmp/atoms-npm-cache-root/")]);
        assert_eq!(
            host_npm_cache_dir(&explicit, "ses_a").as_deref(),
            Some("/tmp/atoms-npm-cache-root/ses_a")
        );
        assert_ne!(
            host_npm_cache_dir(&explicit, "ses_a"),
            host_npm_cache_dir(&explicit, "ses_b")
        );
        let disabled = config_from(&[("SANDBOX_NPM_CACHE_DIR", "   ")]);
        assert_eq!(host_npm_cache_dir(&disabled, "ses_a"), None);
        let default = host_npm_cache_dir(&config_from(&[]), "ses_a").expect("default cache dir");
        assert!(std::path::Path::new(&default).is_absolute());
        assert!(default.ends_with("data/npm-cache/ses_a"));
    }

    #[test]
    fn default_command_for_escapes_single_quotes_in_path() {
        assert_eq!(
            default_command_for("app/it's.py"),
            "python3 'app/it'\\''s.py'"
        );
        assert_eq!(
            default_command_for("x'; touch_pwn; echo '.py"),
            "python3 'x'\\''; touch_pwn; echo '\\''.py'"
        );
    }

    #[test]
    fn orphan_container_names_only_returns_matching_workdir_unknown_containers() {
        let ps = concat!(
            "atoms-sbx-seskeep\tatoms.sandbox=1,atoms.workdir=/data/sandboxes\n",
            "atoms-sbx-sesgone\tatoms.sandbox=1,atoms.workdir=/data/sandboxes\n",
            "atoms-sbx-otherdb\tatoms.sandbox=1,atoms.workdir=/other/workdir\n",
            "atoms-sbx-legacy\tatoms.sandbox=1\n",
            "malformed-line-without-tab\n"
        );
        let known = vec!["atoms-sbx-seskeep".to_string()];
        assert_eq!(
            orphan_container_names_for_workdir(ps, "/data/sandboxes", &known),
            vec!["atoms-sbx-sesgone".to_string()]
        );
    }

    #[test]
    fn remove_session_workdir_cleans_workdir_and_session_npm_cache() {
        let base = std::env::temp_dir().join(format!("atoms-rm-{}", crate::repo::new_id("t")));
        let workdir = base.join("sandboxes");
        let cache = base.join("npm-cache");
        let cfg = config_from(&[
            ("SANDBOX_WORKDIR", workdir.to_str().unwrap()),
            ("SANDBOX_NPM_CACHE_DIR", cache.to_str().unwrap()),
        ]);
        for sid in ["ses_a", "ses_b"] {
            std::fs::create_dir_all(workdir.join(sid)).unwrap();
            std::fs::write(workdir.join(sid).join("app.py"), "print(1)").unwrap();
            std::fs::create_dir_all(cache.join(sid)).unwrap();
            std::fs::write(cache.join(sid).join("cache.bin"), "x").unwrap();
        }
        remove_session_workdir(&cfg, "ses_a");
        assert!(!workdir.join("ses_a").exists());
        assert!(!cache.join("ses_a").exists());
        assert!(workdir.join("ses_b/app.py").exists());
        assert!(cache.join("ses_b/cache.bin").exists());
        let _ = std::fs::remove_dir_all(&base);
    }

    #[tokio::test]
    async fn ensure_container_is_noop_when_simulated() {
        let cfg = simulated_config();
        let result = ensure_container(
            &cfg,
            Runtime::Simulated,
            "ses_test",
            &[("docs/a.md".into(), "# hi".into())],
            image_for_prompt(&cfg, "demo"),
        )
        .await;
        assert_eq!(result, Ok(None));
    }

    #[tokio::test]
    async fn exec_stream_simulates_rustc_output() {
        let cfg = simulated_config();
        let (tx, mut rx) = mpsc::channel::<EngineEvent>(16);
        let (output, code) = exec_stream(
            &cfg,
            Runtime::Simulated,
            None,
            "ses_test",
            "run_1",
            "rustc --version",
            "run",
            tx,
        )
        .await;
        assert_eq!(code, 0);
        assert!(output.contains("Compiling sandbox output"));
        assert!(output.contains("[simulated] 容器运行时不可用，以上为模拟输出"));
        let mut lines = 0;
        while let Ok(ev) = rx.try_recv() {
            match ev {
                EngineEvent::RunOutput { run_id, delta, .. } => {
                    assert_eq!(run_id, "run_1");
                    assert!(delta.ends_with('\n'));
                    lines += 1;
                }
                other => panic!("unexpected event: {other:?}"),
            }
        }
        assert_eq!(lines, 5);
    }

    #[tokio::test]
    async fn exec_stream_simulates_ls_fail_and_generic_commands() {
        let cfg = simulated_config();

        let (tx, mut rx) = mpsc::channel::<EngineEvent>(16);
        let (out, code) = exec_stream(
            &cfg,
            Runtime::Simulated,
            None,
            "ses_t",
            "run_ls",
            "ls -la",
            "run",
            tx,
        )
        .await;
        assert_eq!(code, 0);
        assert!(out.contains("docs"));
        assert_eq!(rx.try_recv().unwrap().event_name(), "run_output");

        let (tx, _rx) = mpsc::channel::<EngineEvent>(16);
        let (out, code) = exec_stream(
            &cfg,
            Runtime::Simulated,
            None,
            "ses_t",
            "run_fail",
            "cargo test --fail",
            "run",
            tx,
        )
        .await;
        assert_eq!(code, 1);
        assert!(out.contains("退出码 1"));

        let (tx, mut rx) = mpsc::channel::<EngineEvent>(16);
        let (out, code) = exec_stream(
            &cfg,
            Runtime::Simulated,
            None,
            "ses_t",
            "terminal",
            "whoami",
            "terminal",
            tx,
        )
        .await;
        assert_eq!(code, 0);
        assert!(out.contains("[simulated]"));
        assert!(out.contains("已按演示模式返回结果"));
        assert!(
            !out.contains("$ whoami"),
            "prompt is added by the UI transcript"
        );
        match rx.try_recv().unwrap() {
            EngineEvent::TerminalOutput {
                session_id,
                stream,
                delta,
            } => {
                assert_eq!(session_id, "ses_t");
                assert_eq!(stream, "stdout");
                assert!(delta.contains("[simulated]"));
            }
            other => panic!("unexpected event: {other:?}"),
        }
    }

    #[tokio::test]
    async fn exec_stream_simulates_exit_1_command() {
        let cfg = simulated_config();
        let (tx, _rx) = mpsc::channel::<EngineEvent>(16);
        let (out, code) = exec_stream(
            &cfg,
            Runtime::Simulated,
            None,
            "ses_t",
            "run_x",
            "echo exit 1",
            "run",
            tx,
        )
        .await;
        assert_eq!(code, 1);
        assert!(out.contains("build failed"));
    }

    #[tokio::test]
    async fn pump_pipe_caps_output_and_keeps_draining() {
        let (mut writer, reader) = tokio::io::duplex(1024);
        let producer = tokio::spawn(async move {
            use tokio::io::AsyncWriteExt;
            for i in 0..200u32 {
                let line = format!("line {i:04} {}\n", "x".repeat(500));
                if writer.write_all(line.as_bytes()).await.is_err() {
                    break;
                }
            }
        });
        let (tx, mut rx) = mpsc::channel::<EngineEvent>(256);
        let consumer = tokio::spawn(async move {
            let mut events = 0usize;
            while rx.recv().await.is_some() {
                events += 1;
            }
            events
        });
        let acc = pump_pipe(
            reader,
            tx,
            "run".to_string(),
            "ses_t".to_string(),
            "run_t".to_string(),
            "stdout",
        )
        .await;
        producer.await.expect("producer");
        let events = consumer.await.expect("consumer");
        assert!(acc.chars().count() <= MAX_CAPTURED_OUTPUT_CHARS + 100);
        assert!(
            acc.contains("上限"),
            "large output should carry truncation notice"
        );
        assert!(
            events > 0 && events < 200,
            "streaming should stop after cap, events={events}"
        );
    }

    #[tokio::test]
    async fn pump_pipe_caps_unterminated_single_line_and_keeps_draining() {
        let (mut writer, reader) = tokio::io::duplex(512);
        let producer = tokio::spawn(async move {
            use tokio::io::AsyncWriteExt;
            for _ in 0..50 {
                if writer.write_all(&vec![b'x'; 4096]).await.is_err() {
                    break;
                }
            }
            let _ = writer.shutdown().await;
            true
        });
        let (tx, rx) = mpsc::channel::<EngineEvent>(64);
        // 丢弃接收端使 send_chunk 立即返回 Err，避免通道满阻塞测试。
        drop(rx);
        let acc = pump_pipe(
            reader,
            tx,
            "run".to_string(),
            "ses_t".to_string(),
            "run_u".to_string(),
            "stdout",
        )
        .await;
        let completed = producer.await.expect("producer");
        assert!(completed, "pump should drain the whole pipe");
        assert!(acc.chars().count() <= MAX_CAPTURED_OUTPUT_CHARS + 100);
        assert!(acc.contains("上限"));
    }

    #[tokio::test]
    async fn session_lock_serializes_same_session_and_allows_other_sessions() {
        let first = acquire_session_lock("lock_ses_a").await;
        let other = tokio::time::timeout(
            Duration::from_millis(80),
            acquire_session_lock("lock_ses_b"),
        )
        .await;
        assert!(
            other.is_ok(),
            "different sessions should not block each other"
        );
        let blocked = tokio::time::timeout(
            Duration::from_millis(80),
            acquire_session_lock("lock_ses_a"),
        )
        .await;
        assert!(blocked.is_err(), "same session must wait for the held lock");
        drop(first);
        let reacquired = tokio::time::timeout(
            Duration::from_millis(80),
            acquire_session_lock("lock_ses_a"),
        )
        .await;
        assert!(reacquired.is_ok(), "lock should be available after release");
    }

    #[tokio::test]
    async fn try_acquire_session_lock_returns_none_when_held_then_some_after_release() {
        let guard = acquire_session_lock("lock_try_ses").await;
        assert!(
            try_acquire_session_lock("lock_try_ses", Duration::from_millis(30))
                .await
                .is_none()
        );
        drop(guard);
        assert!(
            try_acquire_session_lock("lock_try_ses", Duration::from_millis(30))
                .await
                .is_some()
        );
    }

    #[tokio::test]
    async fn remove_container_is_noop_when_simulated() {
        remove_container(Runtime::Simulated, "ses_any").await;
    }
}
