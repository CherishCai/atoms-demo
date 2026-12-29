//! HTTP 加固集成测试：安全响应头、`/api` 禁止缓存与 axum 提取器拒绝的统一 JSON 错误信封。

mod common;

use std::fs;
use std::path::PathBuf;

use axum::body::Body;
use axum::http::{Method, Request, StatusCode};
use common::*;
use multiagent_backend::build_app;
use multiagent_backend::sandbox::Runtime;
use multiagent_backend::state::AppState;
use serde_json::json;

const INDEX_MARKER: &str = "Atoms HTTP 加固";
const EXPECTED_CSP: &str = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: http: https:; font-src 'self' data:; connect-src 'self' http: https:; frame-src 'self' http: https:; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'self'";

fn make_dist(label: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "atoms-http-hardening-{label}-{}",
        multiagent_backend::repo::new_id("t")
    ));
    fs::create_dir_all(dir.join("assets")).expect("create dist assets dir");
    fs::write(
        dir.join("index.html"),
        format!("<!doctype html><html><body><div id=\"root\">{INDEX_MARKER}</div></body></html>"),
    )
    .expect("write index.html");
    fs::write(
        dir.join("assets/app.js"),
        "console.log('atoms-http-hardening');",
    )
    .expect("write asset");
    dir
}

async fn app_with_config(dist: Option<&PathBuf>, cors_origin: &str) -> TestApp {
    let pool = test_pool().await;
    let mut config = test_config();
    config.frontend_dist = dist
        .map(|path| path.to_string_lossy().to_string())
        .unwrap_or_default();
    config.cors_origin = cors_origin.to_string();
    let state = AppState::new(pool.clone(), config, None, Runtime::Simulated);
    TestApp {
        app: build_app(state),
        pool,
    }
}

fn header_str<'a>(headers: &'a axum::http::HeaderMap, name: &str) -> &'a str {
    headers
        .get(name)
        .and_then(|value| value.to_str().ok())
        .unwrap_or("")
}

fn req_raw(
    method: &str,
    uri: &str,
    content_type: Option<&str>,
    body: impl Into<Body>,
) -> Request<Body> {
    let mut builder = Request::builder().method(method).uri(uri);
    if let Some(content_type) = content_type {
        builder = builder.header("content-type", content_type);
    }
    builder.body(body.into()).expect("build raw request")
}

fn assert_common_security_headers(headers: &axum::http::HeaderMap, label: &str) {
    assert_eq!(
        header_str(headers, "x-content-type-options"),
        "nosniff",
        "label={label}"
    );
    assert_eq!(
        header_str(headers, "referrer-policy"),
        "strict-origin-when-cross-origin",
        "label={label}"
    );
    assert_eq!(
        header_str(headers, "x-frame-options"),
        "SAMEORIGIN",
        "label={label}"
    );
    assert!(
        header_str(headers, "strict-transport-security").contains("max-age=31536000"),
        "label={label}"
    );
    assert!(
        header_str(headers, "permissions-policy").contains("camera=()"),
        "label={label}"
    );
    assert_eq!(
        header_str(headers, "cross-origin-opener-policy"),
        "same-origin",
        "label={label}"
    );
    assert_eq!(
        header_str(headers, "cross-origin-resource-policy"),
        "same-origin",
        "label={label}"
    );
    assert_eq!(
        header_str(headers, "x-xss-protection"),
        "0",
        "label={label}"
    );
}

