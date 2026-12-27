use axum::Json;
use axum::extract::{Path, State};
use axum::response::sse::{KeepAlive, Sse};
use axum::response::{IntoResponse, Response};
use serde_json::{Value, json};
use std::convert::Infallible;
use std::sync::OnceLock;
use std::time::{Duration, Instant};

use crate::error::AppError;
use crate::models::{RunCommandRequest, RunRecord, TerminalRequest};
use crate::repo;
use crate::sandbox;
use crate::state::AppState;

/// 校验 Host 主值：仅允许 ASCII 字母数字、`.`、`_`、`-`、`:`、`[`、`]`，
/// 拒绝空白 / 控制字符 / 斜杠 / `@` / 逗号等可用于注入或改写端点的字符。
/// 允许 `_` 以兼容 Docker / Compose 服务名形式的反代 Host。
fn is_valid_host(value: &str) -> bool {
    !value.is_empty()
        && value
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-' | ':' | '[' | ']'))
}

/// 从请求头推导浏览器访问来源（`scheme://host`），供后端托管前端时生成同源端点。
fn request_origin(headers: &axum::http::HeaderMap) -> Option<String> {
    let host = if let Some(forwarded) = headers.get("x-forwarded-host") {
        // 反代链路可能以逗号分隔多个 Host，仅取第一个并校验合法性。
        let value = forwarded.to_str().ok()?;
        let first = value.split(',').next()?.trim();
        if !is_valid_host(first) {
            return None;
        }
        first.to_string()
    } else {
        let value = headers
            .get(axum::http::header::HOST)
            .and_then(|value| value.to_str().ok())?
            .trim();
        // Host 头不允许多值（含逗号后多余内容）。
        if !is_valid_host(value) {
            return None;
        }
        value.to_string()
    };
    let proto = headers
        .get("x-forwarded-proto")
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.split(',').next())
        .map(str::trim)
        .filter(|value| matches!(*value, "http" | "https"))
        .unwrap_or("http");
    Some(format!("{proto}://{host}"))
}

/// `GET /api/config`：前端运行时配置（与 `app/frontend/src/lib/config.ts` 对齐）。
///
/// `AGUI_ENDPOINT` 优先级：
/// 1. 环境变量 `AGUI_ENDPOINT` 显式配置（如 `http://127.0.0.1:8080/api/ag-ui`）；
/// 2. 后端托管前端产物且未显式配置时，按请求 Host / X-Forwarded-Proto 自动推导同源端点
///    （`<origin>/api/ag-ui`，公网反代场景可直接使用）；
/// 3. 否则留空，前端继续使用「本地 mock AG-UI 事件流」。
pub(super) async fn runtime_config(
    State(st): State<AppState>,
    headers: axum::http::HeaderMap,
) -> Json<Value> {
    let host = if st.config.host.trim().is_empty() || st.config.host == "0.0.0.0" {
        "127.0.0.1"
    } else {
        st.config.host.as_str()
    };
    let api_base = format!("http://{}:{}", host, st.config.port);
    let explicit = st.config.agui_endpoint.trim().trim_end_matches('/');
    let agui_endpoint = if !explicit.is_empty() {
        explicit.to_string()
    } else if st.config.frontend_dist_dir().is_some() {
        request_origin(&headers)
            .map(|origin| format!("{origin}/api/ag-ui"))
            .unwrap_or_default()
    } else {
        String::new()
    };
    Json(json!({
        "API_BASE_URL": api_base,
        "AGUI_ENDPOINT": agui_endpoint,
    }))
}

/// `PRAGMA quick_check` 结果缓存时长：避免前端 / 监控轮询 `GET /api/health` 时每次请求都全量扫描 SQLite 文件。
const QUICK_CHECK_TTL: Duration = Duration::from_secs(30);

#[derive(Clone, Copy)]
struct QuickCheckCache {
    checked_at: Instant,
    db_ok: bool,
}

static QUICK_CHECK_CACHE: OnceLock<tokio::sync::Mutex<Option<QuickCheckCache>>> = OnceLock::new();

