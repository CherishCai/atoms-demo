//! 后端直接托管前端构建产物（`FRONTEND_DIST`）的集成测试。
//!
//! 覆盖：静态文件与 SPA 路由回退、`/api` 路由与 JSON 404 不受影响、
//! `/api/config` 在托管前端时自动推导同源 AG-UI 端点（支持反代 Host / X-Forwarded-Proto），
//! 显式 `AGUI_ENDPOINT` 优先，未托管前端时保持 mock 默认。

mod common;

use std::fs;
use std::path::PathBuf;

use axum::body::Body;
use axum::http::{Request, StatusCode};
use common::*;
use multiagent_backend::build_app;
use multiagent_backend::sandbox::Runtime;
use multiagent_backend::state::AppState;

const INDEX_MARKER: &str = "Atoms 静态前端";

fn make_dist(label: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "atoms-static-{label}-{}",
        multiagent_backend::repo::new_id("t")
    ));
    fs::create_dir_all(dir.join("assets")).expect("create dist assets dir");
    fs::write(
        dir.join("index.html"),
        format!("<!doctype html><html><body><div id=\"root\">{INDEX_MARKER}</div></body></html>"),
    )
    .expect("write index.html");
    fs::write(dir.join("assets/app.js"), "console.log('atoms-static');").expect("write asset");
    dir
}

async fn app_with_frontend_dist(dist: Option<&PathBuf>, agui_endpoint: &str) -> TestApp {
    let pool = test_pool().await;
    let mut config = test_config();
    config.frontend_dist = dist
        .map(|path| path.to_string_lossy().to_string())
        .unwrap_or_default();
    config.agui_endpoint = agui_endpoint.to_string();
    let state = AppState::new(pool.clone(), config, None, Runtime::Simulated);
    TestApp {
        app: build_app(state),
        pool,
    }
}

fn req_get_with_headers(uri: &str, headers: &[(&str, &str)]) -> Request<Body> {
    let mut builder = Request::builder().method("GET").uri(uri);
    for (name, value) in headers {
        builder = builder.header(*name, *value);
    }
    builder.body(Body::empty()).expect("build request")
}

fn header_str<'a>(headers: &'a axum::http::HeaderMap, name: &str) -> &'a str {
    headers
        .get(name)
        .and_then(|value| value.to_str().ok())
        .unwrap_or("")
}

