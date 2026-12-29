//! HTTP 响应加固中间件：安全响应头、`/api` 禁止缓存与统一 JSON 错误信封。
//!
//! 对 axum 提取器拒绝（畸形 JSON、缺字段、错误 Content-Type、超限 body）产生的
//! 非 JSON 纯文本响应，统一改写为 `{"error": {"code", "message"}}` 以与 `AppError` 对齐。

use axum::body::{Body, to_bytes};
use axum::extract::Request;
use axum::http::header::{
    CACHE_CONTROL, CONTENT_LENGTH, CONTENT_SECURITY_POLICY, CONTENT_TYPE, REFERRER_POLICY,
    STRICT_TRANSPORT_SECURITY, X_CONTENT_TYPE_OPTIONS, X_FRAME_OPTIONS,
};
use axum::http::{HeaderName, HeaderValue, StatusCode};
use axum::middleware::Next;
use axum::response::Response;
use serde_json::json;

/// 前端静态资源的默认 CSP（仅在响应尚未设置 `Content-Security-Policy` 时添加，
/// 不会覆盖 preview 路由等自带 CSP 的响应）。
///
/// `connect-src` / `frame-src` 放开 http/https：连接设置允许用户指向任意后端地址，
/// 预览 iframe 也随该后端地址跨源加载；不使用 WebSocket，因此不放行 ws/wss。
/// `img-src` 允许 http/https 以展示模型 Markdown 中的外链图片。
pub const STATIC_CSP: &str = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: http: https:; font-src 'self' data:; connect-src 'self' http: https:; frame-src 'self' http: https:; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'self'";

/// 提取器拒绝响应体读取上限：超过后不再缓冲，避免错误表面板被异常大响应拖累。
const MAX_ERROR_BODY_BYTES: usize = 64 * 1024;

/// 请求路径是否属于 `/api`（匹配 `/api` 与 `/api/...`，不误伤 `/apix` 等前缀）。
pub fn is_api_path(path: &str) -> bool {
    path == "/api" || path.starts_with("/api/")
}

/// 判断响应 `Content-Type` 是否已经是 JSON（含 `+json` 结构化后缀）。
fn is_json_content_type(value: Option<&HeaderValue>) -> bool {
    let Some(value) = value else {
        return false;
    };
    let Ok(text) = value.to_str() else {
        return false;
    };
    let mime = text.split(';').next().unwrap_or("").trim();
    mime.eq_ignore_ascii_case("application/json") || mime.to_ascii_lowercase().ends_with("+json")
}

fn default_error_message(status: StatusCode) -> &'static str {
    match status {
        StatusCode::BAD_REQUEST => "请求格式非法",
        StatusCode::NOT_FOUND => "资源不存在",
        StatusCode::METHOD_NOT_ALLOWED => "请求方法不被允许",
        StatusCode::PAYLOAD_TOO_LARGE => "请求体过大",
        StatusCode::UNSUPPORTED_MEDIA_TYPE => "不支持的媒体类型",
        StatusCode::UNPROCESSABLE_ENTITY => "请求无法处理",
        _ => "请求失败",
    }
}

/// 将 `/api` 下指定状态码的非 JSON 错误响应改写为统一 JSON 错误信封。
///
/// 处理 `400 / 404 / 405 / 413 / 415 / 422` 且当前 `Content-Type` 不是 JSON 的响应；
/// 保留原状态码与其他响应头（如 CORS / 405 的 Allow），并更新 `Content-Type` / 移除过期 `Content-Length`。
async fn normalize_api_error(response: Response) -> Response {
    let status = response.status();
    let code = match status {
        StatusCode::BAD_REQUEST => "bad_request",
        StatusCode::NOT_FOUND => "not_found",
        StatusCode::METHOD_NOT_ALLOWED => "method_not_allowed",
        StatusCode::PAYLOAD_TOO_LARGE => "payload_too_large",
        StatusCode::UNSUPPORTED_MEDIA_TYPE => "unsupported_media_type",
        StatusCode::UNPROCESSABLE_ENTITY => "unprocessable_entity",
        _ => return response,
    };
    if is_json_content_type(response.headers().get(CONTENT_TYPE)) {
        return response;
    }

    let fallback = default_error_message(status);
    let (mut parts, body) = response.into_parts();
    let message = match to_bytes(body, MAX_ERROR_BODY_BYTES).await {
        Ok(raw) => {
            let text = String::from_utf8_lossy(&raw).trim().to_string();
            if text.is_empty() {
                fallback.to_string()
            } else {
                text
            }
        }
        Err(_) => {
            tracing::warn!("错误响应体超过改写上限（{MAX_ERROR_BODY_BYTES} 字节），使用兜底说明");
            fallback.to_string()
        }
    };
    let payload = json!({
        "error": { "code": code, "message": message }
    });
    let bytes = serde_json::to_vec(&payload).unwrap_or_else(|_| b"{}".to_vec());
    parts.headers.remove(CONTENT_LENGTH);
    parts
        .headers
        .insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
    Response::from_parts(parts, Body::from(bytes))
}

