//! 可选访问令牌鉴权与速率限制集成测试（tower oneshot 驱动 axum Router，无需监听端口）。

mod common;

use axum::body::Body;
use axum::http::{Method, Request, StatusCode};
use common::{new_app, new_app_with_config, parse_json, req_get, send, test_config};
use multiagent_backend::build_app;
use multiagent_backend::config::Config;
use multiagent_backend::state::AppState;

const TOKEN: &str = "s3cret-token";

fn config_with(token: Option<&str>, rate_limit_per_minute: u32) -> Config {
    let mut config = test_config();
    config.api_token = token.map(str::to_string);
    config.rate_limit_per_minute = rate_limit_per_minute;
    config
}

fn req_with_header(method: Method, uri: &str, name: &str, value: &str) -> Request<Body> {
    Request::builder()
        .method(method)
        .uri(uri)
        .header(name, value)
        .body(Body::empty())
        .expect("build request")
}

fn assert_error_shape(body: &serde_json::Value, expected_code: &str) {
    let error = body
        .get("error")
        .unwrap_or_else(|| panic!("missing error object in {body}"));
    assert_eq!(
        error.get("code").and_then(|v| v.as_str()),
        Some(expected_code)
    );
    let message = error
        .get("message")
        .and_then(|v| v.as_str())
        .unwrap_or_else(|| panic!("missing error.message in {body}"));
    assert!(!message.is_empty(), "error.message should not be empty");
}

#[tokio::test]
async fn auth_disabled_allows_api_access_without_token() {
    let t = new_app().await;
    let (status, _, body) = send(&t.app, req_get("/api/projects")).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(parse_json(&body), serde_json::json!([]));
}

