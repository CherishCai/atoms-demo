# Agent 独立上下文、追问按需分派与 AskUserQuestion 实现计划

> 状态：已完成（2026-12-24）；本文件保留为历史实施计划，checkbox 未逐项回勾。

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 为每个 Agent 注入自身历史轨迹、让追问阶段由主控按需分派子 Agent，并用 `AskUserQuestion` 多问题工具替换真实模型模式下首轮两处固定提问模板。

**Architecture:** 方案 A——`agent_history` 按需从现有 SQLite 表重建角色工作轨迹；在现有 `stream_llm_with_tools` 循环内联实现 `dispatch_agent` 与 `AskUserQuestion` 两个主控工具；AskUserQuestion 采用 1–4 问的多问题卡片，复用 `kind=question` 消息与等待通道。演示模式保持现状。

**Tech Stack:** Rust（axum / sqlx SQLite / adk-rust 3.x / tokio / serde_json）、React + TypeScript + Vitest。

**Spec:** [docs/superpowers/specs/2026-12-24-agent-context-dispatch-ask-design.md](../specs/2026-12-24-agent-context-dispatch-ask-design.md)

## Global Constraints

- 不新增数据库迁移；沿用 `messages` / `tasks` / `file_artifacts` 现有字段。
- `LLM_ENABLED=false` 的演示模式流程、两张固定模板提问、前端本地演示引擎保持不变。
- `dispatch_agent` 与 `AskUserQuestion` 只声明在主控（`lead`）的 LLM 请求中；子 Agent 请求只带 4 个会话工具（`list_files` / `read_file` / `write_file` / `run_command`）。
- 旧单问题卡片字段（`prompt` / `options` / `selected_option_id` / `custom_text`）与旧应答字段必须继续兼容。
- 新增文中文档与注释保持中文，代码标识符与路径保持英文。
- 提交信息按仓库惯例使用 `feat:` / `fix:` / `test:` / `docs:` 前缀，并带 `Co-authored-by: Qoder <noreply@qoder.com>`。
- 后端验证：`cd rust-backend && cargo test`；前端验证：`cd app/frontend && pnpm test && pnpm typecheck && pnpm lint && pnpm build`。

---

## File Structure

- Create `rust-backend/src/agent_history.rs`：角色历史轨迹的查询与纯渲染函数。
- Create `rust-backend/src/ask_user.rs`：AskUserQuestion 入参校验、多问题卡片载荷/答案校验/模型回填格式化/历史摘要。
- Create `rust-backend/tests/agent_history.rs`、`rust-backend/tests/follow_up_dispatch.rs`、`rust-backend/tests/ask_user.rs`。
- Modify `rust-backend/src/lib.rs`（导出新模块）、`orchestrator.rs`（注入历史、工具循环扩展、追问分派、首轮澄清、评审后决策、消息时序）、`mock.rs`（追问关键词路由与演示分派文案）、`agent_tools.rs`（工具声明与 UI 文案）、`planner.rs`（交付物生成注入历史、共享 JSON 提取）、`questions.rs`（多题答案变体）、`routes/mod.rs`（应答请求多题字段与校验）。
- Modify 前端：`app/frontend/src/lib/types.ts`、`components/chat/ClarificationCard.tsx`、`lib/remoteData.ts`；测试 `tests/integration/chatCards.test.tsx`、`tests/unit/remoteData.test.ts`（及 `workspace` 相关用例按需补充）。
- Modify 文档：`rust-backend/README.md`、`rust-backend/docs/API.md`、`.atoms/ARCHITECTURE.md`、`.atoms/ATOMS.md`。

---

### Task 1: `agent_history` 模块（纯渲染 + 数据库查询）

**Files:**
- Create: `rust-backend/src/agent_history.rs`
- Modify: `rust-backend/src/lib.rs`（`pub mod agent_history;`）
- Create: `rust-backend/tests/agent_history.rs`

**Interfaces:**
- Consumes: `repo::list_messages(pool, session_id)`、`repo::list_tasks(pool, session_id)`、`repo::list_files(pool, session_id)`、`models::{Message, Task, FileArtifact}`。
- Produces:
  - `pub const MAX_AGENT_HISTORY_CHARS: usize = 4000;`
  - `pub const MAX_AGENT_HISTORY_TASKS: usize = 6;`
  - `pub const MAX_AGENT_HISTORY_REPLY_CHARS: usize = 600;`
  - `pub struct HistoryTool { pub name: String, pub target: String, pub status: String }`
  - `pub struct HistoryReply { pub content: String, pub tools: Vec<HistoryTool> }`
  - `pub struct HistoryTask { pub title: String, pub description: String, pub replies: Vec<HistoryReply>, pub files: Vec<String> }`
  - `pub fn render_agent_history(requirement: &str, tasks: &[HistoryTask]) -> String`
  - `pub async fn build_agent_history(pool: &SqlitePool, session_id: &str, role_id: &str) -> String`

- [ ] **Step 1: 写失败测试（纯渲染 + 数据库过滤）**

在 `agent_history.rs` 内追加：

```rust
#[cfg(test)]
mod tests {
    use super::*;

    fn task(title: &str, reply: &str, file: &str) -> HistoryTask {
        HistoryTask {
            title: title.into(),
            description: format!("{title} 说明"),
            replies: vec![HistoryReply {
                content: reply.into(),
                tools: vec![HistoryTool { name: "write_file".into(), target: file.into(), status: "done".into() }],
            }],
            files: vec![file.into()],
        }
    }

    #[test]
    fn render_empty_when_no_tasks() {
        assert!(render_agent_history("做一个工具", &[]).is_empty());
        assert!(render_agent_history("", &[task("实现脚本", "完成", "scripts/todo.py")]).is_empty() == false);
    }

    #[test]
    fn render_includes_requirement_tasks_tools_files_in_order() {
        let out = render_agent_history("做一个待办工具", &[task("实现脚本", "已实现 add/done", "scripts/todo.py")]);
        assert!(out.contains("【用户原始需求】"));
        assert!(out.contains("实现脚本"));
        assert!(out.contains("已实现 add/done"));
        assert!(out.contains("write_file → scripts/todo.py（done）"));
        assert!(out.contains("scripts/todo.py"));
        assert!(out.find("【用户原始需求】") < out.find("实现脚本"));
    }

    #[test]
    fn render_keeps_newest_tasks_and_marks_truncation() {
        let tasks: Vec<HistoryTask> = (0..8)
            .map(|i| task(&format!("任务{i}"), &"回复内容".repeat(120), &format!("docs/f{i}.md")))
            .collect();
        let out = render_agent_history("需求", &tasks);
        assert!(out.chars().count() <= MAX_AGENT_HISTORY_CHARS + 40);
        assert!(out.contains("（更早的工作记录已省略）"));
        assert!(out.contains("任务7"));
        assert!(!out.contains("任务0"));
    }

    #[test]
    fn render_clips_long_reply() {
        let mut t = task("实现", &"长".repeat(1500), "scripts/a.py");
        t.replies[0].content = "长".repeat(1500);
        let out = render_agent_history("需求", &[t]);
        assert!(out.contains('…'));
        assert!(out.chars().count() < 1500);
    }
}
```

在 `tests/agent_history.rs` 写数据库过滤测试（`common::test_pool()` 已执行迁移，用原始 SQL 插入最小字段）：

```rust
mod common;
use common::test_pool;
use multiagent_backend::agent_history::build_agent_history;
use sqlx::SqlitePool;

const TS: &str = "2026-01-01T00:00:00.000Z";

async fn seed_session(pool: &SqlitePool) -> String {
    sqlx::query("INSERT INTO projects (id, name, description, created_at, updated_at) VALUES ('prj_1','p','',?,?)")
        .bind(TS).bind(TS).execute(pool).await.unwrap();
    sqlx::query("INSERT INTO sessions (id, project_id, title, status, created_at, updated_at) VALUES ('ses_1','prj_1','t','done',?,?)")
        .bind(TS).bind(TS).execute(pool).await.unwrap();
    sqlx::query("INSERT INTO messages (id, session_id, seq, role, content, status, created_at) VALUES ('m_u','ses_1',1,'user','做一个待办工具','done',?)")
        .bind(TS).execute(pool).await.unwrap();
    "ses_1".to_string()
}

async fn insert_task(pool: &SqlitePool, id: &str, seq: i64, role: &str, title: &str) {
    sqlx::query("INSERT INTO tasks (id, session_id, seq, title, description, assignee_agent_id, status, created_at, updated_at) VALUES (?, 'ses_1', ?, ?, ?, ?, 'done', ?, ?)")
        .bind(id).bind(seq).bind(title).bind(format!("{title}说明")).bind(role).bind(TS).bind(TS)
        .execute(pool).await.unwrap();
}

async fn insert_reply(pool: &SqlitePool, id: &str, seq: i64, role: &str, task_id: &str, text: &str) {
    sqlx::query("INSERT INTO messages (id, session_id, seq, role, agent_id, content, status, kind, task_ref, created_at) VALUES (?, 'ses_1', ?, 'agent', ?, ?, 'done', 'normal', ?, ?)")
        .bind(id).bind(seq).bind(role).bind(text).bind(task_id).bind(TS)
        .execute(pool).await.unwrap();
}

async fn insert_file(pool: &SqlitePool, id: &str, task_id: &str, path: &str) {
    sqlx::query("INSERT INTO file_artifacts (id, session_id, task_id, agent_id, name, path, language, size_bytes, summary, content, status, created_at) VALUES (?, 'ses_1', ?, 'coder', ?, ?, 'python', 10, '待办脚本', '', 'done', ?)")
        .bind(id).bind(task_id).bind(path.rsplit('/').next().unwrap()).bind(path).bind(TS)
        .execute(pool).await.unwrap();
}

#[tokio::test]
async fn history_contains_only_target_role_tasks_and_messages() {
    let pool = test_pool().await;
    let sid = seed_session(&pool).await;
    insert_task(&pool, "tsk_r", 1, "research", "调研需求").await;
    insert_reply(&pool, "m_r", 2, "research", "tsk_r", "调研结论").await;
    insert_task(&pool, "tsk_c", 3, "coder", "实现脚本").await;
    insert_reply(&pool, "m_c", 4, "coder", "tsk_c", "实现 add/done").await;
    insert_file(&pool, "fil_c", "tsk_c", "scripts/todo.py").await;

    let coder = build_agent_history(&pool, &sid, "coder").await;
    assert!(coder.contains("用户原始需求") && coder.contains("做一个待办工具"));
    assert!(coder.contains("实现脚本") && coder.contains("实现 add/done"));
    assert!(coder.contains("scripts/todo.py"));
    assert!(!coder.contains("调研结论"));

    let research = build_agent_history(&pool, &sid, "research").await;
    assert!(research.contains("调研结论"));
    assert!(!research.contains("实现 add/done"));
}
```

