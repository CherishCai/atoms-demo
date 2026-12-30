//! 集成测试公共设施：内存 SQLite（已执行全部迁移）+ axum Router + 请求/SSE 解析辅助。
//!
//! 每个测试拥有独立的内存数据库（单连接），互不干扰；不依赖 Docker、网络或真实大模型：
//! `demo_delay_ms = 0` 让演示编排全速跑完，沙箱使用 `Simulated` 运行时。

#![allow(dead_code)]

use std::fs;
use std::future::Future;
use std::path::PathBuf;
use std::str::FromStr;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use adk_rust::UsageMetadata;
use adk_rust::prelude::{Content, Llm, LlmRequest, LlmResponse};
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

/// 使用自定义配置与注入的 `Llm` 创建测试应用（独立内存数据库，模拟沙箱）。
pub async fn new_app_with_llm<L: Llm + 'static>(config: Config, llm: Arc<L>) -> TestApp {
    let pool = test_pool().await;
    let trait_llm: Arc<dyn Llm> = llm;
    let state = AppState::new(pool.clone(), config, Some(trait_llm), Runtime::Simulated);
    TestApp {
        app: build_app(state),
        pool,
    }
}

// ---------------------------------------------------------------------------
// 会话 / 项目准备与异步等待辅助
// ---------------------------------------------------------------------------

/// 创建项目（`POST /api/projects`）并返回项目 id。
pub async fn create_project(app: &Router, name: &str) -> String {
    let (status, _, body) = send(
        app,
        req_json(
            Method::POST,
            "/api/projects",
            &serde_json::json!({ "name": name }),
        ),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::CREATED,
        "create project failed: {body:?}"
    );
    str_field(&parse_json(&body), "id")
}

/// 在指定项目下创建会话（`POST /api/sessions`）并返回会话 id。
pub async fn create_session(app: &Router, project_id: &str, title: &str) -> String {
    let (status, _, body) = send(
        app,
        req_json(
            Method::POST,
            "/api/sessions",
            &serde_json::json!({ "project_id": project_id, "title": title }),
        ),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::CREATED,
        "create session failed: {body:?}"
    );
    str_field(&parse_json(&body), "id")
}

/// 创建项目与会话，返回 `(project_id, session_id)`。
pub async fn create_project_and_session(
    app: &Router,
    project_name: &str,
    title: &str,
) -> (String, String) {
    let pid = create_project(app, project_name).await;
    let sid = create_session(app, &pid, title).await;
    (pid, sid)
}

/// 创建项目与会话并写入一条前置用户消息（用于追问场景），返回会话 id。
pub async fn create_session_with_prior_user(
    app: &Router,
    project_name: &str,
    title: &str,
    prior_user_content: &str,
) -> String {
    let (_, sid) = create_project_and_session(app, project_name, title).await;
    let (status, _, _) = send(
        app,
        req_json(
            Method::POST,
            &format!("/api/sessions/{sid}/messages"),
            &serde_json::json!({ "role": "user", "content": prior_user_content }),
        ),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::CREATED,
        "seed prior user message failed"
    );
    sid
}

/// 创建演示编排延迟指定的测试应用（无 LLM、模拟沙箱，独立内存数据库）。
pub async fn new_app_with_delay(delay_ms: u64) -> TestApp {
    let mut config = test_config();
    config.demo_delay_ms = delay_ms;
    new_app_with_config(config).await
}

/// 使用默认脚本化假 LLM 配置（llm_enabled=true，模型 `scripted-model`）创建测试应用。
pub async fn new_scripted_app(script: ScriptFn) -> (TestApp, Arc<ScriptedLlm>) {
    new_scripted_app_with_delay(script, 0).await
}

/// 同上，但可指定演示编排延迟（用于需要观察中间态的取消 / 交互测试）。
pub async fn new_scripted_app_with_delay(
    script: ScriptFn,
    delay_ms: u64,
) -> (TestApp, Arc<ScriptedLlm>) {
    let mut config = test_config();
    config.llm_enabled = true;
    config.llm_model = "scripted-model".to_string();
    config.demo_delay_ms = delay_ms;
    let llm = Arc::new(ScriptedLlm::new(script));
    let app = new_app_with_llm(config, llm.clone()).await;
    (app, llm)
}

