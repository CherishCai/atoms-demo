//! 平台系统配置：Agent 系统提示词 REST 接口与编排解析集成测试（内存 SQLite）。

mod common;

use axum::http::{Method, StatusCode};
use common::*;
use multiagent_backend::agents;
use multiagent_backend::build_app;
use multiagent_backend::config::Config;
use multiagent_backend::sandbox::Runtime;
use multiagent_backend::state::AppState;
use serde_json::{Value, json};

fn find_prompt<'a>(list: &'a Value, id: &str) -> &'a Value {
    list.as_array()
        .expect("prompts array")
        .iter()
        .find(|item| item["id"] == id)
        .unwrap_or_else(|| panic!("missing prompt `{id}` in {list}"))
}

#[tokio::test]
async fn list_agent_prompts_returns_defaults_for_five_roles() {
    let t = new_app().await;
    let (status, _, body) = send(&t.app, req_get("/api/settings/agent-prompts")).await;
    assert_eq!(status, StatusCode::OK);
    let list = parse_json(&body);
    let items = list.as_array().expect("prompts array");
    assert_eq!(items.len(), 5);

    let ids: Vec<&str> = items.iter().map(|p| p["id"].as_str().unwrap()).collect();
    assert_eq!(ids, vec!["lead", "research", "writer", "coder", "reviewer"]);

    let lead = find_prompt(&list, "lead");
    assert_eq!(lead["name"], "主控调度");
    assert_eq!(lead["role"], "Lead Orchestrator");
    assert!(!lead["description"].as_str().unwrap().is_empty());
    assert_eq!(lead["prompt"], lead["default_prompt"]);
    assert!(
        lead["default_prompt"]
            .as_str()
            .unwrap()
            .contains("你是主控调度 Agent")
    );
    assert_eq!(lead["customized"], false);
    assert!(lead["updated_at"].is_null());

    for item in items {
        assert_eq!(item["prompt"], item["default_prompt"], "item={item}");
        assert_eq!(item["customized"], false, "item={item}");
        assert!(item["updated_at"].is_null(), "item={item}");
    }
}

