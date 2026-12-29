mod attachments;
mod collab;
mod metrics;
mod preview;
mod projects;
mod records;
mod runtime;
mod settings;
mod usage;
mod workspace;

use axum::Router;
use axum::extract::DefaultBodyLimit;
use axum::routing::{get, patch, post, put};

use crate::auth::{auth_login, auth_logout, auth_session};
use crate::config::Config;
use crate::state::AppState;

use self::attachments::{
    delete_attachment, download_attachment, list_attachments, upload_attachment,
};
use self::collab::{
    agui_attach_session, agui_stream_session, answer_question, interrupt_session, stream_session,
    stream_session_get,
};
use self::metrics::metrics;
use self::preview::{delete_preview, get_preview, preview_file, preview_index, start_preview};
use self::projects::{
    create_project, create_session, delete_project, delete_session, fork_session,
    generate_session_title, get_project, get_session, list_agents, list_project_sessions,
    list_projects, list_sessions, update_project, update_session,
};
use self::records::{
    create_file, create_message, create_task, delete_file, delete_message, delete_step,
    delete_task, get_file, get_file_version, list_file_versions, list_files, list_messages,
    list_steps, list_tasks, rename_file, rollback_file, search, update_file, update_message,
    update_task,
};
use self::runtime::{
    health, health_live, list_runs, run_session_artifact, runtime_config, terminal_command,
};
use self::settings::{list_agent_prompts, reset_agent_prompt, update_agent_prompt};
use self::usage::{get_global_usage, get_session_usage};
use self::workspace::{
    create_checkpoint, decide_write_approval, delete_checkpoint, get_checkpoint, get_exec_policy,
    get_write_approval, get_write_policy, list_all_write_approvals, list_checkpoints,
    list_write_approvals, restore_checkpoint, update_exec_policy, update_write_policy,
};