#[tokio::test]
async fn static_frontend_responses_receive_security_headers_and_csp() {
    let dir = make_dist("static");
    let t = app_with_config(Some(&dir), "").await;

    for (path, expected_marker, expected_type) in [
        ("/", INDEX_MARKER, "text/html"),
        ("/assets/app.js", "atoms-http-hardening", "javascript"),
        ("/sessions/ses_hardening", INDEX_MARKER, "text/html"),
    ] {
        let (status, headers, body) = send(&t.app, req_get(path)).await;
        assert_eq!(status, StatusCode::OK, "path={path}");
        assert!(
            header_str(&headers, "content-type").contains(expected_type),
            "path={path}"
        );
        assert!(
            String::from_utf8_lossy(&body).contains(expected_marker),
            "path={path}"
        );
        assert_common_security_headers(&headers, path);
        assert_eq!(
            header_str(&headers, "content-security-policy"),
            EXPECTED_CSP,
            "path={path}"
        );
    }

    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn root_without_frontend_dist_also_receives_csp_and_security_headers() {
    let t = app_with_config(None, "").await;
    let (status, headers, body) = send(&t.app, req_get("/")).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(parse_json(&body)["service"], "multiagent-backend");
    assert_common_security_headers(&headers, "/");
    assert_eq!(
        header_str(&headers, "content-security-policy"),
        EXPECTED_CSP
    );
}

#[tokio::test]
async fn api_responses_get_no_store_and_security_headers_without_static_csp() {
    let t = app_with_config(None, "").await;

    let (status, headers, body) = send(&t.app, req_get("/api/health")).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(parse_json(&body)["status"], "ok");
    assert_eq!(header_str(&headers, "cache-control"), "no-store");
    assert_common_security_headers(&headers, "/api/health");
    assert!(
        header_str(&headers, "content-security-policy").is_empty(),
        "API responses should not receive the static CSP"
    );

    // 未匹配的 /api 路径保留统一 JSON 404，同时获得 no-store 与安全头。
    for path in ["/api/not-a-route", "/api", "/api/"] {
        let (status, headers, body) = send(&t.app, req_get(path)).await;
        assert_eq!(status, StatusCode::NOT_FOUND, "path={path}");
        assert!(
            header_str(&headers, "content-type").starts_with("application/json"),
            "path={path}"
        );
        let err = parse_json(&body);
        assert_eq!(err["error"]["code"], "not_found", "path={path}");
        assert_eq!(err["error"]["message"], "route not found", "path={path}");
        assert_eq!(
            header_str(&headers, "cache-control"),
            "no-store",
            "path={path}"
        );
        assert_common_security_headers(&headers, path);
    }
}

#[tokio::test]
async fn extractor_rejections_are_rewritten_as_json_error_envelope() {
    let t = app_with_config(None, "").await;

    // 畸形 JSON：400。
    let (status, headers, body) = send(
        &t.app,
        req_raw(
            "POST",
            "/api/projects",
            Some("application/json"),
            "{\"name\":",
        ),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert!(header_str(&headers, "content-type").starts_with("application/json"));
    assert_eq!(header_str(&headers, "cache-control"), "no-store");
    assert_common_security_headers(&headers, "malformed json");
    let err = parse_json(&body);
    assert_eq!(err["error"]["code"], "bad_request");
    assert_eq!(err["error"].as_object().map(|obj| obj.len()), Some(2));
    let message = err["error"]["message"].as_str().expect("error message");
    assert!(!message.is_empty());
    assert_eq!(message, message.trim(), "message must be trimmed");

    // 缺少必填字段：422。
    let (status, headers, body) =
        send(&t.app, req_json(Method::POST, "/api/projects", &json!({}))).await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);
    assert!(header_str(&headers, "content-type").starts_with("application/json"));
    assert_eq!(header_str(&headers, "cache-control"), "no-store");
    let err = parse_json(&body);
    assert_eq!(err["error"]["code"], "unprocessable_entity");
    let message = err["error"]["message"].as_str().expect("error message");
    assert!(!message.is_empty());
    assert_eq!(message, message.trim());

    // 错误 Content-Type：415。
    let (status, headers, body) = send(
        &t.app,
        req_raw(
            "POST",
            "/api/projects",
            Some("text/plain"),
            "{\"name\":\"plain\"}",
        ),
    )
    .await;
    assert_eq!(status, StatusCode::UNSUPPORTED_MEDIA_TYPE);
    assert!(header_str(&headers, "content-type").starts_with("application/json"));
    assert_eq!(header_str(&headers, "cache-control"), "no-store");
    let err = parse_json(&body);
    assert_eq!(err["error"]["code"], "unsupported_media_type");
    let message = err["error"]["message"].as_str().expect("error message");
    assert!(message.contains("Content-Type"));
    assert_eq!(message, message.trim());

    // 超限 body：413（默认 2 MiB 限制）。
    let huge = format!("{{\"name\":\"{}\"}}", "a".repeat(2_200_000));
    let (status, headers, body) = send(
        &t.app,
        req_raw("POST", "/api/projects", Some("application/json"), huge),
    )
    .await;
    assert_eq!(status, StatusCode::PAYLOAD_TOO_LARGE);
    assert!(header_str(&headers, "content-type").starts_with("application/json"));
    assert_eq!(header_str(&headers, "cache-control"), "no-store");
    let err = parse_json(&body);
    assert_eq!(err["error"]["code"], "payload_too_large");
    let message = err["error"]["message"].as_str().expect("error message");
    assert!(!message.is_empty());
    assert_eq!(message, message.trim());
}

#[tokio::test]
async fn method_not_allowed_and_plain_not_found_are_rewritten_as_json_errors() {
    let t = app_with_config(None, "").await;

    // 方法不允许：405 默认空响应体也要改写为统一 JSON 错误信封，并保留 Allow 头。
    let (status, headers, body) = send(&t.app, req_raw("PUT", "/api/projects", None, "")).await;
    assert_eq!(status, StatusCode::METHOD_NOT_ALLOWED);
    assert!(header_str(&headers, "content-type").starts_with("application/json"));
    assert_eq!(header_str(&headers, "cache-control"), "no-store");
    assert_common_security_headers(&headers, "method not allowed");
    let err = parse_json(&body);
    assert_eq!(err["error"]["code"], "method_not_allowed");
    assert_eq!(err["error"]["message"], "请求方法不被允许");
    assert!(!header_str(&headers, "allow").is_empty());

    // preview 路由的 404 纯文本错误也统一为 JSON 错误信封。
    let (status, headers, body) = send(&t.app, req_get("/api/sessions/ses_missing/preview/")).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert!(header_str(&headers, "content-type").starts_with("application/json"));
    let err = parse_json(&body);
    assert_eq!(err["error"]["code"], "not_found");
    assert!(
        err["error"]["message"]
            .as_str()
            .is_some_and(|m| !m.is_empty())
    );
}

#[tokio::test]
async fn existing_json_errors_are_not_rewritten() {
    let t = app_with_config(None, "").await;

    // AppError NotFound 404：保持原错误信封与消息。
    let (status, headers, body) = send(&t.app, req_get("/api/projects/prj_missing")).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert!(header_str(&headers, "content-type").starts_with("application/json"));
    let err = parse_json(&body);
    assert_eq!(err["error"]["code"], "not_found");
    assert_eq!(err["error"]["message"], "project prj_missing not found");
    assert_eq!(err["error"].as_object().map(|obj| obj.len()), Some(2));

    // AppError Conflict 409：重复自定义 id。
    let body = json!({ "id": "prj_hardening_dup", "name": "First" });
    let (status, _, _) = send(&t.app, req_json(Method::POST, "/api/projects", &body)).await;
    assert_eq!(status, StatusCode::CREATED);
    let (status, headers, body) =
        send(&t.app, req_json(Method::POST, "/api/projects", &body)).await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert!(header_str(&headers, "content-type").starts_with("application/json"));
    assert_eq!(header_str(&headers, "cache-control"), "no-store");
    let err = parse_json(&body);
    assert_eq!(err["error"]["code"], "conflict");
    assert_eq!(
        err["error"]["message"],
        "project prj_hardening_dup already exists"
    );
    assert_eq!(err["error"].as_object().map(|obj| obj.len()), Some(2));

    // AppError BadRequest 400（已是 JSON）：不得被二次包装为原始 JSON 字符串。
    let (status, headers, body) = send(
        &t.app,
        req_json(Method::POST, "/api/projects", &json!({ "name": "  " })),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert!(header_str(&headers, "content-type").starts_with("application/json"));
    let err = parse_json(&body);
    assert_eq!(err["error"]["code"], "bad_request");
    assert_eq!(err["error"]["message"], "project name is required");
    assert_eq!(err["error"].as_object().map(|obj| obj.len()), Some(2));
}

#[tokio::test]
async fn security_headers_coexist_with_cors_layer() {
    let t = app_with_config(None, "*").await;
    let req = Request::builder()
        .method(Method::GET)
        .uri("/api/health")
        .header("origin", "https://example.com")
        .body(Body::empty())
        .expect("build cors request");
    let (status, headers, _) = send(&t.app, req).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(header_str(&headers, "access-control-allow-origin"), "*");
    assert_eq!(header_str(&headers, "cache-control"), "no-store");
    assert_common_security_headers(&headers, "cors");
}
