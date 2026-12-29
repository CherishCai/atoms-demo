//! 访问控制：可选访问令牌、单管理员登录认证（Argon2id + HttpOnly Cookie + CSRF）与速率限制。
//!
//! - 访问令牌鉴权默认关闭（`API_TOKEN` 未设置或为空）；开启后，除公开端点外，
//!   所有 `/api/*` 请求必须携带 `Authorization: Bearer <token>`（常量时间比较）。
//! - 管理员登录默认关闭（`AUTH_ENABLED=false`）；开启后需配置 `ADMIN_USERNAME` 与
//!   `ADMIN_PASSWORD`（或 Argon2 PHC 哈希 `ADMIN_PASSWORD_HASH`），所有受保护请求需携带
//!   有效的 HttpOnly + SameSite=Strict 会话 Cookie（或上述 Bearer 令牌）。会话令牌仅以
//!   SHA-256 哈希存入 SQLite；Cookie 认证的非安全请求（以及带副作用的流式 GET）还需通过
//!   `X-CSRF-Token` 请求头校验。登录接口自带独立的 IP / 用户名限流。
//! - 公开端点：`GET /api/health`（含 `/api/health/live`）、`GET /api/config`、`OPTIONS` 预检、
//!   登录相关 `/api/auth/{login,session,logout}`，以及预览 iframe 的只读静态资源
//!   `GET /api/sessions/{id}/preview/...`（iframe/CSP sandbox 子资源无法附加请求头，
//!   依赖高熵会话 id 作为能力凭证；内容为 CSP sandbox 隔离的模型生成静态产物）。
//! - 速率限制默认关闭（`RATE_LIMIT_PER_MINUTE=0`）；开启后按客户端 IP 做固定窗口计数，
//!   超限返回 HTTP 429。失败响应与 `AppError` 保持一致的 `{"error":{"code","message"}}` 结构。
//! - 位于反向代理之后时，仅在直接 peer IP 命中 `TRUSTED_PROXIES` 时才信任并解析
//!   `X-Forwarded-For`（从右向左跳过可信代理），防止客户端伪造请求头绕过限流。

use std::collections::HashMap;
use std::net::{IpAddr, SocketAddr};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use argon2::password_hash::{PasswordHash, PasswordHasher, PasswordVerifier, SaltString};
use argon2::{Algorithm, Argon2, Params, Version};
use axum::Json;
use axum::body::to_bytes;
use axum::extract::{ConnectInfo, OriginalUri, Request, State};
use axum::http::header::{AUTHORIZATION, COOKIE, RETRY_AFTER, SET_COOKIE, USER_AGENT};
use axum::http::{HeaderMap, HeaderValue, Method, StatusCode};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use chrono::{DateTime, Duration as ChronoDuration, SecondsFormat, Utc};
use serde_json::json;
use sha2::{Digest, Sha256};
use sqlx::SqlitePool;

use crate::config::{Config, TrustedProxy, canonical_ip};
use crate::error::AppError;
use crate::state::AppState;

/// 会话 Cookie 名称（HttpOnly + SameSite=Strict）。
pub const SESSION_COOKIE_NAME: &str = "atoms_session";
/// CSRF 校验请求头名称。
pub const CSRF_HEADER_NAME: &str = "x-csrf-token";
/// 登录接口请求体上限（字节）。
const MAX_LOGIN_BODY_BYTES: usize = 8 * 1024;
/// 管理员密码最短字符数。
pub const MIN_ADMIN_PASSWORD_CHARS: usize = 12;
/// 管理员密码最大字节数（防止异常输入拖慢哈希校验）。
pub const MAX_ADMIN_PASSWORD_BYTES: usize = 1024;
/// 管理员用户名最大字符数。
pub const MAX_USERNAME_CHARS: usize = 64;
/// 同一管理员最多保留的活跃会话数（超出时淘汰最早创建的会话）。
pub const MAX_SESSIONS_PER_USER: usize = 20;
/// 登录接口按 IP 的固定窗口限流：每 5 分钟最多 10 次尝试。
pub const LOGIN_IP_LIMIT: u32 = 10;
pub const LOGIN_IP_WINDOW: Duration = Duration::from_secs(300);
/// 登录接口按用户名的固定窗口限流：每 15 分钟最多 20 次尝试。
pub const LOGIN_USER_LIMIT: u32 = 20;
pub const LOGIN_USER_WINDOW: Duration = Duration::from_secs(900);
/// 同时执行的密码哈希校验并发上限，避免大量并发登录消耗过多内存 / CPU。
pub const MAX_CONCURRENT_PASSWORD_VERIFICATIONS: usize = 4;

/// Argon2id 参数（OWASP 推荐等级以上的内存硬化配置：64 MiB / 3 轮 / 1 并行）。
const ARGON2_MEMORY_KIB: u32 = 64 * 1024;
const ARGON2_ITERATIONS: u32 = 3;
const ARGON2_PARALLELISM: u32 = 1;

/// 速率限制的固定窗口长度（1 分钟）。
pub const RATE_LIMIT_WINDOW: Duration = Duration::from_secs(60);
/// 速率限制器最多跟踪的客户端键数量；超过时先清理过期桶，仍超限则淘汰最早的桶，避免内存无界增长。
pub const MAX_TRACKED_CLIENTS: usize = 4096;

fn argon2() -> Argon2<'static> {
    let params = Params::new(
        ARGON2_MEMORY_KIB,
        ARGON2_ITERATIONS,
        ARGON2_PARALLELISM,
        Some(32),
    )
    .expect("argon2 params are constant and valid");
    Argon2::new(Algorithm::Argon2id, Version::V0x13, params)
}

fn random_bytes<const N: usize>() -> Result<[u8; N], String> {
    let mut buf = [0u8; N];
    getrandom::getrandom(&mut buf).map_err(|err| format!("random source failed: {err}"))?;
    Ok(buf)
}

fn random_hex<const N: usize>() -> Result<String, String> {
    Ok(hex::encode(random_bytes::<N>()?))
}

/// 计算密码的 Argon2id PHC 哈希字符串（随机盐）。
pub fn hash_password(password: &str) -> Result<String, String> {
    let salt_bytes = random_bytes::<16>()?;
    let salt = SaltString::encode_b64(&salt_bytes).map_err(|err| err.to_string())?;
    argon2()
        .hash_password(password.as_bytes(), &salt)
        .map(|hash| hash.to_string())
        .map_err(|err| err.to_string())
}

/// 校验密码与 Argon2 PHC 哈希是否匹配（参数取自哈希字符串，非法哈希返回 false）。
pub fn verify_password_hash(password: &str, hash: &str) -> bool {
    match PasswordHash::new(hash) {
        Ok(parsed) => argon2()
            .verify_password(password.as_bytes(), &parsed)
            .is_ok(),
        Err(_) => false,
    }
}

