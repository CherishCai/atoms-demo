//! 内置演示编排的文案与产出生成器。
//!
//! 所有文案都从用户输入动态生成（提取主题、关键词判断技术栈、嵌入原文摘录），
//! 不依赖固定写死的整段文本；与前端 `src/lib/demoEngine.ts` 的风格保持一致。

use serde_json::{Value, json};

#[derive(Debug, Clone)]
pub struct Deliverable {
    pub name: String,
    pub path: String,
    pub summary: String,
    pub content: String,
}

#[derive(Debug, Clone)]
pub struct TaskPlan {
    pub title: String,
    pub description: String,
    pub agent: String,
    /// 该任务的交付文件（至少一个；首个为主交付文件）。
    pub deliverables: Vec<Deliverable>,
}

impl TaskPlan {
    /// 首个交付文件（兼容仅关注主交付文件的调用方）。
    pub fn primary_deliverable(&self) -> Option<&Deliverable> {
        self.deliverables.first()
    }
}

/// 把空白折叠后截断到 `max` 个字符，超出部分以省略号结尾。
pub fn truncate_chars(text: &str, max: usize) -> String {
    let clean = text.split_whitespace().collect::<Vec<_>>().join(" ");
    if clean.chars().count() > max {
        let mut s: String = clean.chars().take(max).collect();
        s.push('…');
        s
    } else {
        clean
    }
}

fn topic(prompt: &str) -> String {
    truncate_chars(prompt, 28)
}

fn excerpt(prompt: &str, max: usize) -> String {
    prompt.trim().chars().take(max).collect()
}

fn is_backend(kw: &str) -> bool {
    ["rust", "后端", "axum", "api", "服务端", "sqlite", "数据库"]
        .iter()
        .any(|k| kw.contains(k))
}

fn is_frontend(kw: &str) -> bool {
    // 与沙箱镜像选择共用同一套前端关键词，避免演示文案与镜像选择口径不一致。
    crate::sandbox::is_frontend_prompt(kw)
}

fn is_doc(kw: &str) -> bool {
    ["文档", "方案", "说明", "prd", "设计"]
        .iter()
        .any(|k| kw.contains(k))
}

fn is_data(kw: &str) -> bool {
    ["数据", "报表", "统计", "分析", "看板"]
        .iter()
        .any(|k| kw.contains(k))
}

fn stack_summary(kw: &str) -> String {
    match (is_frontend(kw), is_backend(kw)) {
        (true, true) => "前端页面 + 后端接口".to_string(),
        (true, false) => "前端页面与交互".to_string(),
        (false, true) => "后端接口与存储".to_string(),
        (false, false) => "核心功能模块".to_string(),
    }
}

