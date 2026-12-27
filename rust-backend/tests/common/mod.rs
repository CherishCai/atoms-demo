//! 集成测试公共设施：内存 SQLite（已执行全部迁移）+ axum Router + 请求/SSE 解析辅助。
//!
//! 每个测试拥有独立的内存数据库（单连接），互不干扰；不依赖 Docker、网络或真实大模型：
//! `demo_delay_ms = 0` 让演示编排全速跑完，沙箱使用 `Simulated` 运行时。

#![allow(dead_code)]

use std::str::FromStr;

use axum::Router;
use axum::body::{Body, Bytes};
use axum::http::{HeaderMap, Method, Request, StatusCode};
use multiagent_backend::build_app;
use multiagent_backend::config::Config;
use multiagent_backend::sandbox::Runtime;
use multiagent_backend::state::AppState;
use serde_json::Value;
use sqlx::SqlitePool;
use sqlx::sqlite::{SqliteConnectOptions, SqlitePoolOptions};
use tower::ServiceExt;

/// 测试用应用：Router 持有连接池的克隆，`pool` 供断言数据库状态使用。
pub struct TestApp {
    pub app: Router,
    pub pool: SqlitePool,
}

/// 全速演示编排 + 模拟沙箱的测试配置（不读取进程环境变量）。
pub fn test_config() -> Config {
    let mut config = Config::from_lookup(|_| None);
    config.demo_delay_ms = 0;
    config.llm_enabled = false;
    config.llm_api_key = None;
    config.sandbox_enabled = false;
    config.sandbox_runtime = "simulated".to_string();
    config.sandbox_timeout_ms = 2_000;
    // 默认关闭前端静态托管，避免测试依赖本地是否执行过前端构建；静态托管由 static_frontend.rs 单独覆盖。
    config.frontend_dist = String::new();
    config
}

/// 打开内存 SQLite 并执行 `migrations/` 下的迁移。
pub async fn test_pool() -> SqlitePool {
    let options = SqliteConnectOptions::from_str("sqlite::memory:")
        .expect("valid sqlite url")
        .create_if_missing(true)
        .foreign_keys(true);
    let pool = SqlitePoolOptions::new()
        .max_connections(1)
        .connect_with(options)
        .await
        .expect("connect in-memory sqlite");
    sqlx::migrate!("./migrations")
        .run(&pool)
        .await
        .expect("run migrations");
    pool
}

/// 创建一套全新的测试应用（独立内存数据库）。
pub async fn new_app() -> TestApp {
    new_app_with_config(test_config()).await
}

/// 使用自定义配置创建测试应用（独立内存数据库），例如开启访问令牌鉴权或速率限制。
pub async fn new_app_with_config(config: Config) -> TestApp {
    let pool = test_pool().await;
    let state = AppState::new(pool.clone(), config, None, Runtime::Simulated);
    let app = build_app(state);
    TestApp { app, pool }
}

/// 发送请求并返回 (状态码, 响应头, 响应体字节)。
pub async fn send(app: &Router, req: Request<Body>) -> (StatusCode, HeaderMap, Bytes) {
    let resp = app.clone().oneshot(req).await.expect("router oneshot");
    let status = resp.status();
    let headers = resp.headers().clone();
    let body = axum::body::to_bytes(resp.into_body(), usize::MAX)
        .await
        .expect("read response body");
    (status, headers, body)
}

pub fn req_json(method: Method, uri: &str, body: &Value) -> Request<Body> {
    Request::builder()
        .method(method)
        .uri(uri)
        .header("content-type", "application/json")
        .header("accept", "application/json")
        .body(Body::from(body.to_string()))
        .expect("build json request")
}

pub fn req_get(uri: &str) -> Request<Body> {
    Request::builder()
        .method(Method::GET)
        .uri(uri)
        .body(Body::empty())
        .expect("build get request")
}

pub fn req_delete(uri: &str) -> Request<Body> {
    Request::builder()
        .method(Method::DELETE)
        .uri(uri)
        .body(Body::empty())
        .expect("build delete request")
}

/// 解析响应体为 JSON（空响应体返回 `Value::Null`）。
pub fn parse_json(body: &Bytes) -> Value {
    if body.is_empty() {
        return Value::Null;
    }
    serde_json::from_slice(body).unwrap_or_else(|e| {
        panic!(
            "response body is not JSON: {e}; body={}",
            String::from_utf8_lossy(body)
        )
    })
}

/// 解析 JSON 为 `String` 字段（便于取 id）。
pub fn str_field(value: &Value, field: &str) -> String {
    value
        .get(field)
        .and_then(Value::as_str)
        .unwrap_or_else(|| panic!("missing string field `{field}` in {value}"))
        .to_string()
}

/// SSE 帧（`event:` 名称与 `data:` JSON）。
#[derive(Debug, Clone)]
pub struct SseFrame {
    pub event: Option<String>,
    pub data: Value,
}

/// 解析 `text/event-stream`：按空行切分帧，忽略 `:` 注释（keep-alive）与空帧。
pub fn parse_sse(text: &str) -> Vec<SseFrame> {
    let normalized = text.replace("\r\n", "\n");
    let mut frames = Vec::new();
    for block in normalized.split("\n\n") {
        let mut event = None;
        let mut data_lines: Vec<&str> = Vec::new();
        for line in block.lines() {
            if line.starts_with(':') {
                continue;
            }
            if let Some(rest) = line.strip_prefix("event:") {
                event = Some(rest.trim().to_string());
            } else if let Some(rest) = line.strip_prefix("data:") {
                data_lines.push(rest.strip_prefix(' ').unwrap_or(rest));
            }
        }
        if data_lines.is_empty() {
            continue;
        }
        let joined = data_lines.join("\n");
        let data = serde_json::from_str::<Value>(&joined)
            .unwrap_or_else(|err| panic!("SSE data 帧不是合法 JSON: {err}: {joined}"));
        frames.push(SseFrame { event, data });
    }
    frames
}

/// AG-UI 帧（`/api/ag-ui/...`、`/run`、`/terminal`）的 `type` 列表。
pub fn agui_types(frames: &[SseFrame]) -> Vec<String> {
    frames
        .iter()
        .map(|f| {
            f.data
                .get("type")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string()
        })
        .collect()
}

/// AG-UI `CUSTOM` 帧的 `name` 列表（按出现顺序）。
pub fn agui_custom_names(frames: &[SseFrame]) -> Vec<String> {
    frames
        .iter()
        .filter(|f| f.data.get("type").and_then(Value::as_str) == Some("CUSTOM"))
        .map(|f| {
            f.data
                .get("name")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string()
        })
        .collect()
}

pub fn contains(haystack: &[String], needle: &str) -> bool {
    haystack.iter().any(|item| item == needle)
}