fn password_char_classes(password: &str) -> usize {
    let mut lower = false;
    let mut upper = false;
    let mut digit = false;
    let mut symbol = false;
    for ch in password.chars() {
        if ch.is_lowercase() {
            lower = true;
        } else if ch.is_uppercase() {
            upper = true;
        } else if ch.is_ascii_digit() {
            digit = true;
        } else if !ch.is_whitespace() {
            symbol = true;
        }
    }
    [lower, upper, digit, symbol]
        .into_iter()
        .filter(|v| *v)
        .count()
}

/// 校验管理员明文密码强度：至少 12 个字符、非纯空白 / 无控制字符、不等于用户名，
/// 且至少包含小写字母 / 大写字母 / 数字 / 符号中的 3 类。
pub fn validate_admin_password(password: &str, username: &str) -> Result<(), String> {
    let chars = password.chars().count();
    if chars < MIN_ADMIN_PASSWORD_CHARS {
        return Err(format!(
            "ADMIN_PASSWORD 长度至少 {MIN_ADMIN_PASSWORD_CHARS} 个字符（当前 {chars}）"
        ));
    }
    if password.len() > MAX_ADMIN_PASSWORD_BYTES {
        return Err(format!(
            "ADMIN_PASSWORD 长度不能超过 {MAX_ADMIN_PASSWORD_BYTES} 字节"
        ));
    }
    if password.chars().any(char::is_control) {
        return Err("ADMIN_PASSWORD 不能包含控制字符".to_string());
    }
    if password.trim().is_empty() {
        return Err("ADMIN_PASSWORD 不能为空白".to_string());
    }
    if password.eq_ignore_ascii_case(username.trim()) {
        return Err("ADMIN_PASSWORD 不能与用户名相同".to_string());
    }
    if password_char_classes(password) < 3 {
        return Err("ADMIN_PASSWORD 需至少包含小写字母、大写字母、数字、符号中的 3 类".to_string());
    }
    Ok(())
}

/// 校验认证相关配置（`AUTH_ENABLED=true` 时）。返回的错误信息不含密码明文，可安全写入日志。
pub fn validate_config(config: &Config) -> Result<(), String> {
    if !config.auth_enabled {
        return Ok(());
    }
    let username = config.admin_username.trim();
    if username.is_empty() || username.chars().count() > MAX_USERNAME_CHARS {
        return Err(format!(
            "ADMIN_USERNAME 长度需为 1..={MAX_USERNAME_CHARS} 个字符"
        ));
    }
    if username
        .chars()
        .any(|ch| ch.is_control() || ch.is_whitespace())
    {
        return Err("ADMIN_USERNAME 不能包含空白或控制字符".to_string());
    }
    if let Some(hash) = config.admin_password_hash.as_deref() {
        if !hash.starts_with("$argon2id$") {
            return Err("ADMIN_PASSWORD_HASH 必须是 Argon2id PHC 哈希字符串".to_string());
        }
        if PasswordHash::new(hash).is_err() {
            return Err("ADMIN_PASSWORD_HASH 不是合法的 PHC 哈希字符串".to_string());
        }
        return Ok(());
    }
    match config.admin_password.as_deref() {
        Some(password) => validate_admin_password(password, username),
        None => {
            Err("AUTH_ENABLED=true 时必须配置 ADMIN_PASSWORD 或 ADMIN_PASSWORD_HASH".to_string())
        }
    }
}

#[derive(Debug, Clone)]
struct AdminAuth {
    username: String,
    password_hash: String,
}

/// 登录会话信息，随请求扩展传递给后续处理器。
#[derive(Debug, Clone)]
pub struct SessionInfo {
    pub username: String,
    pub csrf_token: String,
}

/// 管理员认证运行时：持有管理员凭据（哈希）、会话存储连接池与登录限流器。
pub struct AuthRuntime {
    pub pool: SqlitePool,
    admin: Option<AdminAuth>,
    misconfigured: Option<String>,
    login_ip_limiter: Mutex<RateLimiter>,
    login_user_limiter: Mutex<RateLimiter>,
    verify_slots: tokio::sync::Semaphore,
    session_ttl: Duration,
    cookie_secure: Option<bool>,
}

impl AuthRuntime {
    pub fn from_config(config: &Config, pool: SqlitePool) -> Self {
        let session_ttl = Duration::from_secs(
            config
                .auth_session_ttl_hours
                .clamp(1, 168)
                .saturating_mul(3600),
        );
        if !config.auth_enabled {
            return Self {
                pool,
                admin: None,
                misconfigured: None,
                login_ip_limiter: Mutex::new(RateLimiter::new(0, LOGIN_IP_WINDOW)),
                login_user_limiter: Mutex::new(RateLimiter::new(0, LOGIN_USER_WINDOW)),
                verify_slots: tokio::sync::Semaphore::new(MAX_CONCURRENT_PASSWORD_VERIFICATIONS),
                session_ttl,
                cookie_secure: config.auth_cookie_secure,
            };
        }
        match build_admin(config) {
            Ok(admin) => Self {
                pool,
                admin: Some(admin),
                misconfigured: None,
                login_ip_limiter: Mutex::new(RateLimiter::new(LOGIN_IP_LIMIT, LOGIN_IP_WINDOW)),
                login_user_limiter: Mutex::new(RateLimiter::new(
                    LOGIN_USER_LIMIT,
                    LOGIN_USER_WINDOW,
                )),
                verify_slots: tokio::sync::Semaphore::new(MAX_CONCURRENT_PASSWORD_VERIFICATIONS),
                session_ttl,
                cookie_secure: config.auth_cookie_secure,
            },
            Err(reason) => Self {
                pool,
                admin: None,
                misconfigured: Some(reason),
                login_ip_limiter: Mutex::new(RateLimiter::new(LOGIN_IP_LIMIT, LOGIN_IP_WINDOW)),
                login_user_limiter: Mutex::new(RateLimiter::new(
                    LOGIN_USER_LIMIT,
                    LOGIN_USER_WINDOW,
                )),
                verify_slots: tokio::sync::Semaphore::new(MAX_CONCURRENT_PASSWORD_VERIFICATIONS),
                session_ttl,
                cookie_secure: config.auth_cookie_secure,
            },
        }
    }

    pub fn is_enabled(&self) -> bool {
        self.admin.is_some()
    }

    pub fn misconfigured(&self) -> Option<&str> {
        self.misconfigured.as_deref()
    }
}

fn build_admin(config: &Config) -> Result<AdminAuth, String> {
    validate_config(config)?;
    let username = config.admin_username.trim().to_string();
    let password_hash = if let Some(hash) = config.admin_password_hash.as_deref() {
        hash.to_string()
    } else {
        let password = config
            .admin_password
            .as_deref()
            .ok_or_else(|| "缺少 ADMIN_PASSWORD".to_string())?;
        hash_password(password)?
    };
    Ok(AdminAuth {
        username,
        password_hash,
    })
}

/// `/api` 中间件状态：可选访问令牌 + 可选速率限制器 + 管理员登录认证运行时。
#[derive(Clone)]
pub struct ApiGuardState {
    token: Option<String>,
    limiter: Option<Arc<Mutex<RateLimiter>>>,
    trusted_proxies: Vec<TrustedProxy>,
    auth: Arc<AuthRuntime>,
}

