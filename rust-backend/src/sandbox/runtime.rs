//! 沙箱运行时选择与镜像解析：运行时检测、前端需求识别与镜像回退。
//!
//! 说明：从 `sandbox.rs` 拆出，保留原有实现与行为不变。

use std::process::Stdio;

use tokio::process::Command;

use crate::config::Config;

/// 实际选用的沙箱运行时。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Runtime {
    Podman,
    Docker,
    Simulated,
}

impl Runtime {
    pub fn as_str(&self) -> &'static str {
        match self {
            Runtime::Podman => "podman",
            Runtime::Docker => "docker",
            Runtime::Simulated => "simulated",
        }
    }
}

/// 检测可用运行时：`auto` 优先 podman，回退 docker；`none` 或未启用沙箱 → 模拟。
pub async fn detect_runtime(config: &Config) -> Runtime {
    if !config.sandbox_enabled {
        return Runtime::Simulated;
    }
    let pref = config.sandbox_runtime.trim().to_ascii_lowercase();
    let mut order: Vec<Runtime> = Vec::new();
    match pref.as_str() {
        "podman" => order.push(Runtime::Podman),
        "docker" => order.push(Runtime::Docker),
        "none" | "simulated" => return Runtime::Simulated,
        _ => {
            order.push(Runtime::Podman);
            order.push(Runtime::Docker);
        }
    }
    for rt in order {
        let bin = rt.as_str();
        let ok = Command::new(bin)
            .arg("version")
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .await
            .map(|s| s.success())
            .unwrap_or(false);
        if ok {
            return rt;
        }
    }
    Runtime::Simulated
}

/// 前端需求关键词（小写匹配）：命中后沙箱选用 Node 镜像，便于直接运行前端 / Node 产物。
const FRONTEND_KEYWORDS: &[&str] = &[
    "前端",
    "react",
    "vue",
    "angular",
    "svelte",
    "页面",
    "界面",
    "组件",
    "网页",
    "小程序",
    "node",
    "nodejs",
    "javascript",
    "typescript",
    "html",
    "css",
    "vite",
    "next.js",
    "nuxt",
];

/// 判断需求是否为前端方向（演示级关键词匹配，与演示编排共用）。
pub fn is_frontend_prompt(prompt: &str) -> bool {
    let kw = prompt.to_lowercase();
    FRONTEND_KEYWORDS.iter().any(|keyword| kw.contains(keyword))
}

/// 按需求选择沙箱镜像：前端需求使用 `SANDBOX_IMAGE_NODE`，其余使用默认 `SANDBOX_IMAGE`。
pub fn image_for_prompt<'a>(config: &'a Config, prompt: &str) -> &'a str {
    let node_image = config.sandbox_image_node.trim();
    if !node_image.is_empty() && is_frontend_prompt(prompt) {
        node_image
    } else {
        config.sandbox_image.as_str()
    }
}

/// 读取会话首条用户消息判断需求方向，返回本会话应使用的沙箱镜像。
pub async fn resolve_session_image(
    pool: &sqlx::SqlitePool,
    config: &Config,
    session_id: &str,
) -> String {
    let prompt = crate::repo::list_messages(pool, session_id)
        .await
        .ok()
        .and_then(|messages| {
            messages
                .into_iter()
                .find(|message| message.role == "user")
                .map(|message| message.content)
        })
        .unwrap_or_default();
    image_for_prompt(config, &prompt).to_string()
}
