//! 路线 A 静态预览接口的集成测试（模拟运行时，不依赖容器/网络）。
//!
//! 覆盖：静态 HTML 预览构建与同源托管（入口重定向、资源 MIME、SPA 回退、路径穿越）、
//! 预览状态读写、重建与清理、React 组件在模拟运行时给出明确失败原因、无可预览产物提示。

mod common;

use std::fs;
use std::path::PathBuf;

use axum::body::Body;
use axum::http::{Method, Request, StatusCode};
use common::*;
use multiagent_backend::build_app;
use multiagent_backend::sandbox::Runtime;
use multiagent_backend::state::AppState;
use serde_json::{Value, json};

fn header_str<'a>(headers: &'a axum::http::HeaderMap, name: &str) -> &'a str {
    headers
        .get(name)
        .and_then(|value| value.to_str().ok())
        .unwrap_or("")
}

async fn app_with_workdir(label: &str) -> (TestApp, PathBuf) {
    let dir = std::env::temp_dir().join(format!(
        "atoms-preview-{label}-{}",
        multiagent_backend::repo::new_id("t")
    ));
    let pool = test_pool().await;
    let mut config = test_config();
    config.sandbox_workdir = dir.to_string_lossy().to_string();
    let state = AppState::new(pool.clone(), config, None, Runtime::Simulated);
    (
        TestApp {
            app: build_app(state),
            pool,
        },
        dir,
    )
}

