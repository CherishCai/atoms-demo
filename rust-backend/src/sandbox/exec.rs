//! 沙箱流式执行：管道输出读取、命令执行与模拟运行。
//!
//! 说明：从 `sandbox.rs` 拆出，保留原有实现与行为不变。

use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use tokio::io::{AsyncRead, AsyncReadExt};
use tokio::process::Command;
use tokio::sync::mpsc;

use crate::config::Config;
use crate::models::EngineEvent;

use super::container::{host_workdir, workspace_size_exceeds};
use super::runtime::Runtime;

/// 单次命令在宿主机侧保留 / 回传的最大输出字符数；超限后继续排空管道但不再累积或转发，避免内存被打满。
pub(super) const MAX_CAPTURED_OUTPUT_CHARS: usize = 64 * 1024;

/// 从管道分块读取输出：既流式发送给前端，又限制累积与发送量；单行超长也不会无界分配，
/// 超限后继续排空管道（防止子进程阻塞）但不再累积或转发。
#[cfg(test)]
pub(super) async fn pump_pipe<R: AsyncRead + Unpin>(
    pipe: R,
    tx: mpsc::Sender<EngineEvent>,
    kind: String,
    session_id: String,
    run_id: String,
    stream: &'static str,
) -> String {
    pump_pipe_with_sink(pipe, tx, kind, session_id, run_id, stream, None).await
}

async fn pump_pipe_with_sink<R: AsyncRead + Unpin>(
    mut pipe: R,
    tx: mpsc::Sender<EngineEvent>,
    kind: String,
    session_id: String,
    run_id: String,
    stream: &'static str,
    sink: Option<Arc<Mutex<String>>>,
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
            if let Some(sink) = &sink
                && let Ok(mut buf) = sink.lock()
            {
                buf.push_str(&text);
            }
            chars += len;
            let _ = send_chunk(&tx, &kind, &session_id, &run_id, stream, &text).await;
        } else {
            let remaining = MAX_CAPTURED_OUTPUT_CHARS.saturating_sub(chars);
            if remaining > 0 {
                let clipped: String = text.chars().take(remaining).collect();
                acc.push_str(&clipped);
                if let Some(sink) = &sink
                    && let Ok(mut buf) = sink.lock()
                {
                    buf.push_str(&clipped);
                }
                let _ = send_chunk(&tx, &kind, &session_id, &run_id, stream, &clipped).await;
            }
            let notice = format!(
                "\n[输出超过 {} 字符上限，后续内容已截断]\n",
                MAX_CAPTURED_OUTPUT_CHARS
            );
            acc.push_str(&notice);
            if let Some(sink) = &sink
                && let Ok(mut buf) = sink.lock()
            {
                buf.push_str(&notice);
            }
            let _ = send_chunk(&tx, &kind, &session_id, &run_id, stream, &notice).await;
            truncated = true;
        }
    }
    acc
}

/// 管道读取任务守卫：`exec_stream` future 被取消 / 提前返回时自动中止后台读取任务，避免任务泄漏。
struct AbortOnDrop(tokio::task::AbortHandle);

impl Drop for AbortOnDrop {
    fn drop(&mut self) {
        self.0.abort();
    }
}