#[tokio::test]
async fn auth_enabled_rejects_missing_and_invalid_tokens_with_json_401() {
    let t = new_app_with_config(config_with(Some(TOKEN), 0)).await;

    // 缺少 Authorization 头
    let (status, _, body) = send(&t.app, req_get("/api/projects")).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    assert_error_shape(&parse_json(&body), "unauthorized");

    // 错误令牌
    let req = req_with_header(
        Method::GET,
        "/api/projects",
        "authorization",
        "Bearer wrong",
    );
    let (status, _, body) = send(&t.app, req).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    assert_error_shape(&parse_json(&body), "unauthorized");

    // 非 Bearer 方案
    let req = req_with_header(
        Method::GET,
        "/api/projects",
        "authorization",
        &format!("Basic {TOKEN}"),
    );
    let (status, _, body) = send(&t.app, req).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    assert_error_shape(&parse_json(&body), "unauthorized");

    // 写接口同样受保护
    let req = Request::builder()
        .method(Method::POST)
        .uri("/api/projects")
        .header("content-type", "application/json")
        .body(Body::from(r#"{"name":"p"}"#))
        .expect("build post request");
    let (status, _, body) = send(&t.app, req).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    assert_error_shape(&parse_json(&body), "unauthorized");
}

#[tokio::test]
async fn auth_enabled_accepts_valid_bearer_token() {
    let t = new_app_with_config(config_with(Some(TOKEN), 0)).await;

    let req = req_with_header(
        Method::GET,
        "/api/projects",
        "authorization",
        &format!("Bearer {TOKEN}"),
    );
    let (status, _, body) = send(&t.app, req).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(parse_json(&body), serde_json::json!([]));

    // scheme 大小写不敏感（RFC 7235）
    let req = req_with_header(
        Method::GET,
        "/api/projects",
        "authorization",
        &format!("bearer {TOKEN}"),
    );
    let (status, _, _) = send(&t.app, req).await;
    assert_eq!(status, StatusCode::OK);
}

#[tokio::test]
async fn public_endpoints_and_preflight_work_without_token() {
    let t = new_app_with_config(config_with(Some(TOKEN), 0)).await;

    let (status, _, body) = send(&t.app, req_get("/api/health")).await;
    assert_eq!(status, StatusCode::OK);
    let health = parse_json(&body);
    assert_eq!(health.get("status").and_then(|v| v.as_str()), Some("ok"));

    // 轻量存活探针同样公开（GET 与 HEAD）
    let (status, _, body) = send(&t.app, req_get("/api/health/live")).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        parse_json(&body).get("status").and_then(|v| v.as_str()),
        Some("ok")
    );
    let req = Request::builder()
        .method(Method::HEAD)
        .uri("/api/health/live")
        .body(Body::empty())
        .expect("build head request");
    let (status, _, _) = send(&t.app, req).await;
    assert_ne!(status, StatusCode::UNAUTHORIZED);

    let (status, _, body) = send(&t.app, req_get("/api/config")).await;
    assert_eq!(status, StatusCode::OK);
    let config = parse_json(&body);
    assert!(config.is_object(), "config response should be JSON object");

    // OPTIONS 预检不返回 401
    let req = Request::builder()
        .method(Method::OPTIONS)
        .uri("/api/projects")
        .header("origin", "http://localhost:3000")
        .header("access-control-request-method", "GET")
        .body(Body::empty())
        .expect("build preflight request");
    let (status, _, _) = send(&t.app, req).await;
    assert_ne!(status, StatusCode::UNAUTHORIZED);

    // 非 /api 根路径不受鉴权影响
    let (status, _, _) = send(&t.app, req_get("/")).await;
    assert_ne!(status, StatusCode::UNAUTHORIZED);

    // 预览 iframe 的只读静态资源免鉴权（无此会话时返回 404，而不是 401）
    let (status, _, _) = send(&t.app, req_get("/api/sessions/ses_missing/preview/")).await;
    assert_ne!(status, StatusCode::UNAUTHORIZED);
    let (status, _, _) = send(
        &t.app,
        req_get("/api/sessions/ses_missing/preview/index.html"),
    )
    .await;
    assert_ne!(status, StatusCode::UNAUTHORIZED);

    // 预览状态查询与写操作仍需令牌
    let (status, _, _) = send(&t.app, req_get("/api/sessions/ses_missing/preview")).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    let req = Request::builder()
        .method(Method::POST)
        .uri("/api/sessions/ses_missing/preview")
        .body(Body::empty())
        .expect("build preview post request");
    let (status, _, _) = send(&t.app, req).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    let req = Request::builder()
        .method(Method::DELETE)
        .uri("/api/sessions/ses_missing/preview")
        .body(Body::empty())
        .expect("build preview delete request");
    let (status, _, _) = send(&t.app, req).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn auth_enabled_protects_unknown_api_routes_and_preserves_json_404() {
    let t = new_app_with_config(config_with(Some(TOKEN), 0)).await;

    for uri in ["/api/does-not-exist", "/api/"] {
        let (status, _, body) = send(&t.app, req_get(uri)).await;
        assert_eq!(status, StatusCode::UNAUTHORIZED, "uri={uri}");
        assert_error_shape(&parse_json(&body), "unauthorized");

        let req = req_with_header(
            Method::GET,
            uri,
            "authorization",
            &format!("Bearer {TOKEN}"),
        );
        let (status, _, body) = send(&t.app, req).await;
        assert_eq!(status, StatusCode::NOT_FOUND, "uri={uri}");
        assert_error_shape(&parse_json(&body), "not_found");
    }
}

#[tokio::test]
async fn rate_limit_returns_429_after_limit_is_exceeded() {
    let t = new_app_with_config(config_with(None, 2)).await;

    for _ in 0..2 {
        let (status, _, _) = send(&t.app, req_get("/api/health")).await;
        assert_eq!(status, StatusCode::OK);
    }

    let (status, _, body) = send(&t.app, req_get("/api/health")).await;
    assert_eq!(status, StatusCode::TOO_MANY_REQUESTS);
    assert_error_shape(&parse_json(&body), "rate_limited");

    // 另一个客户端 IP 独立计数（无 ConnectInfo 时按 X-Forwarded-For 首个 IP）
    let req = req_with_header(
        Method::GET,
        "/api/health",
        "x-forwarded-for",
        "10.0.0.2, 10.0.0.1",
    );
    let (status, _, _) = send(&t.app, req).await;
    assert_eq!(status, StatusCode::OK);

    // 同一 X-Forwarded-For 客户端也受同样的额度限制
    let req_a = req_with_header(
        Method::GET,
        "/api/health",
        "x-forwarded-for",
        "10.0.0.2, 10.0.0.1",
    );
    let (status, _, _) = send(&t.app, req_a).await;
    assert_eq!(status, StatusCode::OK);
    let req_b = req_with_header(Method::GET, "/api/health", "x-forwarded-for", "10.0.0.2");
    let (status, _, body) = send(&t.app, req_b).await;
    assert_eq!(status, StatusCode::TOO_MANY_REQUESTS);
    assert_error_shape(&parse_json(&body), "rate_limited");
}

#[tokio::test]
async fn rate_limit_disabled_by_default_allows_many_requests() {
    let t = new_app_with_config(config_with(None, 0)).await;
    for _ in 0..30 {
        let (status, _, _) = send(&t.app, req_get("/api/projects")).await;
        assert_eq!(status, StatusCode::OK);
    }
}

#[tokio::test]
async fn rate_limit_and_auth_can_be_combined() {
    let t = new_app_with_config(config_with(Some(TOKEN), 3)).await;

    let unauth = req_get("/api/projects");
    let (status, _, body) = send(&t.app, unauth).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    assert_error_shape(&parse_json(&body), "unauthorized");

    let req = req_with_header(
        Method::GET,
        "/api/projects",
        "authorization",
        &format!("Bearer {TOKEN}"),
    );
    let (status, _, _) = send(&t.app, req).await;
    assert_eq!(status, StatusCode::OK);
}

// 直接构造应用以确认自定义 Config 组合能通过 build_app（避免 helper 与真实入口漂移）。
#[tokio::test]
async fn build_app_reads_auth_settings_from_config() {
    let pool = common::test_pool().await;
    let state = AppState::new(
        pool,
        config_with(Some("direct-token"), 0),
        None,
        multiagent_backend::sandbox::Runtime::Simulated,
    );
    let app = build_app(state);
    let (status, _, _) = send(&app, req_get("/api/projects")).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    let req = req_with_header(
        Method::GET,
        "/api/projects",
        "authorization",
        "Bearer direct-token",
    );
    let (status, _, _) = send(&app, req).await;
    assert_eq!(status, StatusCode::OK);
}
