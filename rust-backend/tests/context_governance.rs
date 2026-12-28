//! 长会话上下文治理集成测试：
//! - 滚动摘要落库、covered 游标推进，第二次生成提示词包含旧摘要 + 新增未覆盖内容；
//! - 模型调用失败 / Mock 模式回退确定性本地摘要且不中断追问；
//! - 追问上下文组合「摘要 + 最近窗口」，文件按相关性检索注入并遵守预算与省略提示。

mod common;

use std::sync::{Arc, Mutex};

use adk_rust::prelude::{Content, Llm, LlmRequest, LlmResponse};
use axum::http::{Method, StatusCode};
use common::*;
use multiagent_backend::build_app;
use multiagent_backend::config::Config;
use multiagent_backend::repo;
use multiagent_backend::sandbox::Runtime;
use multiagent_backend::session_context::{self, SCOPE_DIALOG};
use multiagent_backend::state::AppState;
use serde_json::json;
use sqlx::SqlitePool;

const TS: &str = "2026-01-01T00:00:00.000Z";

struct CapturingLlm {
    fail_summary: bool,
    requests: Mutex<Vec<(String, String)>>,
}

impl CapturingLlm {
    fn new(fail_summary: bool) -> Self {
        Self {
            fail_summary,
            requests: Mutex::new(Vec::new()),
        }
    }

    fn requests(&self) -> Vec<(String, String)> {
        self.requests
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }
}

fn role_text(req: &LlmRequest, role: &str) -> String {
    req.contents
        .iter()
        .filter(|c| c.role == role)
        .flat_map(|c| c.parts.iter())
        .filter_map(|p| match p {
            adk_rust::Part::Text { text } => Some(text.as_str()),
            _ => None,
        })
        .collect::<Vec<_>>()
        .join("\n")
}

fn text_response(text: &str) -> LlmResponse {
    LlmResponse {
        content: Some(Content::new("model").with_text(text)),
        partial: false,
        turn_complete: true,
        ..Default::default()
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
            .push((system.clone(), user.clone()));
        if system.contains("会话上下文摘要生成器") {
            if self.fail_summary {
                return Err(adk_rust::AdkError::model("summary model unavailable"));
            }
            let stream = futures_util::stream::iter(vec![Ok(text_response(
                "模型摘要：早期已完成待办工具并产出脚本。",
            ))]);
            return Ok(Box::pin(stream));
        }
        let stream = futures_util::stream::iter(vec![Ok(text_response("已完成追问回复。"))]);
        Ok(Box::pin(stream))
    }
}

fn governance_config() -> Config {
    let mut config = test_config();
    config.llm_enabled = true;
    config.llm_model = "capturing-model".to_string();
    config.context_summary_trigger_chars = 100;
    config.context_summary_max_chars = 80;
    config.context_recent_dialog_limit = 2;
    config.context_recent_task_limit = 2;
    config.context_file_top_k = 1;
    config.context_file_excerpt_chars = 40;
    config
}

async fn app_with_llm(config: Config, fail_summary: bool) -> (TestApp, Arc<CapturingLlm>) {
    let pool = test_pool().await;
    let llm = Arc::new(CapturingLlm::new(fail_summary));
    let trait_llm: Arc<dyn Llm> = llm.clone();
    let state = AppState::new(pool.clone(), config, Some(trait_llm), Runtime::Simulated);
    (
        TestApp {
            app: build_app(state),
            pool,
        },
        llm,
    )
}

async fn seed_session(pool: &SqlitePool, sid: &str) {
    sqlx::query("INSERT INTO projects (id, name, description, created_at, updated_at) VALUES ('prj_g','g','',?,?)")
        .bind(TS).bind(TS).execute(pool).await.unwrap();
    sqlx::query("INSERT INTO sessions (id, project_id, title, status, created_at, updated_at) VALUES (?,'prj_g','上下文治理','done',?,?)")
        .bind(sid).bind(TS).bind(TS).execute(pool).await.unwrap();
}