/// 带短 TTL 缓存的数据库完整性快速检查；连接池已关闭时直接判定不可用，避免命中旧缓存。
async fn db_quick_check_ok(pool: &sqlx::SqlitePool) -> bool {
    if pool.is_closed() {
        return false;
    }
    let cache = QUICK_CHECK_CACHE.get_or_init(|| tokio::sync::Mutex::new(None));
    let mut guard = cache.lock().await;
    if let Some(entry) = *guard
        && entry.checked_at.elapsed() < QUICK_CHECK_TTL
    {
        return entry.db_ok;
    }
    // 深健康检查：带超时执行 SQLite 文件完整性快速检查（PRAGMA quick_check），避免仅验证连接可用。
    let db_ok = matches!(
        tokio::time::timeout(
            Duration::from_secs(2),
            sqlx::query_scalar::<_, String>("PRAGMA quick_check").fetch_one(pool),
        )
        .await,
        Ok(Ok(check)) if check == "ok"
    );
    *guard = Some(QuickCheckCache {
        checked_at: Instant::now(),
        db_ok,
    });
    db_ok
}

/// `GET /api/health/live`：仅验证服务进程存活，不访问数据库，供容器 / 负载均衡探针使用。
pub(super) async fn health_live() -> Json<Value> {
    Json(json!({ "status": "ok" }))
}

pub(super) async fn health(State(st): State<AppState>) -> (axum::http::StatusCode, Json<Value>) {
    let db_ok = db_quick_check_ok(&st.pool).await;
    let status = if db_ok { "ok" } else { "degraded" };
    let code = if db_ok {
        axum::http::StatusCode::OK
    } else {
        axum::http::StatusCode::SERVICE_UNAVAILABLE
    };
    (
        code,
        Json(json!({
            "status": status,
            "db_ok": db_ok,
            "service": "multiagent-backend",
            "llm_enabled": st.config.llm_enabled,
            "llm_mode": if st.llm.is_some() { "llm" } else { "mock" },
            "llm_model": if st.llm.is_some() { Some(st.config.llm_model.clone()) } else { None },
            "sandbox_runtime": st.runtime.as_str(),
            "sandbox_image": st.config.sandbox_image,
            "sandbox_enabled": st.config.sandbox_enabled,
            "sandbox_network_enabled": st.config.sandbox_network_enabled,
        })),
    )
}

// ===================== Sandbox runs / terminal =====================

/// 运行 / 终端接口同样使用 AG-UI 的 `CUSTOM` 帧（`data:` 单行 JSON），前端复用同一个 `AgUiDecoder`。
fn agui_custom(name: &str, value: Value) -> axum::response::sse::Event {
    let payload = json!({ "type": "CUSTOM", "name": name, "value": value });
    axum::response::sse::Event::default().data(payload.to_string())
}

pub(super) async fn list_runs(
    State(st): State<AppState>,
    Path(id): Path<String>,
) -> Result<Json<Vec<RunRecord>>, AppError> {
    let _ = repo::get_session(&st.pool, &id).await?;
    Ok(Json(repo::list_runs(&st.pool, &id).await?))
}