/// `/api` 下的全部路由。`config` 用于按 `ATTACHMENT_MAX_BYTES` 设置上传请求体上限。
pub fn api_router(config: &Config) -> Router<AppState> {
    // multipart 请求体比文件本身多出边界与头开销，预留 1 MiB 余量；单文件真实大小在处理器内继续精确校验。
    // `ATTACHMENT_MAX_BYTES=0` 表示不限制单文件大小，路由请求体硬上限放宽到 256 MiB。
    const MAX_ATTACHMENT_BODY_BYTES: usize = 256 * 1024 * 1024;
    let attachment_body_limit = if config.attachment_max_bytes == 0 {
        MAX_ATTACHMENT_BODY_BYTES
    } else {
        (config.attachment_max_bytes as usize)
            .saturating_add(1024 * 1024)
            .clamp(1024 * 1024, MAX_ATTACHMENT_BODY_BYTES)
    };
    Router::new()
        .route("/health", get(health))
        .route("/health/live", get(health_live))
        // 运行指标（受鉴权保护，不加入公开白名单）
        .route("/metrics", get(metrics))
        // 跨会话搜索（受鉴权保护，不加入公开白名单）
        .route("/search", get(search))
        .route("/agents", get(list_agents))
        // 运行时配置：前端启动时读取（AGUI_ENDPOINT 留空表示使用本地 mock 数据源）
        .route("/config", get(runtime_config))
        // 单管理员登录：登录（限流）/ 会话状态 / 退出
        .route(
            "/auth/login",
            post(auth_login).layer(DefaultBodyLimit::max(8 * 1024)),
        )
        .route("/auth/session", get(auth_session))
        .route("/auth/logout", post(auth_logout))
        // 平台系统配置：可编辑的各 Agent 角色系统提示词
        .route("/settings/agent-prompts", get(list_agent_prompts))
        .route(
            "/settings/agent-prompts/{id}",
            put(update_agent_prompt).delete(reset_agent_prompt),
        )
        // Projects
        .route("/projects", get(list_projects).post(create_project))
        .route(
            "/projects/{id}",
            get(get_project)
                .patch(update_project)
                .delete(delete_project),
        )
        .route("/projects/{id}/sessions", get(list_project_sessions))
        // Sessions
        .route("/sessions", get(list_sessions).post(create_session))
        .route(
            "/sessions/{id}",
            get(get_session)
                .patch(update_session)
                .delete(delete_session),
        )
        // 会话标题生成（首条用户消息：≤10 词直接取消息，>10 词调用模型总结，失败回退本地规则）
        .route("/sessions/{id}/title", post(generate_session_title))
        // 会话分叉（可选按消息截断 / 按快照文件恢复），返回新会话
        .route("/sessions/{id}/fork", post(fork_session))
        // Session attachments: upload (multipart/form-data, field `file`) / list / download / delete
        .route(
            "/sessions/{id}/attachments",
            get(list_attachments)
                .post(upload_attachment)
                .layer(DefaultBodyLimit::max(attachment_body_limit)),
        )
        .route(
            "/sessions/{id}/attachments/{aid}/download",
            get(download_attachment),
        )
        .route(
            "/sessions/{id}/attachments/{aid}",
            axum::routing::delete(delete_attachment),
        )
        // 中断正在进行的运行并立即回收会话状态（允许随后立即发送新消息）
        .route("/sessions/{id}/interrupt", post(interrupt_session))
        // Streaming run (SSE): POST with JSON body, or GET with ?prompt=
        .route(
            "/sessions/{id}/stream",
            post(stream_session).get(stream_session_get),
        )
        // AG-UI 协议端点（SSE）：POST 发起一轮协作；GET 重连到进行中的运行并重放 / 续听事件流
        .route(
            "/ag-ui/sessions/{id}/stream",
            post(agui_stream_session).get(agui_attach_session),
        )
        // Messages
        .route(
            "/sessions/{id}/messages",
            get(list_messages).post(create_message),
        )
        .route(
            "/messages/{id}",
            patch(update_message).delete(delete_message),
        )
        // 回答提问卡片（等待中的 kind=question 消息）
        .route("/messages/{id}/answer", post(answer_question))
        // Tasks
        .route("/sessions/{id}/tasks", get(list_tasks).post(create_task))
        .route("/tasks/{id}", patch(update_task).delete(delete_task))
        // Files
        .route(
            "/sessions/{id}/files",
            get(list_files)
                .post(create_file)
                // 创建文件正文上限 50 万字符（多字节 UTF-8 + JSON 转义可能超过默认 2MB 限制）。
                .layer(DefaultBodyLimit::max(4 * 1024 * 1024)),
        )
        .route(
            "/files/{id}",
            get(get_file)
                .patch(update_file)
                .delete(delete_file)
                // 手动编辑正文上限 50 万字符（多字节 UTF-8 + JSON 转义可能超过默认 2MB 限制）。
                .layer(DefaultBodyLimit::max(4 * 1024 * 1024)),
        )
        // 文件版本历史：列表 / 指定版本正文 / 回滚（回滚会追加新版本，非破坏性）
        .route("/files/{id}/versions", get(list_file_versions))
        .route("/files/{id}/versions/{version}", get(get_file_version))
        .route("/files/{id}/rollback", post(rollback_file))
        .route("/files/{id}/rename", post(rename_file))
        // Session workspace checkpoints: list / create manual / detail / restore / delete
        .route(
            "/sessions/{id}/checkpoints",
            get(list_checkpoints).post(create_checkpoint),
        )
        .route(
            "/sessions/{id}/checkpoints/{cid}",
            get(get_checkpoint).delete(delete_checkpoint),
        )
        .route(
            "/sessions/{id}/checkpoints/{cid}/restore",
            post(restore_checkpoint),
        )
        // Session write-approval policy: auto (default) | ask
        .route(
            "/sessions/{id}/write-policy",
            get(get_write_policy).put(update_write_policy),
        )
        // Write approvals: audit list / single record / submit decision
        .route("/approvals", get(list_all_write_approvals))
        .route("/sessions/{id}/approvals", get(list_write_approvals))
        .route(
            "/approvals/{id}",
            get(get_write_approval).post(decide_write_approval),
        )
        // Session command-execution approval policy: auto (default) | ask
        .route(
            "/sessions/{id}/exec-policy",
            get(get_exec_policy).put(update_exec_policy),
        )
        // Model usage statistics: per-session summary / global summary
        .route("/sessions/{id}/usage", get(get_session_usage))
        .route("/usage", get(get_global_usage))
        // Process steps
        .route("/sessions/{id}/steps", get(list_steps))
        .route("/steps/{id}", axum::routing::delete(delete_step))
        // Sandbox runs (SSE streaming) + run history
        .route("/sessions/{id}/runs", get(list_runs))
        .route("/sessions/{id}/run", post(run_session_artifact))
        // Interactive terminal (SSE streaming; POST a command and read output frames)
        .route("/sessions/{id}/terminal", post(terminal_command))
        // Static preview (route A): build / status / cleanup + same-origin static hosting
        .route(
            "/sessions/{id}/preview",
            get(get_preview).post(start_preview).delete(delete_preview),
        )
        .route("/sessions/{id}/preview/", get(preview_index))
        .route("/sessions/{id}/preview/{*path}", get(preview_file))
}
