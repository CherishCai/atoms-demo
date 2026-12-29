use axum::Json;
use axum::extract::{Path, State};
use axum::response::{IntoResponse, Response};
use std::time::Duration;
use tokio::io::AsyncReadExt;

use crate::error::AppError;
use crate::preview::{self, PreviewStatus};
use crate::repo;
use crate::sandbox;
use crate::state::AppState;

/// 单个预览静态文件响应的最大读取字节数，避免异常超大文件把内存打满。
const MAX_PREVIEW_FILE_BYTES: u64 = 64 * 1024 * 1024;

// ===================== 静态预览（路线 A） =====================

/// `GET /api/sessions/{id}/preview`：读取预览状态（内存态优先，重启后回退磁盘元数据）。
pub(super) async fn get_preview(
    State(st): State<AppState>,
    Path(id): Path<String>,
) -> Result<Json<PreviewStatus>, AppError> {
    let _ = repo::get_session(&st.pool, &id).await?;
    let cached = st
        .previews
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get(&id)
        .cloned();
    Ok(Json(match cached {
        Some(status) => status,
        None => preview::status_from_disk_async(&st.config, &id).await,
    }))
}

/// 构建期间若请求被取消 / 提前返回，自动清理 `building` 状态，避免会话永久返回 409。
struct PreviewBuildGuard {
    previews: std::sync::Arc<std::sync::Mutex<std::collections::HashMap<String, PreviewStatus>>>,
    session_id: String,
    armed: bool,
}

impl Drop for PreviewBuildGuard {
    fn drop(&mut self) {
        if !self.armed {
            return;
        }
        // 即使互斥锁曾被 poison 也取回内部数据，避免 building 占位永久卡住。
        let mut map = self.previews.lock().unwrap_or_else(|e| e.into_inner());
        if map
            .get(&self.session_id)
            .map(|status| status.status == "building")
            .unwrap_or(false)
        {
            map.remove(&self.session_id);
        }
    }
}