impl ApiGuardState {
    /// 按运行时配置构建中间件状态：关闭的项为 `None`，不产生额外检查开销。
    pub fn from_config(config: &Config, auth: Arc<AuthRuntime>) -> Self {
        let token = config
            .api_token
            .as_deref()
            .map(str::trim)
            .filter(|t| !t.is_empty())
            .map(str::to_string);
        let limiter = (config.rate_limit_per_minute > 0).then(|| {
            Arc::new(Mutex::new(RateLimiter::new(
                config.rate_limit_per_minute,
                RATE_LIMIT_WINDOW,
            )))
        });
        Self {
            token,
            limiter,
            trusted_proxies: config.trusted_proxies.clone(),
            auth,
        }
    }
}

/// 固定窗口内存速率限制器：按客户端键（IP）统计每个窗口内的请求数。
#[derive(Debug)]
pub struct RateLimiter {
    limit: u32,
    window: Duration,
    buckets: HashMap<String, Bucket>,
}

#[derive(Debug, Clone, Copy)]
struct Bucket {
    started_at: Instant,
    count: u32,
}

impl RateLimiter {
    /// `limit` 为每个 `window` 内允许的最大请求数；0 表示不限制。
    pub fn new(limit: u32, window: Duration) -> Self {
        Self {
            limit,
            window,
            buckets: HashMap::new(),
        }
    }

    /// 记录一次来自 `key` 的请求，返回是否放行。
    pub fn check(&mut self, key: &str) -> bool {
        self.check_at(key, Instant::now())
    }

    /// 与 [`Self::check`] 相同，但显式传入当前时间（便于确定性单元测试）。
    pub fn check_at(&mut self, key: &str, now: Instant) -> bool {
        if self.limit == 0 {
            return true;
        }
        // 桶数量达到上限时先清理过期条目，仍满则淘汰最早的桶，保证内存有界。
        if !self.buckets.contains_key(key) && self.buckets.len() >= MAX_TRACKED_CLIENTS {
            let window = self.window;
            self.buckets
                .retain(|_, bucket| now.saturating_duration_since(bucket.started_at) < window);
            if self.buckets.len() >= MAX_TRACKED_CLIENTS
                && let Some(oldest) = self
                    .buckets
                    .iter()
                    .min_by_key(|(_, bucket)| bucket.started_at)
                    .map(|(key, _)| key.clone())
            {
                self.buckets.remove(&oldest);
            }
        }
        let bucket = self.buckets.entry(key.to_string()).or_insert(Bucket {
            started_at: now,
            count: 0,
        });
        if now.saturating_duration_since(bucket.started_at) >= self.window {
            bucket.started_at = now;
            bucket.count = 0;
        }
        if bucket.count >= self.limit {
            return false;
        }
        bucket.count += 1;
        true
    }
}

/// `/api/*` 统一守卫：先按客户端 IP 限流（`OPTIONS` 预检除外），再校验访问令牌 / 管理员会话。
pub async fn api_guard(
    State(guard): State<ApiGuardState>,
    mut req: Request,
    next: Next,
) -> Response {
    // 只守卫 `/api` 前缀（含 `/api`、`/api/` 与未知 `/api/*`）；其余路径（静态资源等）直接放行。
    let path = request_path(&req).to_string();
    if !is_api_path(&path) {
        return next.run(req).await;
    }

    // 跨域预检请求不携带 Authorization，直接放行交给 CORS 层 / 路由处理。
    if req.method() == Method::OPTIONS {
        return next.run(req).await;
    }

    if let Some(limiter) = guard.limiter.as_ref() {
        let key = client_key(&req, &guard.trusted_proxies);
        let allowed = {
            let mut limiter = limiter.lock().unwrap_or_else(|err| err.into_inner());
            limiter.check(&key)
        };
        if !allowed {
            return error_response(
                StatusCode::TOO_MANY_REQUESTS,
                "rate_limited",
                "请求过于频繁，请稍后再试",
            );
        }
    }

    if is_public_endpoint(req.method(), &path) {
        return next.run(req).await;
    }

    // 配置启用登录但缺少/非法管理员凭据时失败关闭，避免误以为已受保护。
    if let Some(reason) = guard.auth.misconfigured() {
        tracing::error!("认证配置无效，已拒绝受保护请求：{reason}");
        return error_response(
            StatusCode::SERVICE_UNAVAILABLE,
            "auth_misconfigured",
            "认证配置无效，请检查服务端认证配置",
        );
    }

    let bearer_ok = guard
        .token
        .as_deref()
        .map(|expected| {
            bearer_token(req.headers())
                .map(|candidate| constant_time_eq(candidate.as_bytes(), expected.as_bytes()))
                .unwrap_or(false)
        })
        .unwrap_or(false);
    if bearer_ok {
        return next.run(req).await;
    }

    if guard.auth.is_enabled() {
        let Some(token) = cookie_value(req.headers(), SESSION_COOKIE_NAME) else {
            return unauthorized_response();
        };
        match find_session(&guard.auth, &token).await {
            Ok(Some(session)) => {
                if requires_csrf(req.method(), &path) {
                    let provided = req
                        .headers()
                        .get(CSRF_HEADER_NAME)
                        .and_then(|value| value.to_str().ok())
                        .unwrap_or("");
                    if !constant_time_eq(provided.as_bytes(), session.csrf_token.as_bytes()) {
                        return error_response(
                            StatusCode::FORBIDDEN,
                            "csrf_invalid",
                            "CSRF 校验失败，请刷新页面后重试",
                        );
                    }
                }
                req.extensions_mut().insert(session);
                return next.run(req).await;
            }
            Ok(None) => return unauthorized_response(),
            Err(err) => {
                tracing::error!("登录会话查询失败：{err}");
                return error_response(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "internal_error",
                    "服务器内部错误",
                );
            }
        }
    }

    // 仅配置了访问令牌时，缺少有效 Bearer 令牌一律拒绝。
    if guard.token.is_some() {
        return unauthorized_response();
    }

    next.run(req).await
}

fn unauthorized_response() -> Response {
    error_response(
        StatusCode::UNAUTHORIZED,
        "unauthorized",
        "需要登录或提供有效的访问令牌",
    )
}

/// 是否属于受守卫的 API 路径前缀（`/api`、`/api/` 或 `/api/...`）。
fn is_api_path(path: &str) -> bool {
    path == "/api" || path.starts_with("/api/")
}