- [ ] **Step 2: 运行测试确认失败**

Run: `cd rust-backend && cargo test agent_history`
Expected: 编译失败（`agent_history` 模块/函数不存在）。

- [ ] **Step 3: 实现 `agent_history.rs` 并导出模块**

核心实现：

```rust
use sqlx::SqlitePool;
use crate::repo;

pub const MAX_AGENT_HISTORY_CHARS: usize = 4000;
pub const MAX_AGENT_HISTORY_TASKS: usize = 6;
pub const MAX_AGENT_HISTORY_REPLY_CHARS: usize = 600;
const MAX_REQUIREMENT_CHARS: usize = 600;

#[derive(Debug, Clone)]
pub struct HistoryTool { pub name: String, pub target: String, pub status: String }

#[derive(Debug, Clone)]
pub struct HistoryReply { pub content: String, pub tools: Vec<HistoryTool> }

#[derive(Debug, Clone)]
pub struct HistoryTask {
    pub title: String,
    pub description: String,
    pub replies: Vec<HistoryReply>,
    pub files: Vec<String>,
}

fn clip(text: &str, max: usize) -> String {
    let count = text.chars().count();
    if count <= max { return text.trim().to_string(); }
    let mut out: String = text.chars().take(max).collect();
    out.push('…');
    out.trim().to_string()
}

pub fn render_agent_history(requirement: &str, tasks: &[HistoryTask]) -> String {
    if requirement.trim().is_empty() && tasks.is_empty() { return String::new(); }
    if tasks.is_empty() { return String::new(); }
    let mut header = format!("【用户原始需求】\n{}\n", clip(requirement, MAX_REQUIREMENT_CHARS));
    let keep = tasks.len().saturating_sub(MAX_AGENT_HISTORY_TASKS);
    let mut blocks: Vec<String> = Vec::new();
    for (i, task) in tasks.iter().enumerate().skip(keep) {
        let mut block = format!("任务：{}\n说明：{}", task.title, task.description);
        for reply in &task.replies {
            if !reply.content.trim().is_empty() {
                block.push_str(&format!("\n回复：{}", clip(&reply.content, MAX_AGENT_HISTORY_REPLY_CHARS)));
            }
            for tool in &reply.tools {
                block.push_str(&format!("\n工具：{} → {}（{}）", tool.name, tool.target, tool.status));
            }
        }
        for file in &task.files {
            block.push_str(&format!("\n产出文件：{file}"));
        }
        blocks.push(block);
        let _ = i;
    }
    // 从最新任务向前装预算，保持时间正序输出
    let mut kept: Vec<&String> = Vec::new();
    let mut used = header.chars().count();
    for block in blocks.iter().rev() {
        if used + block.chars().count() + 2 > MAX_AGENT_HISTORY_CHARS && !kept.is_empty() { break; }
        used += block.chars().count() + 2;
        kept.push(block);
    }
    kept.reverse();
    let mut out = std::mem::take(&mut header);
    if keep > 0 { out.push_str("（更早的工作记录已省略）\n"); }
    for block in kept { out.push_str(block.trim_end()); out.push_str("\n\n"); }
    out.trim_end().to_string()
}

pub async fn build_agent_history(pool: &SqlitePool, session_id: &str, role_id: &str) -> String {
    let messages = repo::list_messages(pool, session_id).await.unwrap_or_default();
    let tasks = repo::list_tasks(pool, session_id).await.unwrap_or_default();
    let files = repo::list_files(pool, session_id).await.unwrap_or_default();
    let requirement = messages.iter().find(|m| m.role == "user").map(|m| m.content.clone()).unwrap_or_default();
    let mut history_tasks: Vec<HistoryTask> = Vec::new();
    for task in tasks.iter().filter(|t| t.assignee_agent_id == role_id) {
        let task_msgs: Vec<&Message> = messages.iter()
            .filter(|m| m.role == "agent" && m.agent_id.as_deref() == Some(role_id) && m.task_ref.as_deref() == Some(task.id.as_str())
                && matches!(m.kind.as_deref(), None | Some("normal") | Some("summary")))
            .collect();
        let mut replies: Vec<HistoryReply> = Vec::new();
        for m in &task_msgs {
            let tools = m.tools.as_ref().and_then(|v| v.as_array()).map(|arr| arr.iter().filter_map(|t| {
                Some(HistoryTool {
                    name: t.get("name")?.as_str()?.to_string(),
                    target: t.get("target").and_then(|v| v.as_str()).unwrap_or("").to_string(),
                    status: t.get("status").and_then(|v| v.as_str()).unwrap_or("").to_string(),
                })
            }).collect()).unwrap_or_default();
            replies.push(HistoryReply { content: m.content.clone(), tools });
        }
        if replies.is_empty() {
            if let Some(result) = task.result.as_ref().filter(|r| !r.trim().is_empty()) {
                replies.push(HistoryReply { content: result.clone(), tools: Vec::new() });
            }
        }
        let task_files: Vec<String> = files.iter().filter(|f| f.task_id.as_deref() == Some(task.id.as_str()))
            .map(|f| if f.summary.is_empty() { f.path.clone() } else { format!("{}（{}）", f.path, f.summary) })
            .collect();
        history_tasks.push(HistoryTask { title: task.title.clone(), description: task.description.clone(), replies, files: task_files });
    }
    // 兜底：该角色不带 task_ref 的回复
    let loose: Vec<HistoryReply> = messages.iter()
        .filter(|m| m.role == "agent" && m.agent_id.as_deref() == Some(role_id) && m.task_ref.is_none()
            && matches!(m.kind.as_deref(), None | Some("normal") | Some("summary")) && !m.content.trim().is_empty())
        .map(|m| HistoryReply { content: m.content.clone(), tools: Vec::new() })
        .collect();
    if !loose.is_empty() {
        history_tasks.push(HistoryTask { title: "其他记录".into(), description: String::new(), replies: loose, files: Vec::new() });
    }
    render_agent_history(&requirement, &history_tasks)
}
```

在 `lib.rs` 增加 `pub mod agent_history;`。

- [ ] **Step 4: 运行测试确认通过**

Run: `cd rust-backend && cargo test agent_history`
Expected: PASS。

- [ ] **Step 5: Commit**

```bash
git add rust-backend/src/agent_history.rs rust-backend/src/lib.rs rust-backend/tests/agent_history.rs
git commit -m "feat(backend): 增加按角色重建工作轨迹的 agent_history 模块"
```

---

### Task 2: 各调用点注入 Agent 历史

**Files:**
- Modify: `rust-backend/src/orchestrator.rs`（`stream_from_llm`、`resolve_deliverable`、编码修复阶段）
- Modify: `rust-backend/src/planner.rs`（`generate_deliverable_content` 增加历史参数）
- Modify: `rust-backend/tests/llm_artifacts.rs`（新增断言/测试；调整 FakeLlm 如需要）

**Interfaces:**
- Consumes: `agent_history::build_agent_history`。
- Produces: `planner::generate_deliverable_content(..., agent_history: &str)`；各角色模型请求的 user 文本包含 `【你的历史工作】` 段（历史非空时）。

- [ ] **Step 1: 写失败集成测试**

在 `tests/llm_artifacts.rs` 增加（复用现有 `FakeLlm` 的 `captured_user_prompts()`；测试流程走首轮完整编排后触发编码修复，或直接调用 follow-up 分派 —— 本任务先用“首轮 coder 生成交付文件”断言即可）：
- 跑一次带 `LLM_ENABLED` 的完整首轮（现有 `fake_plan_json` 场景中 coder 任务 + `scripts/todo.py`）；
- 断言 `captured_user_prompts()` 中存在 `owner` 为 coder 且包含首轮 coder 任务标题/文件路径 `scripts/todo.py` 的后续请求（例如修复阶段或交付物生成请求）；
- 断言该请求不包含 writer 专有标题（如 `编写使用说明`）。

（若现有 `FakeLlm` 没有在修复阶段被调用，按 `interaction.rs` 的流程确认：LLM 模式会自动问固定模板并 `delay_ms=0` 默认 `fix`，随后 coder 修复调用 `stream_llm_with_tools`；用它的 `captured_user_prompts()` 断言即可。）

- [ ] **Step 2: 运行测试确认失败**

Run: `cd rust-backend && cargo test --test llm_artifacts`
Expected: 新断言 FAIL（未注入历史）。

- [ ] **Step 3: 实现注入**

- `orchestrator.rs` 的 `stream_from_llm`：

```rust
let history = crate::agent_history::build_agent_history(&self.pool, &self.session_id, role_id).await;
let history_block = if history.trim().is_empty() { String::new() } else { format!("\n\n【你的历史工作】\n{history}") };
let user_prompt = if extra_context.trim().is_empty() {
    format!("用户需求：{}\n\n请以「{}」角色完成「{}」阶段，直接用简洁的中文输出结果（不超过 260 字），不要复述指令。{}",
        self.prompt, agent_label(role_id), stage_label(stage), history_block)
} else {
    format!("用户需求：{}\n\n前序产出摘要：\n{}\n\n请以「{}」角色完成「{}」阶段，直接用简洁的中文输出结果（不超过 260 字），不要复述指令。{}",
        self.prompt, extra_context, agent_label(role_id), stage_label(stage), history_block)
};
```

- 编码修复处（`execute_run` 中 `let system = format!("{}\n\n你现在作为编码 Agent 修复评审提出的问题...")`）：

```rust
let history = crate::agent_history::build_agent_history(&ctx.pool, &ctx.session_id, "coder").await;
let history_block = if history.trim().is_empty() { String::new() } else { format!("\n\n【你的历史工作】\n{history}") };
let user_prompt = format!("用户需求：{}\n\n评审意见：\n{}\n\n前序产出摘要：\n{}\n\n请修复上述问题（必要时修改文件并运行验证）。{}",
    ctx.prompt, clip_text(&review_result, 1500), review_context, history_block);
```

- `planner::generate_deliverable_content` 增加最后一个参数 `agent_history: &str`，在 `user` 末尾追加：

```rust
let history_block = if agent_history.trim().is_empty() { String::new() } else { format!("\n\n【你的历史工作】\n{agent_history}") };
let user = format!("用户需求：{}\n\n任务标题：{}\n任务说明：{}\n文件路径：{}\n文件摘要：{}\n前序产出摘要：\n{context_block}\n\n请输出 `{}` 的完整内容。{}",
    prompt, plan.title, plan.description, deliverable.path, deliverable.summary, deliverable.path, history_block);
```