/// 根据用户输入生成四段式任务计划（与前端 `planFromPrompt` 对应）。
pub fn plan_from_prompt(prompt: &str) -> Vec<TaskPlan> {
    let kw = prompt.to_lowercase();
    let topic = topic(prompt);
    let excerpt_text = excerpt(prompt, 180);
    let backend = is_backend(&kw);
    let frontend = is_frontend(&kw);
    let doc = is_doc(&kw);
    let data = is_data(&kw);
    let stack = stack_summary(&kw);

    let scope_lines = {
        let mut lines = vec![
            "- 核心场景：围绕用户需求完成主流程闭环，优先保证可完整体验".to_string(),
            format!("- 技术范围：{stack}"),
        ];
        if data {
            lines.push("- 数据能力：梳理指标口径、统计维度与展示方式".to_string());
        }
        if doc {
            lines.push("- 文档交付：输出可直接查阅的方案说明".to_string());
        }
        lines.push("- 主要风险：需求边界不清、前后端字段不一致、异常路径缺少兜底".to_string());
        lines.join("\n")
    };

    // 调研报告：每次协作的调研 Agent 都会产出一份基于用户需求的 Markdown 报告。
    let research_content = format!(
        "# 调研报告\n\n## 调研背景\n{excerpt_text}\n\n## 目标用户与核心场景\n- 需求提出者：希望把想法交给智能体团队落地的产品与研发人员\n- 核心场景：需求输入 → 主控拆解 → 子 Agent 执行 → 评审 → 汇总交付\n- 初版范围：{}\n\n## 约束与风险\n- 需求边界不清会导致返工，需要先确认优先级\n- 前后端字段命名与事件协议需保持一致\n- 异常路径需要兜底提示，避免静默失败\n\n## 关键发现\n1. 「{topic}」适合拆成调研、写作、编码、评审四个可核对的任务\n2. 每个任务都应产出可查阅的文件（报告 / 文档 / 代码）\n3. 过程与文件需要实时可见，便于中途介入\n\n## 结论与建议\n建议按「调研 → 文档 → 实现 → 评审」四步推进，每步产出可核对的结果，并在评审后安排一次修复复检。\n",
        if frontend || backend {
            "前端页面 + 后端接口的最小闭环"
        } else {
            "围绕核心流程的最小闭环"
        }
    );

    // 评审报告：核对项、待改进项与复检结果。
    let review_content = "# 评审报告\n\n## 评审结论\n初审通过：五步流程闭环成立，调研报告、方案文档与接口契约均已产出。\n\n## 核对项\n| 检查项 | 结果 |\n| --- | --- |\n| 调研结论是否覆盖目标与约束 | 通过 |\n| 方案文档结构是否完整 | 通过 |\n| 前后端字段命名是否一致 | 待改进 |\n| 异常路径是否有兜底 | 待改进 |\n\n## 待改进项\n1. run_ref 字段命名在前后端转换处不统一\n2. error 事件缺少兜底消息\n\n## 复检结果\n编码 Agent 已统一字段命名并补齐异常路径兜底；复检通过，2 个待改进项均已关闭。\n";

    let doc_content = format!(
        "# 协作方案说明\n\n## 背景\n{excerpt_text}\n\n## 目标与边界\n{scope_lines}\n\n## 协作流程\n1. 主控拆解：理解需求并拆成可执行任务\n2. 分派子 Agent：按任务类型分派给调研 / 写作 / 编码 / 评审\n3. 子 Agent 执行：并行产出，流式回传进展\n4. 评审：检查一致性、完整性与风险\n5. 汇总回复：主控整合结果并交付\n\n## 初版交付\n- 可运行的最小闭环（{stack}）\n- 结构化的任务、文件与过程记录\n- 明确标注后续扩展点\n\n## 后续扩展\n- 接入真实大模型，替换内置演示文案\n- 对接 rust-backend 的 SSE 接口，实现前后端联调\n- 支持多轮追问与任务重跑\n"
    );

    let code_content = format!(
        "// 由编码 Agent 根据需求生成的接口契约草稿（节选）\n// 需求摘要：{}\n\npub struct Message {{\n    pub id: String,\n    pub session_id: String,\n    pub seq: i64,\n    pub role: String,        // user | agent | system\n    pub agent_id: Option<String>,\n    pub content: String,\n    pub status: String,      // streaming | done | error\n    pub kind: Option<String>,// normal | summary | dispatch | activity | question | assignment\n    pub run_ref: Option<String>,\n    pub assignment: Option<String>, // JSON 文本\n    pub tools: Option<String>,      // JSON 文本\n    pub parent_ref: Option<String>,\n    pub created_at: String,\n}}\n\npub struct Task {{\n    pub id: String,\n    pub session_id: String,\n    pub seq: i64,\n    pub title: String,\n    pub description: String,\n    pub assignee_agent_id: String,\n    pub status: String,      // pending | in_progress | done\n    pub result: Option<String>,\n}}\n\nfn main() {{\n    let task = Task {{\n        id: \"tsk_demo\".to_string(),\n        session_id: \"ses_demo\".to_string(),\n        seq: 1,\n        title: \"调研背景与约束\".to_string(),\n        description: \"梳理目标与约束\".to_string(),\n        assignee_agent_id: \"research\".to_string(),\n        status: \"pending\".to_string(),\n        result: None,\n    }};\n    println!(\"models ok: {{}} {{}}\", task.id, task.title);\n}}\n\n// 流式事件：session_status / message_start / message_delta / message_end /\n// question_update / assignment_update / tool_update / step_update / task_update /\n// file_created / session_done / warning / error\n",
        excerpt(prompt, 120)
    );

    vec![
        TaskPlan {
            title: "调研背景与约束".to_string(),
            description: format!("围绕「{topic}」梳理目标用户、核心场景与约束条件。"),
            agent: "research".to_string(),
            deliverables: vec![Deliverable {
                name: "调研报告.md".to_string(),
                path: "docs/调研报告.md".to_string(),
                summary: "调研背景、目标用户与场景、约束与风险、结论与建议。".to_string(),
                content: research_content,
            }],
        },
        TaskPlan {
            title: if doc {
                "撰写方案与交付文档"
            } else {
                "整理结构化说明文档"
            }
            .to_string(),
            description: "把调研结论整理为结构清晰、可直接查阅的说明文档。".to_string(),
            agent: "writer".to_string(),
            deliverables: vec![Deliverable {
                name: "协作方案说明.md".to_string(),
                path: "docs/协作方案说明.md".to_string(),
                summary: "目标、五步协作流程与初版交付边界。".to_string(),
                content: doc_content,
            }],
        },
        TaskPlan {
            title: if backend || frontend {
                "实现前后端核心模块"
            } else {
                "实现核心功能模块"
            }
            .to_string(),
            description: if backend {
                "搭建接口层与存储层，保证数据模型与前端一致。".to_string()
            } else {
                "按方案实现核心交互与数据持久化。".to_string()
            },
            agent: "coder".to_string(),
            deliverables: vec![Deliverable {
                name: "api-contract.rs".to_string(),
                path: "rust-backend/src/models.rs".to_string(),
                summary: "核心实体与流式事件定义（节选）。".to_string(),
                content: code_content,
            }],
        },
        TaskPlan {
            title: "评审产出与风险".to_string(),
            description: "核对任务闭环、字段一致性与异常处理，给出改进建议。".to_string(),
            agent: "reviewer".to_string(),
            deliverables: vec![Deliverable {
                name: "评审报告.md".to_string(),
                path: "docs/评审报告.md".to_string(),
                summary: "评审结论、核对项、待改进项与复检结果。".to_string(),
                content: review_content.to_string(),
            }],
        },
    ]
}