/// 无需认证即可访问的公开端点：`GET /api/health`（含 `/api/health/live`）、`GET /api/config`、
/// 登录会话接口 `/api/auth/{login,session,logout}`，以及预览 iframe 的只读静态资源
/// （`GET /api/sessions/{id}/preview/...`）。
///
/// 预览 iframe 由浏览器直接导航加载，CSP sandbox 下的模块脚本子资源无法可靠附加 Cookie /
/// 认证头；其内容为 CSP sandbox 隔离的模型生成静态产物，按会话 id 作为能力凭证公开读取。
/// 预览状态查询 `.../preview` 与 POST / DELETE 仍需要认证。
fn is_public_endpoint(method: &Method, path: &str) -> bool {
    let relative = path.strip_prefix("/api").unwrap_or(path);
    let is_read = method == Method::GET || method == Method::HEAD;
    match relative {
        "/health" | "/health/live" | "/config" => is_read,
        "/auth/login" | "/auth/logout" => method == Method::POST,
        "/auth/session" => is_read,
        _ => is_read && is_public_preview_asset(relative),
    }
}

/// 匹配 `/sessions/{id}/preview/` 与 `/sessions/{id}/preview/{*path}`（不含状态接口 `.../preview`）。
fn is_public_preview_asset(relative: &str) -> bool {
    let Some(rest) = relative.strip_prefix("/sessions/") else {
        return false;
    };
    let Some((session_id, asset_path)) = rest.split_once("/preview/") else {
        return false;
    };
    !session_id.is_empty()
        && !session_id.contains('/')
        && !session_id.contains("..")
        && !asset_path.contains("..")
        && !asset_path.contains('\\')
}

/// 请求路径：优先使用原始 URI（嵌套路由前的完整路径），否则退回当前 URI。
fn request_path(req: &Request) -> &str {
    req.extensions()
        .get::<OriginalUri>()
        .map(|OriginalUri(uri)| uri.path())
        .unwrap_or_else(|| req.uri().path())
}

/// Cookie 认证下需要 CSRF 校验的请求：所有非安全方法，以及带副作用的
/// `GET /api/sessions/{id}/stream?prompt=...`（会启动一次协作运行）。
fn requires_csrf(method: &Method, path: &str) -> bool {
    if !matches!(*method, Method::GET | Method::HEAD | Method::OPTIONS) {
        return true;
    }
    let relative = path.strip_prefix("/api").unwrap_or(path);
    relative
        .strip_prefix("/sessions/")
        .and_then(|rest| rest.split_once('/'))
        .map(|(_, tail)| tail == "stream")
        .unwrap_or(false)
}

// ===================== 会话存储 =====================

fn hash_session_token(token: &str) -> String {
    hex::encode(Sha256::digest(token.as_bytes()))
}

/// 管理员凭据指纹：用户名或密码哈希变化后，既有登录会话自动失效。
fn credential_fingerprint(admin: &AdminAuth) -> String {
    let mut hasher = Sha256::new();
    hasher.update(admin.username.as_bytes());
    hasher.update([0]);
    hasher.update(admin.password_hash.as_bytes());
    hex::encode(hasher.finalize())
}

fn iso_now() -> String {
    Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true)
}