- `orchestrator.rs` 的 `resolve_deliverable` 在调用 `generate_deliverable_content` 前构建该角色历史并传入；补全该调用所有现有调用点（planner 单元测试如直接调用需传 `""`）。

- [ ] **Step 4: 运行测试确认通过**

Run: `cd rust-backend && cargo test --test llm_artifacts && cargo test --lib planner && cargo test --lib agent_history`
Expected: PASS。

- [ ] **Step 5: Commit**

```bash
git add rust-backend/src/orchestrator.rs rust-backend/src/planner.rs rust-backend/tests/llm_artifacts.rs
git commit -m "feat(backend): 各角色模型调用注入自身历史工作轨迹"
```

---

### Task 3: 演示模式追问关键词路由

**Files:**
- Modify: `rust-backend/src/mock.rs`

**Interfaces:**
- Produces: `pub fn route_follow_up(prompt: &str) -> Option<&'static str>`，返回 `research | writer | coder | reviewer` 之一。

- [ ] **Step 1: 写失败测试（`mock.rs` 的 `#[cfg(test)]`）**

```rust
#[test]
fn route_follow_up_matches_keywords_with_priority() {
    assert_eq!(route_follow_up("请修改 scripts/todo.py 并运行测试"), Some("coder"));
    assert_eq!(route_follow_up("帮我看看评审里的主要风险"), Some("reviewer"));
    assert_eq!(route_follow_up("补一份 README 文档说明"), Some("writer"));
    assert_eq!(route_follow_up("调研一下类似方案的比较"), Some("research"));
    assert_eq!(route_follow_up("你好，继续聊聊刚才的思路"), None);
}

#[test]
fn route_follow_up_coder_wins_when_multiple_keywords_match() {
    assert_eq!(route_follow_up("修改代码里的评审报错并测试"), Some("coder"));
}
```

- [ ] **Step 2: 运行确认失败**

Run: `cd rust-backend && cargo test --lib route_follow_up`
Expected: 编译失败（函数不存在）。

- [ ] **Step 3: 实现（大小写不敏感，优先级 coder → reviewer → writer → research）**

```rust
pub fn route_follow_up(prompt: &str) -> Option<&'static str> {
    let kw = prompt.to_lowercase();
    let has = |words: &[&str]| words.iter().any(|w| kw.contains(w));
    if has(&["修改", "代码", "脚本", "运行", "测试", "报错", "bug", "实现", "修复"]) { return Some("coder"); }
    if has(&["评审", "风险", "检查", "改进", "复检"]) { return Some("reviewer"); }
    if has(&["文档", "说明", "方案", "readme", "总结"]) { return Some("writer"); }
    if has(&["调研", "分析", "比较", "研究"]) { return Some("research"); }
    None
}
```

- [ ] **Step 4: 运行确认通过**

Run: `cd rust-backend && cargo test --lib route_follow_up`
Expected: PASS。

- [ ] **Step 5: Commit**

```bash
git add rust-backend/src/mock.rs
git commit -m "feat(backend): 演示模式追问增加关键词路由"
```

---

### Task 4: 工具声明（`dispatch_agent`、`AskUserQuestion`）与 UI 文案

**Files:**
- Modify: `rust-backend/src/agent_tools.rs`

**Interfaces:**
- Produces:
  - `pub const MAX_DISPATCHES: usize = 3;`
  - `pub const MAX_ASK_USER: usize = 2;`
  - `pub fn declarations() -> ToolDeclarations`（保持 4 个会话工具）
  - `pub fn follow_up_lead_declarations() -> ToolDeclarations`（4 个会话工具 + `dispatch_agent` + `AskUserQuestion`）
  - `pub fn clarify_lead_declarations() -> ToolDeclarations`（仅 `AskUserQuestion`）
  - `pub fn ask_user_tool() -> serde_json::Value`、`pub fn dispatch_tool() -> serde_json::Value`
  - `action_label` / `target_for` / `input_preview` 支持 `"dispatch_agent"` 与 `"AskUserQuestion"`。

- [ ] **Step 1: 写失败测试（`agent_tools.rs` 内 `#[cfg(test)]`）**

```rust
#[test]
fn tool_sets_are_scoped_by_role_and_stage() {
    let session = declarations();
    assert_eq!(session.len(), 4);
    let lead = follow_up_lead_declarations();
    assert!(lead.contains_key("dispatch_agent"));
    assert!(lead.contains_key("AskUserQuestion"));
    let clarify = clarify_lead_declarations();
    assert_eq!(clarify.len(), 1);
    assert!(clarify.contains_key("AskUserQuestion"));
    assert_eq!(action_label("dispatch_agent"), "分派任务");
    assert_eq!(action_label("AskUserQuestion"), "询问用户");
}
```

- [ ] **Step 2: 运行确认失败**

Run: `cd rust-backend && cargo test --lib agent_tools::tests::tool_sets_are_scoped_by_role_and_stage`
Expected: 编译失败。

- [ ] **Step 3: 实现声明与文案**

```rust
pub const MAX_DISPATCHES: usize = 3;
pub const MAX_ASK_USER: usize = 2;

pub fn dispatch_tool() -> serde_json::Value {
    json!({
        "name": "dispatch_agent",
        "description": "追问需要某个子 Agent 实际处理（写代码/文档/调研/评审）时，把任务分派给它。子 Agent 完成后会返回结果；最多分派 3 次。",
        "parameters": {
            "type": "object",
            "properties": {
                "agent": { "type": "string", "enum": ["research", "writer", "coder", "reviewer"] },
                "title": { "type": "string", "description": "任务标题（简短）" },
                "description": { "type": "string", "description": "具体要子 Agent 做什么，含约束与期望输出" }
            },
            "required": ["agent", "title", "description"],
            "additionalProperties": false
        }
    })
}

pub fn ask_user_tool() -> serde_json::Value {
    json!({
        "name": "AskUserQuestion",
        "description": "需求存在确实影响下一步的关键歧义时，向用户发一张单选/多选问题卡片（1-4 个问题）。用户回答后会返回结果；不要为了确认而确认。",
        "parameters": {
            "type": "object",
            "properties": {
                "questions": {
                    "type": "array", "minItems": 1, "maxItems": 4,
                    "items": {
                        "type": "object",
                        "properties": {
                            "question": { "type": "string" },
                            "header": { "type": "string", "description": "不超过 12 字的短标签" },
                            "multiSelect": { "type": "boolean" },
                            "options": {
                                "type": "array", "minItems": 2, "maxItems": 4,
                                "items": {
                                    "type": "object",
                                    "properties": {
                                        "label": { "type": "string" },
                                        "description": { "type": "string" }
                                    },
                                    "required": ["label"],
                                    "additionalProperties": false
                                }
                            }
                        },
                        "required": ["question", "options"],
                        "additionalProperties": false
                    }
                }
            },
            "required": ["questions"],
            "additionalProperties": false
        }
    })
}

pub fn follow_up_lead_declarations() -> ToolDeclarations {
    let mut tools = declarations();
    tools.insert("dispatch_agent".into(), dispatch_tool());
    tools.insert("AskUserQuestion".into(), ask_user_tool());
    tools
}

pub fn clarify_lead_declarations() -> ToolDeclarations {
    let mut tools = ToolDeclarations::new();
    tools.insert("AskUserQuestion".into(), ask_user_tool());
    tools
}
```

`action_label` 增加 `"dispatch_agent" => "分派任务"`、`"AskUserQuestion" => "询问用户"`；`target_for` 增加：

```rust
"dispatch_agent" => format!(
    "{} · {}",
    args.get("agent").and_then(Value::as_str).map(|a| match a {
        "research" => "调研 Agent", "writer" => "写作 Agent", "coder" => "编码 Agent", "reviewer" => "评审 Agent", _ => "Agent",
    }).unwrap_or("Agent"),
    args.get("title").and_then(Value::as_str).unwrap_or("")
),
"AskUserQuestion" => args.get("questions").and_then(Value::as_array).map(|q| format!("{} 个问题", q.len())).unwrap_or_else(|| "提问".into()),
```

`input_preview` 对 `dispatch_agent` 将 `description` 裁剪到 200 字（与 `write_file` 的 content 裁剪同构）。

- [ ] **Step 4: 运行测试 + 全量后端单测**

Run: `cd rust-backend && cargo test --lib agent_tools`
Expected: PASS。

- [ ] **Step 5: Commit**

```bash
git add rust-backend/src/agent_tools.rs
git commit -m "feat(backend): 增加 dispatch_agent 与 AskUserQuestion 工具声明"
```

---

### Task 5: 工具循环支持自定义工具集与 `dispatch_agent` 执行

**Files:**
- Modify: `rust-backend/src/orchestrator.rs`
- Create: `rust-backend/tests/follow_up_dispatch.rs`

**Interfaces:**
- `RunContext` 新增字段：`run_id: String`、`dispatches: std::sync::atomic::AtomicUsize`、`asks: std::sync::atomic::AtomicUsize`（`execute_run` 构造时初始化为 `run_id.clone()` / `0` / `0`）。
- `stream_llm_with_tools` 改为返回 `std::pin::Pin<Box<dyn std::future::Future<Output = Result<String, String>> + Send + '_>>`（`Box::pin(async move { ... })`），并增加参数 `tools: adk_rust::ToolDeclarations`；请求使用 `request.tools = tools.clone();`。原因：`stream_llm_with_tools → dispatch_follow_up_agent → stream_llm_with_tools` 是递归调用，需要装箱打破 async 递归。
- 现有调用点：`stream_follow_up` 传 `agent_tools::follow_up_lead_declarations()`（Task 8 起）+ coder 修复传 `agent_tools::declarations()`。
- Produces: `async fn dispatch_follow_up_agent(&self, args: &serde_json::Value) -> agent_tools::ToolResult`。

- [ ] **Step 1: 写失败集成测试（`tests/follow_up_dispatch.rs`）**

使用与 `tests/agent_tools.rs` 相同的 `ScriptedLlm` 模式（`new_scripted_app` 复制其骨架；初始会话用 `setup_session_with_prior_user`，首条 user 消息「请用 Python 写一个待办脚本」）。脚本按 system 内容区分：

