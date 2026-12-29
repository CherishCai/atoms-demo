//! 附件文本抽取集成测试：DOCX 抽取物化到工作区 `uploads/<安全唯一名>.extracted.txt`、
//! 列表 / 版本 / Agent 工具可见与删除回收；重名唯一路径；非法 DOCX / PDF 保持仅二进制存储不阻塞上传。

mod common;

use std::io::{Cursor, Write};

use axum::body::Body;
use axum::http::{Method, Request, StatusCode};
use common::*;
use multiagent_backend::agent_tools;
use multiagent_backend::sandbox::Runtime;
use serde_json::{Value, json};

const DOCX_MIME: &str = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const BOUNDARY: &str = "----atoms-extract-boundary";

fn docx_fixture(document_xml: &str) -> Vec<u8> {
    let mut cursor = Cursor::new(Vec::new());
    {
        let mut writer = zip::ZipWriter::new(&mut cursor);
        let options = zip::write::SimpleFileOptions::default()
            .compression_method(zip::CompressionMethod::Deflated);
        writer
            .start_file("word/document.xml", options)
            .expect("start document.xml");
        writer
            .write_all(document_xml.as_bytes())
            .expect("write document.xml");
        writer.finish().expect("finish docx zip");
    }
    cursor.into_inner()
}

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

