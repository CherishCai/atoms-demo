//! AI Agent 多智能体工作台后端库：供二进制入口与集成测试共用。
//!
//! 模块划分：配置（`config`）、存储（`db` / `repo`）、模型（`models`）、
//! 编排（`orchestrator` / `mock` / `agents`）、协议适配（`agui`）、
//! 沙箱（`sandbox`）、HTTP 路由（`routes`）与共享状态（`state`）。

pub mod agent_history;
pub mod agent_tools;
pub mod agents;
pub mod agui;
pub mod approvals;
pub mod ask_user;
pub mod attachments;
pub mod auth;
pub mod config;
pub mod context_retrieval;
pub mod db;
pub mod error;
pub mod http_guard;
pub mod mock;
pub mod models;
pub mod orchestrator;
pub mod planner;
pub mod preview;
pub mod questions;
pub mod repo;
pub mod routes;
pub mod safe_fs;
pub mod sandbox;
pub mod session_context;
pub mod state;
pub mod text;
pub mod title;

use axum::http::header::{ACCEPT, AUTHORIZATION, CONTENT_TYPE};
use axum::http::{HeaderName, HeaderValue, Method, StatusCode};
use axum::middleware::{self, from_fn_with_state};
use axum::routing::{any, get};
use axum::{Json, Router};
use serde_json::json;
use tower_http::cors::{Any, CorsLayer};
use tower_http::services::{ServeDir, ServeFile};
use tower_http::trace::TraceLayer;

use crate::auth::{ApiGuardState, api_guard};
use crate::state::AppState;

/// 服务根路径：返回服务名、版本与 API 前缀。
pub async fn root() -> Json<serde_json::Value> {
    Json(json!({
        "service": "multiagent-backend",
        "version": env!("CARGO_PKG_VERSION"),
        "docs": "见 rust-backend/docs/API.md 与 README.md",
        "api_base": "/api",
    }))
}

/// 未匹配路由的统一 404 响应。
pub async fn not_found() -> (StatusCode, Json<serde_json::Value>) {
    (
        StatusCode::NOT_FOUND,
        Json(json!({ "error": { "code": "not_found", "message": "route not found" } })),
    )
}

/// 按配置构建 CORS 层：留空（默认）仅允许同源访问，`*` 允许任意来源，否则按逗号分隔的来源列表放行。
///
/// 仅显式来源列表允许携带凭据（`Access-Control-Allow-Credentials: true`），
/// 以便前后端分离部署时携带登录会话 Cookie；`*` 通配来源不开启凭据，保持安全默认。
pub fn build_cors(origin: &str) -> CorsLayer {
    let trimmed = origin.trim();
    if trimmed.is_empty() {
        return CorsLayer::new();
    }
    if trimmed == "*" {
        return CorsLayer::new()
            .allow_methods(Any)
            .allow_headers(Any)
            .allow_origin(Any);
    }
    let values: Vec<HeaderValue> = trimmed
        .split(',')
        .filter_map(|o| HeaderValue::from_str(o.trim()).ok())
        .collect();
    // 携带凭据时规范禁止 `*` 通配方法 / 请求头，需显式列出前端使用的头与 HTTP 方法。
    CorsLayer::new()
        .allow_origin(values)
        .allow_credentials(true)
        .allow_methods([
            Method::GET,
            Method::POST,
            Method::PUT,
            Method::PATCH,
            Method::DELETE,
            Method::OPTIONS,
            Method::HEAD,
        ])
        .allow_headers([
            CONTENT_TYPE,
            AUTHORIZATION,
            ACCEPT,
            HeaderName::from_static("x-csrf-token"),
        ])
}

/// 组装完整的 axum 应用：`/api` 路由、前端静态托管（存在 `FRONTEND_DIST/index.html` 时）、
/// 未匹配路由 JSON 404、CORS 与请求追踪。
///
/// 托管前端时，非 `/api` 的未知路径回退到 `index.html`（SPA 路由）；`/api` 下的未知路径仍返回 JSON 404。
pub fn build_app(state: AppState) -> Router {
    let cors_origin = state.config.cors_origin.clone();
    let frontend_dist = state.config.frontend_dist_dir();
    let guard = ApiGuardState::from_config(&state.config, state.auth.clone());
    let api_router = routes::api_router(&state.config).fallback(not_found);
    // `/api/` 也纳入 API 兜底，避免被 SPA 回退成 index.html。
    let router = Router::new()
        .route("/api/", any(not_found))
        .nest("/api", api_router);
    let router = match frontend_dist {
        Some(dir) => {
            let index = dir.join("index.html");
            router.fallback_service(ServeDir::new(dir).fallback(ServeFile::new(index)))
        }
        None => router.route("/", get(root)).fallback(not_found),
    };
    // 中间件按 `/api` 前缀生效（包含 `/api/` 与未匹配路径的 JSON 404），
    // 根路径与前端静态资源回退直接放行；CORS 在外层，保证预检请求优先处理。
    router
        .layer(from_fn_with_state(guard, api_guard))
        .layer(build_cors(&cors_origin))
        // 安全响应头 / 统一 JSON 错误信封：位于 Trace 内层、CORS 外层，改写时保留 CORS 已写入的响应头。
        .layer(middleware::from_fn(http_guard::guard))
        .layer(TraceLayer::new_for_http())
        .with_state(state)
}
