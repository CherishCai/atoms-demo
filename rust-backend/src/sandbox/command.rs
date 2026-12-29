//! 终端 / 运行命令解析与安全校验：白名单、黑名单、命令替换拦截与 `sed`/`find`/`env` 限制。
//!
//! 说明：从 `sandbox.rs` 拆出，保留原有实现与行为不变。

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
pub(crate) fn shell_single_quote(value: &str) -> String {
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
