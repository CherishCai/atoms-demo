//! 可选访问令牌鉴权与基于内存的简单速率限制中间件。
//!
//! - 鉴权默认关闭（`API_TOKEN` 未设置或为空），保持本地演示与现有测试无需令牌即可访问。
//! - 开启后，除 `GET /api/health`（含 `/api/health/live`）、`GET /api/config`、`OPTIONS` 预检
//!   以及预览 iframe 的只读静态资源 `GET /api/sessions/{id}/preview/...` 外，
//!   所有 `/api/*` 请求必须携带 `Authorization: Bearer <token>`（常量时间比较）。
//!   预览资源例外是因为 iframe 导航无法附加 `Authorization` 头；其内容为 CSP sandbox 隔离的
//!   模型生成静态产物，依赖高熵会话 id 作为能力凭证。对预览内容有保密要求时，请将后端置于
//!   反向代理访问控制之后或关闭预览功能。
//! - 速率限制默认关闭（`RATE_LIMIT_PER_MINUTE=0`）；开启后按客户端 IP 做固定窗口计数，
//!   超限返回 HTTP 429。失败响应与 `AppError` 保持一致的 `{"error":{"code","message"}}` 结构。
//! - 位于反向代理之后时，仅在直接 peer IP 命中 `TRUSTED_PROXIES` 时才信任并解析
//!   `X-Forwarded-For`（从右向左跳过可信代理），防止客户端伪造请求头绕过限流。

use std::collections::HashMap;
use std::net::{IpAddr, SocketAddr};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use axum::Json;
use axum::extract::{ConnectInfo, OriginalUri, Request, State};
use axum::http::header::AUTHORIZATION;
use axum::http::{HeaderMap, Method, StatusCode};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use serde_json::json;

use crate::config::{Config, TrustedProxy, canonical_ip};

/// 速率限制的固定窗口长度（1 分钟）。
pub const RATE_LIMIT_WINDOW: Duration = Duration::from_secs(60);
/// 速率限制器最多跟踪的客户端键数量；超过时先清理过期桶，仍超限则淘汰最早的桶，避免内存无界增长。
pub const MAX_TRACKED_CLIENTS: usize = 4096;

/// `/api` 中间件状态：可选访问令牌 + 可选速率限制器（在 `build_app` 中按配置构建一次）。
#[derive(Clone)]
pub struct ApiGuardState {
    token: Option<String>,
    limiter: Option<Arc<Mutex<RateLimiter>>>,
    trusted_proxies: Vec<TrustedProxy>,
}

impl ApiGuardState {
    /// 按运行时配置构建中间件状态：关闭的项为 `None`，不产生额外检查开销。
    pub fn from_config(config: &Config) -> Self {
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

/// `/api/*` 统一守卫：先按客户端 IP 限流（`OPTIONS` 预检除外），再校验访问令牌（配置开启时）。
pub async fn api_guard(State(guard): State<ApiGuardState>, req: Request, next: Next) -> Response {
    // 只守卫 `/api` 前缀（含 `/api`、`/api/` 与未知 `/api/*`）；其余路径（静态资源等）直接放行。
    let path = request_path(&req);
    if !is_api_path(path) {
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

    if let Some(expected) = guard.token.as_deref()
        && !is_public_endpoint(req.method(), path)
    {
        let authorized = bearer_token(req.headers())
            .map(|candidate| constant_time_eq(candidate.as_bytes(), expected.as_bytes()))
            .unwrap_or(false);
        if !authorized {
            return error_response(
                StatusCode::UNAUTHORIZED,
                "unauthorized",
                "缺少或无效的访问令牌",
            );
        }
    }

    next.run(req).await
}

/// 是否属于受守卫的 API 路径前缀（`/api`、`/api/` 或 `/api/...`）。
fn is_api_path(path: &str) -> bool {
    path == "/api" || path.starts_with("/api/")
}

/// 无需访问令牌即可访问的公开端点：`GET /api/health`（含 `/api/health/live`）、`GET /api/config`，
/// 以及预览 iframe 的只读静态资源（`GET /api/sessions/{id}/preview/...`）。
///
/// 预览 iframe 由浏览器直接导航加载，无法附加 `Authorization` 头；其内容为 CSP sandbox 隔离的
/// 模型生成静态产物，按会话 id 作为能力凭证公开读取。预览状态查询 `.../preview` 与
/// POST / DELETE 仍需要访问令牌。
fn is_public_endpoint(method: &Method, path: &str) -> bool {
    if method != Method::GET && method != Method::HEAD {
        return false;
    }
    let relative = path.strip_prefix("/api").unwrap_or(path);
    matches!(relative, "/health" | "/health/live" | "/config") || is_public_preview_asset(relative)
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