/// 运行时生成的各阶段文案（与真实模型调用共用同一套阶段名）。
pub fn stage_text(role_id: &str, stage: &str, prompt: &str, context: &str) -> String {
    let kw = prompt.to_lowercase();
    let topic = topic(prompt);
    let stack = stack_summary(&kw);
    let backend = is_backend(&kw);
    let frontend = is_frontend(&kw);
    let data = is_data(&kw);
    let doc = is_doc(&kw);

    match stage {
        "decompose" => {
            format!("收到需求。我先将「{topic}」拆解为 4 个任务，再分派给对应的子 Agent：")
        }
        "dispatch" => {
            let focus = if data {
                "数据口径与统计维度"
            } else if backend {
                "接口与存储模型"
            } else if frontend {
                "页面结构与交互状态"
            } else {
                "核心流程与边界"
            };
            format!(
                "任务已分派：@调研 负责背景约束与{focus}，@写作 负责方案文档，@编码 负责核心模块，@评审 负责质量把关。"
            )
        }
        "research" => {
            let mut out = format!("围绕「{topic}」，我梳理了目标与边界：\n");
            out.push_str(&format!("- 核心场景：{}\n", excerpt(prompt, 90)));
            out.push_str(&format!(
                "- 技术范围：{stack}，初版优先保证主流程可完整体验\n"
            ));
            if data {
                out.push_str("- 数据要点：明确指标口径、统计周期与展示维度，避免口径歧义\n");
            }
            out.push_str("- 主要风险：需求边界模糊、字段命名不一致、异常路径缺少兜底\n");
            out.push_str(
                "结论：建议按「调研 → 文档 → 实现 → 评审」四步推进，每步产出可核对的结果。",
            );
            out
        }
        "writer" => format!(
            "文档已完成，包含背景、目标与边界、五步协作流程、初版交付与后续扩展建议，已输出到 docs/协作方案说明.md（对应需求「{topic}」{}）。",
            if doc {
                "，并按交付文档要求补充了目录与边界说明"
            } else {
                ""
            }
        ),
        "coder" => {
            let detail = if backend && frontend {
                "统一数据模型 + SSE 流式事件接口，前端与后端共享同一套字段定义（snake_case）"
            } else if backend {
                "REST 接口 + SQLite 持久化，会话/消息/任务/文件字段与前端保持一致"
            } else if frontend {
                "核心交互状态与本地持久化，刷新后可恢复会话进度"
            } else {
                "核心流程模块与状态管理，关键路径均带异常兜底"
            };
            format!(
                "核心模块已实现：{detail}。关键取舍：先保证主流程闭环，再补齐扩展点（对应需求「{topic}」）。"
            )
        }
        "review" => {
            let extra = if backend || frontend {
                "前后端字段命名一致（snake_case），事件类型与接口文档一致"
            } else if data {
                "指标口径与统计维度已在文档中对齐"
            } else {
                "任务闭环成立，产出文件已归档到对应任务"
            };
            format!(
                "评审结论：五步流程闭环成立，{extra}。发现 2 个待改进项：run_ref 字段命名不统一、error 事件缺少兜底消息；建议安排编码 Agent 修复后复检（对应需求「{topic}」）。{}",
                if context.trim().is_empty() {
                    String::new()
                } else {
                    String::from("已结合任务产出逐项核对。")
                }
            )
        }
        "fix" => {
            let detail = if backend || frontend {
                "已统一前后端字段命名，并为异常路径补上兜底提示"
            } else {
                "已按评审意见完成 2 处修改，并为异常路径补上兜底提示"
            };
            format!(
                "修复完成：{detail}；本地检查与 lint 均通过，可以请评审复检（对应需求「{topic}」）。{}",
                if context.trim().is_empty() {
                    String::new()
                } else {
                    String::from("修改前已对照评审意见逐项确认。")
                }
            )
        }
        "recheck" => format!(
            "复检通过：2 个待改进项均已关闭，本轮协作可以进入汇总（对应需求「{topic}」）。{}",
            if context.trim().is_empty() {
                String::new()
            } else {
                String::from("复检时重新跑了一遍 lint 并核对修复点。")
            }
        ),
        "follow_up_dispatch" => format!(
            "收到追问，这个问题由对应的子 Agent 来处理：{}",
            excerpt(prompt, 60)
        ),
        "follow_up_summary" => format!("已完成追问分派的处理：{}", excerpt(context, 160)),
        _ => format!("已处理「{topic}」相关任务（角色：{role_id}）。"),
    }
}