/// `POST /api/sessions/{id}/run`：对会话产物在容器沙箱内执行构建 / 运行命令。
///
/// 请求体 `{file_id?, command?}`；命令与终端接口共用同一套白名单与黑名单校验。
/// 响应为 SSE：`run_started` → `run_output` × N → `run_finished`。
pub(super) async fn run_session_artifact(
    State(st): State<AppState>,
    Path(id): Path<String>,
    Json(body): Json<RunCommandRequest>,
) -> Result<Response, AppError> {
    let _ = repo::get_session(&st.pool, &id).await?;
    let files = repo::list_files(&st.pool, &id).await?;
    let target = match body.file_id.as_deref() {
        Some(fid) => files
            .iter()
            .find(|f| f.id == fid)
            .cloned()
            .ok_or_else(|| AppError::NotFound(format!("file {fid} not found")))?,
        None => files
            .iter()
            .find(|f| f.language == "rust")
            .or_else(|| files.last())
            .cloned()
            .ok_or_else(|| AppError::BadRequest("session has no deliverable file to run".into()))?,
    };
    let raw_command = body
        .command
        .map(|c| c.trim().to_string())
        .filter(|c| !c.is_empty())
        .unwrap_or_else(|| sandbox::default_command_for(&target.path));
    let command = sandbox::validate_terminal_command(&raw_command).map_err(AppError::BadRequest)?;

    // 挂载该会话的全部文本产物（代码面板中的文件），让容器 /workspace 可见。
    let mounted: Vec<(String, String)> = files
        .iter()
        .map(|f| (f.path.clone(), f.content.clone()))
        .collect();
    let image = sandbox::resolve_session_image(&st.pool, &st.config, &id).await;
    let session_guard = if st.runtime == sandbox::Runtime::Simulated {
        None
    } else {
        Some(sandbox::acquire_session_lock(&id).await)
    };
    let container =
        match sandbox::ensure_container(&st.config, st.runtime, &id, &mounted, &image).await {
            Ok(c) => c,
            Err(msg) => {
                tracing::warn!("沙箱容器不可用，回退模拟运行：{msg}");
                None
            }
        };
    let runtime_used = if container.is_some() {
        st.runtime
    } else {
        sandbox::Runtime::Simulated
    };
    let now = repo::now_iso();
    let run = RunRecord {
        id: repo::new_id("run"),
        session_id: id.clone(),
        file_id: Some(target.id.clone()),
        command: command.clone(),
        status: "running".to_string(),
        output: String::new(),
        exit_code: None,
        container_id: container.clone(),
        runtime: runtime_used.as_str().to_string(),
        created_at: now.clone(),
        finished_at: None,
    };
    repo::insert_run(&st.pool, &run).await?;

    let pool = st.pool.clone();
    let config = st.config.clone();
    let session_id = id.clone();
    let run_id = run.id.clone();
    // 执行与落库放到独立后台任务中：SSE 客户端断开只丢弃输出订阅，`run_records` 仍会正常收尾。
    let (sse_tx, mut sse_rx) = tokio::sync::mpsc::channel::<axum::response::sse::Event>(128);
    tokio::spawn(async move {
        let _session_guard = session_guard;
        let _ = sse_tx
            .send(agui_custom("run_started", json!({ "run": run.clone() })))
            .await;
        let (tx, mut rx) = tokio::sync::mpsc::channel::<crate::models::EngineEvent>(64);
        let cfg = config.clone();
        let rt = runtime_used;
        let cont = container.clone();
        let sid = session_id.clone();
        let rid = run_id.clone();
        let cmd = command.clone();
        let exec_task = tokio::spawn(async move {
            sandbox::exec_stream(&cfg, rt, cont.as_deref(), &sid, &rid, &cmd, "run", tx).await
        });
        while let Some(ev) = rx.recv().await {
            if let crate::models::EngineEvent::RunOutput {
                run_id: rid,
                stream,
                delta,
            } = ev
            {
                let _ = sse_tx
                    .send(agui_custom(
                        "run_output",
                        json!({ "runId": rid, "stream": stream, "delta": delta }),
                    ))
                    .await;
            }
        }
        let (output, exit_code) = exec_task.await.unwrap_or((String::new(), 1));
        let status = if exit_code == 0 { "success" } else { "failed" };
        let finished_at = repo::now_iso();
        let _ = repo::update_run(
            &pool,
            &run_id,
            status,
            &output,
            Some(exit_code),
            container.as_deref(),
            Some(&finished_at),
        )
        .await;
        let done = RunRecord {
            status: status.to_string(),
            output,
            exit_code: Some(exit_code),
            finished_at: Some(finished_at),
            ..run
        };
        let _ = sse_tx
            .send(agui_custom("run_finished", json!({ "run": done })))
            .await;
    });
    let events = async_stream::stream! {
        while let Some(ev) = sse_rx.recv().await {
            yield Ok::<axum::response::sse::Event, Infallible>(ev);
        }
    };
    Ok(Sse::new(events)
        .keep_alive(
            KeepAlive::new()
                .interval(Duration::from_secs(15))
                .text("keep-alive"),
        )
        .into_response())
}