/// `POST /api/sessions/{id}/preview`：原子占位 `building` 并启动后台构建任务，立即返回 building 状态；
/// 前端通过 `GET /api/sessions/{id}/preview` 轮询直至 `ready` / `failed`。
///
/// React 场景会以启用默认网络的容器执行 `npm install && npm run build`；
/// 静态 HTML 场景直接复制文件到宿主机预览目录，不依赖容器。
pub(super) async fn start_preview(
    State(st): State<AppState>,
    Path(id): Path<String>,
) -> Result<Json<PreviewStatus>, AppError> {
    if crate::orchestrator::is_shutting_down() {
        return Err(AppError::Unavailable(
            "服务正在关闭，无法启动新的预览构建".into(),
        ));
    }
    let _ = repo::get_session(&st.pool, &id).await?;
    // 原子检查并占位 building：并发预览请求立即得到 409，不会阻塞等待锁或重复构建。
    // 锁曾被 poison 时取回内部状态继续使用，避免预览永久不可用。
    {
        let mut map = st.previews.lock().unwrap_or_else(|e| e.into_inner());
        if map
            .get(&id)
            .map(|p| p.status == "building")
            .unwrap_or(false)
        {
            return Err(AppError::Conflict("preview is already building".into()));
        }
        map.insert(id.clone(), PreviewStatus::building(&id, st.runtime));
    }
    let guard = PreviewBuildGuard {
        previews: st.previews.clone(),
        session_id: id.clone(),
        armed: true,
    };
    // 预览构建纳入后台任务计数，优雅退出时等待其收尾；关闭闸门或达到并发上限时回收 building 占位。
    let background_guard =
        match sandbox::track_background_task_with_limit(st.config.max_concurrent_sandbox_tasks) {
            Ok(guard) => guard,
            Err(err) => {
                drop(guard);
                return Err(match err {
                    sandbox::BackgroundTaskError::ShuttingDown => {
                        AppError::Unavailable("服务正在关闭，无法启动新的预览构建".into())
                    }
                    sandbox::BackgroundTaskError::Busy => {
                        AppError::TooManyRequests("沙箱后台任务数已达上限，请稍后重试".into())
                    }
                });
            }
        };
    let pool = st.pool.clone();
    let config = st.config.clone();
    let runtime = st.runtime;
    let previews = st.previews.clone();
    let session_id = id.clone();
    tokio::spawn(async move {
        // 整体移入 guard，保证任务结束（含 panic）时才由 Drop 回收 building 占位。
        let mut guard = guard;
        let _background_guard = background_guard;
        // 与同会话运行 / 终端互斥，避免彼此重建容器（模拟运行时无容器，无需等待）。
        let _session_guard = if runtime == sandbox::Runtime::Simulated {
            None
        } else {
            Some(sandbox::acquire_session_lock(&session_id).await)
        };
        // 任务真正开始前复核会话仍存在，避免删除会话与排队构建竞态时重建孤儿目录。
        if repo::get_session(&pool, &session_id).await.is_err() {
            let mut map = previews.lock().unwrap_or_else(|e| e.into_inner());
            map.remove(&session_id);
            drop(map);
            guard.armed = false;
            return;
        }
        let files = match repo::list_files(&pool, &session_id).await {
            Ok(files) => files,
            Err(err) => {
                let status = preview::failed_status(
                    &session_id,
                    runtime,
                    format!("读取会话文件失败：{err}"),
                    String::new(),
                );
                preview::persist_status_async(&config, &session_id, &status).await;
                let mut map = previews.lock().unwrap_or_else(|e| e.into_inner());
                map.insert(session_id.clone(), status);
                guard.armed = false;
                drop(map);
                return;
            }
        };
        let mounted: Vec<(String, String)> = files
            .iter()
            .map(|f| (f.path.clone(), f.content.clone()))
            .collect();
        let image = sandbox::resolve_session_image(&pool, &config, &session_id).await;
        let status = preview::build_preview(&config, runtime, &session_id, &mounted, &image).await;
        // 构建期间会话被删除时清理产物并丢弃结果，不再写入已删会话的预览状态。
        if repo::get_session(&pool, &session_id).await.is_err() {
            if let Err(err) = sandbox::remove_session_workdir_async(&config, &session_id).await {
                tracing::warn!("清理已删除会话 {session_id} 的工作目录失败：{err}");
            }
            let mut map = previews.lock().unwrap_or_else(|e| e.into_inner());
            map.remove(&session_id);
            drop(map);
            guard.armed = false;
            return;
        }
        if status.status == "failed" {
            let error = status.error.as_deref().unwrap_or("未知错误");
            let summary: String = error.chars().take(500).collect();
            tracing::warn!("会话 {session_id} 预览构建失败：{summary}");
        } else {
            tracing::info!(
                "会话 {session_id} 预览构建完成：kind={} entry={}",
                status.kind,
                status.entry.as_deref().unwrap_or("")
            );
        }
        let mut map = previews.lock().unwrap_or_else(|e| e.into_inner());
        map.insert(session_id.clone(), status);
        guard.armed = false;
        drop(map);
    });
    Ok(Json(PreviewStatus::building(&id, st.runtime)))
}

/// `DELETE /api/sessions/{id}/preview`：清理预览产物与状态（不删除会话文件与容器）。
pub(super) async fn delete_preview(
    State(st): State<AppState>,
    Path(id): Path<String>,
) -> Result<axum::http::StatusCode, AppError> {
    let _ = repo::get_session(&st.pool, &id).await?;
    {
        let map = st.previews.lock().unwrap_or_else(|e| e.into_inner());
        if map
            .get(&id)
            .map(|p| p.status == "building")
            .unwrap_or(false)
        {
            return Err(AppError::Conflict("preview is still building".into()));
        }
    }
    let Some(_session_guard) = sandbox::try_acquire_session_lock(&id, Duration::from_secs(2)).await
    else {
        return Err(AppError::Conflict(
            "会话正在执行命令或预览构建，请稍后重试".into(),
        ));
    };
    {
        let map = st.previews.lock().unwrap_or_else(|e| e.into_inner());
        if map
            .get(&id)
            .map(|p| p.status == "building")
            .unwrap_or(false)
        {
            return Err(AppError::Conflict("preview is still building".into()));
        }
    }
    let root = preview::preview_root(&st.config, &id);
    let session_base = root
        .parent()
        .map(std::path::Path::to_path_buf)
        .unwrap_or_else(|| root.clone());
    let _ = tokio::task::spawn_blocking(move || {
        crate::safe_fs::remove_entry_under(&session_base, &root)
    })
    .await;
    st.previews
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .remove(&id);
    Ok(axum::http::StatusCode::NO_CONTENT)
}

