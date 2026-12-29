//! 单管理员登录认证集成测试：登录 / 会话 / 退出、Cookie 与 CSRF、限流、过期与失败关闭。

mod common;

use std::sync::OnceLock;

use axum::body::Body;
use axum::http::{Method, Request, StatusCode};
use common::{TestApp, new_app, new_app_with_config, parse_json, req_get, send, test_config};
use multiagent_backend::auth::{self, CSRF_HEADER_NAME, SESSION_COOKIE_NAME};
use multiagent_backend::config::Config;
use serde_json::{Value, json};

const ADMIN_USER: &str = "admin";
const ADMIN_PASS: &str = "Str0ng-Admin-Pass!";

fn admin_hash() -> &'static str {
    static HASH: OnceLock<String> = OnceLock::new();
    HASH.get_or_init(|| auth::hash_password(ADMIN_PASS).expect("hash password"))
}

fn auth_config() -> Config {
    let mut config = test_config();
    config.auth_enabled = true;
    config.admin_username = ADMIN_USER.to_string();
    config.admin_password_hash = Some(admin_hash().to_string());
    config.admin_password = None;
    config
}

async fn auth_app() -> TestApp {
    new_app_with_config(auth_config()).await
}

fn req_post_json(uri: &str, body: &Value) -> Request<Body> {
    Request::builder()
        .method(Method::POST)
        .uri(uri)
        .header("content-type", "application/json")
        .body(Body::from(body.to_string()))
        .expect("build post request")
}

fn req_with_cookie(method: Method, uri: &str, cookie: &str, csrf: Option<&str>) -> Request<Body> {
    let mut builder = Request::builder()
        .method(method)
        .uri(uri)
        .header("cookie", cookie);
    if let Some(csrf) = csrf {
        builder = builder.header(CSRF_HEADER_NAME, csrf);
    }
    builder.body(Body::empty()).expect("build cookie request")
}

fn set_cookie(headers: &axum::http::HeaderMap) -> String {
    headers
        .get("set-cookie")
        .and_then(|value| value.to_str().ok())
        .unwrap_or("")
        .to_string()
}

fn cookie_pair(headers: &axum::http::HeaderMap) -> String {
    set_cookie(headers)
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_string()
}