/// `POST /api/sessions/{id}/terminal`：在会话容器内执行一条命令（白名单校验、超时、会话隔离）。
///
/// 响应为 SSE：`terminal_output` × N → `terminal_done`。容器不存在时自动创建。
pub(super) async fn terminal_command(
    State(st): State<AppState>,
    Path(id): Path<String>,
    Json(body): Json<TerminalRequest>,
) -> Result<Response, AppError> {
    let _ = repo::get_session(&st.pool, &id).await?;
    let command =
        sandbox::validate_terminal_command(&body.command).map_err(AppError::BadRequest)?;
    let files = repo::list_files(&st.pool, &id).await?;
    let mounted: Vec<(String, String)> = files
        .iter()
        .map(|f| (f.path.clone(), f.content.clone()))
        .collect();
    let image = sandbox::resolve_session_image(&st.pool, &st.config, &id).await;
    let session_guard = if st.runtime == sandbox::Runtime::Simulated {
        None
    } else {
        Some(sandbox::acquire_session_lock(&id).await)
    };
    let container =
        match sandbox::ensure_container(&st.config, st.runtime, &id, &mounted, &image).await {
            Ok(c) => c,
            Err(msg) => {
                tracing::warn!("终端容器不可用，回退模拟模式：{msg}");
                None
            }
        };
    let runtime_used = if container.is_some() {
        st.runtime
    } else {
        sandbox::Runtime::Simulated
    };
    let config = st.config.clone();
    let session_id = id.clone();
    let cmd = command.clone();
    let events = async_stream::stream! {
        let (tx, mut rx) = tokio::sync::mpsc::channel::<crate::models::EngineEvent>(64);
        let cfg = config.clone();
        let rt = runtime_used;
        let cont = container.clone();
        let sid = session_id.clone();
        let command2 = cmd.clone();
        let exec_task = tokio::spawn(async move {
            // 锁跟随实际执行任务：即使 SSE 客户端断开也保持到命令结束，避免并发重建容器。
            let _session_guard = session_guard;
            sandbox::exec_stream(&cfg, rt, cont.as_deref(), &sid, "terminal", &command2, "terminal", tx).await
        });
        while let Some(ev) = rx.recv().await {
            if let crate::models::EngineEvent::TerminalOutput { session_id: sid, stream, delta } = ev {
                yield Ok::<axum::response::sse::Event, Infallible>(agui_custom(
                    "terminal_output",
                    json!({ "sessionId": sid, "stream": stream, "delta": delta }),
                ));
            }
        }
        let (_output, exit_code) = exec_task.await.unwrap_or((String::new(), 1));
        yield Ok(agui_custom(
            "terminal_done",
            json!({ "sessionId": session_id, "command": cmd, "exitCode": exit_code, "runtime": runtime_used.as_str() }),
        ));
    };
    Ok(Sse::new(events)
        .keep_alive(
            KeepAlive::new()
                .interval(Duration::from_secs(15))
                .text("keep-alive"),
        )
        .into_response())
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::http::{HeaderMap, HeaderName, HeaderValue};

    fn headers(pairs: &[(&'static str, &str)]) -> HeaderMap {
        let mut map = HeaderMap::new();
        for (name, value) in pairs {
            map.insert(
                HeaderName::from_static(name),
                HeaderValue::from_str(value).expect("valid header value"),
            );
        }
        map
    }

    #[test]
    fn host_validation_allows_hostnames_ipv4_and_ipv6_ports() {
        for host in [
            "atoms.example.com",
            "192.168.1.10:8080",
            "[::1]:8080",
            "localhost",
        ] {
            assert!(is_valid_host(host), "expected valid: {host}");
        }
    }

    #[test]
    fn host_validation_rejects_malformed_values() {
        for host in [
            "",
            "evil.com/path",
            "user@evil.com",
            "evil.com, extra",
            "evil.com?x=1",
            "evil .com",
            "evil.com\t",
            "evil\u{7f}.com",
            "例子.测试",
        ] {
            assert!(!is_valid_host(host), "expected invalid: {host:?}");
        }
    }

    #[test]
    fn request_origin_uses_first_forwarded_host_when_valid() {
        let map = headers(&[
            ("x-forwarded-host", "proxy.example.com, internal"),
            ("host", "127.0.0.1:8080"),
            ("x-forwarded-proto", "https, http"),
        ]);
        assert_eq!(
            request_origin(&map).as_deref(),
            Some("https://proxy.example.com")
        );
    }

    #[test]
    fn request_origin_rejects_invalid_forwarded_or_host_headers() {
        assert_eq!(
            request_origin(&headers(&[("x-forwarded-host", "evil.com/path")])),
            None
        );
        assert_eq!(
            request_origin(&headers(&[("x-forwarded-host", "user@evil.com")])),
            None
        );
        assert_eq!(
            request_origin(&headers(&[("x-forwarded-host", ", evil.com")])),
            None
        );
        assert_eq!(
            request_origin(&headers(&[("host", "evil.com, extra")])),
            None
        );
        assert_eq!(request_origin(&headers(&[("host", "evil.com/path")])), None);
        assert_eq!(request_origin(&headers(&[("host", "evil .com")])), None);
    }
}
