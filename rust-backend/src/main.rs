//! AI Agent 多智能体工作台后端入口。
//!
//! 技术栈：axum（HTTP） + sqlx/SQLite（存储） + adk-rust（Agent 编排扩展点）。
//! 启动：`cp .env.example .env && cargo run`，默认监听 http://127.0.0.1:8080 。

use multiagent_backend::agents;
use multiagent_backend::build_app;
use multiagent_backend::config::Config;
use multiagent_backend::db;
use multiagent_backend::orchestrator;
use multiagent_backend::sandbox;
use multiagent_backend::state::AppState;
use std::net::SocketAddr;
use std::time::Duration;
use tracing_subscriber::EnvFilter;

#[tokio::main]
async fn main() {
    // 加载 .env（不存在也不报错）
    let _ = dotenvy::dotenv();
    tracing_subscriber::fmt()
        .with_env_filter(
            EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| EnvFilter::new("multiagent_backend=info,tower_http=info")),
        )
        .init();

    let config = Config::from_env();
    if let Err(reason) = multiagent_backend::auth::validate_config(&config) {
        eprintln!("认证配置无效: {reason}");
        std::process::exit(1);
    }

    let pool = match db::init_pool(&config).await {
        Ok(pool) => pool,
        Err(err) => {
            eprintln!("数据库初始化失败: {err:?}");
            std::process::exit(1);
        }
    };

    // 启动时回收上次进程残留的 running 会话（运行中被重启 / 崩溃导致无法收尾）。
    let recovered = multiagent_backend::orchestrator::recover_stale_running_sessions(&pool).await;
    if recovered > 0 {
        tracing::warn!("启动时回收了 {recovered} 个残留的 running 会话");
    }
    // 启动时回收上次进程残留的 running 沙箱运行记录，避免历史记录永久停留在 running。
    match multiagent_backend::repo::fail_stale_running_runs(&pool).await {
        Ok(count) if count > 0 => {
            tracing::warn!("启动时回收了 {count} 条残留的 running 运行记录");
        }
        Ok(_) => {}
        Err(err) => tracing::warn!("启动时回收残留 running 运行记录失败：{err}"),
    }
    // 启动时清理已过期的管理员登录会话。
    match multiagent_backend::auth::cleanup_expired_sessions(&pool).await {
        Ok(count) if count > 0 => tracing::info!("启动时清理了 {count} 条过期登录会话"),
        Ok(_) => {}
        Err(err) => tracing::warn!("启动时清理过期登录会话失败：{err}"),
    }
    if config.auth_enabled {
        tracing::info!(
            "管理员登录认证已启用（用户 {}，会话有效期 {} 小时）",
            config.admin_username,
            config.auth_session_ttl_hours
        );
        if config.auth_cookie_secure.is_none() {
            tracing::info!(
                "会话 Cookie 的 Secure 属性按请求是否为 HTTPS 自动判定（反向代理需透传 X-Forwarded-Proto: https，或设置 AUTH_COOKIE_SECURE=true）"
            );
        }
    } else {
        tracing::warn!(
            "管理员登录认证未启用（AUTH_ENABLED=false）；公网或共享环境部署请设置 AUTH_ENABLED=true 与 ADMIN_PASSWORD"
        );
    }

    // 编排模式切换：默认内置演示编排（不调用外部服务）；LLM_ENABLED=true 且提供 LLM_API_KEY 时，
    // 用 adk-rust 的 OpenAI 兼容客户端调用 LLM_BASE_URL 上的 /chat/completions（LLM_MODEL 指定模型）。
    let llm = if config.llm_enabled {
        match config.llm_api_key.as_deref() {
            Some(key) => match agents::build_llm_client(
                key,
                &config.llm_model,
                &config.llm_base_url,
                &config.llm_provider_name,
            ) {
                Ok(client) => {
                    tracing::info!(
                        "多智能体编排：真实模型（adk-rust OpenAI 兼容，provider={}，model={}，base_url={}）",
                        config.llm_provider_name,
                        config.llm_model,
                        config.llm_base_url
                    );
                    Some(client)
                }
                Err(err) => {
                    tracing::warn!("adk-rust OpenAI 兼容客户端构建失败，回退到演示编排：{err}");
                    None
                }
            },
            None => {
                tracing::warn!("LLM_ENABLED=true 但缺少 LLM_API_KEY，使用演示编排");
                None
            }
        }
    } else {
        None
    };
    if llm.is_none() {
        tracing::info!(
            "多智能体编排：内置演示编排（5 个角色：主控调度 / 调研 / 写作 / 编码 / 评审）"
        );
    }

    // 容器沙箱运行时检测：优先 podman，回退 docker；都不可用时回退「模拟运行」。
    let sandbox_runtime = sandbox::detect_runtime(&config).await;
    match sandbox_runtime {
        sandbox::Runtime::Simulated => {
            tracing::warn!(
                "沙箱运行时不可用（podman / docker 均未检测到），运行与终端将使用模拟模式"
            );
        }
        rt => {
            tracing::info!(
                "沙箱运行时：{}（镜像 {}，超时 {} ms，内存 {}，CPU {}）",
                rt.as_str(),
                config.sandbox_image,
                config.sandbox_timeout_ms,
                config.sandbox_memory,
                config.sandbox_cpus
            );
        }
    }

    if config.sandbox_preview_network.trim().is_empty() {
        tracing::warn!(
            "SANDBOX_PREVIEW_NETWORK 未配置：预览容器将使用运行时默认网络，可能访问内网或云元数据地址；建议配置受限网络（如 SANDBOX_PREVIEW_NETWORK=atoms-preview）"
        );
    }

    // 后台清理上次进程遗留 / 已删除会话的孤儿沙箱容器（按 workdir 隔离、限时执行，不阻塞服务启动）。
    let cleanup_pool = pool.clone();
    let cleanup_config = config.clone();
    tokio::spawn(async move {
        sandbox::cleanup_orphan_containers(&cleanup_pool, &cleanup_config, sandbox_runtime).await;
    });

    match config.frontend_dist_dir() {
        Some(dir) => tracing::info!("前端静态托管已启用：{}", dir.display()),
        None => tracing::info!(
            "未找到前端构建产物（FRONTEND_DIST={}，可先在 app/frontend 执行 pnpm run build），GET / 将返回服务信息 JSON",
            config.frontend_dist
        ),
    }

    let shutdown_pool = pool.clone();
    let state = AppState::new(pool, config.clone(), llm, sandbox_runtime);
    let app = build_app(state);

    let addr = format!("{}:{}", config.host, config.port);
    let listener = match tokio::net::TcpListener::bind(&addr).await {
        Ok(l) => l,
        Err(err) => {
            eprintln!("无法监听 {addr}: {err}");
            std::process::exit(1);
        }
    };
    tracing::info!("multiagent-backend 已启动: http://{addr} （API 前缀 /api）");

    // 通过 ConnectInfo 提供真实客户端地址（速率限制按 IP 计数；未启用限流时无影响）。
    let service = app.into_make_service_with_connect_info::<SocketAddr>();
    if let Err(err) = axum::serve(listener, service)
        .with_graceful_shutdown(shutdown_signal(shutdown_pool))
        .await
    {
        eprintln!("服务异常退出: {err}");
    }
}