/// `GET /api/sessions/{id}/preview/`：iframe 入口（等价于请求空路径）。
pub(super) async fn preview_index(State(st): State<AppState>, Path(id): Path<String>) -> Response {
    preview_response(&st, &id, "").await
}

/// `GET /api/sessions/{id}/preview/{*path}`：托管构建后的静态资源（SPA 回退、路径穿越防护）。
pub(super) async fn preview_file(
    State(st): State<AppState>,
    Path((id, path)): Path<(String, String)>,
) -> Response {
    preview_response(&st, &id, &path).await
}

async fn preview_response(st: &AppState, id: &str, requested: &str) -> Response {
    if repo::get_session(&st.pool, id).await.is_err() {
        return plain_text(axum::http::StatusCode::NOT_FOUND, "session not found");
    }
    let Some(asset) = preview::asset_for_async(&st.config, id).await else {
        return plain_text(axum::http::StatusCode::NOT_FOUND, "preview not built");
    };
    let csp = preview::preview_csp(&st.config.cors_origin);
    let rel = requested.trim_start_matches('/');
    if rel.is_empty() {
        if asset.entry == "index.html" {
            return serve_preview_file(&asset.root, &asset.root.join("index.html"), &csp).await;
        }
        let location = format!(
            "/api/sessions/{id}/preview/{}",
            preview::encode_path_for_url(&asset.entry)
        );
        return (
            axum::http::StatusCode::FOUND,
            [(axum::http::header::LOCATION, location)],
        )
            .into_response();
    }
    if rel
        .split('/')
        .any(|segment| segment == ".." || segment == ".")
        || rel.contains('\\')
    {
        return plain_text(axum::http::StatusCode::BAD_REQUEST, "invalid preview path");
    }
    let Some(target) = preview::resolve_relative_path(&asset.root, rel) else {
        return plain_text(axum::http::StatusCode::NOT_FOUND, "not found");
    };
    if let Ok(meta) = tokio::fs::metadata(&target).await {
        if meta.is_file() {
            return serve_preview_file(&asset.root, &target, &csp).await;
        }
        if meta.is_dir() {
            let index = target.join("index.html");
            let is_file = tokio::fs::metadata(&index)
                .await
                .map(|index_meta| index_meta.is_file())
                .unwrap_or(false);
            if is_file {
                return serve_preview_file(&asset.root, &index, &csp).await;
            }
        }
    }
    // SPA 回退：无扩展名的前端路由回退到入口 HTML；静态资源缺失返回 404。
    let last = rel.rsplit('/').next().unwrap_or(rel);
    if !last.contains('.') {
        let entry = preview::resolve_relative_path(&asset.root, &asset.entry)
            .unwrap_or_else(|| asset.root.join("index.html"));
        let entry_is_file = tokio::fs::metadata(&entry)
            .await
            .map(|entry_meta| entry_meta.is_file())
            .unwrap_or(false);
        if entry_is_file {
            return serve_preview_file(&asset.root, &entry, &csp).await;
        }
    }
    plain_text(axum::http::StatusCode::NOT_FOUND, "not found")
}