#[tokio::test]
async fn backend_serves_frontend_dist_with_spa_fallback_and_api_404() {
    let dir = make_dist("spa");
    let t = app_with_frontend_dist(Some(&dir), "").await;

    // 根路径托管 index.html。
    let (status, headers, body) = send(&t.app, req_get("/")).await;
    assert_eq!(status, StatusCode::OK);
    assert!(header_str(&headers, "content-type").contains("text/html"));
    assert!(String::from_utf8_lossy(&body).contains(INDEX_MARKER));

    // 静态资源按原内容返回并带上 MIME 类型。
    let (status, headers, body) = send(&t.app, req_get("/assets/app.js")).await;
    assert_eq!(status, StatusCode::OK);
    assert!(header_str(&headers, "content-type").contains("javascript"));
    assert!(String::from_utf8_lossy(&body).contains("atoms-static"));

    // 前端 SPA 路由回退到 index.html。
    let (status, _, body) = send(&t.app, req_get("/sessions/ses_demo")).await;
    assert_eq!(status, StatusCode::OK);
    assert!(String::from_utf8_lossy(&body).contains(INDEX_MARKER));

    // API 路由正常工作，未知 API 路径仍返回统一 JSON 404（不会被 SPA 回退吞掉）。
    let (status, _, body) = send(&t.app, req_get("/api/health")).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(parse_json(&body)["status"], "ok");
    for api_path in ["/api/does-not-exist", "/api", "/api/"] {
        let (status, headers, body) = send(&t.app, req_get(api_path)).await;
        assert_eq!(status, StatusCode::NOT_FOUND, "path={api_path}");
        assert!(header_str(&headers, "content-type").contains("application/json"));
        let err = parse_json(&body);
        assert_eq!(err["error"]["code"], "not_found", "path={api_path}");
        assert_eq!(
            err["error"]["message"], "route not found",
            "path={api_path}"
        );
    }

    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn runtime_config_derives_same_origin_agui_endpoint_when_serving_frontend() {
    let dir = make_dist("config");
    let t = app_with_frontend_dist(Some(&dir), "").await;

    // 反代场景：公网域名 + HTTPS 协议头。
    let (status, _, body) = send(
        &t.app,
        req_get_with_headers(
            "/api/config",
            &[
                ("host", "atoms.example.com"),
                ("x-forwarded-proto", "https"),
            ],
        ),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let config = parse_json(&body);
    assert_eq!(config["API_BASE_URL"], "https://atoms.example.com");
    assert_eq!(
        config["AGUI_ENDPOINT"],
        "https://atoms.example.com/api/ag-ui"
    );

    // 直连 IP:端口场景（无协议头默认 http，Host 保留端口）。
    let (_, _, body) = send(
        &t.app,
        req_get_with_headers("/api/config", &[("host", "192.168.1.10:8080")]),
    )
    .await;
    let config = parse_json(&body);
    assert_eq!(config["API_BASE_URL"], "http://192.168.1.10:8080");
    assert_eq!(
        config["AGUI_ENDPOINT"],
        "http://192.168.1.10:8080/api/ag-ui"
    );

    // 优先使用 X-Forwarded-Host；X-Forwarded-Host / Proto 多个值取第一个并忽略非法协议值。
    let (_, _, body) = send(
        &t.app,
        req_get_with_headers(
            "/api/config",
            &[
                ("x-forwarded-host", "proxy.example.com, internal"),
                ("host", "127.0.0.1:8080"),
                ("x-forwarded-proto", "https, http"),
            ],
        ),
    )
    .await;
    let config = parse_json(&body);
    assert_eq!(config["API_BASE_URL"], "https://proxy.example.com");
    assert_eq!(
        config["AGUI_ENDPOINT"],
        "https://proxy.example.com/api/ag-ui"
    );
    let (_, _, body) = send(
        &t.app,
        req_get_with_headers(
            "/api/config",
            &[("host", "atoms.example.com"), ("x-forwarded-proto", "ftp")],
        ),
    )
    .await;
    let config = parse_json(&body);
    assert_eq!(config["API_BASE_URL"], "http://atoms.example.com");
    assert_eq!(
        config["AGUI_ENDPOINT"],
        "http://atoms.example.com/api/ag-ui"
    );

    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn runtime_config_rejects_malformed_host_headers() {
    let dir = make_dist("bad-host");
    let t = app_with_frontend_dist(Some(&dir), "").await;

    // 非法 Host（斜杠 / @ / 空白 / 逗号后多余内容）不生成端点，保持留空让前端回退。
    for (name, value) in [
        ("host", "evil.com/path"),
        ("host", "user@evil.com"),
        ("host", "bad host"),
        ("host", "atoms.example.com, evil.com"),
        ("x-forwarded-host", "evil.com/path"),
        ("x-forwarded-host", "user@evil.com"),
        ("x-forwarded-host", ", evil.com"),
    ] {
        let (status, _, body) = send(
            &t.app,
            req_get_with_headers("/api/config", &[(name, value)]),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        let config = parse_json(&body);
        assert_eq!(
            config["AGUI_ENDPOINT"], "",
            "malformed {name}={value} should not derive endpoint"
        );
        // 无法从请求头推导来源时回退到配置的 host:port。
        assert_eq!(
            config["API_BASE_URL"], "http://127.0.0.1:8080",
            "malformed {name}={value} should fall back to configured host:port"
        );
    }

    // 合法 IPv6 Host 必须保留方括号与端口。
    let (_, _, body) = send(
        &t.app,
        req_get_with_headers("/api/config", &[("host", "[::1]:8080")]),
    )
    .await;
    let config = parse_json(&body);
    assert_eq!(config["API_BASE_URL"], "http://[::1]:8080");
    assert_eq!(config["AGUI_ENDPOINT"], "http://[::1]:8080/api/ag-ui");

    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn explicit_agui_endpoint_overrides_derived_and_absent_dist_keeps_mock_default() {
    let dir = make_dist("override");
    let t = app_with_frontend_dist(Some(&dir), "http://127.0.0.1:8080/api/ag-ui/").await;
    let (_, _, body) = send(
        &t.app,
        req_get_with_headers(
            "/api/config",
            &[
                ("host", "atoms.example.com"),
                ("x-forwarded-proto", "https"),
            ],
        ),
    )
    .await;
    let config = parse_json(&body);
    assert_eq!(config["API_BASE_URL"], "https://atoms.example.com");
    assert_eq!(config["AGUI_ENDPOINT"], "http://127.0.0.1:8080/api/ag-ui");

    // 未配置/找不到前端产物：不推导端点，但 API_BASE_URL 仍按请求来源推导；根路径仍返回服务信息 JSON，未知路径 JSON 404。
    let t2 = app_with_frontend_dist(None, "").await;
    let (_, _, body) = send(
        &t2.app,
        req_get_with_headers(
            "/api/config",
            &[
                ("host", "atoms.example.com"),
                ("x-forwarded-proto", "https"),
            ],
        ),
    )
    .await;
    let config = parse_json(&body);
    assert_eq!(config["API_BASE_URL"], "https://atoms.example.com");
    assert_eq!(config["AGUI_ENDPOINT"], "");

    let (status, _, body) = send(&t2.app, req_get("/")).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(parse_json(&body)["service"], "multiagent-backend");
    let (status, _, body) = send(&t2.app, req_get("/sessions/any")).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(parse_json(&body)["error"]["code"], "not_found");

    let _ = fs::remove_dir_all(&dir);
}