async fn shutdown_signal(shutdown_pool: sqlx::SqlitePool) {
    let ctrl_c = async {
        let _ = tokio::signal::ctrl_c().await;
    };

    #[cfg(unix)]
    let terminate = async {
        match tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()) {
            Ok(mut sig) => {
                sig.recv().await;
            }
            Err(_) => std::future::pending::<()>().await,
        }
    };

    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();

    tokio::select! {
        _ = ctrl_c => {},
        _ = terminate => {},
    }
    // 兜底看门狗先启动：即使后续数据库回收或 SSE 排空卡住，进程退出仍有硬上限。
    tokio::spawn(async {
        tokio::time::sleep(Duration::from_secs(30)).await;
        tracing::warn!("优雅退出超时（已等待 30 秒），强制结束进程");
        std::process::exit(0);
    });
    let active = orchestrator::cancel_all_active_runs();
    // 关闭沙箱后台任务闸门：等待窗口内到达的新 run / terminal / 预览请求会被拒绝。
    sandbox::begin_background_shutdown();
    if active > 0 {
        tracing::info!("收到退出信号，正在取消 {active} 个协作运行并等待收尾…");
    } else {
        tracing::info!("收到退出信号，正在关闭服务…");
    }
    if !orchestrator::wait_for_all_active_runs(Duration::from_secs(5)).await {
        tracing::warn!("仍有协作运行未在 5 秒内退出，继续关闭服务");
    }
    // 等待独立的沙箱后台执行任务（run / terminal / 预览构建）收尾；超时则回收仍为 running 的记录。
    if !sandbox::wait_for_background_tasks(Duration::from_secs(10)).await {
        tracing::warn!("仍有沙箱后台任务未在 10 秒内退出，继续关闭服务");
        match tokio::time::timeout(
            Duration::from_secs(5),
            multiagent_backend::repo::fail_stale_running_runs(&shutdown_pool),
        )
        .await
        {
            Ok(Ok(count)) if count > 0 => {
                tracing::warn!("退出超时，已将 {count} 条残留的 running 运行记录标记为 failed");
            }
            Ok(Ok(_)) => {}
            Ok(Err(err)) => tracing::warn!("退出超时，回收残留 running 运行记录失败：{err}"),
            Err(_) => tracing::warn!("退出超时，回收残留 running 运行记录超时"),
        }
    }
}