async fn serve_preview_file(
    root: &std::path::Path,
    target: &std::path::Path,
    csp: &str,
) -> Response {
    let (Ok(root_canon), Ok(target_canon)) = (
        tokio::fs::canonicalize(root).await,
        tokio::fs::canonicalize(target).await,
    ) else {
        return plain_text(axum::http::StatusCode::NOT_FOUND, "not found");
    };
    if !target_canon.starts_with(&root_canon) {
        return plain_text(axum::http::StatusCode::BAD_REQUEST, "invalid preview path");
    }
    let std_file = match crate::safe_fs::open_no_follow(&target_canon) {
        Ok(file) => file,
        Err(_) => return plain_text(axum::http::StatusCode::NOT_FOUND, "not found"),
    };
    let file = tokio::fs::File::from_std(std_file);
    let mime = preview::mime_for(&target_canon.to_string_lossy());
    // HTML 入口注入存储兜底脚本：响应 CSP 以 opaque origin 沙箱运行，localStorage 需内存版实现。
    // 其它静态资源直接流式回传，避免每个请求整文件读入内存。
    let body: axum::body::Body = if mime.starts_with("text/html") {
        let mut bytes = Vec::new();
        if file
            .take(MAX_PREVIEW_FILE_BYTES + 1)
            .read_to_end(&mut bytes)
            .await
            .is_err()
        {
            return plain_text(axum::http::StatusCode::NOT_FOUND, "not found");
        }
        if bytes.len() as u64 > MAX_PREVIEW_FILE_BYTES {
            return plain_text(
                axum::http::StatusCode::PAYLOAD_TOO_LARGE,
                "preview file too large",
            );
        }
        let injected = match String::from_utf8(bytes) {
            Ok(html) => preview::inject_preview_shim(&html).into_bytes(),
            Err(err) => err.into_bytes(),
        };
        injected.into()
    } else {
        match file.metadata().await {
            Ok(meta) if meta.len() > MAX_PREVIEW_FILE_BYTES => {
                return plain_text(
                    axum::http::StatusCode::PAYLOAD_TOO_LARGE,
                    "preview file too large",
                );
            }
            Err(_) => return plain_text(axum::http::StatusCode::NOT_FOUND, "not found"),
            Ok(_) => {}
        }
        axum::body::Body::from_stream(async_stream::stream! {
            let mut file = file;
            let mut buf = vec![0u8; 64 * 1024];
            let mut sent: u64 = 0;
            loop {
                match file.read(&mut buf).await {
                    Ok(0) => break,
                    Ok(n) => {
                        if sent.saturating_add(n as u64) > MAX_PREVIEW_FILE_BYTES {
                            yield Err(std::io::Error::new(
                                std::io::ErrorKind::InvalidData,
                                "preview file too large",
                            ));
                            break;
                        }
                        sent += n as u64;
                        yield Ok::<_, std::io::Error>(axum::body::Bytes::copy_from_slice(&buf[..n]));
                    }
                    Err(err) => {
                        yield Err(err);
                        break;
                    }
                }
            }
        })
    };
    let mut response = ([(axum::http::header::CONTENT_TYPE, mime)], body).into_response();
    let headers = response.headers_mut();
    headers.insert(
        axum::http::header::CACHE_CONTROL,
        axum::http::HeaderValue::from_static("no-store"),
    );
    headers.insert(
        axum::http::header::X_CONTENT_TYPE_OPTIONS,
        axum::http::HeaderValue::from_static("nosniff"),
    );
    if mime.starts_with("text/html") {
        let csp_value = axum::http::HeaderValue::from_str(csp).unwrap_or_else(|_| {
            axum::http::HeaderValue::from_static(
                "sandbox allow-scripts allow-forms allow-modals; \
                 default-src 'self' data: blob:; \
                 script-src 'self' 'unsafe-inline'; \
                 style-src 'self' 'unsafe-inline'; \
                 img-src 'self' data: blob:; \
                 font-src 'self' data:; \
                 connect-src 'self'; \
                 form-action 'none'; \
                 base-uri 'self'; \
                 object-src 'none'; \
                 frame-ancestors 'self'",
            )
        });
        headers.insert(axum::http::header::CONTENT_SECURITY_POLICY, csp_value);
        headers.insert(
            axum::http::header::REFERRER_POLICY,
            axum::http::HeaderValue::from_static("no-referrer"),
        );
    } else {
        // 预览页运行在 opaque origin：Vite 的 module script 以 CORS 模式加载，静态资源需允许跨源读取；
        // HTML 文档本身不放开 ACAO，避免被跨源页面 fetch 读取。
        headers.insert(
            axum::http::header::ACCESS_CONTROL_ALLOW_ORIGIN,
            axum::http::HeaderValue::from_static("*"),
        );
        headers.insert(
            axum::http::header::HeaderName::from_static("cross-origin-resource-policy"),
            axum::http::HeaderValue::from_static("cross-origin"),
        );
    }
    response
}

fn plain_text(status: axum::http::StatusCode, message: &'static str) -> Response {
    (
        status,
        [(
            axum::http::header::CONTENT_TYPE,
            "text/plain; charset=utf-8",
        )],
        message,
    )
        .into_response()
}