async fn insert_msg(pool: &SqlitePool, sid: &str, seq: i64, role: &str, content: &str) {
    let agent = if role == "agent" { Some("lead") } else { None };
    sqlx::query("INSERT INTO messages (id, session_id, seq, role, agent_id, content, status, kind, created_at) VALUES (?, ?, ?, ?, ?, ?, 'done', 'normal', ?)")
        .bind(format!("m_{sid}_{seq}")).bind(sid).bind(seq).bind(role).bind(agent).bind(content).bind(TS)
        .execute(pool).await.unwrap();
}

async fn insert_file(
    pool: &SqlitePool,
    sid: &str,
    id: &str,
    path: &str,
    summary: &str,
    content: &str,
) {
    let name = path.rsplit('/').next().unwrap_or(path);
    sqlx::query("INSERT INTO file_artifacts (id, session_id, agent_id, name, path, language, size_bytes, summary, content, status, created_at) VALUES (?, ?, 'coder', ?, ?, 'text', ?, ?, ?, 'done', ?)")
        .bind(id).bind(sid).bind(name).bind(path).bind(content.len() as i64).bind(summary).bind(content).bind(TS)
        .execute(pool).await.unwrap();
}

async fn stream_follow_up(app: &axum::Router, sid: &str, prompt: &str) -> Vec<SseFrame> {
    let (status, _, body) = send(
        app,
        req_json(
            Method::POST,
            &format!("/api/sessions/{sid}/stream"),
            &json!({ "prompt": prompt }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    parse_sse(core::str::from_utf8(&body).unwrap())
}

#[tokio::test]
async fn rolling_summary_persists_and_advances_cursor_incrementally() {
    let pool = test_pool().await;
    seed_session(&pool, "ses_s").await;
    let capture = Arc::new(CapturingLlm::new(false));
    let llm: Arc<dyn Llm> = capture.clone();

    let items: Vec<(i64, String)> = (1..=6)
        .map(|i| (i, format!("第{i}条历史消息内容足够长以超过阈值")))
        .collect();
    let first = session_context::apply_rolling_summary(
        &pool,
        "ses_s",
        SCOPE_DIALOG,
        &items,
        2,
        50,
        80,
        Some((&llm, "capturing-model")),
    )
    .await
    .expect("summary persisted");
    assert_eq!(first.summary, "模型摘要：早期已完成待办工具并产出脚本。");
    assert_eq!(first.covered_upto, "4");
    let stored = repo::get_session_summary(&pool, "ses_s", SCOPE_DIALOG)
        .await
        .unwrap()
        .expect("row");
    assert_eq!(stored.covered_upto, "4");
    let first_summary_prompt = capture
        .requests()
        .into_iter()
        .find(|(s, _)| s.contains("会话上下文摘要生成器"))
        .map(|(_, u)| u)
        .expect("first summary prompt");
    assert!(first_summary_prompt.contains("第1条历史消息"));
    assert!(
        !first_summary_prompt.contains("（无）") || first_summary_prompt.contains("【既有摘要】")
    );

    // 追加消息后再次触发：只把旧摘要 + 游标之后、最近窗口之外的新增内容交给模型。
    let mut more = items.clone();
    more.push((7, "第7条新增消息".to_string()));
    more.push((8, "第8条新增消息".to_string()));
    let second = session_context::apply_rolling_summary(
        &pool,
        "ses_s",
        SCOPE_DIALOG,
        &more,
        2,
        50,
        80,
        Some((&llm, "capturing-model")),
    )
    .await
    .expect("updated summary");
    assert_eq!(second.covered_upto, "6");
    let prompts: Vec<String> = capture
        .requests()
        .into_iter()
        .filter(|(s, _)| s.contains("会话上下文摘要生成器"))
        .map(|(_, u)| u)
        .collect();
    assert_eq!(prompts.len(), 2);
    assert!(
        prompts[1].contains("模型摘要：早期已完成待办工具并产出脚本。")
            && prompts[1].contains("第5条历史消息")
            && prompts[1].contains("第6条历史消息"),
        "second prompt: {}",
        prompts[1]
    );
    assert!(!prompts[1].contains("第1条历史消息"));
    assert!(!prompts[1].contains("第7条新增消息"));
}

#[tokio::test]
async fn rolling_summary_model_failure_falls_back_to_local_summary() {
    let pool = test_pool().await;
    seed_session(&pool, "ses_f").await;
    let failing = Arc::new(CapturingLlm::new(true));
    let llm: Arc<dyn Llm> = failing.clone();
    let items: Vec<(i64, String)> = (1..=5)
        .map(|i| (i, format!("早期事实{i}：完成了模块{i}并记录约束")))
        .collect();
    let result = session_context::apply_rolling_summary(
        &pool,
        "ses_f",
        SCOPE_DIALOG,
        &items,
        1,
        50,
        120,
        Some((&llm, "capturing-model")),
    )
    .await
    .expect("fallback summary persisted");
    assert!(!result.summary.trim().is_empty());
    assert!(result.summary.contains("早期事实"));
    assert_eq!(result.covered_upto, "4");
    let stored = repo::get_session_summary(&pool, "ses_f", SCOPE_DIALOG)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(stored.summary, result.summary);

    // Mock 模式（无 LLM 客户端）直接生成确定性本地摘要并推进游标。
    let mock = session_context::apply_rolling_summary(
        &pool,
        "ses_f",
        "agent:coder",
        &items,
        1,
        50,
        120,
        None,
    )
    .await
    .expect("mock summary persisted");
    assert!(mock.summary.contains("早期事实"));
    assert_eq!(mock.covered_upto, "4");
}

#[tokio::test]
async fn new_message_seq_stays_above_dialog_summary_cursor_after_tail_delete() {
    let pool = test_pool().await;
    let sid = "ses_tail_delete";
    seed_session(&pool, sid).await;
    for i in 1..=5 {
        insert_msg(
            &pool,
            sid,
            i,
            if i % 2 == 0 { "user" } else { "agent" },
            &format!("历史消息 {i}"),
        )
        .await;
    }
    let items: Vec<(i64, String)> = (1..=5).map(|i| (i, format!("历史消息 {i}"))).collect();
    let summary =
        session_context::apply_rolling_summary(&pool, sid, SCOPE_DIALOG, &items, 1, 10, 80, None)
            .await
            .expect("summary persisted");
    assert_eq!(summary.covered_upto, "4");

    // 删除尾部消息：MAX(seq) 回落到 3，低于已持久化的 covered_upto=4。
    repo::delete_message(&pool, &format!("m_{sid}_4"))
        .await
        .unwrap();
    repo::delete_message(&pool, &format!("m_{sid}_5"))
        .await
        .unwrap();

    let mut next = multiagent_backend::models::Message {
        id: "m_after_delete".to_string(),
        session_id: sid.to_string(),
        seq: 0,
        role: "user".to_string(),
        agent_id: None,
        content: "删除后新增的消息".to_string(),
        status: "done".to_string(),
        kind: Some("normal".to_string()),
        task_ref: None,
        run_ref: None,
        question: None,
        assignment: None,
        tools: None,
        segments: None,
        parent_ref: None,
        created_at: TS.to_string(),
        attachments: Vec::new(),
    };
    repo::insert_message_next_seq(&pool, &mut next)
        .await
        .unwrap();
    assert_eq!(
        next.seq, 5,
        "new message must not reuse a seq covered by the summary cursor"
    );
    assert!(next.seq > summary.covered_upto.parse::<i64>().unwrap());
}

#[tokio::test]
async fn follow_up_uses_summary_incremental_window_and_retrieved_files() {
    let (t, llm) = app_with_llm(governance_config(), false).await;
    let sid = "ses_fu";
    seed_session(&t.pool, sid).await;
    // 五条历史对话（总字符数超过阈值 100），最近窗口 2 条。
    insert_msg(
        &t.pool,
        sid,
        1,
        "user",
        "原始需求：用 Python 实现待办工具，支持增删改查与持久化，需要清晰模块划分",
    )
    .await;
    insert_msg(
        &t.pool,
        sid,
        2,
        "agent",
        "早期回复一：已完成需求梳理并确认使用标准库实现，避免外部依赖",
    )
    .await;
    insert_msg(
        &t.pool,
        sid,
        3,
        "user",
        "补充要求：导出功能需要支持 CSV 格式并保留中文表头与编码",
    )
    .await;
    insert_msg(
        &t.pool,
        sid,
        4,
        "agent",
        "早期回复二：已实现新增与查询命令并通过基础自测",
    )
    .await;
    insert_msg(
        &t.pool,
        sid,
        5,
        "agent",
        "早期回复三：已修复边界条件与文件编码问题并记录测试结论",
    )
    .await;
    // 相关文件与无关文件各一个，Top-K=1 只应注入相关文件。
    insert_file(
        &t.pool,
        sid,
        "fil_rel",
        "scripts/todo.py",
        "待办脚本",
        &format!(
            "def export_csv():\n    # todo 导出实现\n{}\nTAILMARKER",
            "x".repeat(400)
        ),
    )
    .await;
    insert_file(
        &t.pool,
        sid,
        "fil_irr",
        "docs/recipe.md",
        "烹饪食谱",
        "红烧肉做法：五花肉切块焯水后小火慢炖，加入冰糖与酱油。",
    )
    .await;

    let frames = stream_follow_up(&t.app, sid, "请为 todo.py 补充 CSV 导出功能并说明改动").await;
    assert_eq!(
        frames.last().and_then(|f| f.event.as_deref()),
        Some("session_done")
    );

    let stored = repo::get_session_summary(&t.pool, sid, SCOPE_DIALOG)
        .await
        .unwrap()
        .expect("dialog summary row");
    assert_eq!(stored.summary, "模型摘要：早期已完成待办工具并产出脚本。");
    assert_eq!(stored.covered_upto, "3");

    let follow_up_prompt = llm
        .requests()
        .into_iter()
        .find(|(s, u)| !s.contains("摘要生成器") && u.contains("【用户最新消息】"))
        .map(|(_, u)| u)
        .expect("follow-up prompt captured");
    assert!(follow_up_prompt.contains("【早期对话摘要】"));
    assert!(follow_up_prompt.contains("模型摘要：早期已完成待办工具并产出脚本。"));
    assert!(follow_up_prompt.contains("【历史对话】"));
    assert!(!follow_up_prompt.contains("原始需求：用 Python 实现待办工具"));
    assert!(follow_up_prompt.contains("scripts/todo.py"));
    assert!(!follow_up_prompt.contains("docs/recipe.md"));
    assert!(follow_up_prompt.contains("因预算省略 1 个文件"));
    assert!(!follow_up_prompt.contains("TAILMARKER"));
}

#[tokio::test]
async fn follow_up_continues_with_local_summary_when_summary_model_fails() {
    let (t, _llm) = app_with_llm(governance_config(), true).await;
    let sid = "ses_fallback";
    seed_session(&t.pool, sid).await;
    insert_msg(
        &t.pool,
        sid,
        1,
        "user",
        "原始需求：构建库存管理工具，包含入库出库与报表功能以及异常处理",
    )
    .await;
    insert_msg(
        &t.pool,
        sid,
        2,
        "agent",
        "早期回复一：已完成库存模型与主要接口设计并通过单元测试",
    )
    .await;
    insert_msg(
        &t.pool,
        sid,
        3,
        "user",
        "补充要求：报表需要导出为 CSV 并支持按日期筛选与汇总",
    )
    .await;
    insert_msg(
        &t.pool,
        sid,
        4,
        "agent",
        "早期回复二：已实现入库出库流程并补充边界校验逻辑",
    )
    .await;
    insert_msg(
        &t.pool,
        sid,
        5,
        "agent",
        "早期回复三：已修复并发写入与数据校验问题并记录结论",
    )
    .await;

    let frames = stream_follow_up(&t.app, sid, "请继续补充库存报表的日期筛选").await;
    assert_eq!(
        frames.last().and_then(|f| f.event.as_deref()),
        Some("session_done")
    );
    let stored = repo::get_session_summary(&t.pool, sid, SCOPE_DIALOG)
        .await
        .unwrap()
        .expect("local fallback summary persisted");
    assert!(stored.covered_upto == "3");
    assert!(stored.summary.contains("早期回复一") || stored.summary.contains("库存"));
    // 追问流程因摘要失败未中断，仍持久化了主控回复消息。
    let messages = repo::list_messages(&t.pool, sid).await.unwrap();
    assert!(
        messages
            .iter()
            .any(|m| m.role == "agent" && m.content.contains("已完成追问回复"))
    );
}
