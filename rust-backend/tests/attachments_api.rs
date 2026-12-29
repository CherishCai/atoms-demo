//! 会话附件上传 / 列表 / 下载 / 删除与运行上下文注入集成测试。
//!
//! 覆盖文本附件物化到工作区并对 Agent 工具可见、二进制与危险 MIME 处理、文件名清洗与路径穿越、
//! 空文件 / 单文件大小 / 单会话数量与总大小限制、鉴权、404、消息绑定与模型附件清单注入。

mod common;

use std::sync::Arc;

use adk_rust::prelude::{Content, Llm, LlmRequest, LlmResponse};
use axum::body::Body;
use axum::http::{Method, Request, StatusCode};
use common::*;
use multiagent_backend::agent_tools;
use multiagent_backend::build_app;
use multiagent_backend::config::Config;
use multiagent_backend::repo;
use multiagent_backend::sandbox::Runtime;
use multiagent_backend::state::AppState;
use serde_json::{Value, json};

const BOUNDARY: &str = "----atoms-attachment-boundary";

fn multipart_req(
    uri: &str,
    filename: &str,
    content_type: Option<&str>,
    data: &[u8],
) -> Request<Body> {
    let mut body: Vec<u8> = Vec::new();
    body.extend_from_slice(
        format!(
            "--{BOUNDARY}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"{filename}\"\r\n"
        )
        .as_bytes(),
    );
    if let Some(ct) = content_type {
        body.extend_from_slice(format!("Content-Type: {ct}\r\n").as_bytes());
    }
    body.extend_from_slice(b"\r\n");
    body.extend_from_slice(data);
    body.extend_from_slice(format!("\r\n--{BOUNDARY}--\r\n").as_bytes());
    Request::builder()
        .method(Method::POST)
        .uri(uri)
        .header(
            "content-type",
            format!("multipart/form-data; boundary={BOUNDARY}"),
        )
        .body(Body::from(body))
        .expect("build multipart request")
}

fn auth(mut req: Request<Body>, token: &str) -> Request<Body> {
    req.headers_mut().insert(
        "authorization",
        format!("Bearer {token}").parse().expect("header value"),
    );
    req
}