/// 主控在生成草案前的提问卡片内容（`kind=question` 消息的 `question` 字段）。
pub fn build_question(prompt: &str, auto_continue_at: &str) -> Value {
    json!({
        "prompt": format!("在生成草案前，还有一个关键点需要与你确认：围绕「{}」，初版希望优先交付什么？", truncate_chars(prompt, 26)),
        "options": [
            { "id": "opt_runnable", "label": "先做可运行版本 + 设计文档" },
            { "id": "opt_prototype", "label": "前端原型 + 后端代码" },
            { "id": "opt_frontend", "label": "只做前端原型" }
        ],
        "allow_custom": true,
        "status": "waiting",
        "auto_continue_at": auto_continue_at
    })
}

/// 默认选项标签（演示编排在无前端交互时按默认选项继续）。
pub const DEFAULT_OPTION_ID: &str = "opt_runnable";
pub const DEFAULT_OPTION_LABEL: &str = "先做可运行版本 + 设计文档";

/// 评审后的追问确认卡片（第二张 `kind=question`），确认是否立即安排修复与复检。
pub fn build_follow_up_question(auto_continue_at: &str) -> Value {
    json!({
        "prompt": "评审已完成。在收尾前，还有一个点需要与你确认：评审发现 2 个待改进项（字段命名不一致、异常路径缺少兜底），是否立即安排编码 Agent 修复并复检？",
        "options": [
            { "id": "opt_fix", "label": "立即修复并复检" },
            { "id": "opt_note", "label": "只记录问题，暂不修复" },
            { "id": "opt_ship", "label": "先交付，下一轮再修" }
        ],
        "allow_custom": true,
        "status": "waiting",
        "auto_continue_at": auto_continue_at
    })
}

pub const DEFAULT_FIX_OPTION_ID: &str = "opt_fix";

/// 一次工具调用的规格（对应前端 `ToolCall`），由编排器补上 id / 时间 / 状态后广播。
#[derive(Debug, Clone)]
pub struct ToolSpec {
    pub name: &'static str,
    pub action: &'static str,
    pub target: String,
    pub note: String,
    pub input: Value,
    pub output: String,
}