/// 向会话 POST `/stream` 发起追问 / 提示词并解析 SSE 帧（断言 200）。
pub async fn stream_follow_up(app: &Router, sid: &str, prompt: &str) -> Vec<SseFrame> {
    let (status, _, body) = send(
        app,
        req_json(
            Method::POST,
            &format!("/api/sessions/{sid}/stream"),
            &serde_json::json!({ "prompt": prompt }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    parse_sse(core::str::from_utf8(&body).unwrap())
}

/// 通用异步轮询：反复执行 `probe` 直到 `is_done` 为真；超过 `timeout` 返回 `None`。
async fn wait_poll<T, F, Fut, P>(timeout: Duration, mut probe: F, mut is_done: P) -> Option<T>
where
    F: FnMut() -> Fut,
    Fut: Future<Output = T>,
    P: FnMut(&T) -> bool,
{
    let deadline = tokio::time::Instant::now() + timeout;
    loop {
        let value = probe().await;
        if is_done(&value) {
            return Some(value);
        }
        if tokio::time::Instant::now() >= deadline {
            return None;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
}

/// 轮询异步探测函数直到返回 `Some`；超过 `timeout` 返回 `None`。
pub async fn wait_for<T, F, Fut>(timeout: Duration, probe: F) -> Option<T>
where
    F: FnMut() -> Fut,
    Fut: Future<Output = Option<T>>,
{
    wait_poll(timeout, probe, Option::is_some).await.flatten()
}

/// 轮询异步条件直到为真；超过 `timeout` 返回 `false`（与 `wait_for` 共用 `wait_poll`）。
pub async fn wait_until<F, Fut>(timeout: Duration, condition: F) -> bool
where
    F: FnMut() -> Fut,
    Fut: Future<Output = bool>,
{
    wait_poll(timeout, condition, |done| *done)
        .await
        .unwrap_or(false)
}

/// 轮询等待会话中处于 waiting 状态的提问卡片消息 id（可排除已处理的一条）。
pub async fn wait_waiting_question(pool: &SqlitePool, sid: &str, exclude: Option<&str>) -> String {
    wait_for(Duration::from_secs(5), || async {
        multiagent_backend::repo::list_messages(pool, sid)
            .await
            .ok()
            .and_then(|messages| {
                messages
                    .into_iter()
                    .rev()
                    .find(|m| {
                        m.kind.as_deref() == Some("question")
                            && m.question
                                .as_ref()
                                .and_then(|q| q.get("status"))
                                .and_then(Value::as_str)
                                == Some("waiting")
                            && exclude.map(|ex| ex != m.id).unwrap_or(true)
                    })
                    .map(|m| m.id)
            })
    })
    .await
    .unwrap_or_else(|| panic!("session {sid} did not reach a waiting question in time"))
}

/// 创建临时前端构建产物目录（`FRONTEND_DIST`），供静态托管 / HTTP 加固测试使用。
pub fn make_dist(label: &str, marker: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "atoms-{label}-{}",
        multiagent_backend::repo::new_id("t")
    ));
    fs::create_dir_all(dir.join("assets")).expect("create dist assets dir");
    fs::write(
        dir.join("index.html"),
        format!("<!doctype html><html><body><div id=\"root\">{marker}</div></body></html>"),
    )
    .expect("write index.html");
    fs::write(
        dir.join("assets/app.js"),
        format!("console.log('atoms-{label}');"),
    )
    .expect("write asset");
    dir
}

// ---------------------------------------------------------------------------
// 脚本化假 LLM 与公共响应构造
// ---------------------------------------------------------------------------

/// 脚本化响应生成函数：每次模型请求返回一组按序流式输出的响应。
pub type ScriptFn = Box<dyn Fn(&LlmRequest) -> Vec<LlmResponse> + Send + Sync>;

/// 单次模型请求快照：断言提示词、工具声明与工具结果回传。
#[derive(Debug, Clone)]
pub struct CapturedRequest {
    pub model: String,
    pub system: String,
    pub user: String,
    pub tool_names: Vec<String>,
    pub function_responses: Vec<Value>,
    pub named_function_responses: Vec<(String, Value)>,
}

pub fn join_text(content: &Content) -> String {
    content
        .parts
        .iter()
        .filter_map(|p| p.text())
        .collect::<Vec<_>>()
        .join("\n")
}

pub fn role_text(req: &LlmRequest, role: &str) -> String {
    req.contents
        .iter()
        .filter(|c| c.role == role)
        .flat_map(|c| c.parts.iter())
        .filter_map(|p| p.text())
        .collect::<Vec<_>>()
        .join("\n")
}

pub fn request_text(req: &LlmRequest, role: &str) -> String {
    role_text(req, role)
}

pub fn system_text(req: &LlmRequest) -> String {
    role_text(req, "system")
}

pub fn user_text(req: &LlmRequest) -> String {
    role_text(req, "user")
}

pub fn function_responses(req: &LlmRequest) -> Vec<Value> {
    req.contents
        .iter()
        .flat_map(|c| c.parts.iter())
        .filter_map(|p| match p {
            adk_rust::Part::FunctionResponse {
                function_response, ..
            } => Some(function_response.response.clone()),
            _ => None,
        })
        .collect()
}

pub fn named_function_responses(req: &LlmRequest) -> Vec<(String, Value)> {
    req.contents
        .iter()
        .flat_map(|c| c.parts.iter())
        .filter_map(|p| match p {
            adk_rust::Part::FunctionResponse {
                function_response, ..
            } => Some((
                function_response.name.clone(),
                function_response.response.clone(),
            )),
            _ => None,
        })
        .collect()
}

pub fn has_function_response(req: &LlmRequest) -> bool {
    req.contents.iter().any(|c| {
        c.parts
            .iter()
            .any(|p| matches!(p, adk_rust::Part::FunctionResponse { .. }))
    })
}

pub fn usage_metadata(
    prompt: i32,
    candidates: i32,
    total: i32,
    cost: Option<f64>,
) -> UsageMetadata {
    UsageMetadata {
        prompt_token_count: prompt,
        candidates_token_count: candidates,
        total_token_count: total,
        cost,
        ..Default::default()
    }
}

pub fn text_response(text: &str) -> LlmResponse {
    LlmResponse {
        content: Some(Content::new("model").with_text(text)),
        partial: false,
        turn_complete: true,
        ..Default::default()
    }
}

pub fn text_response_with_usage(
    text: &str,
    prompt: i32,
    candidates: i32,
    total: i32,
    cost: Option<f64>,
) -> LlmResponse {
    LlmResponse {
        usage_metadata: Some(usage_metadata(prompt, candidates, total, cost)),
        ..text_response(text)
    }
}

pub fn tool_call_response(calls: Vec<(impl Into<String>, &str, Value)>) -> LlmResponse {
    let parts = calls
        .into_iter()
        .map(|(id, name, args)| adk_rust::Part::FunctionCall {
            name: name.to_string(),
            args,
            id: Some(id.into()),
            thought_signature: None,
        })
        .collect();
    LlmResponse {
        content: Some(Content {
            role: "model".to_string(),
            parts,
        }),
        partial: false,
        turn_complete: false,
        ..Default::default()
    }
}

pub fn tool_call_response_with_usage(
    calls: Vec<(impl Into<String>, &str, Value)>,
    prompt: i32,
    candidates: i32,
    total: i32,
    cost: Option<f64>,
) -> LlmResponse {
    LlmResponse {
        usage_metadata: Some(usage_metadata(prompt, candidates, total, cost)),
        ..tool_call_response(calls)
    }
}

/// 不携带内容与用量的末尾响应块：验证流式消费取「最后一次非 None」的 usage_metadata。
pub fn empty_trailing_chunk() -> LlmResponse {
    LlmResponse {
        partial: true,
        turn_complete: true,
        ..Default::default()
    }
}

pub fn stream_of(responses: Vec<LlmResponse>) -> adk_rust::LlmResponseStream {
    Box::pin(futures_util::stream::iter(responses.into_iter().map(Ok)))
}

/// 通用脚本化假 LLM：记录每次请求快照与调用次数，并按脚本返回响应。
pub struct ScriptedLlm {
    script: ScriptFn,
    requests: Mutex<Vec<CapturedRequest>>,
    call_count: Mutex<usize>,
}

impl ScriptedLlm {
    pub fn new(script: ScriptFn) -> Self {
        Self {
            script,
            requests: Mutex::new(Vec::new()),
            call_count: Mutex::new(0),
        }
    }

    pub fn requests(&self) -> Vec<CapturedRequest> {
        self.requests
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    pub fn calls(&self) -> usize {
        *self.call_count.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub fn request_count(&self) -> usize {
        self.calls()
    }

    /// 每次声明了工具的请求按工具名逗号连接后的列表（忽略未声明工具的请求）。
    pub fn seen_tools(&self) -> Vec<String> {
        self.requests()
            .iter()
            .filter(|r| !r.tool_names.is_empty())
            .map(|r| r.tool_names.join(","))
            .collect()
    }
}

#[adk_rust::async_trait]
impl Llm for ScriptedLlm {
    fn name(&self) -> &str {
        "scripted-llm"
    }

    async fn generate_content(
        &self,
        req: LlmRequest,
        _stream: bool,
    ) -> adk_rust::Result<adk_rust::LlmResponseStream> {
        {
            let mut count = self.call_count.lock().unwrap_or_else(|e| e.into_inner());
            *count += 1;
        }
        let captured = CapturedRequest {
            model: req.model.clone(),
            system: system_text(&req),
            user: user_text(&req),
            tool_names: req.tools.keys().cloned().collect(),
            function_responses: function_responses(&req),
            named_function_responses: named_function_responses(&req),
        };
        self.requests
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .push(captured);
        let responses = (self.script)(&req);
        Ok(stream_of(responses))
    }
}