async fn setup_session(app: &axum::Router) -> String {
    let (status, _, body) = send(
        app,
        req_json(
            Method::POST,
            "/api/projects",
            &json!({ "name": "抽取项目" }),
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
            &json!({ "project_id": pid, "title": "抽取会话" }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    str_field(&parse_json(&body), "id")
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
async fn docx_attachment_extracts_text_materializes_workspace_and_is_visible_to_agents() {
    let t = new_app().await;
    let sid = setup_session(&t.app).await;
    let xml = r#"<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Hello &amp; welcome</w:t></w:r></w:p><w:p><w:r><w:t>第二段 &lt;tag&gt; &#20013;&#25991;</w:t></w:r></w:p></w:body></w:document>"#;
    let docx = docx_fixture(xml);

    let (status, meta) = upload(&t.app, &sid, "report.docx", Some(DOCX_MIME), &docx).await;
    assert_eq!(status, StatusCode::CREATED, "meta={meta}");
    let aid = str_field(&meta, "id");
    assert_eq!(meta["filename"], "report.docx");
    assert_eq!(meta["mime"], DOCX_MIME);
    assert_eq!(meta["size_bytes"], docx.len() as i64);
    assert_eq!(
        meta["materialized_path"],
        "uploads/report.docx.extracted.txt"
    );

    // 工作区文件：抽取文本正文可被文件列表 / 版本 / Agent 工具读取。
    let files = list_workspace_files(&t.app, &sid).await;
    assert_eq!(files.len(), 1, "files={files:?}");
    let file = &files[0];
    assert_eq!(file["path"], "uploads/report.docx.extracted.txt");
    assert_eq!(file["name"], "report.docx.extracted.txt");
    assert_eq!(file["language"], "text");
    assert_eq!(file["summary"], "上传附件文本抽取：report.docx");
    assert_eq!(
        file["content"], "Hello & welcome\n第二段 <tag> 中文",
        "extracted text: {}",
        file["content"]
    );
    let fid = str_field(file, "id");
    let (status, _, body) = send(&t.app, req_get(&format!("/api/files/{fid}/versions"))).await;
    assert_eq!(status, StatusCode::OK);
    let versions = parse_json(&body);
    assert_eq!(versions.as_array().unwrap().len(), 1);
    assert_eq!(versions[0]["source"], "upload");
    assert_eq!(versions[0]["summary"], "上传附件文本抽取物化到工作区");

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
    assert!(listed.ok, "list_files output={}", listed.output);
    assert!(
        listed.output.contains("uploads/report.docx.extracted.txt"),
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
        &json!({ "path": "uploads/report.docx.extracted.txt" }),
    )
    .await;
    assert!(read.ok, "read_file output={}", read.output);
    assert!(
        read.output.contains("Hello & welcome"),
        "read_file={}",
        read.output
    );
    assert!(
        read.output.contains("第二段 <tag> 中文"),
        "read={}",
        read.output
    );

    // 下载仍返回原始 DOCX 字节（抽取只影响工作区物化副本）。
    let (status, _, body) = send(
        &t.app,
        req_get(&format!("/api/sessions/{sid}/attachments/{aid}/download")),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(&body[..], docx.as_slice());

    // 删除未修改的附件：同时清理抽取物化文件。
    let (status, _, _) = send(
        &t.app,
        req_delete(&format!("/api/sessions/{sid}/attachments/{aid}")),
    )
    .await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    assert!(list_workspace_files(&t.app, &sid).await.is_empty());
}

/// 构造包含单页 Helvetica 文本的最小 PDF（xref 偏移精确计算）。
fn minimal_pdf_fixture(text: &str) -> Vec<u8> {
    let stream = format!("BT /F1 12 Tf 72 100 Td ({text}) Tj ET\n");
    let objects = [
        "<< /Type /Catalog /Pages 2 0 R >>".to_string(),
        "<< /Type /Pages /Kids [3 0 R] /Count 1 >>".to_string(),
        "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 144] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>".to_string(),
        format!("<< /Length {} >>\nstream\n{stream}endstream", stream.len()),
        "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>"
            .to_string(),
    ];
    let mut pdf = b"%PDF-1.4\n".to_vec();
    let mut offsets = Vec::new();
    for (index, body) in objects.iter().enumerate() {
        offsets.push(pdf.len());
        pdf.extend_from_slice(format!("{} 0 obj\n{body}\nendobj\n", index + 1).as_bytes());
    }
    let xref_offset = pdf.len();
    pdf.extend_from_slice(format!("xref\n0 {}\n", objects.len() + 1).as_bytes());
    pdf.extend_from_slice(b"0000000000 65535 f \n");
    for offset in offsets {
        pdf.extend_from_slice(format!("{offset:010} 00000 n \n").as_bytes());
    }
    pdf.extend_from_slice(
        format!(
            "trailer\n<< /Size {} /Root 1 0 R >>\nstartxref\n{xref_offset}\n%%EOF\n",
            objects.len() + 1
        )
        .as_bytes(),
    );
    pdf
}

#[tokio::test]
async fn pdf_attachment_extracts_text_materializes_workspace_and_is_listed() {
    let t = new_app().await;
    let sid = setup_session(&t.app).await;
    let pdf = minimal_pdf_fixture("Hello PDF attachment");

    let (status, meta) = upload(&t.app, &sid, "paper.pdf", Some("application/pdf"), &pdf).await;
    assert_eq!(status, StatusCode::CREATED, "meta={meta}");
    assert_eq!(meta["mime"], "application/pdf");
    assert_eq!(meta["size_bytes"], pdf.len() as i64);
    assert_eq!(meta["materialized_path"], "uploads/paper.pdf.extracted.txt");

    let files = list_workspace_files(&t.app, &sid).await;
    assert_eq!(files.len(), 1, "files={files:?}");
    assert_eq!(files[0]["path"], "uploads/paper.pdf.extracted.txt");
    assert_eq!(files[0]["name"], "paper.pdf.extracted.txt");
    assert_eq!(files[0]["summary"], "上传附件文本抽取：paper.pdf");
    let content = files[0]["content"].as_str().unwrap();
    assert!(
        content.contains("Hello PDF attachment"),
        "extracted content: {content}"
    );

    let aid = str_field(&meta, "id");
    let (status, _, _) = send(
        &t.app,
        req_delete(&format!("/api/sessions/{sid}/attachments/{aid}")),
    )
    .await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    assert!(list_workspace_files(&t.app, &sid).await.is_empty());
}

#[tokio::test]
async fn extracted_documents_get_unique_paths_and_invalid_files_stay_binary_only() {
    let t = new_app().await;
    let sid = setup_session(&t.app).await;
    let xml = "<w:document><w:body><w:p><w:t>docx body needle</w:t></w:p></w:body></w:document>";
    let docx = docx_fixture(xml);

    let (status, first) = upload(&t.app, &sid, "spec.docx", Some(DOCX_MIME), &docx).await;
    assert_eq!(status, StatusCode::CREATED, "first={first}");
    assert_eq!(
        first["materialized_path"],
        "uploads/spec.docx.extracted.txt"
    );
    let (status, second) = upload(&t.app, &sid, "spec.docx", Some(DOCX_MIME), &docx).await;
    assert_eq!(status, StatusCode::CREATED, "second={second}");
    assert_eq!(second["filename"], "spec.docx");
    assert_eq!(
        second["materialized_path"],
        "uploads/spec.docx.extracted-2.txt"
    );
    assert_eq!(list_workspace_files(&t.app, &sid).await.len(), 2);

    // 非法 DOCX：抽取失败不阻塞上传，保持仅二进制存储，可下载原始字节。
    let broken_docx = b"this is not a zip archive".to_vec();
    let (status, broken) = upload(&t.app, &sid, "broken.docx", Some(DOCX_MIME), &broken_docx).await;
    assert_eq!(status, StatusCode::CREATED, "broken={broken}");
    assert!(broken["materialized_path"].is_null());
    assert_eq!(broken["size_bytes"], broken_docx.len() as i64);

    // 非法 PDF：抽取失败告警返回 None，不阻塞上传，也不物化工作区文件。
    let broken_pdf = b"not a real pdf".to_vec();
    let (status, pdf) = upload(
        &t.app,
        &sid,
        "broken.pdf",
        Some("application/pdf"),
        &broken_pdf,
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "pdf={pdf}");
    assert!(pdf["materialized_path"].is_null());
    let aid = str_field(&pdf, "id");
    let (status, _, body) = send(
        &t.app,
        req_get(&format!("/api/sessions/{sid}/attachments/{aid}/download")),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(&body[..], broken_pdf.as_slice());

    // 工作区仍只有两个成功抽取的 DOCX 文本文件。
    let files = list_workspace_files(&t.app, &sid).await;
    assert_eq!(files.len(), 2, "files={files:?}");
    assert!(files.iter().all(|f| {
        f["path"]
            .as_str()
            .is_some_and(|p| p.ends_with(".extracted.txt") || p.contains(".extracted-2.txt"))
    }));
}