```rust
let (t, llm) = new_scripted_app(Box::new(|req| {
    let system = system_text(req);
    if system.contains("主控调度") {
        if has_function_response(req) {
            return vec![text_response("已安排编码 Agent 完成脚本修改并验证通过。")];
        }
        return vec![tool_call_response(vec![(
            "call_dispatch",
            "dispatch_agent",
            json!({ "agent": "coder", "title": "修改待办脚本", "description": "把 scripts/todo.py 输出改为 v2 并运行验证" }),
        )])];
    }
    // 子 Agent（编码）
    if has_function_response(req) {
        return vec![text_response("已将 scripts/todo.py 改为打印 v2 并运行验证通过。")];
    }
    vec![tool_call_response(vec![(
        "call_write",
        "write_file",
        json!({ "path": "scripts/todo.py", "content": "print('v2')\n", "summary": "待办脚本 v2" }),
    )])]
}))
.await;
```

断言：
- `frames` 包含 `task_update`（新任务 assignee=coder）、`assignment_update`（to=coder，pending→accepted→done）、`message_start` 中 `agent_id=coder` 且 `parent_ref` 指向指派卡片 id、`tool_update`（write_file 挂在子 Agent 消息下）、最终 `session_done`；
- 通过 `llm` 暴露的捕获记录断言：主控请求 tools 含 `dispatch_agent`；子 Agent 请求 tools 恰好是 `list_files,read_file,write_file,run_command`（无 `dispatch_agent` / `AskUserQuestion`）；子 Agent 的 user 文本含「修改待办脚本」与 `print('v2')` 之外的 `【你的历史工作】`（首轮无 coder 任务时应为空段或只含原始需求，这里原始需求存在即可）；
- 主控最后一次请求的 `FunctionResponse` 含子 Agent 结果文本；
- 任务列表长度 +1、任务结果等于子 Agent 输出。

另写两个用例：
- `invalid_agent_role_returns_error_to_model`：主控调用 `dispatch_agent` 且 `agent:"hacker"` → 不发 `assignment_update`/不建任务；模型收到 `ok:false` 后可继续输出最终答复；
- `dispatch_limit_returns_error_after_three_calls`：主控连续发起 4 次 `dispatch_agent` → 第 4 次返回错误结果且不再新建任务。

- [ ] **Step 2: 运行测试确认失败**

Run: `cd rust-backend && cargo test --test follow_up_dispatch`
Expected: 编译失败或断言失败（`dispatch_agent` 未实现）。

- [ ] **Step 3: 实现工具循环扩展与分派执行**

1. `RunContext` 字段与初始化：

```rust
struct RunContext {
    // ...现有字段
    run_id: String,
    dispatches: std::sync::atomic::AtomicUsize,
    asks: std::sync::atomic::AtomicUsize,
}
// execute_run 中构造：
run_id: run_id.clone(),
dispatches: std::sync::atomic::AtomicUsize::new(0),
asks: std::sync::atomic::AtomicUsize::new(0),
```

2. `stream_llm_with_tools` 签名（Box::pin 包裹原函数体，参数新增 `tools: ToolDeclarations`；`request.tools = tools.clone();`）。循环内执行工具处改为：

```rust
let result = if name == "dispatch_agent" {
    self.dispatch_follow_up_agent(&args).await
} else {
    agent_tools::execute(&self.pool, &self.config, self.runtime, &self.session_id, agent_id, task_id, &name, &args).await
};
```

工具卡片的 `action_label`/`target_for`/`input_preview` 已由 Task 4 支持。

3. 分派执行：

```rust
async fn dispatch_follow_up_agent(&self, args: &serde_json::Value) -> agent_tools::ToolResult {
    let role = args.get("agent").and_then(serde_json::Value::as_str).unwrap_or("").trim().to_string();
    let title = args.get("title").and_then(serde_json::Value::as_str).unwrap_or("").trim().to_string();
    let detail = args.get("description").and_then(serde_json::Value::as_str).unwrap_or("").trim().to_string();
    if !matches!(role.as_str(), "research" | "writer" | "coder" | "reviewer") {
        return agent_tools::ToolResult { ok: false, events: vec![], output: format!("未知子 Agent 角色：{role}（可用：research / writer / coder / reviewer）") };
    }
    if title.is_empty() || detail.is_empty() {
        return agent_tools::ToolResult { ok: false, events: vec![], output: "缺少 title 或 description 参数".into() };
    }
    let n = self.dispatches.fetch_add(1, std::sync::atomic::Ordering::SeqCst) + 1;
    if n > agent_tools::MAX_DISPATCHES {
        return agent_tools::ToolResult { ok: false, events: vec![], output: format!("已达到追问分派上限（{} 次）", agent_tools::MAX_DISPATCHES) };
    }
    // 1) 建任务（in_progress）
    let seq = repo::next_task_seq(&self.pool, &self.session_id).await.unwrap_or(1);
    let now = now_iso();
    let task = Task {
        id: format!("tsk_{}_fu{}", self.run_id, n), session_id: self.session_id.clone(), seq,
        title: title.clone(), description: detail.clone(), assignee_agent_id: role.clone(),
        status: "in_progress".into(), result: None, created_at: now.clone(), updated_at: now,
    };
    if let Err(err) = repo::insert_task(&self.pool, &task).await {
        return agent_tools::ToolResult { ok: false, events: vec![], output: format!("创建任务失败：{err}") };
    }
    self.emit(EngineEvent::TaskUpdate { task: task.clone() }).await;
    // 2) 指派卡片
    let assign = match self.open_assignment(&role, &title, &detail, Some(&task.id), &self.run_id).await {
        Ok(m) => m, Err(err) => return agent_tools::ToolResult { ok: false, events: vec![], output: format!("发指派卡片失败：{err}") },
    };
    // 3) 嵌套消息
    let msg = match self.start_message_full("agent", Some(&role), Some("normal"), Some(&task.id), Some(&self.run_id), None, None, Some(&assign.id), "", "streaming").await {
        Ok(m) => m, Err(err) => return agent_tools::ToolResult { ok: false, events: vec![], output: format!("创建子 Agent 消息失败：{err}") },
    };
    // 4-6) 组装提示词并调用子 Agent（仅 4 个会话工具）
    let history = crate::agent_history::build_agent_history(&self.pool, &self.session_id, &role).await;
    let system = format!("{}\n\n你现在被主控在追问阶段分派处理一项追加任务。你可以使用工具：list_files / read_file 查看工作区文件，write_file 创建或修改文件，run_command 在会话沙箱容器中执行命令（受终端白名单限制）。修改文件后请用 run_command 验证。不要再次分派；如果缺少关键信息，把疑问写进结果由主控决定是否询问用户。", agents::instruction_for(&role));
    let history_block = if history.trim().is_empty() { String::new() } else { format!("\n\n【你的历史工作】\n{history}") };
    let user = format!("【用户当前追问】\n{}\n\n【主控分派的任务】\n标题：{}\n说明：{}{}", self.prompt, title, detail, history_block);
    let outcome = match &self.backend {
        TextBackend::Llm { client, model } => {
            match self.stream_llm_with_tools(client, model, &msg, &system, &user, Some("normal"), &role, Some(&task.id), agent_tools::declarations()).await {
                Ok(text) => text,
                Err(err) => {
                    if self.is_cancelled() { return agent_tools::ToolResult { ok: false, events: vec![], output: "已取消".into() }; }
                    tracing::warn!("追问分派子 Agent 失败，回退演示文案：{err}");
                    self.emit(EngineEvent::Warning { message: format!("子 Agent「{title}」处理失败，已回退演示文案：{err}") }).await;
                    let stage = match role.as_str() { "research" => "research", "writer" => "writer", "coder" => "coder", _ => "review" };
                    let fallback = mock::stage_text(&role, stage, &self.prompt, &detail);
                    self.stream_text(&msg, &fallback, Some("normal")).await
                }
            }
        }
        TextBackend::Mock => {
            let stage = match role.as_str() { "research" => "research", "writer" => "writer", "coder" => "coder", _ => "review" };
            let text = mock::stage_text(&role, stage, &self.prompt, &detail);
            self.stream_text(&msg, &text, Some("normal")).await
        }
    };
    // 7) 收尾
    let _ = repo::update_task(&self.pool, &task.id, UpdateTask { title: None, description: None, assignee_agent_id: None, status: Some("done".into()), result: Some(outcome.clone()) }).await;
    if let Ok(updated) = repo::get_task(&self.pool, &task.id).await { self.emit(EngineEvent::TaskUpdate { task: updated }).await; }
    self.close_assignment(&assign).await;
    agent_tools::ToolResult { ok: true, events: vec![], output: clip_text(&outcome, 4000) }
}
```

（`repo::get_task(pool, id)` 已存在于 `repo.rs:576`，可直接使用。）

- [ ] **Step 4: 运行测试确认通过**

Run: `cd rust-backend && cargo test --test follow_up_dispatch`
Expected: PASS（3 个用例）。

- [ ] **Step 5: Commit**

```bash
git add rust-backend/src/orchestrator.rs rust-backend/tests/follow_up_dispatch.rs
git commit -m "feat(backend): 追问阶段支持主控通过 dispatch_agent 按需分派子 Agent"
```

---

### Task 6: 追问消息时序（分派后新建汇总消息）与演示模式分派流程

**Files:**
- Modify: `rust-backend/src/orchestrator.rs`（`finish_follow_up_run`、`stream_follow_up`、`stream_llm_with_tools`）
- Modify: `rust-backend/src/mock.rs`（追问分派/汇总文案）
- Modify: `rust-backend/tests/interaction.rs`
- Modify: `rust-backend/tests/follow_up_dispatch.rs`

**Interfaces:**
- `stream_follow_up` 的 LLM 分支：当本次追问发生过 `dispatch_agent` 时，最终答复写入新建的 `lead` 汇总消息；未发生分派时行为与现在完全一致。
- 演示模式 `finish_follow_up_run`：命中 `mock::route_follow_up` 时走任务 + 指派卡片 + 子 Agent + 主控汇总流程。

- [ ] **Step 1: 写/改失败测试**

1. `tests/follow_up_dispatch.rs` 增加 `follow_up_dispatch_orders_messages_chronologically`：
   - 运行上面的分派脚本；
   - `GET /api/sessions/{sid}/messages` 取列表，断言存在两条 `agent_id=lead` 的追问消息（工作消息在前、汇总消息在后），且顺序满足：`lead工作消息.seq < 指派卡片.seq < 子Agent消息.seq < lead汇总消息.seq`；汇总消息内容包含「已安排编码 Agent」；主控工作消息含 `dispatch_agent` 工具记录。

2. 修改 `tests/interaction.rs`：
   - `follow_up_turn_replies_without_rerunning_pipeline`：把追问改为不命中关键词的句子（如 `"能再讲讲刚才的整体思路吗？"`），保留“不发 task_update/assignment_update”的断言；
   - 新增 `follow_up_keyword_routes_to_coder_in_demo_mode`：追问 `"请修改代码并运行验证"`，断言产生 `assignment_update`（to=coder）、新任务 assignee=coder、嵌套 `agent_id=coder` 消息、主控汇总消息，且最终 `session_done`。

