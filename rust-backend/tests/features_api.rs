//! 后端功能 A 集成测试：项目规范（instructions）持久化与提示词注入、
//! 文件重命名 API、按角色模型路由（真实模型 FakeLlm 捕获请求 model / system）。

mod common;

use std::sync::{Arc, Mutex};

use adk_rust::prelude::{Content, Llm, LlmRequest, LlmResponse};
use axum::http::{Method, StatusCode};
use common::*;
use multiagent_backend::build_app;
use multiagent_backend::sandbox::Runtime;
use multiagent_backend::state::AppState;
use serde_json::{Value, json};

fn text_response(text: &str) -> LlmResponse {
    LlmResponse {
        content: Some(Content::new("model").with_text(text)),
        partial: false,
        turn_complete: true,
        ..Default::default()
    }
}

fn role_text(req: &LlmRequest, role: &str) -> String {
    req.contents
        .iter()
        .filter(|c| c.role == role)
        .flat_map(|c| c.parts.iter())
        .filter_map(|p| p.text())
        .collect::<Vec<_>>()
        .join("\n")
}

fn fake_plan_json() -> String {
    json!({
        "tasks": [
            {
                "agent": "research",
                "title": "调研待办需求",
                "description": "梳理命令行待办工具的功能与持久化方案",
                "deliverable": { "path": "docs/research.md", "summary": "调研结论" }
            },
            {
                "agent": "writer",
                "title": "编写使用说明",
                "description": "整理命令用法与示例",
                "deliverable": { "path": "docs/usage.md", "summary": "使用文档" }
            },
            {
                "agent": "coder",
                "title": "实现待办脚本",
                "description": "用标准库实现 add / done / list",
                "deliverable": { "path": "scripts/todo.py", "summary": "命令行待办事项管理器" }
            },
            {
                "agent": "reviewer",
                "title": "评审待办脚本",
                "description": "检查边界情况并给出改进建议",
                "deliverable": { "path": "docs/review.md", "summary": "评审意见" }
            }
        ]
    })
    .to_string()
}

#[derive(Debug, Clone)]
struct CapturedRequest {
    model: String,
    system: String,
    user: String,
}

struct CapturingLlm {
    requests: Mutex<Vec<CapturedRequest>>,
}

impl CapturingLlm {
    fn new() -> Self {
        Self {
            requests: Mutex::new(Vec::new()),
        }
    }

    fn requests(&self) -> Vec<CapturedRequest> {
        self.requests
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }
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
        let system = role_text(&req, "system");
        let user = role_text(&req, "user");
        self.requests
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .push(CapturedRequest {
                model: req.model.clone(),
                system: system.clone(),
                user,
            });
        let text = if system.contains("【需求澄清阶段】") {
            "可以开始拆解。".to_string()
        } else if system.contains("只输出一个 JSON 对象") {
            fake_plan_json()
        } else if system.contains("【评审后的修复决策】") {
            r#"{"action":"fix","note":"按默认修复"}"#.to_string()
        } else if system.contains("你当前负责产出文件") {
            "// FakeLlm 生成的占位文件内容\n".to_string()
        } else {
            "（FakeLlm）阶段输出完成。".to_string()
        };
        let stream = futures_util::stream::iter(vec![Ok(text_response(&text))]);
        Ok(Box::pin(stream))
    }
}

async fn new_llm_app(
    mut config: multiagent_backend::config::Config,
) -> (TestApp, Arc<CapturingLlm>) {
    config.llm_enabled = true;
    let pool = test_pool().await;
    let fake = Arc::new(CapturingLlm::new());
    let llm: Arc<dyn Llm> = fake.clone();
    let state = AppState::new(pool.clone(), config, Some(llm), Runtime::Simulated);
    (
        TestApp {
            app: build_app(state),
            pool,
        },
        fake,
    )
}