async fn setup_session_with_token(app: &axum::Router, token: Option<&str>) -> String {
    let attach = |req: Request<Body>| match token {
        Some(token) => auth(req, token),
        None => req,
    };
    let (status, _, body) = send(
        app,
        attach(req_json(
            Method::POST,
            "/api/projects",
            &json!({ "name": "附件项目" }),
        )),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let pid = str_field(&parse_json(&body), "id");
    let (status, _, body) = send(
        app,
        attach(req_json(
            Method::POST,
            "/api/sessions",
            &json!({ "project_id": pid, "title": "附件会话" }),
        )),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    str_field(&parse_json(&body), "id")
}

async fn setup_session(app: &axum::Router) -> String {
    setup_session_with_token(app, None).await
}

async fn upload(
    app: &axum::Router,
    session_id: &str,
    filename: &str,
    content_type: Option<&str>,
    data: &[u8],
) -> (StatusCode, Value) {
    let (status, _, body) = send(
        app,
        multipart_req(
            &format!("/api/sessions/{session_id}/attachments"),
            filename,
            content_type,
            data,
        ),
    )
    .await;
    (status, parse_json(&body))
}

async fn list_workspace_files(app: &axum::Router, session_id: &str) -> Vec<Value> {
    let (status, _, body) = send(app, req_get(&format!("/api/sessions/{session_id}/files"))).await;
    assert_eq!(status, StatusCode::OK);
    parse_json(&body).as_array().cloned().unwrap_or_default()
}

#[tokio::test]
async fn deleting_attachment_keeps_in_place_edited_workspace_file_and_versions() {
    let t = new_app().await;
    let sid = setup_session(&t.app).await;
    let (status, meta) = upload(
        &t.app,
        &sid,
        "notes.md",
        Some("text/markdown"),
        b"# Original\n",
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "meta={meta}");
    let aid = str_field(&meta, "id");
    let files = list_workspace_files(&t.app, &sid).await;
    assert_eq!(files.len(), 1);
    let fid = str_field(&files[0], "id");

    // 模拟 Agent 原位编辑物化后的工作区文件（追加 v2 版本）。
    repo::update_file_content_versioned(
        &t.pool,
        &fid,
        "# Edited by agent\n",
        "# Edited by agent\n".len() as i64,
        "done",
        "tool",
        "Agent 原位修改",
    )
    .await
    .expect("agent edit");

    // 删除附件记录本身，但不能连带删除已修改的工作区文件与版本历史。
    let (status, _, _) = send(
        &t.app,
        req_delete(&format!("/api/sessions/{sid}/attachments/{aid}")),
    )
    .await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    let (status, _, body) =
        send(&t.app, req_get(&format!("/api/sessions/{sid}/attachments"))).await;
    assert_eq!(status, StatusCode::OK);
    assert!(parse_json(&body).as_array().unwrap().is_empty());

    let files = list_workspace_files(&t.app, &sid).await;
    assert_eq!(files.len(), 1, "edited workspace file must be preserved");
    assert_eq!(files[0]["content"], "# Edited by agent\n");
    let (status, _, body) = send(&t.app, req_get(&format!("/api/files/{fid}/versions"))).await;
    assert_eq!(status, StatusCode::OK);
    let versions = parse_json(&body);
    assert_eq!(versions.as_array().unwrap().len(), 2);
}

#[tokio::test]
async fn upload_list_download_delete_text_attachment_materializes_workspace() {
    let t = new_app().await;
    let sid = setup_session(&t.app).await;

    let (status, meta) = upload(
        &t.app,
        &sid,
        "notes.md",
        Some("text/markdown"),
        b"# Hello\n\nattachment body\n",
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "meta={meta}");
    let aid = str_field(&meta, "id");
    assert!(aid.starts_with("att_"));
    assert_eq!(meta["session_id"], sid);
    assert_eq!(meta["filename"], "notes.md");
    assert_eq!(meta["mime"], "text/markdown");
    assert_eq!(meta["size_bytes"], 25);
    assert_eq!(meta["materialized_path"], "uploads/notes.md");
    assert!(meta["message_id"].is_null());

    // 列表
    let (status, _, body) =
        send(&t.app, req_get(&format!("/api/sessions/{sid}/attachments"))).await;
    assert_eq!(status, StatusCode::OK);
    let list = parse_json(&body);
    assert_eq!(list.as_array().unwrap().len(), 1);
    assert_eq!(list[0]["id"], aid);
    assert!(list[0].get("content").is_none(), "list must omit bytes");

    // 下载：正确字节、Content-Type / Content-Disposition / no-store / 安全头
    let (status, headers, body) = send(
        &t.app,
        req_get(&format!("/api/sessions/{sid}/attachments/{aid}/download")),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(&body[..], b"# Hello\n\nattachment body\n");
    let header = |name: &str| {
        headers
            .get(name)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .to_string()
    };
    assert_eq!(header("content-type"), "text/markdown");
    let disposition = header("content-disposition");
    assert!(
        disposition.starts_with("attachment; filename=\"notes.md\""),
        "disposition={disposition}"
    );
    assert!(disposition.contains("filename*=UTF-8''notes.md"));
    assert_eq!(header("cache-control"), "no-store");
    assert_eq!(header("x-content-type-options"), "nosniff");
    assert!(
        header("content-security-policy").contains("sandbox"),
        "download should be sandboxed"
    );

    // 物化到工作区：文件列表 / 版本快照 / Agent 工具可见
    let files = list_workspace_files(&t.app, &sid).await;
    assert_eq!(files.len(), 1);
    assert_eq!(files[0]["path"], "uploads/notes.md");
    assert_eq!(files[0]["name"], "notes.md");
    assert_eq!(files[0]["content"], "# Hello\n\nattachment body\n");
    assert_eq!(files[0]["language"], "markdown");
    assert_eq!(files[0]["summary"], "上传附件：notes.md");
    let file_id = str_field(&files[0], "id");
    let (status, _, body) = send(&t.app, req_get(&format!("/api/files/{file_id}/versions"))).await;
    assert_eq!(status, StatusCode::OK);
    let versions = parse_json(&body);
    assert_eq!(versions.as_array().unwrap().len(), 1);
    assert_eq!(versions[0]["source"], "upload");

    let cfg = test_config();
    let listed = agent_tools::execute(
        &t.pool,
        &cfg,
        Runtime::Simulated,
        &sid,
        "lead",
        None,
        "list_files",
        &json!({}),
    )
    .await;
    assert!(listed.ok);
    assert!(
        listed.output.contains("uploads/notes.md"),
        "list_files={}",
        listed.output
    );
    let read = agent_tools::execute(
        &t.pool,
        &cfg,
        Runtime::Simulated,
        &sid,
        "lead",
        None,
        "read_file",
        &json!({ "path": "uploads/notes.md" }),
    )
    .await;
    assert!(read.ok);
    assert!(
        read.output.contains("attachment body"),
        "read={}",
        read.output
    );

    // 删除：附件记录与工作区物化副本同时移除
    let (status, _, _) = send(
        &t.app,
        req_delete(&format!("/api/sessions/{sid}/attachments/{aid}")),
    )
    .await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    let (status, _, body) =
        send(&t.app, req_get(&format!("/api/sessions/{sid}/attachments"))).await;
    assert_eq!(status, StatusCode::OK);
    assert!(parse_json(&body).as_array().unwrap().is_empty());
    assert!(list_workspace_files(&t.app, &sid).await.is_empty());
    let (status, _, _) = send(
        &t.app,
        req_get(&format!("/api/sessions/{sid}/attachments/{aid}/download")),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn duplicate_names_get_unique_workspace_paths_and_binary_stays_download_only() {
    let t = new_app().await;
    let sid = setup_session(&t.app).await;

    let (status, first) = upload(&t.app, &sid, "report.md", Some("text/markdown"), b"v1").await;
    assert_eq!(status, StatusCode::CREATED);
    assert_eq!(first["materialized_path"], "uploads/report.md");
    let (status, second) = upload(&t.app, &sid, "report.md", Some("text/markdown"), b"v2").await;
    assert_eq!(status, StatusCode::CREATED);
    assert_eq!(second["filename"], "report.md");
    assert_eq!(second["materialized_path"], "uploads/report-2.md");
    let files = list_workspace_files(&t.app, &sid).await;
    let paths: Vec<&str> = files.iter().filter_map(|f| f["path"].as_str()).collect();
    assert!(paths.contains(&"uploads/report.md"));
    assert!(paths.contains(&"uploads/report-2.md"));

    // 二进制图片：保留字节与下载能力，不物化到工作区
    let png = [0x89u8, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff];
    let (status, image) = upload(&t.app, &sid, "photo.png", Some("image/png"), &png).await;
    assert_eq!(status, StatusCode::CREATED);
    assert!(image["materialized_path"].is_null());
    let files = list_workspace_files(&t.app, &sid).await;
    assert!(!files.iter().any(|f| f["path"] == "uploads/photo.png"));
    let aid = str_field(&image, "id");
    let (status, headers, body) = send(
        &t.app,
        req_get(&format!("/api/sessions/{sid}/attachments/{aid}/download")),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(&body[..], &png);
    assert_eq!(
        headers.get("content-type").and_then(|v| v.to_str().ok()),
        Some("image/png")
    );
    assert!(
        headers
            .get("content-disposition")
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .starts_with("attachment;")
    );

    // 危险 MIME（HTML）：仅作为数据存储，下载强制 octet-stream + attachment，不内联渲染
    let html = b"<script>alert(1)</script>";
    let (status, html_meta) = upload(&t.app, &sid, "page.html", Some("text/html"), html).await;
    assert_eq!(status, StatusCode::CREATED);
    let html_id = str_field(&html_meta, "id");
    let (status, headers, body) = send(
        &t.app,
        req_get(&format!(
            "/api/sessions/{sid}/attachments/{html_id}/download"
        )),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(&body[..], &html[..]);
    assert_eq!(
        headers.get("content-type").and_then(|v| v.to_str().ok()),
        Some("application/octet-stream")
    );
    assert!(
        headers
            .get("content-disposition")
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .starts_with("attachment;")
    );
    assert!(
        headers
            .get("content-security-policy")
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .contains("sandbox")
    );
}

#[tokio::test]
async fn filename_traversal_is_sanitized_and_empty_uploads_rejected_without_orphans() {
    let t = new_app().await;
    let sid = setup_session(&t.app).await;

    let (status, meta) = upload(
        &t.app,
        &sid,
        "../../etc/passwd",
        Some("text/plain"),
        b"root:x:0:0",
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "meta={meta}");
    assert_eq!(meta["filename"], "passwd");
    assert_eq!(meta["materialized_path"], "uploads/passwd");
    let files = list_workspace_files(&t.app, &sid).await;
    for file in &files {
        let path = file["path"].as_str().unwrap_or("");
        assert!(path.starts_with("uploads/"), "path={path}");
        assert!(!path.contains(".."), "traversal leaked: {path}");
    }
    let aid = str_field(&meta, "id");
    let (_, headers, _) = send(
        &t.app,
        req_get(&format!("/api/sessions/{sid}/attachments/{aid}/download")),
    )
    .await;
    let disposition = headers
        .get("content-disposition")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    assert!(disposition.contains("filename=\"passwd\""), "{disposition}");
    assert!(!disposition.contains(".."), "{disposition}");

    // 非 ASCII 文件名保留并安全编码
    let (status, unicode) = upload(
        &t.app,
        &sid,
        "报告 2026.txt",
        Some("text/plain; charset=utf-8"),
        b"content",
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "meta={unicode}");
    assert_eq!(unicode["filename"], "报告_2026.txt");
    assert_eq!(unicode["mime"], "text/plain");

    // 空文件：400 且不残留附件 / 工作区文件
    let before_files = list_workspace_files(&t.app, &sid).await.len();
    let (status, err) = upload(&t.app, &sid, "empty.txt", Some("text/plain"), b"").await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(err["error"]["code"], "bad_request");
    let (_, _, body) = send(&t.app, req_get(&format!("/api/sessions/{sid}/attachments"))).await;
    assert_eq!(parse_json(&body).as_array().unwrap().len(), 2);
    assert_eq!(list_workspace_files(&t.app, &sid).await.len(), before_files);
}

#[tokio::test]
async fn size_count_and_total_limits_return_unified_errors_without_orphans() {
    let mut config = test_config();
    config.attachment_max_bytes = 16;
    config.attachment_max_per_session = 3;
    config.attachment_max_total_bytes = 30;
    let t = new_app_with_config(config).await;
    let sid = setup_session(&t.app).await;

    // 单文件超限：413 payload_too_large，不落附件 / 文件
    let (status, err) = upload(&t.app, &sid, "big.txt", Some("text/plain"), &[b'a'; 17]).await;
    assert_eq!(status, StatusCode::PAYLOAD_TOO_LARGE);
    assert_eq!(err["error"]["code"], "payload_too_large");
    assert!(
        list_workspace_files(&t.app, &sid).await.is_empty(),
        "failed upload must not materialize"
    );

    // 正常上传三个 10 字节文件（正好达到总量 30 与数量 3）
    let (status, first) = upload(&t.app, &sid, "a.txt", Some("text/plain"), b"0123456789").await;
    assert_eq!(status, StatusCode::CREATED, "{first}");
    let (status, _second) = upload(&t.app, &sid, "b.txt", Some("text/plain"), b"0123456789").await;
    assert_eq!(status, StatusCode::CREATED);
    let (status, _third_file) =
        upload(&t.app, &sid, "c.txt", Some("text/plain"), b"0123456789").await;
    assert_eq!(status, StatusCode::CREATED);

    // 数量上限：第 4 个返回 400 attachment_limit_exceeded
    let (status, err) = upload(&t.app, &sid, "d.txt", Some("text/plain"), b"x").await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(err["error"]["code"], "attachment_limit_exceeded");
    let (_, _, body) = send(&t.app, req_get(&format!("/api/sessions/{sid}/attachments"))).await;
    assert_eq!(parse_json(&body).as_array().unwrap().len(), 3);

    // 删除一个后数量释放，但总量上限（30）仍拦截：当前剩 20 字节，再传 16 字节 → 36 > 30
    let first_id = str_field(&first, "id");
    let (status, _, _) = send(
        &t.app,
        req_delete(&format!("/api/sessions/{sid}/attachments/{first_id}")),
    )
    .await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    let files_before = list_workspace_files(&t.app, &sid).await.len();
    let (status, err) = upload(&t.app, &sid, "e.txt", Some("text/plain"), &[b'e'; 16]).await;
    assert_eq!(status, StatusCode::PAYLOAD_TOO_LARGE);
    assert_eq!(err["error"]["code"], "payload_too_large");
    let (_, _, body) = send(&t.app, req_get(&format!("/api/sessions/{sid}/attachments"))).await;
    assert_eq!(parse_json(&body).as_array().unwrap().len(), 2);
    assert_eq!(list_workspace_files(&t.app, &sid).await.len(), files_before);
}

#[tokio::test]
async fn concurrent_uploads_respect_limits_without_orphans() {
    let mut config = test_config();
    config.attachment_max_per_session = 2;
    let t = new_app_with_config(config).await;
    let sid = setup_session(&t.app).await;
    let uri = format!("/api/sessions/{sid}/attachments");
    let app = t.app.clone();
    let session_id = sid.clone();
    let requests = (0..4).map(|i| {
        let app = app.clone();
        let session_id = session_id.clone();
        async move {
            let (status, _) = upload(
                &app,
                &session_id,
                &format!("f{i}.txt"),
                Some("text/plain"),
                b"data",
            )
            .await;
            status
        }
    });
    let results = futures_util::future::join_all(requests).await;
    let ok = results
        .iter()
        .filter(|s| **s == StatusCode::CREATED)
        .count();
    let rejected = results
        .iter()
        .filter(|s| **s == StatusCode::BAD_REQUEST)
        .count();
    assert_eq!(ok, 2, "results={results:?}");
    assert_eq!(rejected, 2, "results={results:?}");
    let (_, _, body) = send(&t.app, req_get(&uri)).await;
    assert_eq!(parse_json(&body).as_array().unwrap().len(), 2);
    assert_eq!(list_workspace_files(&t.app, &sid).await.len(), 2);
}

#[tokio::test]
async fn attachments_require_token_when_auth_enabled_and_404_when_session_missing() {
    let mut config = test_config();
    config.api_token = Some("attach-secret".to_string());
    let t = new_app_with_config(config).await;
    let sid = setup_session_with_token(&t.app, Some("attach-secret")).await;

    let uri = format!("/api/sessions/{sid}/attachments");
    let (status, _, body) = send(
        &t.app,
        multipart_req(&uri, "secret.txt", Some("text/plain"), b"secret"),
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    assert_eq!(parse_json(&body)["error"]["code"], "unauthorized");

    // 列表 / 下载 / 删除无令牌同样 401
    let (status, _, _) = send(&t.app, req_get(&uri)).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    let (status, _, _) = send(
        &t.app,
        req_delete(&format!("/api/sessions/{sid}/attachments/att_x")),
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);

    // 带令牌上传 / 列表 / 下载 / 删除
    let (status, _, body) = send(
        &t.app,
        auth(
            multipart_req(&uri, "secret.txt", Some("text/plain"), b"secret"),
            "attach-secret",
        ),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "body={body:?}");
    let aid = str_field(&parse_json(&body), "id");
    let (status, _, _) = send(&t.app, auth(req_get(&uri), "attach-secret")).await;
    assert_eq!(status, StatusCode::OK);
    let download_uri = format!("/api/sessions/{sid}/attachments/{aid}/download");
    let (status, _, _) = send(&t.app, req_get(&download_uri)).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    let (status, _, body) = send(&t.app, auth(req_get(&download_uri), "attach-secret")).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(&body[..], b"secret");
    let (status, _, _) = send(
        &t.app,
        auth(
            req_delete(&format!("/api/sessions/{sid}/attachments/{aid}")),
            "attach-secret",
        ),
    )
    .await;
    assert_eq!(status, StatusCode::NO_CONTENT);

    // 会话不存在：全部 404
    let missing = "ses_does_not_exist";
    let (status, _, body) = send(
        &t.app,
        auth(
            multipart_req(
                &format!("/api/sessions/{missing}/attachments"),
                "a.txt",
                Some("text/plain"),
                b"a",
            ),
            "attach-secret",
        ),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(parse_json(&body)["error"]["code"], "not_found");
    let (status, _, _) = send(
        &t.app,
        auth(
            req_get(&format!("/api/sessions/{missing}/attachments")),
            "attach-secret",
        ),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let (status, _, _) = send(
        &t.app,
        auth(
            req_get(&format!(
                "/api/sessions/{missing}/attachments/{aid}/download"
            )),
            "attach-secret",
        ),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let (status, _, _) = send(
        &t.app,
        auth(
            req_delete(&format!("/api/sessions/{missing}/attachments/{aid}")),
            "attach-secret",
        ),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
}

async fn stream_post(
    app: &axum::Router,
    sid: &str,
    prompt: &str,
    attachment_ids: &[String],
) -> String {
    let (status, _, body) = send(
        app,
        req_json(
            Method::POST,
            &format!("/api/sessions/{sid}/stream"),
            &json!({ "prompt": prompt, "attachment_ids": attachment_ids }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    String::from_utf8_lossy(&body).to_string()
}

#[tokio::test]
async fn stream_binds_attachments_to_user_message_and_rejects_reuse() {
    let t = new_app().await;
    let sid = setup_session(&t.app).await;
    let (status, meta) = upload(
        &t.app,
        &sid,
        "spec.md",
        Some("text/markdown"),
        b"# Spec\nrequirements",
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let aid = str_field(&meta, "id");

    let sse = stream_post(&t.app, &sid, "请根据附件实现", std::slice::from_ref(&aid)).await;
    assert!(sse.contains("event: session_done"), "sse={sse}");

    let (status, _, body) = send(&t.app, req_get(&format!("/api/sessions/{sid}/messages"))).await;
    assert_eq!(status, StatusCode::OK);
    let messages = parse_json(&body);
    let user_msg = messages
        .as_array()
        .unwrap()
        .iter()
        .find(|m| m["role"] == "user")
        .expect("user message");
    let user_id = str_field(user_msg, "id");
    assert_eq!(user_msg["attachments"].as_array().unwrap().len(), 1);
    assert_eq!(user_msg["attachments"][0]["id"], aid.as_str());
    assert_eq!(
        user_msg["attachments"][0]["materialized_path"],
        "uploads/spec.md"
    );

    let (_, _, body) = send(&t.app, req_get(&format!("/api/sessions/{sid}/attachments"))).await;
    let list = parse_json(&body);
    assert_eq!(list[0]["message_id"], user_id);

    // 同一附件再次提交：拒绝绑定（错误事件收尾）且不会多出一条用户消息
    let reuse = stream_post(&t.app, &sid, "复用附件", &[aid]).await;
    assert!(reuse.contains("已绑定"), "reuse sse={reuse}");
    let (_, _, body) = send(&t.app, req_get(&format!("/api/sessions/{sid}/messages"))).await;
    let user_count = parse_json(&body)
        .as_array()
        .unwrap()
        .iter()
        .filter(|m| m["role"] == "user")
        .count();
    assert_eq!(user_count, 1);
}

fn join_text(content: &Content) -> String {
    content
        .parts
        .iter()
        .filter_map(|p| p.text())
        .collect::<Vec<_>>()
        .join("\n")
}

fn text_response(text: &str) -> LlmResponse {
    LlmResponse {
        content: Some(Content::new("model").with_text(text)),
        partial: false,
        turn_complete: true,
        ..Default::default()
    }
}

struct CapturingLlm {
    captured: std::sync::Mutex<Vec<String>>,
}

#[adk_rust::async_trait]
impl Llm for CapturingLlm {
    fn name(&self) -> &str {
        "capturing-llm"
    }

    async fn generate_content(
        &self,
        req: LlmRequest,
        _stream: bool,
    ) -> adk_rust::Result<adk_rust::LlmResponseStream> {
        let system = req
            .contents
            .iter()
            .filter(|c| c.role == "system")
            .map(join_text)
            .collect::<Vec<_>>()
            .join("\n");
        let user_text = req
            .contents
            .iter()
            .filter(|c| c.role == "user")
            .map(join_text)
            .collect::<Vec<_>>()
            .join("\n");
        self.captured
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .push(user_text);
        let text = if system.contains("【需求澄清阶段】") {
            "可以开始拆解。".to_string()
        } else if system.contains("【评审后的修复决策】") {
            r#"{"action":"skip","note":"ok"}"#.to_string()
        } else if system.contains("会话标题生成器") {
            "附件协作".to_string()
        } else if system.contains("只输出一个 JSON 对象") {
            json!({
                "tasks": [
                    { "agent": "research", "title": "调研", "description": "d", "deliverable": { "path": "docs/research.md", "summary": "s" } },
                    { "agent": "writer", "title": "写作", "description": "d", "deliverable": { "path": "docs/usage.md", "summary": "s" } },
                    { "agent": "coder", "title": "编码", "description": "d", "deliverable": { "path": "scripts/main.py", "summary": "s" } },
                    { "agent": "reviewer", "title": "评审", "description": "d", "deliverable": { "path": "docs/review.md", "summary": "s" } }
                ]
            })
            .to_string()
        } else if system.contains("你当前负责产出文件") {
            "file content\n".to_string()
        } else {
            "阶段完成。".to_string()
        };
        let stream: adk_rust::LlmResponseStream =
            Box::pin(futures_util::stream::iter(vec![Ok(text_response(&text))]));
        Ok(stream)
    }
}

fn agui_with_attachments(sid: &str, prompt: &str, attachment_ids: &[String]) -> Request<Body> {
    Request::builder()
        .method(Method::POST)
        .uri(format!("/api/ag-ui/sessions/{sid}/stream"))
        .header("content-type", "application/json")
        .header("accept", "text/event-stream")
        .body(Body::from(
            json!({
                "threadId": sid,
                "runId": "run_attach_1",
                "messages": [{ "id": "m1", "role": "user", "content": prompt }],
                "state": {},
                "tools": [],
                "context": [],
                "forwardedProps": { "attachmentIds": attachment_ids }
            })
            .to_string(),
        ))
        .expect("build ag-ui request")
}

#[tokio::test]
async fn model_prompts_include_attachment_manifest_in_first_round_and_follow_up() {
    let pool = test_pool().await;
    let mut config = Config::from_lookup(|_| None);
    config.demo_delay_ms = 0;
    config.llm_enabled = true;
    config.llm_model = "capturing-model".to_string();
    config.sandbox_enabled = false;
    config.sandbox_runtime = "simulated".to_string();
    config.frontend_dist = String::new();
    let fake = Arc::new(CapturingLlm {
        captured: std::sync::Mutex::new(Vec::new()),
    });
    let llm: Arc<dyn Llm> = fake.clone();
    let state = AppState::new(pool.clone(), config, Some(llm), Runtime::Simulated);
    let app = build_app(state);

    let sid = setup_session(&app).await;
    let (status, meta) = upload(
        &app,
        &sid,
        "requirements.md",
        Some("text/markdown"),
        b"# Requirements\n\nmust include X",
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let aid = str_field(&meta, "id");
    let (status, _, body) = send(
        &app,
        agui_with_attachments(&sid, "请阅读附件并开始", std::slice::from_ref(&aid)),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let text = String::from_utf8_lossy(&body);
    assert!(
        text.contains("RUN_FINISHED"),
        "first run did not finish: {text}"
    );
    let captured_first = fake
        .captured
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .clone();
    assert!(
        captured_first.iter().any(|p| {
            p.contains("【用户上传的附件】")
                && p.contains("requirements.md")
                && p.contains("uploads/requirements.md")
                && p.contains("text/markdown")
                && p.contains("字节")
        }),
        "first-round prompts missing manifest: {captured_first:?}"
    );

    // 多轮追问：新上传一个二进制附件，历史与当前上下文都应带附件清单。
    let (status, image_meta) = upload(
        &app,
        &sid,
        "diagram.png",
        Some("image/png"),
        &[0x89u8, b'P', b'N', b'G', 0x00, 0xff],
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    assert!(image_meta["materialized_path"].is_null());
    let image_id = str_field(&image_meta, "id");
    let (status, _, body) = send(
        &app,
        agui_with_attachments(&sid, "继续看这张图", std::slice::from_ref(&image_id)),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let text = String::from_utf8_lossy(&body);
    assert!(
        text.contains("RUN_FINISHED"),
        "follow-up did not finish: {text}"
    );
    let captured_all = fake
        .captured
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .clone();
    let follow_up_prompts = &captured_all[captured_first.len()..];
    assert!(
        follow_up_prompts.iter().any(|p| {
            p.contains("【用户上传的附件】")
                && p.contains("diagram.png")
                && p.contains("image/png")
                && p.contains("仅作为附件存储")
                && p.contains("requirements.md")
        }),
        "follow-up prompts missing attachment manifest: {follow_up_prompts:?}"
    );

    // 两条用户消息分别关联自己的附件
    let (status, _, body) = send(&app, req_get(&format!("/api/sessions/{sid}/messages"))).await;
    assert_eq!(status, StatusCode::OK);
    let messages = parse_json(&body);
    let user_msgs: Vec<Value> = messages
        .as_array()
        .unwrap()
        .iter()
        .filter(|m| m["role"] == "user")
        .cloned()
        .collect();
    assert_eq!(user_msgs.len(), 2);
    assert_eq!(user_msgs[0]["attachments"][0]["id"], aid.as_str());
    assert_eq!(user_msgs[1]["attachments"][0]["id"], image_id.as_str());
}

#[tokio::test]
async fn zero_attachment_max_bytes_means_unlimited_in_route_and_repo() {
    let mut config = test_config();
    config.attachment_max_bytes = 0;
    let t = new_app_with_config(config).await;
    let sid = setup_session(&t.app).await;

    // 单文件上限为 0 表示不限制：超过 1 MiB 的上传请求体余量硬上限也不应被拒绝（受 256 MiB 约束）。
    let payload = vec![b'x'; 2 * 1024 * 1024];
    let (status, meta) = upload(&t.app, &sid, "large.txt", Some("text/plain"), &payload).await;
    assert_eq!(status, StatusCode::CREATED, "meta={meta}");
    assert_eq!(meta["size_bytes"], payload.len() as i64);
    let (_, _, body) = send(&t.app, req_get(&format!("/api/sessions/{sid}/attachments"))).await;
    assert_eq!(parse_json(&body).as_array().unwrap().len(), 1);
}