- [ ] **Step 2: 运行确认失败**

Run: `cd rust-backend && cargo test --test interaction follow_up && cargo test --test follow_up_dispatch`
Expected: 新增/修改断言失败。

- [ ] **Step 3: 实现**

1. `mock.rs` 增加演示文案（`stage_text` 加两个分支）：

```rust
"follow_up_dispatch" => format!("收到追问，这个问题由对应的子 Agent 来处理：{}", excerpt(prompt, 60)),
"follow_up_summary" => format!("已完成追问分派的处理：{}", excerpt(context, 160)),
```

2. `finish_follow_up_run` 演示模式分支：

```rust
TextBackend::Mock => {
    if let Some(role) = mock::route_follow_up(&ctx.prompt) {
        // 主控分派说明（kind=dispatch）
        let lead_msg = ctx.start_message("agent", Some("lead"), Some("dispatch"), None, Some(run_id), None, "", "streaming").await?;
        let intro = mock::stage_text("lead", "follow_up_dispatch", &ctx.prompt, role);
        ctx.stream_text(&lead_msg, &intro, Some("dispatch")).await;
        // 复用 Task 5 的分派执行（mock 内部会创建任务/指派卡片/子 Agent 消息并返回结果文本）
        let args = serde_json::json!({ "agent": role, "title": format!("处理追问：{}", mock::truncate_chars(&ctx.prompt, 20)), "description": ctx.prompt.clone() });
        let result = ctx.dispatch_follow_up_agent(&args).await;
        // 主控汇总消息（最后创建）
        let summary_msg = ctx.start_message("agent", Some("lead"), Some("normal"), None, Some(run_id), None, "", "streaming").await?;
        let summary = mock::stage_text("lead", "follow_up_summary", &ctx.prompt, &result.output);
        ctx.stream_text(&summary_msg, &summary, Some("normal")).await;
        repo::set_session_status(&ctx.pool, &ctx.session_id, "done").await?;
        ctx.emit(EngineEvent::SessionDone { session_id: ctx.session_id.clone() }).await;
        return Ok(());
    }
    let fallback = ctx.mock_follow_up_text();
    ctx.stream_text(&reply, &fallback, Some("normal")).await;
}
```

（`dispatch_follow_up_agent` 在 `TextBackend::Mock` 分支中如 Task 5 所示会生成 `mock::stage_text` 文案并完成卡片状态。）

3. LLM 模式消息时序（`stream_llm_with_tools` 增加 `split_after_dispatch: bool` 参数，仅 `stream_follow_up` 传 `true`）：
   - 当 `split_after_dispatch == false`：保持现有逐段即时流式输出不变；
   - 当 `split_after_dispatch == true`：
     - 每轮把文本先收集到 `round_text`（`content_parts` 仍照常累积）；
     - 轮次结束若 `calls.is_empty()`：
       - 若 `self.dispatches.load(Ordering::SeqCst) == 0`：把 `round_text` 照常写入传入的工作消息（复用现有流式/分段逻辑）；
       - 否则：新建 lead 汇总消息 `let final_msg = self.start_message_full("agent", Some("lead"), Some("normal"), None, Some(&self.run_id), None, None, None, "", "streaming").await?;`，把 `round_text` 按现有分块节奏写入 `final_msg`，`finished = true; break;`；
     - 轮次结束若 `calls` 非空：先把 `round_text` 写入工作消息（保持工具卡片同消息），再执行工具调用。
   - `finish_follow_up_run` 中 `reply` 工作消息保持不变；若最终发生了分派，`stream_follow_up` 的最终文本落在新建汇总消息，`reply` 仍含叙述/工具卡片。

- [ ] **Step 4: 运行测试**

Run: `cd rust-backend && cargo test --test interaction && cargo test --test follow_up_dispatch`
Expected: PASS（演示模式 `dispatch_follow_up_agent` 返回 `mock::stage_text` 文本，断言以该文本为准）。

- [ ] **Step 5: Commit**

```bash
git add rust-backend/src/orchestrator.rs rust-backend/src/mock.rs rust-backend/tests/interaction.rs rust-backend/tests/follow_up_dispatch.rs
git commit -m "feat(backend): 追问分派消息按时间线排序并补齐演示模式分派流程"
```

---

### Task 7: 多问题卡片载荷、应答校验与接口

**Files:**
- Create: `rust-backend/src/ask_user.rs`
- Modify: `rust-backend/src/lib.rs`、`rust-backend/src/questions.rs`、`rust-backend/src/routes/mod.rs`
- Create: `rust-backend/tests/ask_user.rs`

**Interfaces:**
- `ask_user.rs`：
  - `pub struct AskOption { pub label: String, pub description: String }`
  - `pub struct AskQuestion { pub prompt: String, pub header: String, pub multi_select: bool, pub options: Vec<AskOption> }`
  - `pub struct AnswerItem { pub question_id: String, pub option_ids: Vec<String>, pub custom_text: Option<String> }`
  - `pub fn parse_questions(args: &serde_json::Value) -> Result<Vec<AskQuestion>, String>`
  - `pub fn build_question_payload(questions: &[AskQuestion], auto_continue_at: &str) -> serde_json::Value`（生成 `q1..`、`opt_1..`、`status:"waiting"`、`allow_custom:true`）
  - `pub fn validate_answers(question: &serde_json::Value, answers: &[AnswerItem]) -> Result<(), String>`
  - `pub fn format_answers_for_model(question: &serde_json::Value, answers: &[AnswerItem], status: &str) -> String`
  - `pub fn summarize_question_for_history(question: &serde_json::Value) -> Option<String>`
- `questions.rs`：`AnswerKind::Answers(Vec<ask_user::AnswerItem>)`。
- 路由 `AnswerQuestionRequest` 新增 `answers: Option<Vec<AnswerItem>>`（serde 字段名 `question_id` / `option_ids` / `custom_text`，同时接受 camelCase alias `questionId` / `optionIds` / `customText`）。

- [ ] **Step 1: 写失败测试**

`tests/ask_user.rs`（既有 `test_pool`/`new_app`，插入一条等待中的多问题卡片消息后用 `POST /api/messages/{id}/answer`）：
- 单元测试写在 `ask_user.rs` 内：
  - `parse_questions_rejects_limits`：0 个问题、5 个问题、1 个选项、5 个选项、空 question → Err；合法 2 问 3 选 → Ok；
  - `validate_answers_checks_required_and_ids`：漏答、未知 `question_id`、未知 `option_id`、单选给 2 个 → Err；多选给 2 个 → Ok；自定义文本 Ok；
  - `build_question_payload_assigns_ids_and_multi_select`；
  - `format_answers_includes_labels_descriptions_and_custom`。
- 路由集成测试：合法 `answers` 返回 200；非法选项返回 400；`skip:true` 仍返回 200（旧字段兼容）。

- [ ] **Step 2: 运行确认失败**

Run: `cd rust-backend && cargo test ask_user`
Expected: 编译失败。

- [ ] **Step 3: 实现**

`questions.rs`：

```rust
use crate::ask_user::AnswerItem;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AnswerKind {
    Option(String),
    Custom(String),
    Skip,
    Expired,
    Answers(Vec<AnswerItem>),
}
```

`ask_user.rs` 核心：

```rust
use serde::Deserialize;
use serde_json::{json, Value};

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct AnswerItem {
    pub question_id: String,
    #[serde(default)]
    pub option_ids: Vec<String>,
    #[serde(default)]
    pub custom_text: Option<String>,
}

#[derive(Debug, Clone)]
pub struct AskOption { pub label: String, pub description: String }

#[derive(Debug, Clone)]
pub struct AskQuestion { pub prompt: String, pub header: String, pub multi_select: bool, pub options: Vec<AskOption> }

pub fn parse_questions(args: &Value) -> Result<Vec<AskQuestion>, String> {
    let arr = args.get("questions").and_then(Value::as_array).ok_or("缺少 questions 数组")?;
    if arr.is_empty() || arr.len() > 4 { return Err("questions 数量必须为 1-4 个".into()); }
    let mut out = Vec::new();
    for (i, q) in arr.iter().enumerate() {
        let prompt = q.get("question").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty())
            .ok_or_else(|| format!("第 {} 个问题缺少 question 文本", i + 1))?;
        let header = q.get("header").and_then(Value::as_str).unwrap_or("问题").trim().chars().take(12).collect::<String>();
        let multi_select = q.get("multiSelect").and_then(Value::as_bool).unwrap_or(false);
        let opts = q.get("options").and_then(Value::as_array).ok_or_else(|| format!("第 {} 个问题缺少 options", i + 1))?;
        if opts.len() < 2 || opts.len() > 4 { return Err(format!("第 {} 个问题选项数量必须为 2-4 个", i + 1)); }
        let mut options = Vec::new();
        for (j, opt) in opts.iter().enumerate() {
            let label = opt.get("label").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty())
                .ok_or_else(|| format!("第 {} 个问题第 {} 个选项缺少 label", i + 1, j + 1))?;
            options.push(AskOption { label: label.to_string(), description: opt.get("description").and_then(Value::as_str).unwrap_or("").to_string() });
        }
        out.push(AskQuestion { prompt: prompt.to_string(), header, multi_select, options });
    }
    Ok(out)
}
```

`build_question_payload` 生成：

```rust
let questions: Vec<Value> = questions.iter().enumerate().map(|(qi, q)| {
    let options: Vec<Value> = q.options.iter().enumerate().map(|(oi, o)| json!({
        "id": format!("opt_{}", oi + 1), "label": o.label, "description": o.description
    })).collect();
    json!({ "id": format!("q{}", qi + 1), "prompt": q.prompt, "header": q.header, "multi_select": q.multi_select, "options": options })
}).collect();
json!({ "questions": questions, "allow_custom": true, "status": "waiting", "auto_continue_at": auto_continue_at })
```

`validate_answers` 遍历卡片 `questions`：每个 `q.id` 必须在 `answers` 中出现；`option_ids` 必须全在该题 options 内；非 `multi_select` 最多 1 个；`option_ids` 为空时 `custom_text` 必须非空；不合法返回具体错误。`format_answers_for_model` 按题输出：

```
Q1【短标签】问题文本
回答：选项 label（description）；其他：自定义文本；已跳过；超时默认：第一项 label
```

`summarize_question_for_history` 兼容两种结构：多问题卡输出 `问题：答案（question_id: label …）`；旧单问题卡用 `selected_option_id`/`custom_text` 匹配 label 输出；未回答返回 `None`。

