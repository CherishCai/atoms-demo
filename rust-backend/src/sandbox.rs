//! 容器沙箱：通过 podman / docker CLI 管理会话级容器并执行命令。
//!
//! 说明（adk-rust 能力核实）：`adk-rust 3.0.0` 的 `full` 特性档虽然包含 `sandbox` / `code` /
//! `code-tools`（其 `adk-code` 的 `docker` 特性依赖 `bollard 0.18`），但当前工程只启用 `openai`
//! 特性，且该层没有面向「会话级容器 + 交互式终端」的稳定 API；因此这里直接封装容器运行时 CLI
//! （优先 podman，回退 docker），保持零新依赖。运行时不可用时回退为「模拟运行」，接口行为一致。

mod command;
mod container;
mod exec;
mod runtime;
mod workspace;

pub use command::*;
pub use container::*;
pub use exec::*;
pub use runtime::*;
pub use workspace::*;

#[cfg(test)]
use std::time::Duration;

#[cfg(test)]
use tokio::sync::mpsc;

#[cfg(test)]
use crate::models::EngineEvent;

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

    fn sample_fingerprint(network: &str, hardened: &str) -> ContainerFingerprint {
        ContainerFingerprint {
            image: "node:24-bookworm".to_string(),
            network: network.to_string(),
            npm_cache: "/cache-root/ses_a".to_string(),
            proxy_cleared: "1".to_string(),
            hardened: hardened.to_string(),
            session: "ses_a".to_string(),
            workdir: "/host/sandboxes".to_string(),
        }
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
    fn container_name_has_stable_hash_to_prevent_sanitized_id_collisions() {
        let a = container_name("a_b");
        let b = container_name("ab");
        assert_ne!(
            a, b,
            "ids that sanitize to the same prefix must not reuse a container"
        );
        assert_ne!(container_name("ses-a"), container_name("ses_a"));
        assert_eq!(container_name("a_b"), container_name("a_b"));
        assert!(a.starts_with("atoms-sbx-ab-"), "unexpected name: {a}");
        let suffix = a.strip_prefix("atoms-sbx-ab-").unwrap();
        assert_eq!(suffix.len(), 8);
        assert!(suffix.chars().all(|c| c.is_ascii_hexdigit()));
        // 纯符号 id 仍有合法前缀，且不同 id 的哈希不同。
        let symbols_a = container_name("__--__");
        let symbols_b = container_name("____");
        assert!(symbols_a.starts_with("atoms-sbx-s-"));
        assert_ne!(symbols_a, symbols_b);
    }

    #[test]
    fn container_fingerprint_validates_session_and_all_reuse_labels() {
        let expected = ContainerFingerprint {
            image: "node:24-bookworm".to_string(),
            network: "default".to_string(),
            npm_cache: "/cache/ses_a".to_string(),
            proxy_cleared: "1".to_string(),
            hardened: "1".to_string(),
            session: "ses_a".to_string(),
            workdir: "/host/sandboxes".to_string(),
        };
        let labels = expected.label_args();
        assert!(labels.chunks(2).all(|pair| pair[0] == "--label"));
        for label in [
            "atoms.image=node:24-bookworm",
            "atoms.network=default",
            "atoms.npm_cache=/cache/ses_a",
            "atoms.proxy_cleared=1",
            "atoms.hardened=1",
            "atoms.session=ses_a",
            "atoms.workdir=/host/sandboxes",
        ] {
            assert!(
                labels.iter().any(|item| item == label),
                "missing label {label}"
            );
        }
        assert_eq!(expected.clone(), expected);

        let mut changed = expected.clone();
        changed.image = "rust:1-bookworm".to_string();
        assert_ne!(changed, expected);
        let mut changed = expected.clone();
        changed.network = "none".to_string();
        assert_ne!(changed, expected);
        let mut changed = expected.clone();
        changed.npm_cache.clear();
        assert_ne!(changed, expected);
        let mut changed = expected.clone();
        changed.proxy_cleared.clear();
        assert_ne!(changed, expected);
        let mut changed = expected.clone();
        changed.hardened = "0".to_string();
        assert_ne!(
            changed, expected,
            "atoms.hardened mismatch must force rebuild"
        );
        let mut changed = expected.clone();
        changed.session = "ses_b".to_string();
        assert_ne!(
            changed, expected,
            "atoms.session mismatch must force rebuild"
        );
        let mut changed = expected.clone();
        changed.workdir = "/other/sandboxes".to_string();
        assert_ne!(
            changed, expected,
            "atoms.workdir mismatch must force rebuild"
        );
    }

    #[test]
    fn manifest_cleanup_removes_only_previously_written_stale_artifacts() {
        let root = std::env::temp_dir().join(format!("atoms-cleanup-{}", crate::repo::new_id("t")));
        std::fs::create_dir_all(root.join("src")).unwrap();
        std::fs::create_dir_all(root.join("old_dir/nested")).unwrap();
        std::fs::create_dir_all(root.join(".preview/static")).unwrap();
        std::fs::create_dir_all(root.join("kept_dir")).unwrap();
        std::fs::write(root.join("keep.txt"), "keep").unwrap();
        std::fs::write(root.join("stale.txt"), "stale").unwrap();
        std::fs::write(root.join("src/main.rs"), "main").unwrap();
        std::fs::write(root.join("src/removed.rs"), "stale").unwrap();
        std::fs::write(root.join("old_dir/nested/old.txt"), "stale").unwrap();
        std::fs::write(root.join(".preview/static/index.html"), "preview").unwrap();
        std::fs::write(root.join("kept_dir/old.txt"), "stale").unwrap();
        // 容器内命令生成、从未写入清单的文件不能被误删。
        std::fs::write(root.join("generated.txt"), "runtime").unwrap();
        std::fs::write(root.join("kept_dir/runtime.log"), "runtime").unwrap();

        let previous: Vec<String> = [
            "keep.txt",
            "stale.txt",
            "src/removed.rs",
            "old_dir/nested/old.txt",
            "kept_dir/old.txt",
        ]
        .iter()
        .map(|path| path.to_string())
        .collect();
        let current: std::collections::HashSet<String> = ["keep.txt", "src/main.rs"]
            .iter()
            .map(|p| p.to_string())
            .collect();
        remove_stale_manifest_entries(&root, &previous, &current).expect("cleanup stale files");

        assert_eq!(
            std::fs::read_to_string(root.join("keep.txt")).unwrap(),
            "keep"
        );
        assert!(root.join("src/main.rs").is_file());
        assert!(!root.join("stale.txt").exists());
        assert!(!root.join("src/removed.rs").exists());
        assert!(!root.join("old_dir").exists());
        assert!(
            root.join(".preview/static/index.html").is_file(),
            ".preview directory must be preserved"
        );
        assert!(root.join("generated.txt").is_file());
        assert_eq!(
            std::fs::read_to_string(root.join("kept_dir/runtime.log")).unwrap(),
            "runtime"
        );
        assert!(!root.join("kept_dir/old.txt").exists());
        assert!(root.join("kept_dir").is_dir());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn manifest_roundtrip_ignores_corrupted_entries() {
        let path = std::env::temp_dir().join(format!(
            "atoms-manifest-{}/session.json",
            crate::repo::new_id("t")
        ));
        write_manifest(&path, &["a/b.txt".to_string(), "c.txt".to_string()]).unwrap();
        assert_eq!(read_manifest(&path), vec!["a/b.txt", "c.txt"]);
        std::fs::write(&path, "not-json").unwrap();
        assert!(read_manifest(&path).is_empty());
        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }

    #[cfg(unix)]
    #[test]
    fn manifest_cleanup_removes_symlinks_without_touching_targets() {
        use std::os::unix::fs::symlink;
        let base = std::env::temp_dir().join(format!(
            "atoms-cleanup-symlink-{}",
            crate::repo::new_id("t")
        ));
        let root = base.join("session");
        let outside = base.join("outside");
        std::fs::create_dir_all(&root).unwrap();
        std::fs::create_dir_all(outside.join("dir")).unwrap();
        std::fs::write(outside.join("victim.txt"), "original").unwrap();
        std::fs::write(outside.join("dir/keep.txt"), "original-dir").unwrap();
        symlink(&outside, root.join("linked_dir")).unwrap();
        symlink(outside.join("victim.txt"), root.join("linked_file")).unwrap();

        let previous = vec!["linked_dir".to_string(), "linked_file".to_string()];
        let current = std::collections::HashSet::new();
        remove_stale_manifest_entries(&root, &previous, &current).expect("cleanup symlinks");
        assert!(!root.join("linked_dir").exists());
        assert!(!root.join("linked_file").exists());
        assert_eq!(
            std::fs::read_to_string(outside.join("victim.txt")).unwrap(),
            "original"
        );
        assert!(
            outside.join("dir/keep.txt").is_file(),
            "symlink targets outside the session must not be modified"
        );
        let _ = std::fs::remove_dir_all(&base);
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
    fn effective_network_label_and_network_arg_follow_preview_config() {
        let default_cfg = config_from(&[]);
        assert_eq!(effective_network_label(&default_cfg, false), "none");
        assert_eq!(effective_network_label(&default_cfg, true), "default");
        assert_eq!(network_arg_value("none"), Some("none"));
        assert_eq!(network_arg_value("default"), None);
        assert_eq!(
            network_arg_value("net:atoms-preview"),
            Some("atoms-preview")
        );
        assert_eq!(network_arg_value("net:"), None);
        assert_eq!(network_arg_value(""), None);

        let preview_net = config_from(&[("SANDBOX_PREVIEW_NETWORK", " atoms-preview ")]);
        assert_eq!(
            effective_network_label(&preview_net, true),
            "net:atoms-preview"
        );
        // 未启用网络的常规容器不受预览网络配置影响。
        assert_eq!(effective_network_label(&preview_net, false), "none");

        let preview_none = config_from(&[("SANDBOX_PREVIEW_NETWORK", "none")]);
        assert_eq!(effective_network_label(&preview_none, true), "net:none");
        assert_eq!(network_arg_value("net:none"), Some("none"));
    }

    #[test]
    fn run_args_harden_rootfs_with_tmpfs_safe_home_and_writable_mounts() {
        let cfg = config_from(&[
            ("SANDBOX_MEMORY", "512m"),
            ("SANDBOX_CPUS", "1"),
            ("SANDBOX_TMPFS_SIZE", "128m"),
        ]);
        let fp = sample_fingerprint("default", "1");
        let args = build_run_args(
            &cfg,
            "atoms-sbx-ses_a-12345678",
            "node:24-bookworm",
            "default",
            "/host/sandboxes/ses_a",
            Some("/cache-root/ses_a"),
            true,
            &fp,
        );
        let joined = args.join(" ");
        for expected in [
            "--read-only",
            "--tmpfs /tmp:rw,size=128m,mode=1777",
            "--env HOME=/tmp",
            "--env CARGO_HOME=/tmp/cargo",
            "-v /host/sandboxes/ses_a:/workspace",
            "-v /cache-root/ses_a:/npm-cache",
            "--env NPM_CONFIG_CACHE=/npm-cache",
            "--cap-drop=ALL",
            "--cap-add=DAC_OVERRIDE",
            "--cap-add=FOWNER",
            "--security-opt=no-new-privileges",
            "--memory 512m",
            "--cpus 1",
            "--pids-limit 256",
            "--label atoms.sandbox=1",
            "--label atoms.hardened=1",
            "--env HTTP_PROXY=",
        ] {
            assert!(joined.contains(expected), "missing {expected} in {joined}");
        }
        assert!(
            !joined.contains("--network"),
            "default network passes no --network flag: {joined}"
        );
        let tail: Vec<&str> = args[args.len() - 3..].iter().map(String::as_str).collect();
        assert_eq!(tail, ["node:24-bookworm", "sleep", "infinity"]);
    }

    #[test]
    fn run_args_allow_disabling_read_only_and_apply_custom_preview_network() {
        let cfg = config_from(&[("SANDBOX_READ_ONLY_ROOT", "false")]);
        let fp = sample_fingerprint("net:atoms-preview", "0");
        let args = build_run_args(
            &cfg,
            "atoms-sbx-ses_a-12345678",
            "node:24-bookworm",
            "net:atoms-preview",
            "/host/sandboxes/ses_a",
            None,
            false,
            &fp,
        );
        let joined = args.join(" ");
        assert!(!joined.contains("--read-only"));
        assert!(!joined.contains("--tmpfs"));
        assert!(!joined.contains("--env HOME=/tmp"));
        assert!(!joined.contains("--env CARGO_HOME=/tmp/cargo"));
        assert!(!joined.contains("/npm-cache"));
        assert!(joined.contains("--network atoms-preview"));
        assert!(joined.contains("--label atoms.hardened=0"));
        assert!(!joined.contains("HTTP_PROXY"));

        // 预览网络设为 none 时传 --network none。
        let none_cfg = config_from(&[("SANDBOX_PREVIEW_NETWORK", "none")]);
        let fp = sample_fingerprint("net:none", "1");
        let args = build_run_args(
            &none_cfg,
            "atoms-sbx-ses_a-12345678",
            "node:24-bookworm",
            "net:none",
            "/host/sandboxes/ses_a",
            None,
            true,
            &fp,
        );
        let joined = args.join(" ");
        assert!(joined.contains("--network none"));
    }

    #[test]
    fn workspace_size_guard_stops_at_limit_and_ignores_symlinks() {
        let base =
            std::env::temp_dir().join(format!("atoms-disk-guard-{}", crate::repo::new_id("t")));
        let root = base.join("workspace");
        std::fs::create_dir_all(root.join("node_modules/pkg")).unwrap();
        std::fs::write(root.join("a.bin"), vec![0u8; 1024]).unwrap();
        std::fs::write(root.join("node_modules/pkg/b.bin"), vec![0u8; 1024]).unwrap();

        // 0 表示禁用。
        assert!(!workspace_size_exceeds(&root, 0));
        // 总量恰好等于上限不触发；超过 1 字节即触发。
        assert!(!workspace_size_exceeds(&root, 2048));
        assert!(workspace_size_exceeds(&root, 2047));
        assert!(!workspace_size_exceeds(&root, 4096));
        // 不存在的目录不报错也不触发。
        assert!(!workspace_size_exceeds(&base.join("missing"), 1));

        #[cfg(unix)]
        {
            use std::os::unix::fs::symlink;
            let outside_dir = base.join("outside-dir");
            std::fs::create_dir_all(&outside_dir).unwrap();
            std::fs::write(outside_dir.join("big.bin"), vec![0u8; 8192]).unwrap();
            std::fs::write(base.join("outside.bin"), vec![0u8; 8192]).unwrap();
            symlink(&outside_dir, root.join("linked-dir")).unwrap();
            symlink(base.join("outside.bin"), root.join("linked.bin")).unwrap();
            // 符号链接不计入占用，也不跟随到外部文件 / 目录。
            assert!(!workspace_size_exceeds(&root, 5000));
            assert!(workspace_size_exceeds(&root, 2047));
        }
        let _ = std::fs::remove_dir_all(&base);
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
        remove_session_workdir(&cfg, "ses_a").expect("cleanup should succeed");
        assert!(!workdir.join("ses_a").exists());
        assert!(!cache.join("ses_a").exists());
        assert!(workdir.join("ses_b/app.py").exists());
        assert!(cache.join("ses_b/cache.bin").exists());
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn remove_session_workdir_is_idempotent_and_skips_invalid_ids() {
        let base = std::env::temp_dir().join(format!("atoms-rm-idem-{}", crate::repo::new_id("t")));
        let workdir = base.join("sandboxes");
        let cache = base.join("npm-cache");
        let cfg = config_from(&[
            ("SANDBOX_WORKDIR", workdir.to_str().unwrap()),
            ("SANDBOX_NPM_CACHE_DIR", cache.to_str().unwrap()),
        ]);
        // 不存在的目录与非法会话 id 均保持幂等成功，不产生清理失败告警。
        assert!(remove_session_workdir(&cfg, "ses_missing").is_ok());
        assert!(remove_session_workdir(&cfg, "").is_ok());
        assert!(remove_session_workdir(&cfg, "../escape").is_ok());
        assert!(remove_session_workdir(&cfg, "a/b").is_ok());
        let _ = std::fs::remove_dir_all(&base);
    }

    #[tokio::test]
    async fn remove_session_workdir_async_cleans_dirs_manifest_and_skips_invalid_id() {
        let base =
            std::env::temp_dir().join(format!("atoms-rm-async-{}", crate::repo::new_id("t")));
        let workdir = base.join("sandboxes");
        let cache = base.join("npm-cache");
        let cfg = config_from(&[
            ("SANDBOX_WORKDIR", workdir.to_str().unwrap()),
            ("SANDBOX_NPM_CACHE_DIR", cache.to_str().unwrap()),
        ]);
        for sid in ["ses_a", "ses_b"] {
            std::fs::create_dir_all(workdir.join(sid).join("node_modules/pkg")).unwrap();
            std::fs::write(workdir.join(sid).join("app.py"), "print(1)").unwrap();
            std::fs::create_dir_all(cache.join(sid)).unwrap();
            std::fs::write(cache.join(sid).join("cache.bin"), "x").unwrap();
        }
        let manifest = manifest_path(&cfg, "ses_a");
        std::fs::create_dir_all(manifest.parent().unwrap()).unwrap();
        std::fs::write(&manifest, r#"["app.py"]"#).unwrap();

        remove_session_workdir_async(&cfg, "ses_a")
            .await
            .expect("cleanup should succeed");
        assert!(!workdir.join("ses_a").exists());
        assert!(!cache.join("ses_a").exists());
        assert!(!manifest.exists());
        assert!(workdir.join("ses_b/app.py").exists());
        assert!(cache.join("ses_b/cache.bin").exists());

        // 非法会话 id 直接跳过，不影响其他会话目录。
        remove_session_workdir_async(&cfg, "../ses_b")
            .await
            .expect("invalid id should be skipped");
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
    async fn exec_stream_refuses_to_simulate_when_real_runtime_has_no_container() {
        let cfg = config_from(&[
            ("SANDBOX_ENABLED", "true"),
            ("SANDBOX_RUNTIME", "podman"),
            ("DEMO_DELAY_MS", "10"),
        ]);
        let (tx, mut rx) = mpsc::channel::<EngineEvent>(16);
        let (out, code) = exec_stream(
            &cfg,
            Runtime::Podman,
            None,
            "ses_t",
            "run_missing",
            "echo hello",
            "run",
            tx,
        )
        .await;
        assert_ne!(code, 0, "real runtime without container must fail");
        assert!(out.contains("沙箱容器不可用"), "unexpected output: {out}");
        assert!(
            !out.contains("[simulated]"),
            "unexpected simulated output: {out}"
        );
        match rx.try_recv().unwrap() {
            EngineEvent::RunOutput {
                run_id,
                stream,
                delta,
            } => {
                assert_eq!(run_id, "run_missing");
                assert_eq!(stream, "stderr");
                assert!(
                    delta.contains("沙箱容器不可用"),
                    "unexpected delta: {delta}"
                );
            }
            other => panic!("unexpected event: {other:?}"),
        }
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
        remove_container(Runtime::Simulated, "ses_any")
            .await
            .expect("simulated cleanup should succeed");
    }
}