async fn create_session(
    runtime: &AuthRuntime,
    admin: &AdminAuth,
    ip: &str,
    user_agent: &str,
) -> Result<(String, String), AppError> {
    let token = random_hex::<32>().map_err(AppError::internal)?;
    let csrf_token = random_hex::<32>().map_err(AppError::internal)?;
    let token_hash = hash_session_token(&token);
    let fingerprint = credential_fingerprint(admin);
    let now = Utc::now();
    let created_at = now.to_rfc3339_opts(SecondsFormat::Millis, true);
    let expires_at = (now + ChronoDuration::seconds(runtime.session_ttl.as_secs() as i64))
        .to_rfc3339_opts(SecondsFormat::Millis, true);
    let user_agent: String = user_agent.chars().take(256).collect();
    let ip: String = ip.chars().take(64).collect();
    sqlx::query(
        "INSERT INTO auth_sessions (token_hash, username, csrf_token, credential_fp, created_at, expires_at, user_agent, ip) \
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(&token_hash)
    .bind(&admin.username)
    .bind(&csrf_token)
    .bind(&fingerprint)
    .bind(&created_at)
    .bind(&expires_at)
    .bind(&user_agent)
    .bind(&ip)
    .execute(&runtime.pool)
    .await?;

    // 清理过期会话并限制单用户活跃会话数量（淘汰最早创建的会话）。
    let _ = sqlx::query("DELETE FROM auth_sessions WHERE expires_at <= ?")
        .bind(&created_at)
        .execute(&runtime.pool)
        .await;
    let _ = sqlx::query(
        "DELETE FROM auth_sessions WHERE username = ? AND token_hash NOT IN \
         (SELECT token_hash FROM auth_sessions WHERE username = ? ORDER BY created_at DESC, rowid DESC LIMIT ?)",
    )
    .bind(&admin.username)
    .bind(&admin.username)
    .bind(MAX_SESSIONS_PER_USER as i64)
    .execute(&runtime.pool)
    .await;
    Ok((token, csrf_token))
}

async fn find_session(runtime: &AuthRuntime, token: &str) -> Result<Option<SessionInfo>, AppError> {
    let Some(admin) = runtime.admin.as_ref() else {
        return Ok(None);
    };
    let token_hash = hash_session_token(token);
    let row: Option<(String, String, String, String)> = sqlx::query_as(
        "SELECT username, csrf_token, credential_fp, expires_at FROM auth_sessions WHERE token_hash = ?",
    )
    .bind(&token_hash)
    .fetch_optional(&runtime.pool)
    .await?;
    let Some((username, csrf_token, credential_fp, expires_at)) = row else {
        return Ok(None);
    };
    let expired = DateTime::parse_from_rfc3339(&expires_at)
        .map(|expires| expires.with_timezone(&Utc) <= Utc::now())
        .unwrap_or(true);
    let stale_credentials =
        username != admin.username || credential_fp != credential_fingerprint(admin);
    if expired || stale_credentials {
        let _ = sqlx::query("DELETE FROM auth_sessions WHERE token_hash = ?")
            .bind(&token_hash)
            .execute(&runtime.pool)
            .await;
        return Ok(None);
    }
    Ok(Some(SessionInfo {
        username,
        csrf_token,
    }))
}

/// 清理已过期的登录会话（启动时及登录时调用）。
pub async fn cleanup_expired_sessions(pool: &SqlitePool) -> Result<u64, AppError> {
    let result = sqlx::query("DELETE FROM auth_sessions WHERE expires_at <= ?")
        .bind(iso_now())
        .execute(pool)
        .await?;
    Ok(result.rows_affected())
}

// ===================== Cookie / 请求解析 =====================

fn cookie_value(headers: &HeaderMap, name: &str) -> Option<String> {
    for value in headers.get_all(COOKIE).iter() {
        let Ok(text) = value.to_str() else {
            continue;
        };
        for pair in text.split(';') {
            let Some((key, value)) = pair.trim().split_once('=') else {
                continue;
            };
            if key.trim() == name {
                let value = value.trim();
                if !value.is_empty()
                    && !value
                        .chars()
                        .any(|ch| ch.is_control() || ch == ';' || ch == ',')
                {
                    return Some(value.to_string());
                }
            }
        }
    }
    None
}

fn is_https_request(req: &Request) -> bool {
    if req.uri().scheme_str() == Some("https") {
        return true;
    }
    // 仅用于决定是否附加 Secure 属性（只会更严格，不能作为认证边界）。
    req.headers()
        .get_all("x-forwarded-proto")
        .iter()
        .any(|value| {
            value
                .to_str()
                .map(|text| {
                    text.split(',')
                        .next()
                        .unwrap_or("")
                        .trim()
                        .eq_ignore_ascii_case("https")
                })
                .unwrap_or(false)
        })
}

fn session_cookie_header(token: &str, secure: bool, max_age_secs: u64) -> String {
    let mut cookie = format!(
        "{SESSION_COOKIE_NAME}={token}; Path=/; HttpOnly; SameSite=Strict; Max-Age={max_age_secs}"
    );
    if secure {
        cookie.push_str("; Secure");
    }
    cookie
}

fn clear_cookie_header(secure: bool) -> String {
    let mut cookie = format!(
        "{SESSION_COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT"
    );
    if secure {
        cookie.push_str("; Secure");
    }
    cookie
}

// ===================== 登录 / 会话 / 退出接口 =====================

/// `POST /api/auth/login`：校验管理员用户名与密码，创建会话并下发 HttpOnly Cookie。
pub async fn auth_login(State(st): State<AppState>, req: Request) -> Response {
    if let Some(reason) = st.auth.misconfigured() {
        tracing::error!("登录失败：认证配置无效：{reason}");
        return error_response(
            StatusCode::SERVICE_UNAVAILABLE,
            "auth_misconfigured",
            "认证配置无效，请检查服务端认证配置",
        );
    }
    let Some(admin) = st.auth.admin.clone() else {
        return error_response(
            StatusCode::BAD_REQUEST,
            "auth_disabled",
            "未启用管理员登录认证",
        );
    };

    let ip = client_key(&req, &st.config.trusted_proxies);
    let secure = st
        .auth
        .cookie_secure
        .unwrap_or_else(|| is_https_request(&req));
    let user_agent = req
        .headers()
        .get(USER_AGENT)
        .and_then(|value| value.to_str().ok())
        .unwrap_or("")
        .to_string();

    let body = match to_bytes(req.into_body(), MAX_LOGIN_BODY_BYTES).await {
        Ok(bytes) => bytes,
        Err(_) => {
            return error_response(
                StatusCode::PAYLOAD_TOO_LARGE,
                "payload_too_large",
                "请求体过大",
            );
        }
    };
    #[derive(serde::Deserialize)]
    struct LoginRequest {
        username: String,
        password: String,
    }
    let Ok(parsed) = serde_json::from_slice::<LoginRequest>(&body) else {
        return error_response(StatusCode::BAD_REQUEST, "bad_request", "请求格式非法");
    };
    let username = parsed.username.trim().to_string();
    let password = parsed.password;
    if username.is_empty()
        || username.chars().count() > MAX_USERNAME_CHARS
        || password.is_empty()
        || password.len() > MAX_ADMIN_PASSWORD_BYTES
    {
        return error_response(
            StatusCode::BAD_REQUEST,
            "bad_request",
            "用户名或密码格式无效",
        );
    }

    {
        let ip_allowed = st
            .auth
            .login_ip_limiter
            .lock()
            .unwrap_or_else(|err| err.into_inner())
            .check(&ip);
        let user_allowed = st
            .auth
            .login_user_limiter
            .lock()
            .unwrap_or_else(|err| err.into_inner())
            .check(&username.to_ascii_lowercase());
        if !ip_allowed || !user_allowed {
            tracing::warn!("登录尝试触发限流 ip={ip}");
            return too_many_attempts_response();
        }
    }

    // 限制同时进行的 Argon2 校验数量，避免并发登录耗尽内存 / CPU。
    let _verify_slot = match st.auth.verify_slots.acquire().await {
        Ok(permit) => permit,
        Err(_) => {
            return error_response(
                StatusCode::SERVICE_UNAVAILABLE,
                "unavailable",
                "服务暂不可用，请稍后重试",
            );
        }
    };

    // Argon2 校验为 CPU/内存密集操作，放到阻塞线程池，避免卡住异步运行时。
    let verify_admin = admin.clone();
    let submitted_username = username.clone();
    let verified = match tokio::task::spawn_blocking(move || {
        let username_ok = constant_time_eq(
            submitted_username.as_bytes(),
            verify_admin.username.as_bytes(),
        );
        let password_ok = verify_password_hash(&password, &verify_admin.password_hash);
        username_ok && password_ok
    })
    .await
    {
        Ok(result) => result,
        Err(_) => {
            return error_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                "internal_error",
                "服务器内部错误",
            );
        }
    };
    if !verified {
        tracing::warn!(
            "管理员登录失败 ip={ip} username_chars={}",
            username.chars().count()
        );
        return error_response(
            StatusCode::UNAUTHORIZED,
            "invalid_credentials",
            "用户名或密码错误",
        );
    }

    let (token, csrf_token) = match create_session(&st.auth, &admin, &ip, &user_agent).await {
        Ok(pair) => pair,
        Err(err) => {
            tracing::error!("创建登录会话失败：{err}");
            return error_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                "internal_error",
                "服务器内部错误",
            );
        }
    };
    tracing::info!("管理员登录成功 username={} ip={ip}", admin.username);
    let cookie = session_cookie_header(&token, secure, st.auth.session_ttl.as_secs());
    let mut response = (
        StatusCode::OK,
        Json(json!({
            "username": admin.username,
            "csrf_token": csrf_token,
            "expires_in": st.auth.session_ttl.as_secs(),
        })),
    )
        .into_response();
    match HeaderValue::from_str(&cookie) {
        Ok(value) => {
            response.headers_mut().insert(SET_COOKIE, value);
        }
        Err(_) => {
            tracing::error!("构造 Set-Cookie 头失败");
            return error_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                "internal_error",
                "服务器内部错误",
            );
        }
    }
    response
}

fn too_many_attempts_response() -> Response {
    let mut response = error_response(
        StatusCode::TOO_MANY_REQUESTS,
        "too_many_attempts",
        "登录尝试过于频繁，请稍后再试",
    );
    response
        .headers_mut()
        .insert(RETRY_AFTER, HeaderValue::from_static("300"));
    response
}