路由 `answer_question` 扩展：

```rust
#[derive(Debug, Deserialize)]
struct AnswerQuestionRequest {
    #[serde(default, alias = "optionId")] option_id: Option<String>,
    #[serde(default, alias = "customText")] custom_text: Option<String>,
    #[serde(default)] skip: Option<bool>,
    #[serde(default)] expired: Option<bool>,
    #[serde(default)] answers: Option<Vec<AnswerItem>>,
}
```

优先级：`expired > skip > answers > custom_text > option_id`。`answers` 分支先 `repo::get_message(&st.pool, &id)`（如无此函数则在 `repo.rs` 增加单条查询）取消息的 `question` 字段，`ask_user::validate_answers` 不通过返回 `AppError::BadRequest(err)`；通过后 `questions::answer(&id, Answer { kind: AnswerKind::Answers(items) })`。

- [ ] **Step 4: 运行测试**

Run: `cd rust-backend && cargo test --test ask_user && cargo test --lib ask_user`
Expected: PASS。

- [ ] **Step 5: Commit**

```bash
git add rust-backend/src/ask_user.rs rust-backend/src/lib.rs rust-backend/src/questions.rs rust-backend/src/routes/mod.rs rust-backend/tests/ask_user.rs
git commit -m "feat(backend): 支持多问题提问卡片载荷与应答校验接口"
```

---

### Task 8: 工具循环执行 `AskUserQuestion`

**Files:**
- Modify: `rust-backend/src/orchestrator.rs`
- Modify: `rust-backend/tests/ask_user.rs`

**Interfaces:**
- `RunContext` 新增 `async fn ask_user_question(&self, args: &serde_json::Value, run_ref: &str) -> agent_tools::ToolResult`（内部调用 `ask_question_wait` 的多问题版本）。
- `wait_for_question_answer` 处理 `AnswerKind::Answers` 并在 `delay_ms == 0` / `Expired` / `Skip` 下对多问题载荷写 `answers`（首选项/空）与 `status`。

- [ ] **Step 1: 写失败集成测试（`tests/ask_user.rs`）**

ScriptedLlm（复制 `agent_tools.rs` 骨架，`setup_session_with_prior_user` 走追问）：
- 主控第一轮调用 `AskUserQuestion`（2 个问题：单选 + 多选）；
- 断言 SSE 出现 `question_update`，卡片消息 `kind=question` 含 `questions[0].options[0].description` 与 `multi_select=true`；
- 全速模式（`delay_ms=0`）自动按首选项回答，主控下一轮请求的 `FunctionResponse` 包含首选项 label/description；随后模型输出最终答复，`session_done`；
- 非法 `AskUserQuestion` 入参（0 问题）→ 返回错误结果 `ok:false` 且不产生 `question_update`；
- 单次工具循环第 3 次调用 `AskUserQuestion` 被拒绝（`MAX_ASK_USER = 2`）。

- [ ] **Step 2: 运行确认失败**

Run: `cd rust-backend && cargo test --test ask_user`
Expected: FAIL。

- [ ] **Step 3: 实现**

`wait_for_question_answer`：
- 多问题卡片判定：`question.get("questions").is_some()`；
- `AnswerKind::Answers(items)`：`ask_user::validate_answers` 再兜底校验（防绕过路由）→ 写 `updated["status"]="answered"`、`updated["answers"] = serde_json::to_value(&items)`；
- `delay_ms == 0`：多问题卡片取每题第一个选项生成 `answers`，status 设为 `"answered"`（保持旧单问题行为不变）；
- `Skip`：多问题写 `status="skipped"`、`answers=[]`；
- `Expired`：多问题写 `status="expired"`、`answers=[]`（由 `ask_user::format_answers_for_model` 按状态说明“超时默认：首选项”）；
- 旧 `AnswerKind::Option/Custom` 对多问题卡片视为非法（忽略并保持等待？不：路由已按结构校验，直接按 Skip 处理并记录 warning）。
- `QuestionOutcome` 增加字段 `pub answers: Vec<ask_user::AnswerItem>`（旧构造补 `Vec::new()`）。

`ask_user_question`：

```rust
async fn ask_user_question(&self, args: &serde_json::Value, run_ref: &str) -> agent_tools::ToolResult {
    let questions = match crate::ask_user::parse_questions(args) {
        Ok(q) => q, Err(err) => return agent_tools::ToolResult { ok: false, events: vec![], output: err },
    };
    let n = self.asks.fetch_add(1, std::sync::atomic::Ordering::SeqCst) + 1;
    if n > agent_tools::MAX_ASK_USER {
        return agent_tools::ToolResult { ok: false, events: vec![], output: format!("本次工具循环最多调用 AskUserQuestion {} 次", agent_tools::MAX_ASK_USER) };
    }
    let auto_continue_at = (chrono::Utc::now() + chrono::Duration::seconds(60)).to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
    let payload = crate::ask_user::build_question_payload(&questions, &auto_continue_at);
    let msg = match self.start_message_full("agent", Some("lead"), Some("question"), None, Some(run_ref), Some(payload.clone()), None, None, "", "done").await {
        Ok(m) => m, Err(err) => return agent_tools::ToolResult { ok: false, events: vec![], output: format!("创建提问卡片失败：{err}") },
    };
    self.end_message(&msg, "question").await;
    let outcome = self.wait_for_question_answer(&msg, &payload, "").await;
    let output = crate::ask_user::format_answers_for_model(&payload, &outcome.answers, &outcome.status);
    agent_tools::ToolResult { ok: true, events: vec![], output }
}
```

`stream_llm_with_tools` 循环内工具分支扩展：

```rust
let result = if name == "dispatch_agent" {
    self.dispatch_follow_up_agent(&args).await
} else if name == "AskUserQuestion" {
    self.ask_user_question(&args, &self.run_id).await
} else {
    agent_tools::execute(...).await
};
```

注意：`AskUserQuestion` 不写入主控消息的 `tools` / 不发 `tool_update`（跳过 `tools_list.push`、`save_message_tools`、`ToolUpdate` 与 `record_tool_segment` 分支，仅保留 `contents.push(FunctionResponse)`）；`dispatch_agent` 保持正常工具卡片。

- [ ] **Step 4: 运行测试**

Run: `cd rust-backend && cargo test --test ask_user && cargo test --test agent_tools`
Expected: PASS（`agent_tools.rs` 现有 seen_tools 断言允许 4 个会话工具为子集，若因追问主控多出 `AskUserQuestion` 只需确保包含断言仍成立；如断言要求恰好 4 个，改为包含检查）。

- [ ] **Step 5: Commit**

```bash
git add rust-backend/src/orchestrator.rs rust-backend/tests/ask_user.rs rust-backend/tests/agent_tools.rs
git commit -m "feat(backend): 工具循环支持 AskUserQuestion 多问题卡片"
```

---

### Task 9: 替换首轮规划前的固定提问

**Files:**
- Modify: `rust-backend/src/orchestrator.rs`（`execute_run` 首轮提问块、新增 `clarify_before_plan`、`RunContext` 增加 `asked_outputs: Mutex<Vec<String>>`）
- Modify: `rust-backend/tests/llm_artifacts.rs`（FakeLlm 识别新阶段标记；新增首轮 AskUserQuestion 用例）

**Interfaces:**
- `async fn clarify_before_plan(&self, client: &Arc<dyn Llm>, model: &str) -> String`：返回汇总后的 `confirmed` 方向文本（未提问返回空串）。
- `ask_user_question` 成功时把格式化答案 push 到 `self.asked_outputs`。
- FakeLlm 约定标记：澄清阶段 system 含 `【需求澄清阶段】`；评审决策阶段（Task 10）system 含 `【评审后的修复决策】`。

- [ ] **Step 1: 修改 FakeLlm 并写失败测试**

在 `tests/llm_artifacts.rs` 的 `FakeLlm::generate_content` 中，按 system 内容优先返回：

```rust
if system.contains("【需求澄清阶段】") {
    return Ok(stream_of(text_response("可以开始拆解。")));
}
if system.contains("【评审后的修复决策】") {
    return Ok(stream_of(text_response(r#"{"action":"fix","note":"按默认修复"}"#)));
}
```

（`run_prompt` 流程仍走全速 `delay_ms=0`，原有断言不变。）

新增 `first_turn_clarify_uses_ask_user_question_in_llm_mode`：
- 用 `ScriptedLlm`（参考 `tests/agent_tools.rs`）或在 `FakeLlm` 增加模式：澄清阶段首次返回 `AskUserQuestion` 调用（1 问 2 选，`label:"先做可运行版本"`、`description:"含文档与代码"`），收到 `FunctionResponse` 后返回「可以开始拆解。」；规划与后续阶段返回固定合法计划/文本；
- 断言：产生 `kind=question` 消息且 `questions[0].options[0].description` 存在；`question_update` 后 `status="answered"` 且 `answers[0].selected_option_ids=["opt_1"]`；之后 `plan_with_llm` 的请求文本包含 `已确认的初版方向` 与 `先做可运行版本`；不再出现旧固定文案「在生成草案前，还有一个关键点需要与你确认」。

- [ ] **Step 2: 运行确认失败**

Run: `cd rust-backend && cargo test --test llm_artifacts first_turn_clarify`
Expected: FAIL（旧流程走固定模板）。

- [ ] **Step 3: 实现**

`execute_run` 中把原固定提问块按 `ctx.backend` 分支：

```rust
let (confirmed, confirmed_prefix) = match ctx.backend.clone() {
    TextBackend::Mock => {
        let auto_continue_at = (chrono::Utc::now() + chrono::Duration::seconds(60)).to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
        let question = mock::build_question(&prompt, &auto_continue_at);
        let (_q_msg, decision) = ctx.ask_question_wait(question, mock::DEFAULT_OPTION_ID, "我已收到你的需求。在生成草案前，还有一个关键点需要与你确认，确认后我会立即开始拆解任务。", &run_id).await?;
        let prefix = if decision.status == "answered" { format!("已确认：{}", decision.label) } else { format!("按默认方向继续：{}", decision.label) };
        (decision.label.clone(), prefix)
    }
    TextBackend::Llm { client, model } => {
        let confirmed = ctx.clarify_before_plan(&client, &model).await;
        let prefix = if confirmed.trim().is_empty() { "需求较明确，直接开始拆解".to_string() } else { format!("已确认：{}", mock::truncate_chars(&confirmed, 120)) };
        (confirmed, prefix)
    }
};
```

（`confirmed` 传给 `planner::plan_with_llm(..., &confirmed, ...)`；如后面还有其它使用 `confirmed_prefix` 的位置照旧。）

