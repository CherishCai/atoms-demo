//! 会话附件 REST 接口：上传（multipart/form-data，字段名 `file`）、列表、下载与删除。
//!
//! 所有响应沿用统一错误信封 `{"error":{"code","message"}}` 与 `/api` 的 `no-store` 响应头；
//! 下载始终返回 `Content-Disposition: attachment` 且危险 MIME 降级为 `application/octet-stream`，
//! 不做 HTML / SVG 内联渲染。

use axum::Json;
use axum::body::Body;
use axum::extract::{Multipart, Path, State};
use axum::http::header::{
    CONTENT_DISPOSITION, CONTENT_LENGTH, CONTENT_SECURITY_POLICY, CONTENT_TYPE,
};
use axum::http::{HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};

use crate::attachments::{content_disposition, download_content_type};
use crate::error::AppError;
use crate::models::AttachmentMeta;
use crate::repo;
use crate::state::AppState;

/// `POST /api/sessions/{id}/attachments`：上传单个附件（`multipart/form-data`，文件字段名 `file`）→ 201。
pub(super) async fn upload_attachment(
    State(st): State<AppState>,
    Path(id): Path<String>,
    mut multipart: Multipart,
) -> Result<(StatusCode, Json<AttachmentMeta>), AppError> {
    let _ = repo::get_session(&st.pool, &id).await?;

    let mut picked: Option<(String, String, Vec<u8>)> = None;
    loop {
        let field = multipart.next_field().await.map_err(map_multipart_error)?;
        let Some(field) = field else {
            break;
        };
        let Some(file_name) = field.file_name().map(str::to_string) else {
            // 忽略普通文本字段（如附加说明），只取第一个带文件名的字段。
            continue;
        };
        let content_type = field.content_type().map(str::to_string);
        let bytes = field.bytes().await.map_err(map_multipart_error)?;
        // 与仓储层保持一致：`ATTACHMENT_MAX_BYTES=0` 表示不限制单文件大小。
        if st.config.attachment_max_bytes > 0 && bytes.len() as u64 > st.config.attachment_max_bytes
        {
            return Err(AppError::PayloadTooLarge(format!(
                "单个附件不能超过 {} 字节",
                st.config.attachment_max_bytes
            )));
        }
        picked = Some((file_name, content_type.unwrap_or_default(), bytes.to_vec()));
        break;
    }

    let Some((filename, mime, content)) = picked else {
        return Err(AppError::BadRequest(
            "缺少上传文件（multipart/form-data 字段 file）".into(),
        ));
    };
    let meta = repo::create_attachment(
        &st.pool,
        &st.config,
        &id,
        repo::UploadAttachmentInput {
            filename,
            mime,
            content,
        },
    )
    .await?;
    Ok((StatusCode::CREATED, Json(meta)))
}

fn map_multipart_error(err: axum::extract::multipart::MultipartError) -> AppError {
    if err.status() == StatusCode::PAYLOAD_TOO_LARGE {
        AppError::PayloadTooLarge(format!("上传内容超过大小上限：{}", err.body_text()))
    } else {
        AppError::BadRequest(format!("multipart 解析失败：{}", err.body_text()))
    }
}

/// `GET /api/sessions/{id}/attachments`：列出会话附件元数据（不含字节）。
pub(super) async fn list_attachments(
    State(st): State<AppState>,
    Path(id): Path<String>,
) -> Result<Json<Vec<AttachmentMeta>>, AppError> {
    let _ = repo::get_session(&st.pool, &id).await?;
    Ok(Json(repo::list_attachments(&st.pool, &id).await?))
}

/// `GET /api/sessions/{id}/attachments/{aid}/download`：下载附件原始字节。
pub(super) async fn download_attachment(
    State(st): State<AppState>,
    Path((id, aid)): Path<(String, String)>,
) -> Result<Response, AppError> {
    let _ = repo::get_session(&st.pool, &id).await?;
    let attachment = repo::get_attachment_content(&st.pool, &id, &aid).await?;
    let content_type = download_content_type(&attachment.mime);
    let disposition = content_disposition(&attachment.filename);
    let content_type = HeaderValue::from_str(&content_type)
        .map_err(|err| AppError::internal(format!("invalid content type: {err}")))?;
    let disposition = HeaderValue::from_str(&disposition)
        .map_err(|err| AppError::internal(format!("invalid content disposition: {err}")))?;
    let response = Response::builder()
        .status(StatusCode::OK)
        .header(CONTENT_TYPE, content_type)
        .header(CONTENT_DISPOSITION, disposition)
        // 浏览器直接打开下载地址时也禁止脚本执行 / 内联渲染。
        .header(
            CONTENT_SECURITY_POLICY,
            HeaderValue::from_static("sandbox; default-src 'none'"),
        )
        .header(CONTENT_LENGTH, attachment.content.len())
        .body(Body::from(attachment.content))
        .map_err(|err| AppError::internal(format!("build download response: {err}")))?;
    Ok(response.into_response())
}

/// `DELETE /api/sessions/{id}/attachments/{aid}`：删除附件记录及其工作区物化副本 → 204。
pub(super) async fn delete_attachment(
    State(st): State<AppState>,
    Path((id, aid)): Path<(String, String)>,
) -> Result<StatusCode, AppError> {
    let _ = repo::get_session(&st.pool, &id).await?;
    repo::delete_attachment(&st.pool, &id, &aid).await?;
    Ok(StatusCode::NO_CONTENT)
}