fn tool(
    name: &'static str,
    action: &'static str,
    target: impl Into<String>,
    note: impl Into<String>,
    input: Value,
    output: impl Into<String>,
) -> ToolSpec {
    ToolSpec {
        name,
        action,
        target: target.into(),
        note: note.into(),
        input,
        output: output.into(),
    }
}

/// 各阶段伴随的工具调用（与前端 `demoEngine.ts` 中的工具节奏保持一致）。
pub fn tools_for_stage(stage: &str, prompt: &str) -> Vec<ToolSpec> {
    let topic = truncate_chars(prompt, 40);
    match stage {
        "research" => vec![
            tool(
                "search_notes",
                "检索资料",
                "需求关键词",
                "先把需求拆成关键词，检索项目里已有的说明与约束，避免重复设计。",
                json!({ "query": topic, "scope": "docs/**" }),
                "命中 3 条相关说明：产品定位、五步协作流程、初版边界。",
            ),
            tool(
                "read_file",
                "读取文件",
                "docs/协作方案说明.md",
                "对照已有说明确认约束条件。",
                json!({ "path": "docs/协作方案说明.md" }),
                "已读取 42 行：确认初版范围为首页 / 会话工作台两段式结构。",
            ),
            tool(
                "write_file",
                "写入文件",
                "调研报告.md",
                "把调研发现整理成结构化报告，写入 docs/调研报告.md。",
                json!({ "path": "docs/调研报告.md" }),
                "调研报告已写入 docs/调研报告.md，共 6 个小节。",
            ),
        ],
        "writer" => vec![
            tool(
                "read_file",
                "读取文件",
                "docs/调研报告.md",
                "先读调研报告，再整理成结构化文档。",
                json!({ "path": "docs/调研报告.md" }),
                "已读取调研要点：目标用户、核心场景、约束条件与主要风险。",
            ),
            tool(
                "write_file",
                "写入文件",
                "协作方案说明.md",
                "按「背景 → 流程 → 交付 → 扩展」组织正文，避免空话。",
                json!({ "path": "docs/协作方案说明.md" }),
                "文档已写入 docs/协作方案说明.md，共 4 个小节。",
            ),
        ],
        "coder" => vec![
            tool(
                "read_file",
                "读取文件",
                "src/lib/types.ts",
                "先读现有类型定义，保证前后端字段命名一致。",
                json!({ "path": "src/lib/types.ts" }),
                "已读取 158 行：Project / Session / Message / Task / FileArtifact / ProcessStep。",
            ),
            tool(
                "write_file",
                "写入文件",
                "api-contract.rs",
                "把核心实体与流式事件写成接口契约草稿。",
                json!({ "path": "rust-backend/src/models.rs" }),
                "已写入 rust-backend/src/models.rs（节选）。",
            ),
            tool(
                "run_tests",
                "运行检查",
                "cargo check",
                "跑一遍静态检查，确认字段与事件类型对齐。",
                json!({ "command": "cargo check --quiet" }),
                "检查通过：0 errors，2 warnings（未使用字段提示）。",
            ),
        ],
        "review" => vec![
            tool(
                "read_file",
                "读取文件",
                "docs/协作方案说明.md",
                "逐项核对交付文档是否覆盖目标、流程与边界。",
                json!({ "path": "docs/协作方案说明.md" }),
                "文档结构完整；发现风险：异常路径缺少兜底说明。",
            ),
            tool(
                "read_file",
                "读取文件",
                "rust-backend/src/models.rs",
                "核对数据模型与前端字段是否一致。",
                json!({ "path": "rust-backend/src/models.rs" }),
                "字段命名一致；发现问题：run_ref 与 kind 在前端转换处命名不统一。",
            ),
            tool(
                "run_lint",
                "运行检查",
                "pnpm lint",
                "再跑一遍 lint，确认没有阻断问题。",
                json!({ "command": "pnpm run lint" }),
                "lint 通过（0 error）；2 条待确认项已记录到评审意见。",
            ),
        ],
        "fix" => vec![
            tool(
                "update_file",
                "更新文件",
                "src/lib/types.ts",
                "按评审意见统一字段命名，并补上异常路径的兜底分支。",
                json!({ "path": "src/lib/types.ts", "changes": ["统一 run_ref 命名", "补充 error 兜底"] }),
                "已更新 2 处：字段命名统一，error 事件兜底消息补齐。",
            ),
            tool(
                "run_tests",
                "运行检查",
                "cargo check",
                "修改后重新检查，确认没有引入回归。",
                json!({ "command": "cargo check --quiet" }),
                "检查通过：0 errors，0 warnings。",
            ),
        ],
        "recheck" => vec![tool(
            "run_lint",
            "运行检查",
            "pnpm lint",
            "复检：重新跑 lint，并核对修复点。",
            json!({ "command": "pnpm run lint" }),
            "复检通过：2 个待改进项均已关闭。",
        )],
        _ => Vec::new(),
    }
}