/// 登录并返回 (cookie 键值对, csrf_token)。
async fn login(app: &TestApp) -> (String, String) {
    let (status, headers, body) = send(
        &app.app,
        req_post_json(
            "/api/auth/login",
            &json!({ "username": ADMIN_USER, "password": ADMIN_PASS }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "login should succeed");
    let json = parse_json(&body);
    let csrf = json["csrf_token"].as_str().expect("csrf token").to_string();
    let cookie = cookie_pair(&headers);
    assert!(cookie.starts_with(&format!("{SESSION_COOKIE_NAME}=")));
    (cookie, csrf)
}

fn assert_error_code(body: &Value, code: &str) {
    assert_eq!(body["error"]["code"], code, "body={body}");
    assert!(
        body["error"]["message"]
            .as_str()
            .is_some_and(|message| !message.is_empty()),
        "error message should be non-empty"
    );
}

#[tokio::test]
async fn auth_disabled_by_default_and_login_reports_disabled() {
    let t = new_app().await;
    let (status, _, body) = send(&t.app, req_get("/api/auth/session")).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(parse_json(&body)["auth_enabled"], false);

    let (status, _, body) = send(
        &t.app,
        req_post_json(
            "/api/auth/login",
            &json!({ "username": ADMIN_USER, "password": ADMIN_PASS }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_error_code(&parse_json(&body), "auth_disabled");
    // 默认关闭认证时受保护接口保持开放
    let (status, _, _) = send(&t.app, req_get("/api/projects")).await;
    assert_eq!(status, StatusCode::OK);
}

#[tokio::test]
async fn auth_enabled_requires_login_for_protected_routes() {
    let t = auth_app().await;
    for uri in [
        "/api/projects",
        "/api/agents",
        "/api/metrics",
        "/api/sessions/x",
    ] {
        let (status, headers, body) = send(&t.app, req_get(uri)).await;
        assert_eq!(status, StatusCode::UNAUTHORIZED, "uri={uri}");
        assert_error_code(&parse_json(&body), "unauthorized");
        assert_eq!(
            headers.get("cache-control").and_then(|v| v.to_str().ok()),
            Some("no-store")
        );
    }
    // 公开端点仍可访问（健康检查不再泄露内部配置细节）
    let (status, _, body) = send(&t.app, req_get("/api/health")).await;
    assert_eq!(status, StatusCode::OK);
    let health = parse_json(&body);
    assert_eq!(health["status"], "ok");
    assert!(health.get("llm_mode").is_none());

    let (status, _, body) = send(&t.app, req_get("/api/auth/session")).await;
    assert_eq!(status, StatusCode::OK);
    let session = parse_json(&body);
    assert_eq!(session["auth_enabled"], true);
    assert_eq!(session["authenticated"], false);
}

#[tokio::test]
async fn login_rejects_bad_credentials_with_generic_error_and_no_enumeration() {
    let t = auth_app().await;
    for (username, password) in [
        (ADMIN_USER, "wrong-password"),
        ("not-admin", ADMIN_PASS),
        ("not-admin", "wrong-password"),
    ] {
        let (status, headers, body) = send(
            &t.app,
            req_post_json(
                "/api/auth/login",
                &json!({ "username": username, "password": password }),
            ),
        )
        .await;
        assert_eq!(status, StatusCode::UNAUTHORIZED);
        assert_error_code(&parse_json(&body), "invalid_credentials");
        assert_eq!(parse_json(&body)["error"]["message"], "用户名或密码错误");
        assert!(
            set_cookie(&headers).is_empty(),
            "failed login must not set a session cookie"
        );
    }
}

#[tokio::test]
async fn login_creates_hardened_http_only_session_cookie_and_hashes_token_in_db() {
    let t = auth_app().await;
    let (status, headers, body) = send(
        &t.app,
        req_post_json(
            "/api/auth/login",
            &json!({ "username": ADMIN_USER, "password": ADMIN_PASS }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let json = parse_json(&body);
    assert_eq!(json["username"], ADMIN_USER);
    let csrf = json["csrf_token"].as_str().expect("csrf token");
    assert!(csrf.len() >= 32, "csrf token should be high entropy");

    let raw_cookie = set_cookie(&headers);
    assert!(raw_cookie.contains("HttpOnly"));
    assert!(raw_cookie.contains("SameSite=Strict"));
    assert!(raw_cookie.contains("Path=/"));
    assert!(raw_cookie.contains("Max-Age="));
    assert!(
        !raw_cookie.contains("Secure"),
        "plain HTTP request should not force Secure"
    );
    let token = raw_cookie
        .split(';')
        .next()
        .and_then(|pair| pair.split_once('='))
        .map(|(_, value)| value.to_string())
        .expect("session token");
    assert!(token.len() >= 64, "session token should be high entropy");

    // 数据库仅保存令牌哈希，不保存明文 Cookie 令牌
    let rows: Vec<(String,)> = sqlx::query_as("SELECT token_hash FROM auth_sessions")
        .fetch_all(&t.pool)
        .await
        .expect("query sessions");
    assert_eq!(rows.len(), 1);
    assert_ne!(rows[0].0, token);
    assert_eq!(rows[0].0.len(), 64);

    // 携带 cookie 可访问受保护接口
    let (status, _, _) = send(
        &t.app,
        req_with_cookie(
            Method::GET,
            "/api/projects",
            &format!("{SESSION_COOKIE_NAME}={token}"),
            None,
        ),
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    // /api/auth/session 返回已认证与相同 csrf token
    let (status, _, body) = send(
        &t.app,
        req_with_cookie(
            Method::GET,
            "/api/auth/session",
            &format!("{SESSION_COOKIE_NAME}={token}"),
            None,
        ),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let session = parse_json(&body);
    assert_eq!(session["auth_enabled"], true);
    assert_eq!(session["authenticated"], true);
    assert_eq!(session["username"], ADMIN_USER);
    assert_eq!(session["csrf_token"], csrf);
}

#[tokio::test]
async fn login_sets_secure_cookie_when_forwarded_proto_is_https_or_forced() {
    let t = auth_app().await;
    let mut req = req_post_json(
        "/api/auth/login",
        &json!({ "username": ADMIN_USER, "password": ADMIN_PASS }),
    );
    req.headers_mut()
        .insert("x-forwarded-proto", "https".parse().expect("header value"));
    let (status, headers, _) = send(&t.app, req).await;
    assert_eq!(status, StatusCode::OK);
    assert!(set_cookie(&headers).contains("Secure"));

    let mut forced = auth_config();
    forced.auth_cookie_secure = Some(true);
    let t2 = new_app_with_config(forced).await;
    let (status, headers, _) = send(
        &t2.app,
        req_post_json(
            "/api/auth/login",
            &json!({ "username": ADMIN_USER, "password": ADMIN_PASS }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert!(set_cookie(&headers).contains("Secure"));
}

#[tokio::test]
async fn cookie_writes_require_csrf_token_including_side_effecting_stream_get() {
    let t = auth_app().await;
    let (cookie, csrf) = login(&t).await;
    let project = json!({ "name": "CSRF 项目" });

    // POST 不带 CSRF 头：403
    let req = Request::builder()
        .method(Method::POST)
        .uri("/api/projects")
        .header("content-type", "application/json")
        .header("cookie", &cookie)
        .body(Body::from(project.to_string()))
        .expect("build post");
    let (status, _, body) = send(&t.app, req).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert_error_code(&parse_json(&body), "csrf_invalid");

    // 错误 CSRF：403
    let req = Request::builder()
        .method(Method::POST)
        .uri("/api/projects")
        .header("content-type", "application/json")
        .header("cookie", &cookie)
        .header(CSRF_HEADER_NAME, "wrong-csrf")
        .body(Body::from(project.to_string()))
        .expect("build post");
    let (status, _, _) = send(&t.app, req).await;
    assert_eq!(status, StatusCode::FORBIDDEN);

    // 正确 CSRF：201
    let req = Request::builder()
        .method(Method::POST)
        .uri("/api/projects")
        .header("content-type", "application/json")
        .header("cookie", &cookie)
        .header(CSRF_HEADER_NAME, &csrf)
        .body(Body::from(project.to_string()))
        .expect("build post");
    let (status, _, _) = send(&t.app, req).await;
    assert_eq!(status, StatusCode::CREATED);

    // 带副作用的 GET /stream 同样要求 CSRF 头（在进入路由前拦截）
    let (status, _, body) = send(
        &t.app,
        req_with_cookie(
            Method::GET,
            "/api/sessions/x/stream?prompt=hi",
            &cookie,
            None,
        ),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert_error_code(&parse_json(&body), "csrf_invalid");

    // 只读 GET 不需要 CSRF 头
    let (status, _, _) = send(
        &t.app,
        req_with_cookie(Method::GET, "/api/projects", &cookie, None),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
}

#[tokio::test]
async fn logout_invalidates_session_and_clears_cookie() {
    let t = auth_app().await;
    let (cookie, csrf) = login(&t).await;

    // 缺少 CSRF 头时拒绝删除会话（防同站退出 CSRF）
    let (status, _, body) = send(
        &t.app,
        req_with_cookie(Method::POST, "/api/auth/logout", &cookie, None),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert_error_code(&parse_json(&body), "csrf_invalid");
    let (status, _, _) = send(
        &t.app,
        req_with_cookie(Method::GET, "/api/projects", &cookie, None),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::OK,
        "rejected logout must keep session alive"
    );

    let (status, headers, _) = send(
        &t.app,
        req_with_cookie(Method::POST, "/api/auth/logout", &cookie, Some(&csrf)),
    )
    .await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    let cleared = set_cookie(&headers);
    assert!(cleared.contains("Max-Age=0"));
    assert!(cleared.contains("HttpOnly"));

    // 旧 cookie 立即失效
    let (status, _, body) = send(
        &t.app,
        req_with_cookie(Method::GET, "/api/projects", &cookie, None),
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    assert_error_code(&parse_json(&body), "unauthorized");

    // 再次查询会话为未登录
    let (status, _, body) = send(
        &t.app,
        req_with_cookie(Method::GET, "/api/auth/session", &cookie, None),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(parse_json(&body)["authenticated"], false);
}

#[tokio::test]
async fn multiple_sessions_are_independent_and_logout_revokes_only_current() {
    let t = auth_app().await;
    let (cookie_a, csrf_a) = login(&t).await;
    let (cookie_b, _csrf_b) = login(&t).await;
    assert_ne!(
        cookie_a, cookie_b,
        "each login must issue a distinct session"
    );

    let (status, _, _) = send(
        &t.app,
        req_with_cookie(Method::POST, "/api/auth/logout", &cookie_a, Some(&csrf_a)),
    )
    .await;
    assert_eq!(status, StatusCode::NO_CONTENT);

    let (status, _, _) = send(
        &t.app,
        req_with_cookie(Method::GET, "/api/projects", &cookie_a, None),
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    let (status, _, _) = send(
        &t.app,
        req_with_cookie(Method::GET, "/api/projects", &cookie_b, None),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::OK,
        "other device session should stay valid"
    );
}

#[tokio::test]
async fn authenticated_health_returns_full_diagnostics() {
    let t = auth_app().await;
    let (cookie, _csrf) = login(&t).await;
    let (status, _, body) = send(
        &t.app,
        req_with_cookie(Method::GET, "/api/health", &cookie, None),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let health = parse_json(&body);
    assert_eq!(health["status"], "ok");
    assert_eq!(health["llm_mode"], "mock");
    assert_eq!(health["sandbox_runtime"], "simulated");
}

#[tokio::test]
async fn expired_or_tampered_session_is_rejected_and_deleted() {
    let t = auth_app().await;
    let (cookie, _csrf) = login(&t).await;
    sqlx::query("UPDATE auth_sessions SET expires_at = ?")
        .bind("2000-01-01T00:00:00.000Z")
        .execute(&t.pool)
        .await
        .expect("expire session");
    let (status, _, _) = send(
        &t.app,
        req_with_cookie(Method::GET, "/api/projects", &cookie, None),
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    let remaining: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM auth_sessions")
        .fetch_one(&t.pool)
        .await
        .expect("count sessions");
    assert_eq!(remaining, 0, "expired session should be removed");

    // 伪造 / 篡改令牌
    let (status, _, _) = send(
        &t.app,
        req_with_cookie(
            Method::GET,
            "/api/projects",
            &format!("{SESSION_COOKIE_NAME}=tampered-token"),
            None,
        ),
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn login_rate_limit_blocks_after_repeated_failures() {
    let t = auth_app().await;
    for attempt in 0..auth::LOGIN_IP_LIMIT {
        let (status, _, body) = send(
            &t.app,
            req_post_json(
                "/api/auth/login",
                &json!({ "username": ADMIN_USER, "password": "wrong-password" }),
            ),
        )
        .await;
        assert_eq!(status, StatusCode::UNAUTHORIZED, "attempt={attempt}");
        assert_error_code(&parse_json(&body), "invalid_credentials");
    }
    let (status, headers, body) = send(
        &t.app,
        req_post_json(
            "/api/auth/login",
            &json!({ "username": ADMIN_USER, "password": ADMIN_PASS }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::TOO_MANY_REQUESTS);
    assert_error_code(&parse_json(&body), "too_many_attempts");
    assert!(headers.get("retry-after").is_some());
}

#[tokio::test]
async fn login_rejects_oversized_or_malformed_body() {
    let t = auth_app().await;
    let huge = format!(
        "{{\"username\":\"{ADMIN_USER}\",\"password\":\"{}\"}}",
        "a".repeat(16 * 1024)
    );
    let req = Request::builder()
        .method(Method::POST)
        .uri("/api/auth/login")
        .header("content-type", "application/json")
        .body(Body::from(huge))
        .expect("build oversized request");
    let (status, _, body) = send(&t.app, req).await;
    assert!(
        status == StatusCode::PAYLOAD_TOO_LARGE || status == StatusCode::BAD_REQUEST,
        "unexpected status {status}"
    );
    assert!(
        !parse_json(&body)["error"]["code"]
            .as_str()
            .unwrap_or("")
            .is_empty()
    );

    let req = Request::builder()
        .method(Method::POST)
        .uri("/api/auth/login")
        .header("content-type", "application/json")
        .body(Body::from("{not-json"))
        .expect("build malformed request");
    let (status, _, body) = send(&t.app, req).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_error_code(&parse_json(&body), "bad_request");
}

#[tokio::test]
async fn bearer_token_still_works_with_login_enabled_and_skips_csrf() {
    let mut config = auth_config();
    config.api_token = Some("api-secret".to_string());
    let t = new_app_with_config(config).await;

    let req = Request::builder()
        .method(Method::POST)
        .uri("/api/projects")
        .header("content-type", "application/json")
        .header("authorization", "Bearer api-secret")
        .body(Body::from(json!({ "name": "bearer" }).to_string()))
        .expect("build bearer request");
    let (status, _, _) = send(&t.app, req).await;
    assert_eq!(status, StatusCode::CREATED);
}

#[tokio::test]
async fn misconfigured_auth_fails_closed_with_503() {
    let mut config = test_config();
    config.auth_enabled = true;
    config.admin_username = "admin".to_string();
    config.admin_password = None;
    config.admin_password_hash = None;
    assert!(auth::validate_config(&config).is_err());
    let t = new_app_with_config(config).await;

    let (status, _, body) = send(&t.app, req_get("/api/projects")).await;
    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
    assert_error_code(&parse_json(&body), "auth_misconfigured");

    let (status, _, body) = send(
        &t.app,
        req_post_json(
            "/api/auth/login",
            &json!({ "username": "admin", "password": "anything-long-1!" }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
    assert_error_code(&parse_json(&body), "auth_misconfigured");

    let (status, _, body) = send(&t.app, req_get("/api/auth/session")).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(parse_json(&body)["auth_enabled"], true);
    assert_eq!(parse_json(&body)["config_error"], true);
}

#[tokio::test]
async fn weak_admin_password_is_rejected_by_validation() {
    let mut config = test_config();
    config.auth_enabled = true;
    config.admin_username = "admin".to_string();
    for weak in ["short", "alllowercaseonlypassword", "admin"] {
        config.admin_password = Some(weak.to_string());
        assert!(
            auth::validate_config(&config).is_err(),
            "weak password should be rejected: {weak}"
        );
    }
    config.admin_password = Some("Valid-Password-123".to_string());
    assert!(auth::validate_config(&config).is_ok());
}

#[tokio::test]
async fn preview_assets_stay_capability_public_while_state_endpoints_require_login() {
    let t = auth_app().await;
    let (status, _, _) = send(&t.app, req_get("/api/sessions/ses_missing/preview/")).await;
    assert_ne!(status, StatusCode::UNAUTHORIZED);
    let (status, _, _) = send(
        &t.app,
        req_get("/api/sessions/ses_missing/preview/index.html"),
    )
    .await;
    assert_ne!(status, StatusCode::UNAUTHORIZED);
    let (status, _, _) = send(&t.app, req_get("/api/sessions/ses_missing/preview")).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    let req = Request::builder()
        .method(Method::POST)
        .uri("/api/sessions/ses_missing/preview")
        .body(Body::empty())
        .expect("build request");
    let (status, _, _) = send(&t.app, req).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn stale_credential_fingerprint_invalidates_existing_sessions() {
    let t = auth_app().await;
    let (cookie, _csrf) = login(&t).await;
    sqlx::query("UPDATE auth_sessions SET credential_fp = 'changed-credentials'")
        .execute(&t.pool)
        .await
        .expect("tamper fingerprint");
    let (status, _, _) = send(
        &t.app,
        req_with_cookie(Method::GET, "/api/projects", &cookie, None),
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    let remaining: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM auth_sessions")
        .fetch_one(&t.pool)
        .await
        .expect("count sessions");
    assert_eq!(remaining, 0);
}

#[tokio::test]
async fn cors_allows_credentials_only_for_explicit_origins() {
    let mut config = test_config();
    config.cors_origin = "http://localhost:3000".to_string();
    let t = new_app_with_config(config).await;
    let req = Request::builder()
        .method(Method::GET)
        .uri("/api/health")
        .header("origin", "http://localhost:3000")
        .body(Body::empty())
        .expect("build cors request");
    let (status, headers, _) = send(&t.app, req).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        headers
            .get("access-control-allow-origin")
            .and_then(|v| v.to_str().ok()),
        Some("http://localhost:3000")
    );
    assert_eq!(
        headers
            .get("access-control-allow-credentials")
            .and_then(|v| v.to_str().ok()),
        Some("true")
    );

    let mut wildcard = test_config();
    wildcard.cors_origin = "*".to_string();
    let t2 = new_app_with_config(wildcard).await;
    let req = Request::builder()
        .method(Method::GET)
        .uri("/api/health")
        .header("origin", "https://evil.example")
        .body(Body::empty())
        .expect("build cors request");
    let (status, headers, _) = send(&t2.app, req).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        headers
            .get("access-control-allow-origin")
            .and_then(|v| v.to_str().ok()),
        Some("*")
    );
    assert!(
        headers.get("access-control-allow-credentials").is_none(),
        "wildcard CORS must not enable credentials"
    );
}

#[tokio::test]
async fn expired_session_cookie_logout_still_clears_cookie_without_error() {
    let t = auth_app().await;
    let (status, headers, _) = send(
        &t.app,
        req_with_cookie(
            Method::POST,
            "/api/auth/logout",
            &format!("{SESSION_COOKIE_NAME}=missing-session"),
            None,
        ),
    )
    .await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    assert!(set_cookie(&headers).contains("Max-Age=0"));
}