/// `GET /api/auth/session`：返回认证是否启用、当前 Cookie 会话是否有效，以及 CSRF 令牌。
pub async fn auth_session(State(st): State<AppState>, req: Request) -> Response {
    if let Some(reason) = st.auth.misconfigured() {
        tracing::error!("认证配置无效：{reason}");
        return (
            StatusCode::OK,
            Json(json!({
                "auth_enabled": true,
                "authenticated": false,
                "config_error": true,
            })),
        )
            .into_response();
    }
    if !st.auth.is_enabled() {
        return (
            StatusCode::OK,
            Json(json!({ "auth_enabled": false, "authenticated": false })),
        )
            .into_response();
    }
    let bearer_ok = st
        .config
        .api_token
        .as_deref()
        .map(|expected| {
            bearer_token(req.headers())
                .map(|candidate| constant_time_eq(candidate.as_bytes(), expected.as_bytes()))
                .unwrap_or(false)
        })
        .unwrap_or(false);
    if bearer_ok {
        return (
            StatusCode::OK,
            Json(json!({
                "auth_enabled": true,
                "authenticated": true,
                "username": null,
                "csrf_token": null,
                "method": "bearer",
            })),
        )
            .into_response();
    }
    let secure = st
        .auth
        .cookie_secure
        .unwrap_or_else(|| is_https_request(&req));
    let Some(token) = cookie_value(req.headers(), SESSION_COOKIE_NAME) else {
        return (
            StatusCode::OK,
            Json(json!({ "auth_enabled": true, "authenticated": false })),
        )
            .into_response();
    };
    match find_session(&st.auth, &token).await {
        Ok(Some(info)) => (
            StatusCode::OK,
            Json(json!({
                "auth_enabled": true,
                "authenticated": true,
                "username": info.username,
                "csrf_token": info.csrf_token,
            })),
        )
            .into_response(),
        Ok(None) => {
            let mut response = (
                StatusCode::OK,
                Json(json!({ "auth_enabled": true, "authenticated": false })),
            )
                .into_response();
            if let Ok(value) = HeaderValue::from_str(&clear_cookie_header(secure)) {
                response.headers_mut().insert(SET_COOKIE, value);
            }
            response
        }
        Err(err) => {
            tracing::error!("读取登录会话失败：{err}");
            error_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                "internal_error",
                "服务器内部错误",
            )
        }
    }
}

/// `POST /api/auth/logout`：删除当前会话记录并清除 Cookie。
///
/// 携带有效会话 Cookie 时要求匹配的 `X-CSRF-Token`（与其他写操作一致），
/// 防止同站页面诱导退出；会话已失效时仅清除 Cookie。
pub async fn auth_logout(State(st): State<AppState>, req: Request) -> Response {
    let secure = st
        .auth
        .cookie_secure
        .unwrap_or_else(|| is_https_request(&req));
    if let Some(token) = cookie_value(req.headers(), SESSION_COOKIE_NAME) {
        match find_session(&st.auth, &token).await {
            Ok(Some(session)) => {
                let provided = req
                    .headers()
                    .get(CSRF_HEADER_NAME)
                    .and_then(|value| value.to_str().ok())
                    .unwrap_or("");
                if !constant_time_eq(provided.as_bytes(), session.csrf_token.as_bytes()) {
                    return error_response(
                        StatusCode::FORBIDDEN,
                        "csrf_invalid",
                        "CSRF 校验失败，请刷新页面后重试",
                    );
                }
                let token_hash = hash_session_token(&token);
                let _ = sqlx::query("DELETE FROM auth_sessions WHERE token_hash = ?")
                    .bind(&token_hash)
                    .execute(&st.auth.pool)
                    .await;
            }
            Ok(None) => {}
            Err(err) => {
                tracing::error!("读取登录会话失败：{err}");
                return error_response(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "internal_error",
                    "服务器内部错误",
                );
            }
        }
    }
    let mut response = StatusCode::NO_CONTENT.into_response();
    if let Ok(value) = HeaderValue::from_str(&clear_cookie_header(secure)) {
        response.headers_mut().insert(SET_COOKIE, value);
    }
    response
}

/// 当前请求是否已通过管理员会话 Cookie 或 Bearer 令牌认证。
/// 用于公开端点在已登录时返回更完整的诊断信息（如 `GET /api/health`）。
pub async fn request_authenticated(st: &AppState, headers: &HeaderMap) -> bool {
    let bearer_ok = st
        .config
        .api_token
        .as_deref()
        .map(|expected| {
            bearer_token(headers)
                .map(|candidate| constant_time_eq(candidate.as_bytes(), expected.as_bytes()))
                .unwrap_or(false)
        })
        .unwrap_or(false);
    if bearer_ok {
        return true;
    }
    if !st.auth.is_enabled() {
        return false;
    }
    let Some(token) = cookie_value(headers, SESSION_COOKIE_NAME) else {
        return false;
    };
    matches!(find_session(&st.auth, &token).await, Ok(Some(_)))
}

/// 提取客户端标识（限流桶键）。
///
/// - 存在 `ConnectInfo<SocketAddr>`（生产入口 `main.rs` 始终注入）时：
///   - 直接 peer IP 不是可信代理（`TRUSTED_PROXIES` 为空时全部不可信）：直接使用 peer IP，
///     完全忽略 `X-Forwarded-For`，防止客户端伪造该头绕过限流；
///   - peer IP 属于可信代理：从右向左解析 `X-Forwarded-For`，跳过可信代理与非法条目，
///     取第一个非可信合法 IP；缺失 / 全非法 / 全可信时回退 peer IP。
/// - 无 `ConnectInfo`（tower oneshot 单元/集成测试或嵌入式调用）时无法获知真实 peer，
///   保留尽力而为的回退：取 `X-Forwarded-For` 首个合法 IP，否则 `"unknown"`。
///   该分支不校验可信代理，生产请求不应走到这里，也不能作为安全边界依赖。
pub fn client_key(req: &Request, trusted_proxies: &[TrustedProxy]) -> String {
    if let Some(ConnectInfo(addr)) = req.extensions().get::<ConnectInfo<SocketAddr>>() {
        let peer = canonical_ip(addr.ip());
        if !is_trusted_proxy(peer, trusted_proxies) {
            return peer.to_string();
        }
        if let Some(client) = forwarded_client_ip(req.headers(), trusted_proxies) {
            return client.to_string();
        }
        return peer.to_string();
    }
    if let Some(forwarded) = req
        .headers()
        .get("x-forwarded-for")
        .and_then(|value| value.to_str().ok())
        && let Some(first) = forwarded_ip(forwarded)
    {
        return first;
    }
    "unknown".to_string()
}

/// peer IP 是否命中可信代理列表。
fn is_trusted_proxy(ip: IpAddr, trusted_proxies: &[TrustedProxy]) -> bool {
    trusted_proxies.iter().any(|proxy| proxy.matches(ip))
}

/// 仅当 peer 是可信代理时调用：从右向左解析（多个）`X-Forwarded-For` 头，
/// 跳过可信代理与非法条目，返回第一个非可信合法客户端 IP。
fn forwarded_client_ip(headers: &HeaderMap, trusted_proxies: &[TrustedProxy]) -> Option<IpAddr> {
    for value in headers.get_all("x-forwarded-for").iter().rev() {
        let Ok(forwarded) = value.to_str() else {
            continue;
        };
        for part in forwarded.rsplit(',').map(str::trim) {
            let Ok(ip) = part.parse::<IpAddr>() else {
                continue;
            };
            let ip = canonical_ip(ip);
            if !is_trusted_proxy(ip, trusted_proxies) {
                return Some(ip);
            }
        }
    }
    None
}

