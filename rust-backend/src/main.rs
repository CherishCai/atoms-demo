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
        .with_graceful_shutdown(shutdown_signal())
        .await
    {
        eprintln!("服务异常退出: {err}");
    }
}

async fn shutdown_signal() {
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
    let active = orchestrator::cancel_all_active_runs();
    if active > 0 {
        tracing::info!("收到退出信号，正在取消 {active} 个协作运行并等待收尾…");
    } else {
        tracing::info!("收到退出信号，正在关闭服务…");
    }
    if !orchestrator::wait_for_all_active_runs(Duration::from_secs(5)).await {
        tracing::warn!("仍有协作运行未在 5 秒内退出，继续关闭服务");
    }
    // 兜底：收到退出信号后若仍有 SSE 长连接未关闭，再等待 10 秒强制退出，避免 graceful shutdown 无限挂起。
    tokio::spawn(async {
        tokio::time::sleep(Duration::from_secs(10)).await;
        tracing::warn!("优雅退出超时（共约 15 秒），强制结束进程");
        std::process::exit(0);
    });
}