/// 为所有响应补充基础安全头与按路径区分的响应头；已有同名响应头保持不变。
fn apply_security_headers(mut response: Response, is_api: bool) -> Response {
    let headers = response.headers_mut();
    headers
        .entry(X_CONTENT_TYPE_OPTIONS)
        .or_insert(HeaderValue::from_static("nosniff"));
    headers
        .entry(REFERRER_POLICY)
        .or_insert(HeaderValue::from_static("strict-origin-when-cross-origin"));
    headers
        .entry(X_FRAME_OPTIONS)
        .or_insert(HeaderValue::from_static("SAMEORIGIN"));
    // 仅在 HTTPS 下被浏览器采纳；纯 HTTP 部署会被忽略，不影响本地开发。
    headers
        .entry(STRICT_TRANSPORT_SECURITY)
        .or_insert(HeaderValue::from_static(
            "max-age=31536000; includeSubDomains",
        ));
    headers
        .entry(HeaderName::from_static("permissions-policy"))
        .or_insert(HeaderValue::from_static(
            "accelerometer=(), camera=(), geolocation=(), gyroscope=(), magnetometer=(), microphone=(), payment=(), usb=()",
        ));
    headers
        .entry(HeaderName::from_static("cross-origin-opener-policy"))
        .or_insert(HeaderValue::from_static("same-origin"));
    headers
        .entry(HeaderName::from_static("cross-origin-resource-policy"))
        .or_insert(HeaderValue::from_static("same-origin"));
    headers
        .entry(HeaderName::from_static("x-xss-protection"))
        .or_insert(HeaderValue::from_static("0"));
    if is_api {
        headers
            .entry(CACHE_CONTROL)
            .or_insert(HeaderValue::from_static("no-store"));
    } else {
        headers
            .entry(CONTENT_SECURITY_POLICY)
            .or_insert(HeaderValue::from_static(STATIC_CSP));
    }
    response
}

/// 响应后处理中间件入口：统一错误信封后再补充安全响应头。
pub async fn guard(req: Request, next: Next) -> Response {
    let is_api = is_api_path(req.uri().path());
    let response = next.run(req).await;
    let response = if is_api {
        normalize_api_error(response).await
    } else {
        response
    };
    apply_security_headers(response, is_api)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn oversized_non_json_error_body_uses_nonempty_fallback_message() {
        let response = Response::builder()
            .status(StatusCode::BAD_REQUEST)
            .header(CONTENT_TYPE, "text/plain; charset=utf-8")
            .body(Body::from(vec![b'x'; MAX_ERROR_BODY_BYTES + 16]))
            .expect("response should build");
        let rewritten = normalize_api_error(response).await;
        assert_eq!(rewritten.status(), StatusCode::BAD_REQUEST);
        assert!(
            is_json_content_type(rewritten.headers().get(CONTENT_TYPE)),
            "rewritten error must be JSON"
        );
        let bytes = to_bytes(rewritten.into_body(), 64 * 1024)
            .await
            .expect("body should read");
        let value: serde_json::Value =
            serde_json::from_slice(&bytes).expect("body should be valid JSON");
        assert_eq!(value["error"]["code"], "bad_request");
        assert!(
            !value["error"]["message"]
                .as_str()
                .unwrap_or_default()
                .is_empty(),
            "fallback message must not be empty"
        );
    }
}