#[tokio::test]
async fn update_and_reset_agent_prompt_round_trip_and_persist() {
    let t = new_app().await;
    let default_lead = agents::instruction_for("lead").to_string();

    // 保存自定义提示词（首尾空白会被裁剪）
    let (status, _, body) = send(
        &t.app,
        req_json(
            Method::PUT,
            "/api/settings/agent-prompts/lead",
            &json!({ "prompt": "  自定义主控提示词-ABC  " }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let updated = parse_json(&body);
    assert_eq!(updated["id"], "lead");
    assert_eq!(updated["prompt"], "自定义主控提示词-ABC");
    assert_eq!(updated["default_prompt"], default_lead);
    assert_eq!(updated["customized"], true);
    assert!(updated["updated_at"].as_str().is_some());

    // 列表接口反映自定义状态，其它角色保持默认
    let (status, _, body) = send(&t.app, req_get("/api/settings/agent-prompts")).await;
    assert_eq!(status, StatusCode::OK);
    let list = parse_json(&body);
    assert_eq!(find_prompt(&list, "lead")["prompt"], "自定义主控提示词-ABC");
    assert_eq!(find_prompt(&list, "lead")["customized"], true);
    assert_eq!(find_prompt(&list, "research")["customized"], false);

    // 编排解析使用自定义提示词，其它角色仍返回内置默认值
    assert_eq!(
        agents::resolve_instruction(&t.pool, "lead").await,
        "自定义主控提示词-ABC"
    );
    assert_eq!(
        agents::resolve_instruction(&t.pool, "research").await,
        agents::instruction_for("research")
    );

    // 重建应用（复用同一 SQLite 连接池）后自定义值仍然生效
    let restarted = build_app(AppState::new(
        t.pool.clone(),
        test_config(),
        None,
        Runtime::Simulated,
    ));
    let (status, _, body) = send(&restarted, req_get("/api/settings/agent-prompts")).await;
    assert_eq!(status, StatusCode::OK);
    let restarted_list = parse_json(&body);
    assert_eq!(
        find_prompt(&restarted_list, "lead")["prompt"],
        "自定义主控提示词-ABC"
    );
    assert_eq!(find_prompt(&restarted_list, "lead")["customized"], true);

    // 提交与默认值相同的提示词等价于恢复默认（清除覆盖）
    let (status, _, body) = send(
        &t.app,
        req_json(
            Method::PUT,
            "/api/settings/agent-prompts/lead",
            &json!({ "prompt": format!("  {default_lead}  ") }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let reset_by_default = parse_json(&body);
    assert_eq!(reset_by_default["prompt"], default_lead);
    assert_eq!(reset_by_default["customized"], false);
    assert!(reset_by_default["updated_at"].is_null());
    assert_eq!(
        agents::resolve_instruction(&t.pool, "lead").await,
        default_lead
    );

    // 再次自定义后通过 DELETE 恢复默认
    let (status, _, _) = send(
        &t.app,
        req_json(
            Method::PUT,
            "/api/settings/agent-prompts/coder",
            &json!({ "prompt": "自定义编码提示词-XYZ" }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        agents::resolve_instruction(&t.pool, "coder").await,
        "自定义编码提示词-XYZ"
    );

    let (status, _, body) = send(&t.app, req_delete("/api/settings/agent-prompts/coder")).await;
    assert_eq!(status, StatusCode::OK);
    let reset = parse_json(&body);
    assert_eq!(reset["id"], "coder");
    assert_eq!(reset["customized"], false);
    assert_eq!(reset["prompt"], reset["default_prompt"]);
    assert!(reset["updated_at"].is_null());
    assert_eq!(
        agents::resolve_instruction(&t.pool, "coder").await,
        agents::instruction_for("coder")
    );
}

#[tokio::test]
async fn agent_prompt_override_persists_across_file_database_reopen() {
    let unique = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .expect("clock after epoch")
        .as_nanos();
    let db_path = std::env::temp_dir().join(format!(
        "atoms-agent-prompts-{}-{unique}.db",
        std::process::id()
    ));
    let mut config = test_config();
    config.database_url = format!("sqlite://{}", db_path.display());

    let pool = multiagent_backend::db::init_pool(&config)
        .await
        .expect("init file database");
    let app = build_app(AppState::new(
        pool.clone(),
        config.clone(),
        None,
        Runtime::Simulated,
    ));
    let (status, _, _) = send(
        &app,
        req_json(
            Method::PUT,
            "/api/settings/agent-prompts/research",
            &json!({ "prompt": "跨重启自定义调研提示词" }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    drop(app);
    pool.close().await;

    let reopened = multiagent_backend::db::init_pool(&config)
        .await
        .expect("reopen file database");
    let app = build_app(AppState::new(
        reopened.clone(),
        config,
        None,
        Runtime::Simulated,
    ));
    let (status, _, body) = send(&app, req_get("/api/settings/agent-prompts")).await;
    assert_eq!(status, StatusCode::OK);
    let list = parse_json(&body);
    assert_eq!(
        find_prompt(&list, "research")["prompt"],
        "跨重启自定义调研提示词"
    );
    assert_eq!(find_prompt(&list, "research")["customized"], true);
    drop(app);
    reopened.close().await;
    for suffix in ["", "-wal", "-shm"] {
        let _ = std::fs::remove_file(format!("{}{suffix}", db_path.display()));
    }
}

#[tokio::test]
async fn agent_prompt_validation_rejects_unknown_blank_and_oversized() {
    let t = new_app().await;

    // 未知角色
    let (status, _, body) = send(
        &t.app,
        req_json(
            Method::PUT,
            "/api/settings/agent-prompts/unknown",
            &json!({ "prompt": "x" }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(parse_json(&body)["error"]["code"], "not_found");

    let (status, _, body) = send(&t.app, req_delete("/api/settings/agent-prompts/unknown")).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(parse_json(&body)["error"]["code"], "not_found");

    // 空 / 纯空白提示词
    for prompt in ["", "   \n\t "] {
        let (status, _, body) = send(
            &t.app,
            req_json(
                Method::PUT,
                "/api/settings/agent-prompts/research",
                &json!({ "prompt": prompt }),
            ),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "prompt={prompt:?}");
        assert_eq!(parse_json(&body)["error"]["code"], "bad_request");
    }

    // 恰好上限的多字节提示词（按 Unicode 字符计）可保存；超过一个字符被拒绝
    let at_limit = "😀".repeat(agents::MAX_INSTRUCTION_CHARS);
    let (status, _, body) = send(
        &t.app,
        req_json(
            Method::PUT,
            "/api/settings/agent-prompts/writer",
            &json!({ "prompt": at_limit }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(parse_json(&body)["customized"], true);
    let too_long = "😀".repeat(agents::MAX_INSTRUCTION_CHARS + 1);
    let (status, _, body) = send(
        &t.app,
        req_json(
            Method::PUT,
            "/api/settings/agent-prompts/writer",
            &json!({ "prompt": too_long }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(parse_json(&body)["error"]["code"], "bad_request");
    let (status, _, _) = send(&t.app, req_delete("/api/settings/agent-prompts/writer")).await;
    assert_eq!(status, StatusCode::OK);

    // 缺失 prompt 或非法 JSON 返回统一 400 JSON 错误
    let (status, _, body) = send(
        &t.app,
        req_json(
            Method::PUT,
            "/api/settings/agent-prompts/research",
            &json!({}),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(parse_json(&body)["error"]["code"], "bad_request");
    let malformed = axum::http::Request::builder()
        .method(Method::PUT)
        .uri("/api/settings/agent-prompts/research")
        .header("content-type", "application/json")
        .body(axum::body::Body::from("{not-json"))
        .expect("build malformed request");
    let (status, _, body) = send(&t.app, malformed).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(parse_json(&body)["error"]["code"], "bad_request");

    // 失败请求不写入覆盖
    assert_eq!(
        agents::resolve_instruction(&t.pool, "research").await,
        agents::instruction_for("research")
    );
}

#[tokio::test]
async fn agent_prompt_endpoints_require_token_when_auth_enabled() {
    let mut config: Config = test_config();
    config.api_token = Some("prompt-token".to_string());
    let t = new_app_with_config(config).await;

    let (status, _, _) = send(&t.app, req_get("/api/settings/agent-prompts")).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);

    let (status, _, _) = send(
        &t.app,
        req_json(
            Method::PUT,
            "/api/settings/agent-prompts/lead",
            &json!({ "prompt": "x" }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);

    let (status, _, _) = send(&t.app, req_delete("/api/settings/agent-prompts/lead")).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);

    let req = axum::http::Request::builder()
        .method(Method::GET)
        .uri("/api/settings/agent-prompts")
        .header("authorization", "Bearer prompt-token")
        .body(axum::body::Body::empty())
        .expect("build request");
    let (status, _, body) = send(&t.app, req).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(parse_json(&body).as_array().unwrap().len(), 5);
}