/// 无 `ConnectInfo` 回退：从 `X-Forwarded-For` 首个合法 IP 提取客户端键；
/// 非法值忽略，避免伪造任意键撑大桶表。
fn forwarded_ip(forwarded: &str) -> Option<String> {
    forwarded.split(',').map(str::trim).find_map(|part| {
        part.parse::<IpAddr>()
            .ok()
            .map(|ip| canonical_ip(ip).to_string())
    })
}

/// 解析 `Authorization: Bearer <token>`；scheme 大小写不敏感，令牌去首尾空白。
fn bearer_token(headers: &HeaderMap) -> Option<&str> {
    let value = headers.get(AUTHORIZATION)?.to_str().ok()?.trim();
    let (scheme, token) = value.split_once(' ')?;
    if !scheme.eq_ignore_ascii_case("bearer") {
        return None;
    }
    let token = token.trim();
    if token.is_empty() { None } else { Some(token) }
}

/// 常量时间字节比较，避免通过响应耗时逐字节猜测令牌。
fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (x, y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

fn error_response(status: StatusCode, code: &str, message: &str) -> Response {
    (
        status,
        Json(json!({ "error": { "code": code, "message": message } })),
    )
        .into_response()
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::http::HeaderValue;

    #[test]
    fn constant_time_eq_matches_only_identical_bytes() {
        assert!(constant_time_eq(b"secret", b"secret"));
        assert!(!constant_time_eq(b"secret", b"secreT"));
        assert!(!constant_time_eq(b"secret", b"secre"));
        assert!(!constant_time_eq(b"", b"x"));
        assert!(constant_time_eq(b"", b""));
    }

    #[test]
    fn bearer_token_parses_scheme_case_insensitively_and_trims() {
        let mut headers = HeaderMap::new();
        headers.insert(AUTHORIZATION, HeaderValue::from_static("Bearer abc123"));
        assert_eq!(bearer_token(&headers), Some("abc123"));

        headers.insert(AUTHORIZATION, HeaderValue::from_static("bearer   abc123  "));
        assert_eq!(bearer_token(&headers), Some("abc123"));

        headers.insert(AUTHORIZATION, HeaderValue::from_static("Basic abc123"));
        assert_eq!(bearer_token(&headers), None);

        headers.insert(AUTHORIZATION, HeaderValue::from_static("Bearer   "));
        assert_eq!(bearer_token(&headers), None);

        headers.remove(AUTHORIZATION);
        assert_eq!(bearer_token(&headers), None);
    }

    #[test]
    fn api_path_prefix_matches_only_api_routes() {
        assert!(is_api_path("/api"));
        assert!(is_api_path("/api/"));
        assert!(is_api_path("/api/projects"));
        assert!(!is_api_path("/"));
        assert!(!is_api_path("/apiary"));
        assert!(!is_api_path("/assets/app.js"));
    }

    #[test]
    fn public_endpoints_are_get_only_health_config_and_preview_assets() {
        assert!(is_public_endpoint(&Method::GET, "/api/health"));
        assert!(is_public_endpoint(&Method::GET, "/health"));
        assert!(is_public_endpoint(&Method::GET, "/api/health/live"));
        assert!(is_public_endpoint(&Method::GET, "/api/config"));
        assert!(is_public_endpoint(&Method::POST, "/api/auth/login"));
        assert!(is_public_endpoint(&Method::POST, "/api/auth/logout"));
        assert!(is_public_endpoint(&Method::GET, "/api/auth/session"));
        assert!(!is_public_endpoint(&Method::GET, "/api/auth/login"));
        assert!(!is_public_endpoint(&Method::GET, "/api/auth/logout"));
        assert!(!is_public_endpoint(&Method::POST, "/api/auth/session"));
        assert!(is_public_endpoint(
            &Method::GET,
            "/api/sessions/ses_1/preview/"
        ));
        assert!(is_public_endpoint(
            &Method::GET,
            "/api/sessions/ses_1/preview/index.html"
        ));
        assert!(!is_public_endpoint(&Method::POST, "/api/health"));
        assert!(!is_public_endpoint(&Method::GET, "/api/config/extra"));
        assert!(!is_public_endpoint(&Method::GET, "/api/projects"));
        assert!(!is_public_endpoint(
            &Method::GET,
            "/api/sessions/ses_1/preview"
        ));
        assert!(!is_public_endpoint(
            &Method::POST,
            "/api/sessions/ses_1/preview/"
        ));
        assert!(!is_public_endpoint(
            &Method::DELETE,
            "/api/sessions/ses_1/preview/"
        ));
        assert!(!is_public_endpoint(
            &Method::GET,
            "/api/sessions/ses_1/preview/../../secret"
        ));
    }

    #[test]
    fn csrf_required_for_unsafe_methods_and_streaming_get() {
        assert!(requires_csrf(&Method::POST, "/api/projects"));
        assert!(requires_csrf(&Method::PATCH, "/api/sessions/ses_1"));
        assert!(requires_csrf(&Method::DELETE, "/api/files/f1"));
        assert!(requires_csrf(&Method::GET, "/api/sessions/ses_1/stream"));
        assert!(!requires_csrf(&Method::GET, "/api/projects"));
        assert!(!requires_csrf(&Method::HEAD, "/api/projects"));
        assert!(!requires_csrf(&Method::GET, "/api/sessions/ses_1/preview/"));
        assert!(!requires_csrf(&Method::GET, "/api/sessions/ses_1"));
    }

    #[test]
    fn cookie_value_parses_multiple_cookies_and_rejects_control_chars() {
        let mut headers = HeaderMap::new();
        headers.insert(
            COOKIE,
            HeaderValue::from_static("foo=bar; atoms_session=abc123; other=x"),
        );
        assert_eq!(
            cookie_value(&headers, SESSION_COOKIE_NAME).as_deref(),
            Some("abc123")
        );
        headers.insert(COOKIE, HeaderValue::from_static("atoms_session=; foo=bar"));
        assert_eq!(cookie_value(&headers, SESSION_COOKIE_NAME), None);
        headers.insert(COOKIE, HeaderValue::from_static("atoms_session=bad,value"));
        assert_eq!(cookie_value(&headers, SESSION_COOKIE_NAME), None);
        headers.remove(COOKIE);
        assert_eq!(cookie_value(&headers, SESSION_COOKIE_NAME), None);
    }

    #[test]
    fn session_cookie_has_hardened_attributes() {
        let cookie = session_cookie_header("tok", true, 3600);
        assert!(cookie.contains("atoms_session=tok"));
        assert!(cookie.contains("HttpOnly"));
        assert!(cookie.contains("SameSite=Strict"));
        assert!(cookie.contains("Path=/"));
        assert!(cookie.contains("Max-Age=3600"));
        assert!(cookie.contains("Secure"));
        let insecure = session_cookie_header("tok", false, 60);
        assert!(!insecure.contains("Secure"));
        assert!(clear_cookie_header(true).contains("Max-Age=0"));
    }

    #[test]
    fn password_hashing_round_trips_and_rejects_wrong_password() {
        let hash = hash_password("Correct-Horse-Battery-9!").expect("hash password");
        assert!(hash.starts_with("$argon2id$"));
        assert!(verify_password_hash("Correct-Horse-Battery-9!", &hash));
        assert!(!verify_password_hash("wrong-password", &hash));
        assert!(!verify_password_hash(
            "Correct-Horse-Battery-9!",
            "not-a-hash"
        ));
    }

    #[test]
    fn admin_password_policy_enforces_strength() {
        assert!(validate_admin_password("Short1!aa", "admin").is_err());
        assert!(validate_admin_password("alllowercaseonly", "admin").is_err());
        assert!(validate_admin_password("AdminPassword1!", "AdminPassword1!").is_err());
        assert!(validate_admin_password("Valid-Password-123", "admin").is_ok());
        assert!(validate_admin_password("A1!aaaaaaaaaaaa", "admin").is_ok());
    }

    #[test]
    fn rate_limiter_enforces_fixed_window_per_key() {
        let start = Instant::now();
        let mut limiter = RateLimiter::new(2, Duration::from_secs(60));
        assert!(limiter.check_at("1.2.3.4", start));
        assert!(limiter.check_at("1.2.3.4", start + Duration::from_secs(1)));
        assert!(!limiter.check_at("1.2.3.4", start + Duration::from_secs(2)));
        // 其他客户端互不影响
        assert!(limiter.check_at("5.6.7.8", start + Duration::from_secs(2)));
        // 窗口滚动后重置计数
        assert!(limiter.check_at("1.2.3.4", start + Duration::from_secs(60)));
        assert!(limiter.check_at("1.2.3.4", start + Duration::from_secs(61)));
        assert!(!limiter.check_at("1.2.3.4", start + Duration::from_secs(62)));
    }

    #[test]
    fn rate_limiter_with_zero_limit_never_blocks() {
        let now = Instant::now();
        let mut limiter = RateLimiter::new(0, Duration::from_secs(60));
        for _ in 0..1000 {
            assert!(limiter.check_at("1.2.3.4", now));
        }
    }

    #[test]
    fn rate_limiter_evicts_oldest_bucket_at_capacity() {
        let start = Instant::now();
        let mut limiter = RateLimiter::new(1, Duration::from_secs(60));
        for i in 0..(MAX_TRACKED_CLIENTS + 100) {
            let key = format!("10.{}.{}.{}", i / 65536, (i / 256) % 256, i % 256);
            assert!(limiter.check_at(&key, start + Duration::from_millis(i as u64)));
        }
        assert!(limiter.buckets.len() <= MAX_TRACKED_CLIENTS);
    }

    #[test]
    fn forwarded_ip_accepts_only_valid_ips() {
        assert_eq!(
            forwarded_ip("203.0.113.7, 10.0.0.1").as_deref(),
            Some("203.0.113.7")
        );
        assert_eq!(forwarded_ip("2001:db8::1").as_deref(), Some("2001:db8::1"));
        assert_eq!(forwarded_ip("not-an-ip"), None);
        assert_eq!(forwarded_ip("attacker-key"), None);
        assert_eq!(forwarded_ip(""), None);
    }

    fn proxies(raw: &str) -> Vec<TrustedProxy> {
        crate::config::parse_trusted_proxies(raw)
    }

    fn request_with_peer(peer: &str, xff: Option<&str>) -> Request {
        let mut builder = Request::builder().uri("/api/health");
        if let Some(xff) = xff {
            builder = builder.header("x-forwarded-for", xff);
        }
        let mut req = builder
            .body(axum::body::Body::empty())
            .expect("build request");
        req.extensions_mut().insert(ConnectInfo(
            peer.parse::<SocketAddr>().expect("valid peer socket addr"),
        ));
        req
    }

    #[test]
    fn client_key_ignores_forwarded_header_from_untrusted_peer() {
        let trusted = proxies("127.0.0.1, 10.0.0.0/8");
        // 默认不信任任何代理：即使来自 127.0.0.1 也忽略伪造的 XFF
        let req = request_with_peer("127.0.0.1:4000", Some("203.0.113.1"));
        assert_eq!(client_key(&req, &[]), "127.0.0.1");
        // peer 不在可信列表内时忽略 XFF
        let req = request_with_peer("198.51.100.7:4000", Some("203.0.113.1, 10.0.0.1"));
        assert_eq!(client_key(&req, &trusted), "198.51.100.7");
        // 即使 XFF 最左是合法 IP 也不采用
        let req = request_with_peer("203.0.113.9:4000", Some("1.2.3.4"));
        assert_eq!(client_key(&req, &trusted), "203.0.113.9");
    }

    #[test]
    fn client_key_uses_rightmost_untrusted_ip_behind_trusted_proxy() {
        let trusted = proxies("127.0.0.1, 10.0.0.0/8");
        // 从右向左跳过可信代理（10.0.0.1、10.0.0.2），取第一个非可信合法 IP
        let req = request_with_peer(
            "127.0.0.1:5000",
            Some("203.0.113.5, 198.51.100.6, 10.0.0.2, 10.0.0.1"),
        );
        assert_eq!(client_key(&req, &trusted), "198.51.100.6");

        // IPv4-mapped IPv6 地址按 IPv4 归一化
        let req = request_with_peer("[::ffff:127.0.0.1]:5000", Some("::ffff:203.0.113.8"));
        assert_eq!(client_key(&req, &trusted), "203.0.113.8");
    }

    #[test]
    fn client_key_skips_invalid_forwarded_entries_and_falls_back_to_peer() {
        let trusted = proxies("10.0.0.0/8");
        // 非法值忽略，继续向左找到合法非可信 IP
        let req = request_with_peer("10.0.0.1:5000", Some("203.0.113.5, not-an-ip, 10.0.0.2"));
        assert_eq!(client_key(&req, &trusted), "203.0.113.5");
        // 缺失 XFF 回退 peer IP
        let req = request_with_peer("10.0.0.1:5000", None);
        assert_eq!(client_key(&req, &trusted), "10.0.0.1");
        // 全部非法或全部为可信代理时回退 peer IP
        let req = request_with_peer("10.0.0.1:5000", Some("garbage, 10.0.0.2, 10.0.0.3"));
        assert_eq!(client_key(&req, &trusted), "10.0.0.1");
    }

    #[test]
    fn client_key_without_connect_info_falls_back_to_forwarded_then_unknown() {
        let req = Request::builder()
            .uri("/api/health")
            .header("x-forwarded-for", "203.0.113.9, 10.0.0.1")
            .body(axum::body::Body::empty())
            .expect("build request");
        assert_eq!(client_key(&req, &[]), "203.0.113.9");

        let req = Request::builder()
            .uri("/api/health")
            .header("x-forwarded-for", "attacker-key")
            .body(axum::body::Body::empty())
            .expect("build request");
        assert_eq!(client_key(&req, &[]), "unknown");

        let req = Request::builder()
            .uri("/api/health")
            .body(axum::body::Body::empty())
            .expect("build request");
        assert_eq!(client_key(&req, &[]), "unknown");
    }
}