async fn create_session_with_file(app: &axum::Router, path: &str, content: &str) -> String {
    let (status, _, body) = send(
        app,
        req_json(
            Method::POST,
            "/api/projects",
            &json!({ "name": "预览测试" }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let pid = str_field(&parse_json(&body), "id");
    let (status, _, body) = send(
        app,
        req_json(
            Method::POST,
            "/api/sessions",
            &json!({ "project_id": pid, "title": "预览测试" }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let sid = str_field(&parse_json(&body), "id");
    let name = path.rsplit('/').next().unwrap_or(path);
    let (status, _, body) = send(
        app,
        req_json(
            Method::POST,
            &format!("/api/sessions/{sid}/files"),
            &json!({ "name": name, "path": path, "content": content }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    assert!(!str_field(&parse_json(&body), "id").is_empty());
    sid
}

fn req_post(uri: &str) -> Request<Body> {
    Request::builder()
        .method(Method::POST)
        .uri(uri)
        .body(Body::empty())
        .expect("build post request")
}

async fn post_preview_and_wait(app: &axum::Router, path: &str) -> (StatusCode, axum::body::Bytes) {
    let (status, _, body) = send(app, req_post(path)).await;
    if status != StatusCode::OK {
        return (status, body);
    }
    if status_of(&body)["status"] != "building" {
        return (status, body);
    }
    for _ in 0..2000 {
        tokio::time::sleep(std::time::Duration::from_millis(5)).await;
        let (s, _, b) = send(app, req_get(path)).await;
        if s != StatusCode::OK {
            return (s, b);
        }
        if status_of(&b)["status"] != "building" {
            return (StatusCode::OK, b);
        }
    }
    panic!("preview build did not finish");
}

fn status_of(body: &axum::body::Bytes) -> Value {
    parse_json(body)
}

#[tokio::test]
async fn static_html_preview_builds_serves_and_cleans_up() {
    let (t, workdir) = app_with_workdir("static").await;
    let sid =
        create_session_with_file(&t.app, "web/index.html", "<!doctype html><h1>静态预览</h1>")
            .await;
    let (status, _, body) = send(
        &t.app,
        req_json(
            Method::POST,
            &format!("/api/sessions/{sid}/files"),
            &json!({ "name": "app.js", "path": "web/app.js", "content": "console.log('preview');" }),
        ),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::CREATED,
        "add asset: {}",
        String::from_utf8_lossy(&body)
    );

    // 初始状态 idle，未构建时静态资源返回 404。
    let (status, _, body) = send(&t.app, req_get(&format!("/api/sessions/{sid}/preview"))).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(status_of(&body)["status"], "idle");
    let (status, _, _) = send(&t.app, req_get(&format!("/api/sessions/{sid}/preview/"))).await;
    assert_eq!(status, StatusCode::NOT_FOUND);

    // 构建静态预览（非根 index.html 入口，会自动重定向到实际入口路径）。
    let (status, body) =
        post_preview_and_wait(&t.app, &format!("/api/sessions/{sid}/preview")).await;
    assert_eq!(status, StatusCode::OK, "{}", String::from_utf8_lossy(&body));
    let preview = status_of(&body);
    assert_eq!(preview["status"], "ready");
    assert_eq!(preview["kind"], "static");
    assert_eq!(preview["entry"], "web/index.html");
    assert_eq!(preview["runtime"], "simulated");

    let (status, _, body) = send(&t.app, req_get(&format!("/api/sessions/{sid}/preview"))).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(status_of(&body)["status"], "ready");

    // 空路径重定向到入口；直接访问入口返回 HTML。
    let (status, headers, _) =
        send(&t.app, req_get(&format!("/api/sessions/{sid}/preview/"))).await;
    assert_eq!(status, StatusCode::FOUND);
    assert_eq!(
        header_str(&headers, "location"),
        format!("/api/sessions/{sid}/preview/web/index.html")
    );

    let (status, headers, body) = send(
        &t.app,
        req_get(&format!("/api/sessions/{sid}/preview/web/index.html")),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert!(header_str(&headers, "content-type").starts_with("text/html"));
    assert_eq!(header_str(&headers, "cache-control"), "no-store");
    let csp = header_str(&headers, "content-security-policy");
    assert!(csp.contains("sandbox allow-scripts"));
    assert!(csp.contains("frame-ancestors 'self'"));
    assert!(csp.contains("default-src 'self' data: blob:"));
    assert!(csp.contains("script-src 'self' 'unsafe-inline'"));
    assert!(csp.contains("style-src 'self' 'unsafe-inline'"));
    assert!(csp.contains("img-src 'self' data: blob:"));
    assert!(csp.contains("connect-src 'self'"));
    assert!(csp.contains("object-src 'none'"));
    assert!(
        header_str(&headers, "access-control-allow-origin").is_empty(),
        "HTML document should not expose wildcard CORS"
    );
    let html = String::from_utf8_lossy(&body);
    assert!(html.contains("静态预览"));
    assert!(
        html.contains("__atoms_preview_storage_shim__"),
        "preview HTML should inject storage shim for opaque sandbox origin"
    );

    let (status, headers, body) = send(
        &t.app,
        req_get(&format!("/api/sessions/{sid}/preview/web/app.js")),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert!(header_str(&headers, "content-type").contains("javascript"));
    assert_eq!(
        header_str(&headers, "access-control-allow-origin"),
        "*",
        "static JS assets need CORS access from opaque preview origin"
    );
    assert!(String::from_utf8_lossy(&body).contains("preview"));

    // 无扩展名的前端路由回退到入口 HTML；缺失的静态资源返回 404。
    let (status, headers, body) = send(
        &t.app,
        req_get(&format!("/api/sessions/{sid}/preview/todos/42")),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert!(header_str(&headers, "content-type").starts_with("text/html"));
    assert!(String::from_utf8_lossy(&body).contains("静态预览"));
    let (status, _, _) = send(
        &t.app,
        req_get(&format!("/api/sessions/{sid}/preview/web/missing.js")),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);

    // 路径穿越被拒绝（编码后的 .. 与反斜杠）。
    for bad in ["..%2F..%2Fsecret.txt", "web%5C..%5Csecret.txt"] {
        let (status, _, _) = send(
            &t.app,
            req_get(&format!("/api/sessions/{sid}/preview/{bad}")),
        )
        .await;
        assert!(
            status == StatusCode::BAD_REQUEST || status == StatusCode::NOT_FOUND,
            "unexpected status {status} for {bad}"
        );
    }

    // 产物更新后重新构建会刷新托管内容（no-store 让 iframe 立即生效）。
    let files = multiagent_backend::repo::list_files(&t.pool, &sid)
        .await
        .expect("list files");
    let html_id = files
        .iter()
        .find(|f| f.path == "web/index.html")
        .map(|f| f.id.clone())
        .expect("html file");
    // 直接改库里的文件内容模拟追问 / 复检轮修改产物。
    sqlx::query("UPDATE file_artifacts SET content = ? WHERE id = ?")
        .bind("<!doctype html><h1>重新构建后的预览</h1>")
        .bind(&html_id)
        .execute(&t.pool)
        .await
        .expect("update file content");
    let (status, body) =
        post_preview_and_wait(&t.app, &format!("/api/sessions/{sid}/preview")).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(status_of(&body)["status"], "ready");
    let (_, _, body) = send(
        &t.app,
        req_get(&format!("/api/sessions/{sid}/preview/web/index.html")),
    )
    .await;
    assert!(String::from_utf8_lossy(&body).contains("重新构建后的预览"));

    // 清理预览：删除产物与状态，之后托管与状态接口回到未构建。
    let (status, _, _) = send(&t.app, req_delete(&format!("/api/sessions/{sid}/preview"))).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    let (status, _, _) = send(&t.app, req_get(&format!("/api/sessions/{sid}/preview"))).await;
    assert_eq!(status, StatusCode::OK);
    let (_, _, body) = send(&t.app, req_get(&format!("/api/sessions/{sid}/preview"))).await;
    assert_eq!(status_of(&body)["status"], "idle");
    let (status, _, _) = send(
        &t.app,
        req_get(&format!("/api/sessions/{sid}/preview/web/index.html")),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);

    let _ = fs::remove_dir_all(&workdir);
}

#[tokio::test]
async fn root_index_html_serves_at_preview_root_and_assets() {
    let (t, workdir) = app_with_workdir("root-index").await;
    let sid = create_session_with_file(
        &t.app,
        "dist/index.html",
        "<!doctype html><script type=\"module\" src=\"./app.js\"></script>",
    )
    .await;
    let (status, _, _) = send(
        &t.app,
        req_json(
            Method::POST,
            &format!("/api/sessions/{sid}/files"),
            &json!({ "name": "app.js", "path": "dist/app.js", "content": "console.log('app');" }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);

    let (status, body) =
        post_preview_and_wait(&t.app, &format!("/api/sessions/{sid}/preview")).await;
    assert_eq!(status, StatusCode::OK, "{}", String::from_utf8_lossy(&body));
    let preview = status_of(&body);
    assert_eq!(preview["status"], "ready");
    // 根目录下最近的 index.html 被选为入口（dist/index.html），因此空路径重定向到该入口。
    assert_eq!(preview["entry"], "dist/index.html");

    let (status, headers, _) =
        send(&t.app, req_get(&format!("/api/sessions/{sid}/preview/"))).await;
    assert_eq!(status, StatusCode::FOUND);
    assert!(header_str(&headers, "location").ends_with("/dist/index.html"));

    let _ = fs::remove_dir_all(&workdir);
}

#[tokio::test]
async fn react_component_in_simulated_runtime_reports_actionable_failure() {
    let (t, workdir) = app_with_workdir("react").await;
    let sid = create_session_with_file(
        &t.app,
        "src/App.tsx",
        "export default function App() { return <main>Hello Preview</main>; }",
    )
    .await;

    let (status, body) =
        post_preview_and_wait(&t.app, &format!("/api/sessions/{sid}/preview")).await;
    assert_eq!(status, StatusCode::OK);
    let preview = status_of(&body);
    assert_eq!(preview["status"], "failed");
    let error = preview["error"].as_str().unwrap_or_default();
    assert!(
        error.contains("React 组件"),
        "error should name detected component: {error}"
    );
    assert!(
        error.contains("模拟沙箱"),
        "error should explain simulated runtime: {error}"
    );

    // 失败状态同样持久化，后续 GET 返回 failed 与错误原因。
    let (_, _, body) = send(&t.app, req_get(&format!("/api/sessions/{sid}/preview"))).await;
    assert_eq!(status_of(&body)["status"], "failed");

    let _ = fs::remove_dir_all(&workdir);
}

#[tokio::test]
async fn project_preview_in_simulated_runtime_explains_missing_container_and_delete_cleans_workdir()
{
    let (t, workdir) = app_with_workdir("project").await;
    let sid = create_session_with_file(
        &t.app,
        "package.json",
        r#"{"scripts":{"build":"vite build"}}"#,
    )
    .await;
    for (path, content) in [
        ("index.html", "<!doctype html><div id=\"root\"></div>"),
        (
            "src/App.tsx",
            "export default function App() { return <div/>; }",
        ),
    ] {
        let name = path.rsplit('/').next().unwrap_or(path);
        let (status, _, body) = send(
            &t.app,
            req_json(
                Method::POST,
                &format!("/api/sessions/{sid}/files"),
                &json!({ "name": name, "path": path, "content": content }),
            ),
        )
        .await;
        assert_eq!(
            status,
            StatusCode::CREATED,
            "{}",
            String::from_utf8_lossy(&body)
        );
    }

    let (status, body) =
        post_preview_and_wait(&t.app, &format!("/api/sessions/{sid}/preview")).await;
    assert_eq!(status, StatusCode::OK);
    let preview = status_of(&body);
    assert_eq!(preview["status"], "failed");
    let error = preview["error"].as_str().unwrap_or_default();
    assert!(error.contains("前端项目"), "unexpected error: {error}");
    assert!(error.contains("模拟沙箱"), "unexpected error: {error}");

    // 删除会话应同时清理宿主机沙箱 / 预览目录。
    let session_dir = workdir.join(&sid);
    assert!(
        session_dir.exists(),
        "sandbox workdir should exist before delete"
    );
    let (status, _, _) = send(&t.app, req_delete(&format!("/api/sessions/{sid}"))).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    assert!(
        !session_dir.exists(),
        "sandbox workdir should be removed with the session"
    );

    let _ = fs::remove_dir_all(&workdir);
}

#[tokio::test]
async fn session_without_previewable_files_fails_with_clear_reason() {
    let (t, workdir) = app_with_workdir("none").await;
    let sid = create_session_with_file(&t.app, "scripts/main.py", "print('hello')").await;

    let (status, body) =
        post_preview_and_wait(&t.app, &format!("/api/sessions/{sid}/preview")).await;
    assert_eq!(status, StatusCode::OK);
    let preview = status_of(&body);
    assert_eq!(preview["status"], "failed");
    let error = preview["error"].as_str().unwrap_or_default();
    assert!(
        error.contains("未找到可预览的前端产物"),
        "unexpected error: {error}"
    );
    assert!(error.contains(".tsx"), "unexpected error: {error}");

    // 不存在的会话返回统一 JSON 404。
    let (status, _, body) = send(&t.app, req_post("/api/sessions/ses_missing/preview")).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(parse_json(&body)["error"]["code"], "not_found");

    let _ = fs::remove_dir_all(&workdir);
}

#[cfg(unix)]
#[tokio::test]
async fn preview_file_response_serves_exact_64mib_and_rejects_oversized_file() {
    let (t, workdir) = app_with_workdir("limit").await;
    let sid =
        create_session_with_file(&t.app, "web/index.html", "<!doctype html><h1>limit</h1>").await;
    let (status, body) =
        post_preview_and_wait(&t.app, &format!("/api/sessions/{sid}/preview")).await;
    assert_eq!(status, StatusCode::OK, "{}", String::from_utf8_lossy(&body));

    let static_root = workdir.join(&sid).join(".preview/static/web");
    fs::create_dir_all(&static_root).unwrap();
    const LIMIT: usize = 64 * 1024 * 1024;
    fs::write(static_root.join("exact.bin"), vec![b'e'; LIMIT]).unwrap();
    fs::write(static_root.join("oversize.bin"), vec![b'o'; LIMIT + 1]).unwrap();

    let (status, _, body) = send(
        &t.app,
        req_get(&format!("/api/sessions/{sid}/preview/web/exact.bin")),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body.len(), LIMIT);

    let (status, _, _) = send(
        &t.app,
        req_get(&format!("/api/sessions/{sid}/preview/web/oversize.bin")),
    )
    .await;
    assert_eq!(status, StatusCode::PAYLOAD_TOO_LARGE);

    let _ = fs::remove_dir_all(&workdir);
}

#[tokio::test]
async fn preview_rejects_symlinks_escaping_session_dir() {
    use std::os::unix::fs::symlink;

    let (t, workdir) = app_with_workdir("symlink").await;
    let sid = create_session_with_file(&t.app, "web/index.html", "<h1>ok</h1>").await;
    let (status, _body) =
        post_preview_and_wait(&t.app, &format!("/api/sessions/{sid}/preview")).await;
    assert_eq!(status, StatusCode::OK);

    let outside = std::env::temp_dir().join(format!(
        "atoms-preview-outside-{}",
        multiagent_backend::repo::new_id("t")
    ));
    fs::create_dir_all(&outside).unwrap();
    fs::write(outside.join("secret.txt"), "TOP_SECRET").unwrap();
    let session_preview = workdir.join(&sid).join(".preview");

    // 1) 入口文件被替换为指向宿主机外部文件的符号链接：拒绝托管，不泄露内容。
    let entry = session_preview.join("static/web/index.html");
    fs::remove_file(&entry).unwrap();
    symlink(outside.join("secret.txt"), &entry).unwrap();
    let (status, _, body) = send(
        &t.app,
        req_get(&format!("/api/sessions/{sid}/preview/web/index.html")),
    )
    .await;
    assert!(
        status == StatusCode::BAD_REQUEST || status == StatusCode::NOT_FOUND,
        "unexpected status {status}"
    );
    assert!(!String::from_utf8_lossy(&body).contains("TOP_SECRET"));

    // 2) 预览根目录整体被替换为指向宿主机外部目录的符号链接：拒绝托管。
    fs::remove_dir_all(session_preview.join("static")).unwrap();
    fs::write(outside.join("index.html"), "<h1>TOP_SECRET_DIR</h1>").unwrap();
    symlink(&outside, session_preview.join("static")).unwrap();
    let (status, _, body) = send(&t.app, req_get(&format!("/api/sessions/{sid}/preview/"))).await;
    assert!(
        status == StatusCode::BAD_REQUEST || status == StatusCode::NOT_FOUND,
        "unexpected status {status}"
    );
    assert!(!String::from_utf8_lossy(&body).contains("TOP_SECRET"));

    // 3) `.preview` 目录被替换为符号链接：重新构建会移除链接并重建真实目录，不向外部目录写入。
    fs::remove_dir_all(&session_preview).unwrap();
    symlink(&outside, &session_preview).unwrap();
    let (status, body) =
        post_preview_and_wait(&t.app, &format!("/api/sessions/{sid}/preview")).await;
    assert_eq!(status, StatusCode::OK, "{}", String::from_utf8_lossy(&body));
    assert_eq!(status_of(&body)["status"], "ready");
    assert!(
        !fs::symlink_metadata(&session_preview)
            .unwrap()
            .file_type()
            .is_symlink(),
        ".preview symlink should be replaced with a real directory"
    );
    assert!(!outside.join("web").exists());
    assert!(!outside.join("static").exists());
    let (status, _, body) = send(
        &t.app,
        req_get(&format!("/api/sessions/{sid}/preview/web/index.html")),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert!(String::from_utf8_lossy(&body).contains("<h1>ok</h1>"));

    let _ = fs::remove_dir_all(&workdir);
    let _ = fs::remove_dir_all(&outside);
}

#[tokio::test]
async fn poisoned_preview_state_lock_recovers_for_get_start_and_drop_guard() {
    let dir = std::env::temp_dir().join(format!(
        "atoms-preview-poison-{}",
        multiagent_backend::repo::new_id("t")
    ));
    let pool = test_pool().await;
    let mut config = test_config();
    config.sandbox_workdir = dir.to_string_lossy().to_string();
    let state = AppState::new(pool.clone(), config, None, Runtime::Simulated);
    let previews = state.previews.clone();
    let app = build_app(state);
    // 在独立线程持锁 panic，使互斥锁进入 poison 状态。
    let join = std::thread::spawn(move || {
        let _guard = previews.lock().unwrap();
        panic!("poison preview state lock");
    });
    assert!(join.join().is_err(), "thread should poison the mutex");

    let sid = create_session_with_file(&app, "web/index.html", "<h1>ok</h1>").await;

    // GET 不应因 poison 报错：内存态不可用/为空时回退磁盘状态。
    let (status, _, body) = send(&app, req_get(&format!("/api/sessions/{sid}/preview"))).await;
    assert_eq!(status, StatusCode::OK);
    assert_ne!(status_of(&body)["status"], "building");

    // POST 仍可占位 building 并在构建完成后写入最终状态，不会永久卡住。
    let (status, body) = post_preview_and_wait(&app, &format!("/api/sessions/{sid}/preview")).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(status_of(&body)["status"], "ready");

    // DELETE 在 poison 后也能正常清理。
    let (status, _, _) = send(&app, req_delete(&format!("/api/sessions/{sid}/preview"))).await;
    assert_eq!(status, StatusCode::NO_CONTENT);

    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn concurrent_preview_start_returns_conflict_while_session_lock_is_held() {
    use multiagent_backend::sandbox::Runtime;
    use multiagent_backend::state::AppState;

    let dir = std::env::temp_dir().join(format!(
        "atoms-preview-lock-{}",
        multiagent_backend::repo::new_id("t")
    ));
    let pool = test_pool().await;
    let mut config = test_config();
    config.sandbox_workdir = dir.to_string_lossy().to_string();
    // 使用非模拟运行时以启用会话锁；静态 HTML 预览不依赖真实容器。
    let state = AppState::new(pool.clone(), config, None, Runtime::Podman);
    let app = build_app(state);
    let sid = create_session_with_file(&app, "web/index.html", "<h1>lock</h1>").await;

    let held = multiagent_backend::sandbox::acquire_session_lock(&sid).await;
    let (status, _, body) = send(&app, req_post(&format!("/api/sessions/{sid}/preview"))).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(status_of(&body)["status"], "building");

    let (status, _, _) = send(&app, req_post(&format!("/api/sessions/{sid}/preview"))).await;
    assert_eq!(status, StatusCode::CONFLICT);
    let (status, _, _) = send(&app, req_delete(&format!("/api/sessions/{sid}"))).await;
    assert_eq!(status, StatusCode::CONFLICT);

    drop(held);
    let mut ready = false;
    for _ in 0..200 {
        tokio::time::sleep(std::time::Duration::from_millis(5)).await;
        let (_, _, body) = send(&app, req_get(&format!("/api/sessions/{sid}/preview"))).await;
        if status_of(&body)["status"] == "ready" {
            ready = true;
            break;
        }
    }
    assert!(
        ready,
        "preview should finish ready after session lock is released"
    );
    let _ = fs::remove_dir_all(&dir);
}