/// 修复轮任务的标题与说明（演示编排按默认选项「立即修复并复检」继续）。
pub const FIX_TASK_TITLE: &str = "修复评审问题并复检";
pub const FIX_TASK_DESCRIPTION: &str =
    "按评审意见统一字段命名并补充异常路径兜底，再由评审复检关闭问题。";

/// 演示模式下按追问关键词推断要分派给的角色。
///
/// 匹配大小写不敏感，优先级为 coder → reviewer → research → writer
/// （`方案` 同时可能出现在「调研类似方案的比较」这类追问里，故 research 先于 writer 判定）；
/// 未命中任何关键词时返回 `None`，由调用方决定兜底策略。
pub fn route_follow_up(prompt: &str) -> Option<&'static str> {
    let kw = prompt.to_lowercase();
    let has = |words: &[&str]| words.iter().any(|w| kw.contains(w));
    if has(&[
        "修改", "代码", "脚本", "运行", "测试", "报错", "bug", "实现", "修复",
    ]) {
        return Some("coder");
    }
    if has(&["评审", "风险", "检查", "改进", "复检"]) {
        return Some("reviewer");
    }
    if has(&["调研", "分析", "比较", "研究"]) {
        return Some("research");
    }
    if has(&["文档", "说明", "方案", "readme", "总结"]) {
        return Some("writer");
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn truncate_chars_collapses_whitespace_and_adds_ellipsis() {
        assert_eq!(truncate_chars("  a   b\n c  ", 10), "a b c");
        assert_eq!(truncate_chars("abcdef", 4), "abcd…");
        assert_eq!(truncate_chars("abcd", 4), "abcd");
        assert_eq!(truncate_chars("", 4), "");
    }

    #[test]
    fn truncate_chars_counts_unicode_scalars() {
        let text = "多智能体协作工作台";
        assert_eq!(truncate_chars(text, 4), "多智能体…");
        assert_eq!(truncate_chars(text, 100), text);
    }

    #[test]
    fn plan_from_prompt_always_returns_four_tasks_in_order() {
        let plans = plan_from_prompt("帮我做一个多智能体协作工作台");
        assert_eq!(plans.len(), 4);
        let agents: Vec<&str> = plans.iter().map(|p| p.agent.as_str()).collect();
        assert_eq!(agents, vec!["research", "writer", "coder", "reviewer"]);
        assert_eq!(plans[0].title, "调研背景与约束");
        assert_eq!(plans[3].title, "评审产出与风险");
        // 每个任务都附带可交付文件，路径与名称对应。
        let names: Vec<&str> = plans
            .iter()
            .filter_map(|p| p.primary_deliverable().map(|d| d.name.as_str()))
            .collect();
        assert_eq!(
            names,
            vec![
                "调研报告.md",
                "协作方案说明.md",
                "api-contract.rs",
                "评审报告.md"
            ]
        );
        let paths: Vec<&str> = plans
            .iter()
            .filter_map(|p| p.primary_deliverable().map(|d| d.path.as_str()))
            .collect();
        assert_eq!(
            paths,
            vec![
                "docs/调研报告.md",
                "docs/协作方案说明.md",
                "rust-backend/src/models.rs",
                "docs/评审报告.md"
            ]
        );
    }

    #[test]
    fn plan_from_prompt_adapts_titles_and_content_to_keywords() {
        let backend = plan_from_prompt("用 Rust + axum 实现后端接口");
        assert_eq!(backend[2].title, "实现前后端核心模块");
        assert!(backend[2].description.contains("接口层与存储层"));

        let doc = plan_from_prompt("输出一份产品方案文档");
        assert_eq!(doc[1].title, "撰写方案与交付文档");

        let plain = plan_from_prompt("随便做点什么");
        assert_eq!(plain[1].title, "整理结构化说明文档");
        assert_eq!(plain[2].title, "实现核心功能模块");
        assert!(plain[2].description.contains("核心交互与数据持久化"));
    }

    #[test]
    fn plan_from_prompt_embeds_prompt_excerpt_in_research_report() {
        let prompt = "帮我搭建一个数据分析看板";
        let plans = plan_from_prompt(prompt);
        let research = &plans[0].primary_deliverable().unwrap().content;
        assert!(research.starts_with("# 调研报告"));
        assert!(research.contains(prompt));
        assert!(research.contains("调研背景"));
        assert!(
            plans[1]
                .primary_deliverable()
                .unwrap()
                .content
                .contains("数据分析看板")
        );
    }

    #[test]
    fn plan_from_prompt_handles_empty_prompt() {
        let plans = plan_from_prompt("");
        assert_eq!(plans.len(), 4);
        assert!(plans[0].primary_deliverable().is_some());
    }

    #[test]
    fn stage_text_decompose_and_dispatch_include_expected_markers() {
        let prompt = "做一个 Rust 后端服务";
        let decompose = stage_text("lead", "decompose", prompt, "");
        assert!(decompose.contains("拆解为 4 个任务"));
        assert!(decompose.contains("做一个 Rust 后端服务"));

        let dispatch = stage_text("lead", "dispatch", prompt, "");
        assert!(dispatch.contains("@调研"));
        assert!(dispatch.contains("接口与存储模型"));
    }

    #[test]
    fn stage_text_research_reflects_keywords_and_data_scope() {
        let prompt = "帮我做一个数据统计看板";
        let research = stage_text("research", "research", prompt, "");
        assert!(research.contains("核心场景"));
        assert!(research.contains("数据要点"));
        assert!(research.contains("结论："));

        let plain = stage_text("research", "research", "随便聊聊", "");
        assert!(!plain.contains("数据要点"));
    }

    #[test]
    fn stage_text_writer_and_coder_branches() {
        let doc = stage_text("writer", "writer", "请写一份设计文档", "");
        assert!(doc.contains("docs/协作方案说明.md"));
        assert!(doc.contains("目录与边界说明"));

        let coder = stage_text("coder", "coder", "用 Rust + React 做一个页面", "");
        assert!(coder.contains("统一数据模型"));
        let coder_backend = stage_text("coder", "coder", "Rust 后端", "");
        assert!(coder_backend.contains("REST 接口"));
        let coder_frontend = stage_text("coder", "coder", "React 前端", "");
        assert!(coder_frontend.contains("本地持久化"));
        let coder_plain = stage_text("coder", "coder", "做点东西", "");
        assert!(coder_plain.contains("异常兜底"));
    }

    #[test]
    fn stage_text_review_fix_recheck_use_context_flag() {
        let review_no_ctx = stage_text("reviewer", "review", "Rust 后端", "");
        assert!(review_no_ctx.contains("评审结论"));
        assert!(!review_no_ctx.contains("已结合任务产出逐项核对"));
        let review_with_ctx = stage_text("reviewer", "review", "Rust 后端", "前序产出");
        assert!(review_with_ctx.contains("已结合任务产出逐项核对"));

        let fix_with_ctx = stage_text("coder", "fix", "Rust 后端", "前序产出");
        assert!(fix_with_ctx.contains("修复完成"));
        assert!(fix_with_ctx.contains("修改前已对照评审意见逐项确认"));

        let recheck = stage_text("reviewer", "recheck", "Rust 后端", "前序产出");
        assert!(recheck.contains("复检通过"));
        assert!(recheck.contains("复检时重新跑了一遍 lint"));
    }

    #[test]
    fn stage_text_unknown_stage_uses_role_fallback() {
        let text = stage_text("writer", "unknown-stage", "需求", "");
        assert_eq!(text, "已处理「需求」相关任务（角色：writer）。");
    }

    #[test]
    fn build_question_has_expected_shape() {
        let q = build_question("帮我做一个多智能体协作工作台", "2026-01-01T00:00:00.000Z");
        assert!(
            q["prompt"]
                .as_str()
                .unwrap()
                .contains("初版希望优先交付什么？")
        );
        assert!(q["prompt"].as_str().unwrap().contains("多智能体协作工作台"));
        assert_eq!(q["allow_custom"], true);
        assert_eq!(q["status"], "waiting");
        assert_eq!(q["auto_continue_at"], "2026-01-01T00:00:00.000Z");
        let options = q["options"].as_array().unwrap();
        assert_eq!(options.len(), 3);
        assert_eq!(options[0]["id"], "opt_runnable");
        assert_eq!(options[0]["label"], DEFAULT_OPTION_LABEL);
        assert_eq!(options[1]["id"], "opt_prototype");
        assert_eq!(options[2]["id"], "opt_frontend");
        assert!(q.get("selected_option_id").is_none());
    }

    #[test]
    fn build_question_truncates_long_prompt() {
        let long = "需".repeat(40);
        let q = build_question(&long, "t");
        let prompt = q["prompt"].as_str().unwrap();
        assert!(prompt.contains(&format!("「{}…」", "需".repeat(26))));
    }

    #[test]
    fn build_follow_up_question_has_expected_shape() {
        let q = build_follow_up_question("2026-01-01T00:00:00.000Z");
        assert!(
            q["prompt"]
                .as_str()
                .unwrap()
                .contains("是否立即安排编码 Agent 修复并复检")
        );
        let options = q["options"].as_array().unwrap();
        assert_eq!(options.len(), 3);
        assert_eq!(options[0]["id"], DEFAULT_FIX_OPTION_ID);
        assert_eq!(options[0]["label"], "立即修复并复检");
        assert_eq!(options[1]["id"], "opt_note");
        assert_eq!(options[2]["id"], "opt_ship");
        assert_eq!(q["status"], "waiting");
    }

    #[test]
    fn tools_for_stage_matches_stage_counts_and_names() {
        let prompt = "帮我做一个多智能体协作工作台";

        let research = tools_for_stage("research", prompt);
        assert_eq!(research.len(), 3);
        assert_eq!(research[0].name, "search_notes");
        assert_eq!(research[0].target, "需求关键词");
        assert_eq!(research[1].name, "read_file");
        assert_eq!(research[2].name, "write_file");
        assert_eq!(research[2].target, "调研报告.md");

        let writer = tools_for_stage("writer", prompt);
        assert_eq!(writer.len(), 2);
        assert_eq!(writer[0].name, "read_file");
        assert_eq!(writer[1].name, "write_file");

        let coder = tools_for_stage("coder", prompt);
        assert_eq!(coder.len(), 3);
        assert_eq!(coder[2].name, "run_tests");
        assert_eq!(coder[2].target, "cargo check");

        let review = tools_for_stage("review", prompt);
        assert_eq!(review.len(), 3);
        assert_eq!(review[2].name, "run_lint");

        let fix = tools_for_stage("fix", prompt);
        assert_eq!(fix.len(), 2);
        assert_eq!(fix[0].name, "update_file");
        assert_eq!(fix[1].name, "run_tests");

        let recheck = tools_for_stage("recheck", prompt);
        assert_eq!(recheck.len(), 1);
        assert_eq!(recheck[0].name, "run_lint");

        assert!(tools_for_stage("unknown", prompt).is_empty());
    }

    #[test]
    fn tools_for_stage_truncates_search_query() {
        let long = "需".repeat(60);
        let tools = tools_for_stage("research", &long);
        let query = tools[0].input["query"].as_str().unwrap();
        assert_eq!(query.chars().count(), 41); // 40 字符 + 省略号
    }

    #[test]
    fn fix_task_constants_are_non_empty() {
        assert!(!FIX_TASK_TITLE.is_empty());
        assert!(FIX_TASK_DESCRIPTION.contains("评审"));
    }

    #[test]
    fn route_follow_up_matches_keywords_with_priority() {
        assert_eq!(
            route_follow_up("请修改 scripts/todo.py 并运行测试"),
            Some("coder")
        );
        assert_eq!(
            route_follow_up("帮我看看评审里的主要风险"),
            Some("reviewer")
        );
        assert_eq!(route_follow_up("补一份 README 文档说明"), Some("writer"));
        assert_eq!(route_follow_up("调研一下类似方案的比较"), Some("research"));
        assert_eq!(route_follow_up("你好，继续聊聊刚才的思路"), None);
    }

    #[test]
    fn route_follow_up_coder_wins_when_multiple_keywords_match() {
        assert_eq!(route_follow_up("修改代码里的评审报错并测试"), Some("coder"));
    }
}