/// 终止并回收 CLI 子进程，避免留下僵尸进程（kill 内部包含 wait，同样加超时兜底）。
async fn kill_and_reap(child: &mut tokio::process::Child) {
    let _ = tokio::time::timeout(Duration::from_secs(2), child.kill()).await;
    let _ = tokio::time::timeout(Duration::from_secs(2), child.wait()).await;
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
    if runtime == Runtime::Simulated {
        return simulate_exec(config, session_id, run_id, command, kind, tx).await;
    }
    // 真实容器命令执行前检查会话工作目录磁盘占用（不跟随符号链接、超过上限即提前结束遍历），
    // 避免上一次预览残留的 node_modules 等继续写入撑满宿主机磁盘。模拟运行不检查，保持演示行为与既有测试稳定。
    if config.sandbox_disk_limit_mb > 0 {
        let limit_bytes = config.sandbox_disk_limit_mb.saturating_mul(1024 * 1024);
        let workdir = std::path::PathBuf::from(host_workdir(config, session_id));
        let exceeded =
            tokio::task::spawn_blocking(move || workspace_size_exceeds(&workdir, limit_bytes))
                .await
                .unwrap_or(false);
        if exceeded {
            let msg = format!(
                "沙箱工作目录占用超过上限（{} MB），已拒绝执行命令；请清理 node_modules 或大文件后重试。\n",
                config.sandbox_disk_limit_mb
            );
            let _ = send_chunk(&tx, kind, session_id, run_id, "stderr", &msg).await;
            return (msg, 1);
        }
    }
    let bin = runtime.as_str();
    let Some(name) = container else {
        // 真实运行时下没有可用容器必须显式失败，禁止静默回退模拟执行掩盖沙箱故障。
        let msg = format!(
            "沙箱容器不可用：真实运行时 `{bin}` 未为该会话准备好容器，已拒绝回退模拟执行\n"
        );
        let _ = send_chunk(&tx, kind, session_id, run_id, "stderr", &msg).await;
        return (msg, 1);
    };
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
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        // 取消 / drop future 时终止并回收 CLI 子进程，不再让容器内命令继续运行。
        .kill_on_drop(true)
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
    let out_buf = Arc::new(Mutex::new(String::new()));
    let err_buf = Arc::new(Mutex::new(String::new()));
    let tx_out = tx.clone();
    let sid = session_id.to_string();
    let rid = run_id.to_string();
    let k = kind.to_string();
    let out_sink = Arc::clone(&out_buf);
    let mut out_task = tokio::spawn(async move {
        match stdout {
            Some(pipe) => {
                pump_pipe_with_sink(pipe, tx_out, k, sid, rid, "stdout", Some(out_sink)).await
            }
            None => String::new(),
        }
    });
    let tx_err = tx.clone();
    let sid2 = session_id.to_string();
    let rid2 = run_id.to_string();
    let k2 = kind.to_string();
    let err_sink = Arc::clone(&err_buf);
    let mut err_task = tokio::spawn(async move {
        match stderr {
            Some(pipe) => {
                pump_pipe_with_sink(pipe, tx_err, k2, sid2, rid2, "stderr", Some(err_sink)).await
            }
            None => String::new(),
        }
    });
    // 任何提前返回 / future 被取消时，守卫都会中止上面的管道读取任务；子进程由 kill_on_drop 回收。
    let _out_guard = AbortOnDrop(out_task.abort_handle());
    let _err_guard = AbortOnDrop(err_task.abort_handle());
    let timeout = Duration::from_millis(timeout_ms);
    // 给容器内 timeout 留出 TERM → KILL 的收尾时间，等待其自行返回退出码。
    let wait_limit = Duration::from_secs(inner_secs + 3);
    let code = match tokio::time::timeout(wait_limit, child.wait()).await {
        Ok(Ok(s)) => s.code().unwrap_or(1) as i64,
        Ok(Err(_)) => {
            kill_and_reap(&mut child).await;
            return ("命令执行失败".into(), 1);
        }
        Err(_) => {
            // 兜底：容器内 timeout 未生效（如镜像缺少 timeout）时至少回收 CLI 子进程。
            kill_and_reap(&mut child).await;
            let msg = format!("命令超时（超过 {} ms），已终止。\n", timeout.as_millis());
            let _ = send_chunk(&tx, kind, session_id, run_id, "stderr", &msg).await;
            return (msg, 124);
        }
    };
    // 后台子进程可能继承并占住 stdout / stderr 管道：主进程退出后两路并行短暂排空，
    // 超时中止读取任务并从共享缓冲保留已读内容，避免 exec_stream 永久挂起或丢失输出。
    let drain_timeout = Duration::from_secs(1);
    let (out_wait, err_wait) = tokio::join!(
        tokio::time::timeout(drain_timeout, &mut out_task),
        tokio::time::timeout(drain_timeout, &mut err_task),
    );
    if out_wait.is_err() {
        out_task.abort();
    }
    if err_wait.is_err() {
        err_task.abort();
    }
    let out = out_buf.lock().map(|buf| buf.clone()).unwrap_or_default();
    let err = err_buf.lock().map(|buf| buf.clone()).unwrap_or_default();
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