`clarify_before_plan`：

```rust
async fn clarify_before_plan(&self, client: &Arc<dyn Llm>, model: &str) -> String {
    self.asked_outputs.lock().unwrap_or_else(|e| e.into_inner()).clear();
    self.asks.store(0, std::sync::atomic::Ordering::SeqCst);
    let system = format!(
        "{}\n\n【需求澄清阶段】在拆解任务前，如果需求存在确实影响方案的关键歧义，可调用 AskUserQuestion（每轮 1-4 个问题，最多 2 轮）；如果信息足够明确，不要提问，直接回复“可以开始拆解”。不要为了确认而确认。",
        agents::instruction_for("lead")
    );
    let user = format!("用户需求：{}", self.prompt);
    let msg = match self.start_message("agent", Some("lead"), Some("normal"), None, None, None, "", "streaming").await { Ok(m) => m, Err(_) => return String::new() };
    let tools = agent_tools::clarify_lead_declarations();
    let _ = self.stream_llm_with_tools(client, model, &msg, &system, &user, Some("normal"), "lead", None, tools, false).await;
    let outputs = self.asked_outputs.lock().unwrap_or_else(|e| e.into_inner()).clone();
    outputs.join("\n")
}
```

`stream_llm_with_tools` 的 `AskUserQuestion` 分支在成功 `ok` 时追加 `self.asked_outputs.push(output.clone())`（在 `ask_user_question` 成功返回前执行）。`RunContext` 增加 `asked_outputs: Mutex<Vec<String>>` 并在 `execute_run` 初始化。

`plan_with_llm` 的 direction 为空时现有文案仍为“用户需求：…”；非空时现有逻辑已带「用户已确认的初版方向」。

- [ ] **Step 4: 运行测试**

Run: `cd rust-backend && cargo test --test llm_artifacts`
Expected: 原有与新增用例 PASS。

- [ ] **Step 5: Commit**

```bash
git add rust-backend/src/orchestrator.rs rust-backend/tests/llm_artifacts.rs
git commit -m "feat(backend): 真实模型首轮改为按需调用 AskUserQuestion 澄清"
```

---

### Task 10: 替换评审后的固定修复确认

**Files:**
- Modify: `rust-backend/src/orchestrator.rs`（评审后决策块 + 新增 `decide_after_review`）
- Modify: `rust-backend/src/planner.rs`（`extract_json_object` 改为 `pub fn extract_json_object`）
- Modify: `rust-backend/tests/llm_artifacts.rs`（skip / 非法 JSON 用例）

**Interfaces:**
- `async fn decide_after_review(&self, client: &Arc<dyn Llm>, model: &str, review_result: &str, review_context: &str) -> bool`：返回 `skip_fix`（`true` 跳过修复复检，`false` 走原有 coder 修复 + reviewer 复检）。
- `planner::extract_json_object(raw: &str) -> Option<&str>` 对外可见。

- [ ] **Step 1: 写失败测试**

在 `tests/llm_artifacts.rs`：
- `FakeMode` 增加 `ReviewSkip`、`ReviewInvalidJson`；
- `ReviewSkip` 在 system 含 `【评审后的修复决策】` 时返回 `{"action":"skip","note":"用户暂不修复"}`；`ReviewInvalidJson` 返回 `"不知道"`；
- 断言 `ReviewSkip`：流程无 coder 修复任务（无「修复评审问题」任务/Task 数为 4）、无 reviewer 复检指派；
- 断言 `ReviewInvalidJson`：发 `warning` 事件，仍执行默认修复（Task 数为 5，含修复任务）；
- 默认 `Normal` 模式走 `fix`（现有用例保持）。

- [ ] **Step 2: 运行确认失败**

Run: `cd rust-backend && cargo test --test llm_artifacts review_decision`
Expected: FAIL。

- [ ] **Step 3: 实现**

将 `execute_run` 中评审后固定提问块按 `ctx.backend` 分支（`TextBackend::Mock` 保留原逻辑），LLM 改为：

```rust
let skip_fix = match ctx.backend.clone() {
    TextBackend::Mock => {
        let auto_continue_at = (chrono::Utc::now() + chrono::Duration::seconds(60)).to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
        let (_fix_q_msg, fix_decision) = ctx.ask_question_wait(mock::build_follow_up_question(&auto_continue_at), mock::DEFAULT_FIX_OPTION_ID, "评审已完成。在收尾前，还有一个点需要与你确认：评审发现 2 个待改进项，确认后我会安排编码 Agent 修复并请评审复检。", &run_id).await?;
        matches!(fix_decision.option_id.as_deref(), Some("opt_note") | Some("opt_ship"))
    }
    TextBackend::Llm { client, model } => {
        ctx.decide_after_review(&client, &model, &review_result, &review_context).await
    }
};
```

`decide_after_review`：

```rust
async fn decide_after_review(&self, client: &Arc<dyn Llm>, model: &str, review_result: &str, review_context: &str) -> bool {
    let system = format!(
        "{}\n\n【评审后的修复决策】评审已完成。如果存在需要用户取舍的待改进项，可调用一次 AskUserQuestion 向用户确认是否立即修复；确认后（或不提问）最终只输出一个 JSON 对象：{{\"action\":\"fix\"|\"skip\",\"note\":\"...\"}}。action=fix 表示安排编码 Agent 修复并复检，skip 表示暂不修复。",
        agents::instruction_for("lead")
    );
    let user = format!("用户需求：{}\n\n评审结论：\n{}\n\n前序产出摘要：\n{}", self.prompt, clip_text(review_result, 1200), clip_text(review_context, 800));
    self.asks.store(0, std::sync::atomic::Ordering::SeqCst);
    let msg = match self.start_message("agent", Some("lead"), Some("normal"), None, None, None, "", "streaming").await { Ok(m) => m, Err(_) => return false };
    let tools = agent_tools::clarify_lead_declarations();
    let text = match self.stream_llm_with_tools(client, model, &msg, &system, &user, Some("normal"), "lead", None, tools, false).await {
        Ok(t) => t,
        Err(err) => {
            tracing::warn!("评审后修复决策失败，按默认修复继续：{err}");
            let _ = self.emit(EngineEvent::Warning { message: format!("评审后修复决策失败，已按默认修复继续：{err}") }).await;
            return false;
        }
    };
    let Some(json) = planner::extract_json_object(&text) else {
        tracing::warn!("评审后修复决策不是 JSON，按默认修复继续");
        let _ = self.emit(EngineEvent::Warning { message: "评审后修复决策解析失败，已按默认修复继续".into() }).await;
        return false;
    };
    #[derive(serde::Deserialize)]
    struct Decision { action: String }
    match serde_json::from_str::<Decision>(json) {
        Ok(d) if d.action.trim().eq_ignore_ascii_case("skip") => true,
        Ok(d) if d.action.trim().eq_ignore_ascii_case("fix") => false,
        _ => {
            let _ = self.emit(EngineEvent::Warning { message: "评审后修复决策无效，已按默认修复继续".into() }).await;
            false
        }
    }
}
```

`planner.rs`：`fn extract_json_object` 改为 `pub fn extract_json_object`。

- [ ] **Step 4: 运行测试**

Run: `cd rust-backend && cargo test --test llm_artifacts && cargo test --test interaction`
Expected: PASS（演示模式固定确认逻辑不变）。

- [ ] **Step 5: Commit**

```bash
git add rust-backend/src/orchestrator.rs rust-backend/src/planner.rs rust-backend/tests/llm_artifacts.rs
git commit -m "feat(backend): 评审后修复确认改为模型按需提问并输出决策 JSON"
```

---

### Task 11: 追问历史包含提问卡片问答摘要

**Files:**
- Modify: `rust-backend/src/orchestrator.rs`（`build_follow_up_history`）
- Modify: `rust-backend/tests/ask_user.rs` 或 `tests/llm_artifacts.rs`

**Interfaces:**
- Consumes: `ask_user::summarize_question_for_history(&Value) -> Option<String>`。
- Produces: `build_follow_up_history` 的【历史对话】包含 `主控提问：…` 行（旧单问题与多问题卡片都支持）。

- [ ] **Step 1: 写失败测试**

在 `tests/llm_artifacts.rs` 的 `follow_up_turn_uses_history_and_artifacts_in_llm_mode` 增加断言：会话中先有一张已回答的问题卡片（可复用 Task 9 的澄清卡片或手工通过 REST 创建 `kind=question` 消息），追问轮的模型请求 user 文本同时包含 `主控提问：` 与所选选项 label。

- [ ] **Step 2: 运行确认失败**

Run: `cd rust-backend && cargo test --test llm_artifacts follow_up_turn`
Expected: 新断言 FAIL。

- [ ] **Step 3: 实现**

`build_follow_up_history` 的消息遍历匹配增加分支：

```rust
"agent" if m.kind.as_deref() == Some("question") => {
    if let Some(summary) = m.question.as_ref().and_then(crate::ask_user::summarize_question_for_history) {
        dialog.push(format!("主控提问：{}", clip_text(&summary, 300)));
    }
}
```

（放在 `"agent" if matches!(kind, None | Some("normal") | Some("summary") | Some("dispatch"))` 分支之前；截断后仍受总 6000 字上限约束。）

- [ ] **Step 4: 运行测试**

Run: `cd rust-backend && cargo test --test llm_artifacts follow_up_turn && cargo test --test ask_user`
Expected: PASS。

- [ ] **Step 5: Commit**

```bash
git add rust-backend/src/orchestrator.rs rust-backend/tests/llm_artifacts.rs
git commit -m "feat(backend): 追问历史包含提问卡片问答摘要"
```

---

### Task 12: 前端多问题卡片类型与 `ClarificationCard`

**Files:**
- Modify: `app/frontend/src/lib/types.ts`
- Modify: `app/frontend/src/components/chat/ClarificationCard.tsx`
- Modify: `app/frontend/tests/integration/chatCards.test.tsx`

**Interfaces:**
- `ClarificationQuestionOption { id; label; description? }`
- `ClarificationQuestion { id; prompt; header?; multi_select?: boolean; options: ClarificationQuestionOption[] }`
- `ClarificationAnswerItem { question_id; selected_option_ids?: string[]; custom_text?: string | null }`
- `Clarification` 增加 `questions?: ClarificationQuestion[]`、`answers?: ClarificationAnswerItem[]`；`ClarificationOption` 增加 `description?: string`。
- `QuestionAnswer` 增加 `answers?: ClarificationAnswerItem[]`。
- `ClarificationCard` 多问题时调用 `onAnswer({ answers })`，提交按钮文案为 `提交`；单问题沿用 `下一个` 与旧载荷。