async fn create_project_and_session(app: &axum::Router) -> (String, String) {
    let (status, _, body) = send(
        app,
        req_json(
            Method::POST,
            "/api/projects",
            &json!({ "name": "项目", "description": "描述" }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let project = parse_json(&body);
    let pid = str_field(&project, "id");
    let (status, _, body) = send(
        app,
        req_json(
            Method::POST,
            "/api/sessions",
            &json!({ "project_id": pid, "title": "会话" }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let session = parse_json(&body);
    (pid, str_field(&session, "id"))
}

#[tokio::test]
async fn project_instructions_persist_trim_update_and_enforce_limit() {
    let t = new_app().await;

    // 创建时带项目规范：保存前 trim
    let (status, _, body) = send(
        &t.app,
        req_json(
            Method::POST,
            "/api/projects",
            &json!({
                "name": "规范项目",
                "description": "描述",
                "instructions": "  统一使用中文回复，并先补充测试。  "
            }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let project = parse_json(&body);
    let pid = str_field(&project, "id");
    assert_eq!(project["instructions"], "统一使用中文回复，并先补充测试。");

    // GET 返回 instructions
    let (status, _, body) = send(&t.app, req_get(&format!("/api/projects/{pid}"))).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        parse_json(&body)["instructions"],
        "统一使用中文回复，并先补充测试。"
    );

    // 更新 instructions（trim）并保留其它字段
    let (status, _, body) = send(
        &t.app,
        req_json(
            Method::PATCH,
            &format!("/api/projects/{pid}"),
            &json!({ "instructions": "  新规范：命名统一 snake_case  " }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let updated = parse_json(&body);
    assert_eq!(updated["name"], "规范项目");
    assert_eq!(updated["description"], "描述");
    assert_eq!(updated["instructions"], "新规范：命名统一 snake_case");

    // 未提供 instructions 时保持原值
    let (status, _, body) = send(
        &t.app,
        req_json(
            Method::PATCH,
            &format!("/api/projects/{pid}"),
            &json!({ "name": "改名项目" }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        parse_json(&body)["instructions"],
        "新规范：命名统一 snake_case"
    );

    // 显式空串清空
    let (status, _, body) = send(
        &t.app,
        req_json(
            Method::PATCH,
            &format!("/api/projects/{pid}"),
            &json!({ "instructions": "  " }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(parse_json(&body)["instructions"], "");

    // 缺省 instructions 的新项目返回空串
    let (status, _, body) = send(
        &t.app,
        req_json(Method::POST, "/api/projects", &json!({ "name": "无规范" })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let plain = parse_json(&body);
    assert_eq!(plain["instructions"], "");
    let plain_id = str_field(&plain, "id");

    // 边界：8000 字符允许，8001 字符拒绝（创建与更新均返回 400）
    let max_len = "规".repeat(8000);
    let (status, _, body) = send(
        &t.app,
        req_json(
            Method::POST,
            "/api/projects",
            &json!({ "name": "边界项目", "instructions": max_len }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    assert_eq!(parse_json(&body)["instructions"], max_len);

    let too_long = "规".repeat(8001);
    let (status, _, body) = send(
        &t.app,
        req_json(
            Method::POST,
            "/api/projects",
            &json!({ "name": "超限项目", "instructions": too_long }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(parse_json(&body)["error"]["code"], "bad_request");

    let (status, _, body) = send(
        &t.app,
        req_json(
            Method::PATCH,
            &format!("/api/projects/{pid}"),
            &json!({ "instructions": too_long }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(parse_json(&body)["error"]["code"], "bad_request");

    // 兼容存量项目：直接插入旧列集合（不写 instructions）时默认空串
    sqlx::query(
        "INSERT INTO projects (id, name, description, created_at, updated_at) VALUES ('prj_legacy', '旧项目', '', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')",
    )
    .execute(&t.pool)
    .await
    .expect("insert legacy project");
    let (status, _, body) = send(&t.app, req_get("/api/projects/prj_legacy")).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(parse_json(&body)["instructions"], "");

    // 未知项目 404
    let (status, _, _) = send(&t.app, req_get("/api/projects/prj_missing")).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let _ = plain_id;
}

async fn create_file(
    app: &axum::Router,
    sid: &str,
    name: &str,
    path: &str,
    content: &str,
) -> String {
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
    let file = parse_json(&body);
    str_field(&file, "id")
}

#[tokio::test]
async fn rename_file_updates_metadata_keeps_content_and_versions() {
    let t = new_app().await;
    let (_, sid) = create_project_and_session(&t.app).await;
    let fid = create_file(&t.app, &sid, "report.md", "docs/report.md", "# 原始内容\n").await;

    // 仅给 name：保持原目录并推断语言
    let (status, _, body) = send(
        &t.app,
        req_json(
            Method::POST,
            &format!("/api/files/{fid}/rename"),
            &json!({ "name": "  summary.rs  " }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let renamed = parse_json(&body);
    assert_eq!(renamed["id"], fid);
    assert_eq!(renamed["name"], "summary.rs");
    assert_eq!(renamed["path"], "docs/summary.rs");
    assert_eq!(renamed["language"], "rust");
    assert_eq!(renamed["content"], "# 原始内容\n");

    // 仅给 path：文件名取路径末段
    let (status, _, body) = send(
        &t.app,
        req_json(
            Method::POST,
            &format!("/api/files/{fid}/rename"),
            &json!({ "path": "  notes/guide.py  " }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let renamed = parse_json(&body);
    assert_eq!(renamed["name"], "guide.py");
    assert_eq!(renamed["path"], "notes/guide.py");
    assert_eq!(renamed["language"], "python");
    assert_eq!(renamed["content"], "# 原始内容\n");

    // 同时给出 name 与 path
    let (status, _, body) = send(
        &t.app,
        req_json(
            Method::POST,
            &format!("/api/files/{fid}/rename"),
            &json!({ "name": "final.json", "path": "config/final.json" }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let renamed = parse_json(&body);
    assert_eq!(renamed["name"], "final.json");
    assert_eq!(renamed["path"], "config/final.json");
    assert_eq!(renamed["language"], "json");

    // 正文与版本历史不变（创建时仅一条版本）
    let (status, _, body) = send(&t.app, req_get(&format!("/api/files/{fid}"))).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(parse_json(&body)["content"], "# 原始内容\n");
    let (status, _, body) = send(&t.app, req_get(&format!("/api/files/{fid}/versions"))).await;
    assert_eq!(status, StatusCode::OK);
    let versions = parse_json(&body);
    assert_eq!(versions.as_array().unwrap().len(), 1);
    assert_eq!(versions[0]["size_bytes"], "# 原始内容\n".len() as i64);
}

#[tokio::test]
async fn rename_file_rejects_invalid_payloads_and_paths() {
    let t = new_app().await;
    let (_, sid) = create_project_and_session(&t.app).await;
    let fid = create_file(&t.app, &sid, "a.md", "docs/a.md", "hi").await;

    let invalid_bodies: Vec<Value> = vec![
        json!({}),
        json!({ "name": "   " }),
        json!({ "path": "  " }),
        json!({ "path": "/etc/passwd" }),
        json!({ "path": "docs/../b.md" }),
        json!({ "path": "../b.md" }),
        json!({ "path": "C:\\evil\\a.md" }),
        json!({ "path": "C:/evil/a.md" }),
        json!({ "path": "docs/a\u{0007}b.md" }),
        json!({ "name": "sub/b.md" }),
        json!({ "name": ".." }),
    ];
    for body in invalid_bodies {
        let (status, _, resp) = send(
            &t.app,
            req_json(Method::POST, &format!("/api/files/{fid}/rename"), &body),
        )
        .await;
        assert_eq!(
            status,
            StatusCode::BAD_REQUEST,
            "payload should be rejected: {body}"
        );
        assert_eq!(parse_json(&resp)["error"]["code"], "bad_request");
    }

    // 校验失败不改动原文件
    let (status, _, body) = send(&t.app, req_get(&format!("/api/files/{fid}"))).await;
    assert_eq!(status, StatusCode::OK);
    let file = parse_json(&body);
    assert_eq!(file["name"], "a.md");
    assert_eq!(file["path"], "docs/a.md");
}

#[tokio::test]
async fn rename_file_conflict_returns_409_and_missing_returns_404() {
    let t = new_app().await;
    let (_, sid) = create_project_and_session(&t.app).await;
    let first = create_file(&t.app, &sid, "a.md", "docs/a.md", "first").await;
    let _second = create_file(&t.app, &sid, "b.md", "docs/b.md", "second").await;

    // 与同会话其它活跃文件路径冲突 → 409
    let (status, _, body) = send(
        &t.app,
        req_json(
            Method::POST,
            &format!("/api/files/{first}/rename"),
            &json!({ "path": "docs/b.md" }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert_eq!(parse_json(&body)["error"]["code"], "conflict");

    // 重命名为自身路径不算冲突
    let (status, _, body) = send(
        &t.app,
        req_json(
            Method::POST,
            &format!("/api/files/{first}/rename"),
            &json!({ "path": "docs/a.md" }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(parse_json(&body)["path"], "docs/a.md");

    // 文件不存在 → 404
    let (status, _, body) = send(
        &t.app,
        req_json(
            Method::POST,
            "/api/files/fil_missing/rename",
            &json!({ "name": "x.md" }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(parse_json(&body)["error"]["code"], "not_found");
}

const PROJECT_INSTRUCTIONS: &str =
    "项目规范：所有回复使用中文，先写测试再实现，命名统一 snake_case。";

#[tokio::test]
async fn project_instructions_are_injected_into_model_prompts() {
    let (app, fake) = new_llm_app(test_config()).await;

    let (status, _, body) = send(
        &app.app,
        req_json(
            Method::POST,
            "/api/projects",
            &json!({ "name": "规范项目", "instructions": PROJECT_INSTRUCTIONS }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let project = parse_json(&body);
    let pid = str_field(&project, "id");

    // 通过 PATCH 更新项目规范，验证更新后的内容注入模型请求
    let (status, _, body) = send(
        &app.app,
        req_json(
            Method::PATCH,
            &format!("/api/projects/{pid}"),
            &json!({ "instructions": format!("  {PROJECT_INSTRUCTIONS}  ") }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(parse_json(&body)["instructions"], PROJECT_INSTRUCTIONS);

    let (status, _, body) = send(
        &app.app,
        req_json(
            Method::POST,
            "/api/sessions",
            &json!({ "project_id": pid, "title": "规范注入" }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let sid = str_field(&parse_json(&body), "id");

    let (status, _, _) = send(
        &app.app,
        req_json(
            Method::POST,
            &format!("/api/sessions/{sid}/stream"),
            &json!({ "prompt": "做一个待办工具" }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    let captured = fake.requests();
    assert!(!captured.is_empty(), "model should have been called");
    for req in &captured {
        assert!(
            req.system.contains("【项目规范】"),
            "system prompt missing project instructions header: {}",
            req.system
        );
        assert!(
            req.system.contains(PROJECT_INSTRUCTIONS),
            "system prompt missing project instructions body: {}",
            req.system
        );
    }
    // 至少覆盖主控拆解/子 Agent 阶段/文件生成等编排调用
    assert!(
        captured
            .iter()
            .any(|req| req.system.contains("你是主控调度 Agent")),
        "lead prompts should be captured"
    );
    assert!(
        captured
            .iter()
            .any(|req| req.system.contains("你是调研 Agent")),
        "research prompts should be captured"
    );
    assert!(
        captured
            .iter()
            .any(|req| req.system.contains("你是编码 Agent")),
        "coder prompts should be captured"
    );
}

#[tokio::test]
async fn role_models_route_model_field_per_agent_role() {
    let mut config = test_config();
    config.llm_model = "main-model".to_string();
    config
        .llm_role_models
        .insert("lead".into(), "lead-model".into());
    config
        .llm_role_models
        .insert("research".into(), "research-model".into());
    config
        .llm_role_models
        .insert("writer".into(), "writer-model".into());
    config
        .llm_role_models
        .insert("coder".into(), "coder-model".into());
    config
        .llm_role_models
        .insert("reviewer".into(), "reviewer-model".into());
    let (app, fake) = new_llm_app(config).await;

    let (status, _, body) = send(
        &app.app,
        req_json(
            Method::POST,
            "/api/projects",
            &json!({ "name": "角色模型", "instructions": PROJECT_INSTRUCTIONS }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let pid = str_field(&parse_json(&body), "id");
    let (status, _, body) = send(
        &app.app,
        req_json(
            Method::POST,
            "/api/sessions",
            &json!({ "project_id": pid, "title": "角色模型路由" }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let sid = str_field(&parse_json(&body), "id");

    let (status, _, _) = send(
        &app.app,
        req_json(
            Method::POST,
            &format!("/api/sessions/{sid}/stream"),
            &json!({ "prompt": "做一个待办工具" }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    let captured = fake.requests();
    // 每个角色（首轮阶段、文件生成、修复复检、追问主控）都使用对应角色模型
    for (marker, expected_model) in [
        ("你是调研 Agent", "research-model"),
        ("你是写作 Agent", "writer-model"),
        ("你是编码 Agent", "coder-model"),
        ("你是评审 Agent", "reviewer-model"),
    ] {
        let matching: Vec<_> = captured
            .iter()
            .filter(|req| req.system.contains(marker))
            .collect();
        assert!(
            !matching.is_empty(),
            "no captured request matched role marker: {marker}"
        );
        for req in matching {
            assert_eq!(
                req.model, expected_model,
                "role marker {marker} used unexpected model; system={}",
                req.system
            );
        }
    }

    // 规划使用主模型
    let plan_requests: Vec<_> = captured
        .iter()
        .filter(|req| req.system.contains("【任务规划】"))
        .collect();
    assert!(!plan_requests.is_empty(), "plan request should be captured");
    assert!(
        plan_requests.iter().all(|req| req.model == "main-model"),
        "planning should keep primary model"
    );

    // 澄清与评审后决策使用 lead 模型
    let clarify: Vec<_> = captured
        .iter()
        .filter(|req| req.system.contains("【需求澄清阶段】"))
        .collect();
    assert!(!clarify.is_empty(), "clarify request should be captured");
    assert!(clarify.iter().all(|req| req.model == "lead-model"));

    let decision: Vec<_> = captured
        .iter()
        .filter(|req| req.system.contains("【评审后的修复决策】"))
        .collect();
    assert!(!decision.is_empty(), "decision request should be captured");
    assert!(decision.iter().all(|req| req.model == "lead-model"));

    // 汇总回复由主控输出，使用 lead 模型
    let summary: Vec<_> = captured
        .iter()
        .filter(|req| req.user.contains("「汇总回复」阶段"))
        .collect();
    assert!(!summary.is_empty(), "summary request should be captured");
    assert!(summary.iter().all(|req| req.model == "lead-model"));

    // 修复 / 复检阶段分别使用 coder / reviewer 模型
    let fix: Vec<_> = captured
        .iter()
        .filter(|req| {
            req.system
                .contains("你现在作为编码 Agent 修复评审提出的问题")
        })
        .collect();
    assert!(!fix.is_empty(), "fix request should be captured");
    assert!(fix.iter().all(|req| req.model == "coder-model"));

    let recheck: Vec<_> = captured
        .iter()
        .filter(|req| {
            req.system
                .contains("你现在作为评审 Agent 复检编码 Agent 的修复结果")
        })
        .collect();
    assert!(!recheck.is_empty(), "recheck request should be captured");
    assert!(recheck.iter().all(|req| req.model == "reviewer-model"));
}