- [ ] **Step 1: 写失败测试（`chatCards.test.tsx`）**

```tsx
const multiQuestion: Clarification = {
  questions: [
    {
      id: 'q1', prompt: '初版优先交付什么？', header: '范围', multi_select: false,
      options: [
        { id: 'opt_1', label: '可运行版本', description: '含代码与文档' },
        { id: 'opt_2', label: '仅原型', description: '只做界面' },
      ],
    },
    {
      id: 'q2', prompt: '需要哪些能力？', header: '能力', multi_select: true,
      options: [
        { id: 'opt_1', label: '导出', description: '支持导出文件' },
        { id: 'opt_2', label: '预览', description: '在线预览' },
      ],
    },
  ],
  allow_custom: true, status: 'waiting',
};

it('renders multi questions with descriptions and multiSelect checkboxes', () => {
  render(<ClarificationCard question={multiQuestion} />);
  expect(screen.getByText('初版优先交付什么？')).toBeInTheDocument();
  expect(screen.getByText('含代码与文档')).toBeInTheDocument();
  expect(screen.getByRole('radio', { name: /可运行版本/ })).toBeInTheDocument();
  expect(screen.getAllByRole('checkbox')).toHaveLength(2);
  expect(screen.getByRole('button', { name: '提交' })).toBeDisabled();
});

it('submits multi answers with single, multiSelect and custom text', () => {
  const onAnswer = vi.fn();
  render(<ClarificationCard question={multiQuestion} onAnswer={onAnswer} />);
  fireEvent.click(screen.getByRole('radio', { name: /可运行版本/ }));
  fireEvent.click(screen.getByRole('checkbox', { name: /导出/ }));
  fireEvent.click(screen.getByRole('checkbox', { name: /预览/ }));
  fireEvent.click(screen.getByRole('button', { name: '提交' }));
  expect(onAnswer).toHaveBeenCalledWith({
    answers: [
      { question_id: 'q1', selected_option_ids: ['opt_1'], custom_text: null },
      { question_id: 'q2', selected_option_ids: ['opt_1', 'opt_2'], custom_text: null },
    ],
  });
});

it('summarizes answered multi questions per item', () => {
  render(<ClarificationCard question={{
    ...multiQuestion, status: 'answered',
    answers: [
      { question_id: 'q1', selected_option_ids: ['opt_1'], custom_text: null },
      { question_id: 'q2', selected_option_ids: ['opt_2'], custom_text: null },
    ],
  }} />);
  expect(screen.getByText(/可运行版本/)).toBeInTheDocument();
  expect(screen.getByText(/预览/)).toBeInTheDocument();
});
```

- [ ] **Step 2: 运行确认失败**

Run: `cd app/frontend && pnpm vitest run tests/integration/chatCards.test.tsx`
Expected: 多问题用例 FAIL（未渲染）。

- [ ] **Step 3: 实现**

`types.ts` 按 Interfaces 增加类型；`ClarificationCard.tsx` 开头判断 `const questions = question.questions ?? []` 与 `const isMulti = questions.length > 0`。多问题状态：

```tsx
const [selectedMap, setSelectedMap] = useState<Record<string, string[]>>(() => {
  const init: Record<string, string[]> = {};
  for (const q of questions) {
    const item = question.answers?.find((a) => a.question_id === q.id);
    init[q.id] = item?.selected_option_ids ?? [];
  }
  return init;
});
const [customMap, setCustomMap] = useState<Record<string, string>>(() => {
  const init: Record<string, string> = {};
  for (const q of questions) {
    const item = question.answers?.find((a) => a.question_id === q.id);
    init[q.id] = item?.custom_text ?? '';
  }
  return init;
});
const answered = (q: ClarificationQuestion) => (selectedMap[q.id]?.length ?? 0) > 0 || Boolean(customMap[q.id]?.trim());
const canSubmit = questions.every(answered);
```

多问题已结束状态（`!waiting`）渲染每题的摘要：`question.answers` 按 `question_id` 映射到选项 label；有 `custom_text` 显示 `其他：…`；`status === 'expired'` 若无 answers 显示「已自动继续（默认选项）」；`skipped` 显示「已跳过」。等待状态按题渲染 header（小标签）、prompt、选项按钮：

- 单选：`role="radio"`, `aria-checked`，点击设置 `selectedMap[q.id]=[opt.id]` 并清空该题 `customMap`；
- 多选：`role="checkbox"`, `aria-checked`，点击切换 `opt.id` 在数组中的存在；
- 每题下方渲染说明文字 `opt.description`（次级样式）；
- `question.allow_custom` 时每题渲染输入框，`aria-label={`其他答案-${q.id}`}`，输入时清空该题选择；
- 底部按钮：`button 全部跳过` → `onAnswer?.({ skip: true })`；主按钮文案 `提交`，点击 `onAnswer?.({ answers: questions.map((q) => ({ question_id: q.id, selected_option_ids: selectedMap[q.id] ?? [], custom_text: customMap[q.id]?.trim() || null })) })`。
- 倒计时逻辑复用现有 `auto_continue_at`。

- [ ] **Step 4: 运行测试**

Run: `cd app/frontend && pnpm vitest run tests/integration/chatCards.test.tsx`
Expected: 新旧用例全部 PASS。

- [ ] **Step 5: Commit**

```bash
git add app/frontend/src/lib/types.ts app/frontend/src/components/chat/ClarificationCard.tsx app/frontend/tests/integration/chatCards.test.tsx
git commit -m "feat(frontend): 提问卡片支持多问题与多选"
```

---

### Task 13: 前端应答载荷透传与同步

**Files:**
- Modify: `app/frontend/src/lib/remoteData.ts`
- Modify: `app/frontend/tests/unit/remoteData.test.ts`
- Modify: `app/frontend/tests/unit/workspace.test.tsx` 或 `tests/integration/sessionPage.test.tsx`（按现有覆盖补一条 `question_update` 多问题用例）

**Interfaces:**
- `answerQuestion(messageId, answer)`：当 `answer.answers` 存在时 payload 增加 `answers: answer.answers`（键名保持 `question_id` / `selected_option_ids` / `custom_text`）。

- [ ] **Step 1: 写失败测试**

`tests/unit/remoteData.test.ts` 增加：

```ts
it('sends multi-question answers array', async () => {
  const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(jsonResponse({ ok: true }));
  await answerQuestion('msg_q_multi', {
    answers: [{ question_id: 'q1', selected_option_ids: ['opt_1'], custom_text: null }],
  });
  const calls = fetchCalls(fetchSpy);
  expect(JSON.parse(String(calls[0].init?.body))).toEqual({
    answers: [{ question_id: 'q1', selected_option_ids: ['opt_1'], custom_text: null }],
  });
});
```

- [ ] **Step 2: 运行确认失败**

Run: `cd app/frontend && pnpm vitest run tests/unit/remoteData.test.ts`
Expected: 新用例 FAIL（payload 为空）。

- [ ] **Step 3: 实现**

```ts
if (answer.answers) payload.answers = answer.answers;
```

检查 `SessionPage.tsx` 的 `handleAnswerQuestion`：远端模式 `answerQuestion(messageId, answer)` 已整体透传，无需改动；确认 `workspace.tsx` / `store.ts` 对 `kind=question` 的跳过逻辑仅依赖 `status`，对多问题结构天然生效。若 `question_update` 事件类型未限制字段（`question: Clarification`），无需改 `agui.ts`。

- [ ] **Step 4: 运行测试**

Run: `cd app/frontend && pnpm test`
Expected: 前端单测/集成测试 PASS。若 `workspace.test.tsx` 需要覆盖多问题，补一条 reducer 用例：`question_update` 后 `question.questions` 与 `answers` 完整保留。

- [ ] **Step 5: Commit**

```bash
git add app/frontend/src/lib/remoteData.ts app/frontend/tests/unit/remoteData.test.ts
git commit -m "feat(frontend): 提问卡片应答透传多问题答案"
```

---

### Task 14: 文档同步与全量回归

**Files:**
- Modify: `rust-backend/README.md`、`rust-backend/docs/API.md`、`.atoms/ARCHITECTURE.md`、`.atoms/ATOMS.md`

- [ ] **Step 1: 更新文档**

- `rust-backend/README.md`：真实模型模式说明补充——各角色模型请求带自身历史工作轨迹；追问阶段主控通过 `dispatch_agent` 按需分派（限额 3）、子 Agent 具备 4 个会话工具；`AskUserQuestion` 替换首轮两处固定提问（多问题卡片，演示模式保留模板）。
- `rust-backend/docs/API.md`：`POST /api/messages/{id}/answer` 新增 `answers` 字段与校验规则；`message.question` 增加 `questions` / `answers` 结构；说明追问分派会产生 `task_update` / `assignment_update` 与嵌套消息、分派后主控汇总消息在最后创建。
- `.atoms/ARCHITECTURE.md`：模块表增加 `agent_history`、`ask_user`；数据契约补充多问题卡片与追问分派事件序列；文件树计划同步测试文件。
- `.atoms/ATOMS.md`：Key Decisions 增加本次三条（独立历史上下文、追问内联工具分派、AskUserQuestion 多问题卡片）。

- [ ] **Step 2: 全量验证**

Run: `cd rust-backend && cargo test`
Expected: 全部 Rust 单元/集成测试 PASS。

Run: `cd app/frontend && pnpm test && pnpm typecheck && pnpm lint && pnpm build`
Expected: 全部前端测试、类型检查、lint、构建 PASS；若 lint/build 存在既有基线问题，记录原始输出并在最终报告中说明。

- [ ] **Step 3: 检查兼容性回归清单**

- `tests/interaction.rs`：演示模式首轮仍出现两张固定模板 `question_update`；追问未命中直接回复、命中分派各一例；
- `tests/llm_artifacts.rs`：无提问时不产生 `question_update`；评审 `skip` / `fix` / 非法 JSON 回退；
- `tests/follow_up_dispatch.rs`：消息顺序、嵌套 `parent_ref`、子 Agent 工具集不含 `dispatch_agent` / `AskUserQuestion`；
- `tests/agent_tools.rs`：主控追问声明包含 6 个工具（4 会话 + dispatch + AskUserQuestion），子 Agent 仅 4 个；
- 前端 `chatCards.test.tsx` 旧单问题用例全部保持 PASS。

- [ ] **Step 4: Commit**

```bash
git add rust-backend/README.md rust-backend/docs/API.md .atoms/ARCHITECTURE.md .atoms/ATOMS.md
git commit -m "docs: 同步 Agent 独立上下文、追问分派与 AskUserQuestion 说明"
```

