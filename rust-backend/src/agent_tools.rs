//! 真实模型模式下的 Agent 工具：查询 / 读取 / 写入工作区文件，并在会话沙箱中运行命令。
//!
//! 工具声明通过 adk-rust 的 `LlmRequest.tools`（OpenAI 兼容 function calling）暴露给模型；
//! 执行结果返回给编排器，由编排器写回 `FunctionResponse` 消息并继续下一轮模型调用。

use adk_rust::ToolDeclarations;
use serde_json::{Value, json};
use sqlx::SqlitePool;

use crate::config::Config;
use crate::models::{EngineEvent, FileArtifact};
use crate::planner;
use crate::repo;
use crate::sandbox::{self, Runtime};
use crate::text::truncate_chars;

/// 单次对话中模型可发起的工具调用轮数上限（每轮一次模型回复）。
pub const MAX_TOOL_ROUNDS: usize = 256;
/// 单次对话中实际执行的工具调用总次数上限（超出部分不执行并直接终止工具循环）。
pub const MAX_TOOL_CALLS: usize = 256;
/// 单次追问中主控分派子 Agent 的最大次数。
pub const MAX_DISPATCHES: usize = 3;
/// 每次工具循环中主控向用户提问（AskUserQuestion）的最大次数（评审后决策循环单独收紧为 1 次）。
pub const MAX_ASK_USER: usize = 2;

/// 单个文件允许写入的最大字符数。
const MAX_FILE_CHARS: usize = 500_000;
/// 返回给模型的命令输出 / 文件内容截断上限。
const MAX_OUTPUT_CHARS: usize = 8_000;

/// 暴露给真实模型的工具声明（OpenAI 兼容 function calling）。
pub fn declarations() -> ToolDeclarations {
    let mut tools = ToolDeclarations::new();
    tools.insert(
        "list_files".to_string(),
        json!({
            "name": "list_files",
            "description": "列出当前会话工作区（沙箱 /workspace）中的全部文件：路径、语言、大小与摘要。",
            "parameters": { "type": "object", "properties": {}, "additionalProperties": false }
        }),
    );
    tools.insert(
        "read_file".to_string(),
        json!({
            "name": "read_file",
            "description": "读取工作区中某个文件的当前完整内容。修改文件前建议先读取。",
            "parameters": {
                "type": "object",
                "properties": {
                    "path": { "type": "string", "description": "相对于工作区的文件路径，例如 scripts/todo.py" }
                },
                "required": ["path"]
            }
        }),
    );
    tools.insert(
        "search_files".to_string(),
        json!({
            "name": "search_files",
            "description": "在工作区全部文件内容中检索关键字（大小写不敏感的普通子串），返回匹配的 path:行号:内容；适合在读取整文件前定位相关代码或文档。",
            "parameters": {
                "type": "object",
                "properties": {
                    "query": { "type": "string", "description": "要搜索的关键字或词" },
                    "max_results": { "type": "integer", "description": "可选：最多返回的匹配行数（默认 20，范围 1-50）" }
                },
                "required": ["query"]
            }
        }),
    );
    tools.insert(
        "write_file".to_string(),
        json!({
            "name": "write_file",
            "description": "在工作区中创建或覆盖文件（写入后可在代码面板看到，并可被 run_command 使用）。",
            "parameters": {
                "type": "object",
                "properties": {
                    "path": { "type": "string", "description": "相对于工作区的文件路径，例如 scripts/todo.py" },
                    "content": { "type": "string", "description": "完整的新文件内容" },
                    "summary": { "type": "string", "description": "可选的一句话文件摘要" }
                },
                "required": ["path", "content"]
            }
        }),
    );
    tools.insert(
        "edit_file".to_string(),
        json!({
            "name": "edit_file",
            "description": "对工作区已有文件做精确片段替换（优先于整文件 write_file，适合小改动）。old_string 必须与当前文件内容完全一致且默认只能出现一次。",
            "parameters": {
                "type": "object",
                "properties": {
                    "path": { "type": "string", "description": "相对于工作区的已有文件路径" },
                    "old_string": { "type": "string", "description": "要被替换的原始片段（包含足够上下文以唯一定位）" },
                    "new_string": { "type": "string", "description": "替换后的新片段" },
                    "replace_all": { "type": "boolean", "description": "可选：为 true 时替换全部匹配（默认 false，要求唯一匹配）" }
                },
                "required": ["path", "old_string", "new_string"]
            }
        }),
    );
    tools.insert(
        "run_command".to_string(),
        json!({
            "name": "run_command",
            "description": "在会话沙箱容器（/workspace，无网络）中执行一条命令并返回输出与退出码；命令受终端白名单限制（ls / cat / grep / sed / python3 / rustc / cargo / node 等，不支持 sh / bash）。",
            "parameters": {
                "type": "object",
                "properties": {
                    "command": { "type": "string", "description": "要执行的命令，例如 python3 scripts/todo.py list" }
                },
                "required": ["command"]
            }
        }),
    );
    tools
}

/// 主控在追问分派阶段可用的工具声明：6 个会话工具 + `dispatch_agent` + `AskUserQuestion`。
pub fn follow_up_lead_declarations() -> ToolDeclarations {
    let mut tools = declarations();
    tools.insert("dispatch_agent".into(), dispatch_tool());
    tools.insert("AskUserQuestion".into(), ask_user_tool());
    tools
}

/// 主控在澄清阶段可用的工具声明：仅 `AskUserQuestion`。
pub fn clarify_lead_declarations() -> ToolDeclarations {
    let mut tools = ToolDeclarations::new();
    tools.insert("AskUserQuestion".into(), ask_user_tool());
    tools
}

/// `dispatch_agent` 工具声明：主控将需要子 Agent 实际处理的追问任务分派出去。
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

/// `AskUserQuestion` 工具声明：主控向用户发一张单选/多选问题卡片。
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

/// 工具在 UI 卡片上的动作名。
pub fn action_label(name: &str) -> &'static str {
    match name {
        "list_files" => "列出文件",
        "search_files" => "搜索文件",
        "read_file" => "读取文件",
        "write_file" => "写入文件",
        "edit_file" => "编辑文件",
        "run_command" => "运行命令",
        "dispatch_agent" => "分派任务",
        "AskUserQuestion" => "询问用户",
        _ => "调用工具",
    }
}

/// 工具在 UI 卡片上的目标（文件路径 / 命令 / 会话工作区）。
pub fn target_for(name: &str, args: &Value) -> String {
    match name {
        "list_files" => "workspace".to_string(),
        "search_files" => args
            .get("query")
            .and_then(Value::as_str)
            .map(|text| truncate_chars(text, QUERY_CLIP_CHARS, true))
            .unwrap_or_else(|| "(empty)".to_string()),
        "read_file" | "write_file" | "edit_file" => args
            .get("path")
            .and_then(Value::as_str)
            .map(str::to_string)
            .unwrap_or_else(|| "(unknown)".to_string()),
        "run_command" => args
            .get("command")
            .and_then(Value::as_str)
            .map(|text| truncate_chars(text, QUERY_CLIP_CHARS, true))
            .unwrap_or_else(|| "(empty)".to_string()),
        "dispatch_agent" => format!(
            "{} · {}",
            args.get("agent")
                .and_then(Value::as_str)
                .map(|a| match a {
                    "research" => "调研 Agent",
                    "writer" => "写作 Agent",
                    "coder" => "编码 Agent",
                    "reviewer" => "评审 Agent",
                    _ => "Agent",
                })
                .unwrap_or("Agent"),
            args.get("title").and_then(Value::as_str).unwrap_or("")
        ),
        "AskUserQuestion" => args
            .get("questions")
            .and_then(Value::as_array)
            .map(|q| format!("{} 个问题", q.len()))
            .unwrap_or_else(|| "提问".into()),
        _ => name.to_string(),
    }
}

/// 工具入参预览（用于卡片「入参」展开；大段文件内容只保留前 600 字符，分派描述只保留前 200 字符）。
pub fn input_preview(name: &str, args: &Value) -> String {
    let mut shown = args.clone();
    if name == "write_file"
        && let Some(obj) = shown.as_object_mut()
        && let Some(content) = obj
            .get("content")
            .and_then(Value::as_str)
            .map(str::to_string)
    {
        obj.insert(
            "content".to_string(),
            json!(truncate_chars(&content, 600, true)),
        );
    }
    if name == "edit_file"
        && let Some(obj) = shown.as_object_mut()
    {
        for key in ["old_string", "new_string"] {
            if let Some(text) = obj.get(key).and_then(Value::as_str).map(str::to_string) {
                obj.insert(key.to_string(), json!(truncate_chars(&text, 600, true)));
            }
        }
    }
    if name == "dispatch_agent"
        && let Some(obj) = shown.as_object_mut()
        && let Some(description) = obj
            .get("description")
            .and_then(Value::as_str)
            .map(str::to_string)
    {
        obj.insert(
            "description".to_string(),
            json!(truncate_chars(&description, 200, true)),
        );
    }
    serde_json::to_string_pretty(&shown).unwrap_or_else(|_| "{}".to_string())
}

const QUERY_CLIP_CHARS: usize = 80;

/// 工具执行结果：`ok` 表示成功与否，`output` 回传模型并展示在工具卡片「结果」中。
pub struct ToolResult {
    pub ok: bool,
    pub output: String,
    /// 工具产生的业务事件（例如 write_file 的 file_created / file_update / editor_open）。
    pub events: Vec<EngineEvent>,
}

impl ToolResult {
    fn ok(output: impl Into<String>) -> Self {
        Self {
            ok: true,
            output: output.into(),
            events: Vec::new(),
        }
    }

    fn err(output: impl Into<String>) -> Self {
        Self {
            ok: false,
            output: output.into(),
            events: Vec::new(),
        }
    }
}

fn string_arg(args: &Value, key: &str) -> Option<String> {
    args.get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

/// 执行一次工具调用。
#[allow(clippy::too_many_arguments)]
pub async fn execute(
    pool: &SqlitePool,
    config: &Config,
    runtime: Runtime,
    session_id: &str,
    agent_id: &str,
    task_id: Option<&str>,
    name: &str,
    args: &Value,
) -> ToolResult {
    match name {
        "list_files" => list_files(pool, session_id).await,
        "search_files" => search_files(pool, session_id, args).await,
        "read_file" => read_file(pool, session_id, args).await,
        "write_file" => write_file(pool, session_id, agent_id, task_id, args).await,
        "edit_file" => edit_file(pool, session_id, args).await,
        "run_command" => run_command(pool, config, runtime, session_id, args).await,
        other => ToolResult::err(format!(
            "未知工具：{other}（可用：list_files / search_files / read_file / write_file / edit_file / run_command）"
        )),
    }
}

async fn list_files(pool: &SqlitePool, session_id: &str) -> ToolResult {
    match repo::list_files(pool, session_id).await {
        Ok(files) if files.is_empty() => ToolResult::ok("（工作区暂无文件）"),
        Ok(files) => {
            let lines: Vec<String> = files
                .iter()
                .map(|f| {
                    format!(
                        "- {}（{}，{} 字节）{}",
                        f.path,
                        f.language,
                        f.size_bytes,
                        if f.summary.is_empty() {
                            String::new()
                        } else {
                            format!("：{}", f.summary)
                        }
                    )
                })
                .collect();
            ToolResult::ok(lines.join("\n"))
        }
        Err(err) => {
            tracing::error!("工具 list_files 查询会话 {session_id} 文件列表失败：{err}");
            ToolResult::err("列出文件失败，请稍后重试")
        }
    }
}

async fn search_files(pool: &SqlitePool, session_id: &str, args: &Value) -> ToolResult {
    let Some(query) = string_arg(args, "query") else {
        return ToolResult::err("缺少参数 query");
    };
    let max_results = args
        .get("max_results")
        .and_then(Value::as_u64)
        .map(|value| value.clamp(1, 50) as usize)
        .unwrap_or(20);
    let files = match repo::list_files(pool, session_id).await {
        Ok(files) => files,
        Err(err) => {
            tracing::error!("工具 search_files 查询会话 {session_id} 文件列表失败：{err}");
            return ToolResult::err("搜索文件失败，请稍后重试");
        }
    };
    if files.is_empty() {
        return ToolResult::ok("（工作区暂无文件）");
    }
    let needle = query.to_lowercase();
    let mut order: Vec<usize> = crate::context_retrieval::rank_files(&query, &files, files.len());
    for idx in 0..files.len() {
        if !order.contains(&idx) {
            order.push(idx);
        }
    }
    let mut results: Vec<String> = Vec::new();
    let mut total = 0usize;
    let mut matched_files = std::collections::HashSet::new();
    for idx in order {
        let file = &files[idx];
        if file.content.is_empty() {
            continue;
        }
        for (line_no, line) in file.content.lines().enumerate() {
            if line.to_lowercase().contains(&needle) {
                total += 1;
                matched_files.insert(file.path.clone());
                if results.len() < max_results {
                    results.push(format!(
                        "{}:{}: {}",
                        file.path,
                        line_no + 1,
                        truncate_chars(line.trim(), 160, true)
                    ));
                }
            }
        }
    }
    if results.is_empty() {
        return ToolResult::ok(format!(
            "未找到包含「{}」的内容",
            truncate_chars(&query, QUERY_CLIP_CHARS, true)
        ));
    }
    ToolResult::ok(format!(
        "在 {} 个文件中找到 {} 处匹配（显示前 {} 条）：\n{}",
        matched_files.len(),
        total,
        results.len(),
        results.join("\n")
    ))
}

async fn read_file(pool: &SqlitePool, session_id: &str, args: &Value) -> ToolResult {
    let Some(raw_path) = string_arg(args, "path") else {
        return ToolResult::err("缺少参数 path");
    };
    let path = planner::sanitize_rel_path(&raw_path).unwrap_or(raw_path.clone());
    let files = match repo::list_files(pool, session_id).await {
        Ok(files) => files,
        Err(err) => {
            tracing::error!(
                "工具 read_file 查询会话 {session_id} 文件列表失败（path={path}）：{err}"
            );
            return ToolResult::err("读取文件失败，请稍后重试");
        }
    };
    let hit = files
        .iter()
        .find(|f| f.path == path)
        .or_else(|| files.iter().find(|f| f.name == raw_path || f.name == path));
    match hit {
        Some(file) => ToolResult::ok(truncate_chars(&file.content, MAX_OUTPUT_CHARS, true)),
        None => {
            let available: Vec<&str> = files.iter().map(|f| f.path.as_str()).collect();
            ToolResult::err(format!(
                "文件不存在：{path}（可用文件：{}）",
                if available.is_empty() {
                    "无".to_string()
                } else {
                    available.join("、")
                }
            ))
        }
    }
}

/// 会修改工作区文件的工具名（写前审批策略 ask 模式下需要先审批）。
pub fn is_write_tool(name: &str) -> bool {
    matches!(name, "write_file" | "edit_file")
}

/// 写文件目标：新建（带摘要）或更新已有文件。
#[derive(Debug, Clone)]
pub enum WriteTarget {
    Create { summary: String },
    Update { existing: Box<FileArtifact> },
}

/// 校验并计算出的一次写文件计划（未落库）：供 ask 模式先审批、批准后再真正应用。
#[derive(Debug, Clone)]
pub struct PreparedWrite {
    pub tool_name: String,
    pub path: String,
    pub content: String,
    /// create | update
    pub change_type: String,
    pub old_content: String,
    pub target: WriteTarget,
    /// edit_file 替换处数（write_file 固定为 1）。
    pub occurrences: usize,
}

impl PreparedWrite {
    pub fn summary_for_apply(&self) -> &'static str {
        match self.tool_name.as_str() {
            "edit_file" => "模型通过 edit_file 编辑文件",
            _ => "模型通过 write_file 更新文件",
        }
    }
}

/// 校验工具入参并准备写文件计划（不修改数据库）；校验失败返回给模型的错误文本。
pub async fn prepare_write(
    pool: &SqlitePool,
    session_id: &str,
    name: &str,
    args: &Value,
) -> Result<PreparedWrite, String> {
    match name {
        "write_file" => prepare_write_file(pool, session_id, args).await,
        "edit_file" => prepare_edit_file(pool, session_id, args).await,
        other => Err(format!("未知写文件工具：{other}")),
    }
}

async fn prepare_write_file(
    pool: &SqlitePool,
    session_id: &str,
    args: &Value,
) -> Result<PreparedWrite, String> {
    let Some(raw_path) = string_arg(args, "path") else {
        return Err("缺少参数 path".into());
    };
    let Some(content) = args.get("content").and_then(Value::as_str) else {
        return Err("缺少参数 content".into());
    };
    let Some(path) = planner::sanitize_rel_path(&raw_path) else {
        return Err("文件路径无效（不能为空或仅包含 .. / 非法字符）".into());
    };
    if content.chars().count() > MAX_FILE_CHARS {
        return Err(format!("文件内容过大（最多 {MAX_FILE_CHARS} 字符）"));
    }
    let files = match repo::list_files(pool, session_id).await {
        Ok(files) => files,
        Err(err) => {
            tracing::error!(
                "工具 write_file 查询会话 {session_id} 文件列表失败（path={path}）：{err}"
            );
            return Err("文件操作失败，请稍后重试".into());
        }
    };
    if let Some(existing) = files.iter().find(|f| f.path == path) {
        let old_content = existing.content.clone();
        return Ok(PreparedWrite {
            tool_name: "write_file".to_string(),
            path,
            content: content.to_string(),
            change_type: "update".to_string(),
            old_content,
            target: WriteTarget::Update {
                existing: Box::new(existing.clone()),
            },
            occurrences: 1,
        });
    }
    let summary =
        string_arg(args, "summary").unwrap_or_else(|| "由模型通过 write_file 工具写入".to_string());
    Ok(PreparedWrite {
        tool_name: "write_file".to_string(),
        path,
        content: content.to_string(),
        change_type: "create".to_string(),
        old_content: String::new(),
        target: WriteTarget::Create { summary },
        occurrences: 1,
    })
}

async fn prepare_edit_file(
    pool: &SqlitePool,
    session_id: &str,
    args: &Value,
) -> Result<PreparedWrite, String> {
    let Some(raw_path) = string_arg(args, "path") else {
        return Err("缺少参数 path".into());
    };
    let Some(old_string) = args.get("old_string").and_then(Value::as_str) else {
        return Err("缺少参数 old_string".into());
    };
    let Some(new_string) = args.get("new_string").and_then(Value::as_str) else {
        return Err("缺少参数 new_string".into());
    };
    if old_string.is_empty() {
        return Err("old_string 不能为空".into());
    }
    if old_string == new_string {
        return Err("old_string 与 new_string 相同，未做修改".into());
    }
    let Some(path) = planner::sanitize_rel_path(&raw_path) else {
        return Err("文件路径无效（不能为空或仅包含 .. / 非法字符）".into());
    };
    let files = match repo::list_files(pool, session_id).await {
        Ok(files) => files,
        Err(err) => {
            tracing::error!(
                "工具 edit_file 查询会话 {session_id} 文件列表失败（path={path}）：{err}"
            );
            return Err("读取文件失败，请稍后重试".into());
        }
    };
    let Some(existing) = files.into_iter().find(|f| f.path == path) else {
        return Err(format!("文件不存在：{path}（新建文件请使用 write_file）"));
    };
    let replace_all = args
        .get("replace_all")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let occurrences = existing.content.matches(old_string).count();
    if occurrences == 0 {
        return Err(format!(
            "在 {path} 中未找到 old_string（请先 read_file 核对精确内容与空白）"
        ));
    }
    if occurrences > 1 && !replace_all {
        return Err(format!(
            "old_string 在 {path} 中出现了 {occurrences} 次；请补充上下文使其唯一，或设置 replace_all=true"
        ));
    }
    let new_content = if replace_all {
        existing.content.replace(old_string, new_string)
    } else {
        existing.content.replacen(old_string, new_string, 1)
    };
    if new_content.chars().count() > MAX_FILE_CHARS {
        return Err(format!("文件内容过大（最多 {MAX_FILE_CHARS} 字符）"));
    }
    let old_content = existing.content.clone();
    Ok(PreparedWrite {
        tool_name: "edit_file".to_string(),
        path,
        content: new_content,
        change_type: "update".to_string(),
        old_content,
        target: WriteTarget::Update {
            existing: Box::new(existing),
        },
        occurrences,
    })
}

/// 应用已准备的写文件计划：真正落库并追加版本快照，返回结果与文件事件。
pub async fn apply_prepared_write(
    pool: &SqlitePool,
    session_id: &str,
    agent_id: &str,
    task_id: Option<&str>,
    plan: &PreparedWrite,
) -> ToolResult {
    match &plan.target {
        WriteTarget::Update { existing } => {
            match repo::get_file(pool, &existing.id).await {
                Ok(current) if current.content == plan.old_content => {}
                Ok(_) => {
                    return ToolResult::err(format!(
                        "文件 {} 在审批等待期间已被修改，请先 read_file 查看最新内容后重试",
                        plan.path
                    ));
                }
                Err(_) => {
                    return ToolResult::err(format!(
                        "文件 {} 已被移出工作区或删除，请重新查看工作区后重试",
                        plan.path
                    ));
                }
            }
            let size_bytes = repo::byte_len(&plan.content);
            let summary = plan.summary_for_apply();
            if let Err(err) = repo::update_file_content_versioned(
                pool,
                &existing.id,
                &plan.content,
                size_bytes,
                "done",
                "tool",
                summary,
            )
            .await
            {
                tracing::error!(
                    "工具 {} 更新文件失败（session={session_id} file_id={} path={}）：{err}",
                    plan.tool_name,
                    existing.id,
                    plan.path
                );
                return ToolResult::err("文件操作失败，请稍后重试");
            }
            let mut updated = (**existing).clone();
            updated.content = plan.content.clone();
            updated.size_bytes = size_bytes;
            updated.status = "done".to_string();
            let output = if plan.tool_name == "edit_file" {
                format!(
                    "已编辑文件 {}（替换 {} 处，{} 字符，{} 字节）",
                    plan.path,
                    plan.occurrences,
                    updated.content.chars().count(),
                    size_bytes
                )
            } else {
                format!(
                    "已更新文件 {}（{} 字符，{} 字节）",
                    plan.path,
                    updated.content.chars().count(),
                    size_bytes
                )
            };
            let mut result = ToolResult::ok(output);
            result
                .events
                .push(EngineEvent::FileUpdate { file: updated });
            result
        }
        WriteTarget::Create { summary } => {
            if let Ok(files) = repo::list_files(pool, session_id).await
                && files.iter().any(|f| f.path == plan.path)
            {
                return ToolResult::err(format!(
                    "文件 {} 已在审批等待期间被创建，请先 read_file 查看最新内容后重试",
                    plan.path
                ));
            }
            let size_bytes = repo::byte_len(&plan.content);
            let file = FileArtifact {
                id: repo::new_id("fil"),
                session_id: session_id.to_string(),
                task_id: task_id.map(str::to_string),
                agent_id: Some(agent_id.to_string()),
                name: planner::file_name_from_path(&plan.path),
                path: plan.path.clone(),
                language: repo::language_from_name(&plan.path),
                size_bytes,
                summary: summary.clone(),
                content: plan.content.clone(),
                status: "done".to_string(),
                created_at: repo::now_iso(),
            };
            if let Err(err) = repo::insert_file(pool, &file).await {
                tracing::error!(
                    "工具 {} 创建文件失败（session={session_id} path={}）：{err}",
                    plan.tool_name,
                    plan.path
                );
                return ToolResult::err("文件操作失败，请稍后重试");
            }
            if let Err(err) = repo::append_file_version(
                pool,
                &file.id,
                &plan.content,
                size_bytes,
                "tool",
                "模型通过 write_file 创建文件",
            )
            .await
            {
                tracing::warn!("写入文件版本失败（{}）：{err}", file.id);
            }
            let mut result = ToolResult::ok(format!(
                "已创建文件 {}（{} 字符，{} 字节）",
                plan.path,
                plan.content.chars().count(),
                size_bytes
            ));
            result
                .events
                .push(EngineEvent::FileCreated { file: file.clone() });
            result.events.push(EngineEvent::EditorOpen {
                session_id: session_id.to_string(),
                file_id: file.id,
            });
            result
        }
    }
}

async fn write_file(
    pool: &SqlitePool,
    session_id: &str,
    agent_id: &str,
    task_id: Option<&str>,
    args: &Value,
) -> ToolResult {
    match prepare_write(pool, session_id, "write_file", args).await {
        Ok(plan) => apply_prepared_write(pool, session_id, agent_id, task_id, &plan).await,
        Err(msg) => ToolResult::err(msg),
    }
}

async fn edit_file(pool: &SqlitePool, session_id: &str, args: &Value) -> ToolResult {
    match prepare_write(pool, session_id, "edit_file", args).await {
        Ok(plan) => apply_prepared_write(pool, session_id, "", None, &plan).await,
        Err(msg) => ToolResult::err(msg),
    }
}

/// 生成 old → new 的统一 diff 文本（`--- a/path` / `+++ b/path` + 单 hunk）。
/// 行数乘积超过 100 万时退化为「全删全加」，避免超大文件占用过多内存。
pub fn unified_diff(path: &str, old: &str, new: &str) -> String {
    fn lines(text: &str) -> Vec<&str> {
        if text.is_empty() {
            Vec::new()
        } else {
            text.split('\n').collect()
        }
    }
    const MAX_LCS_CELLS: usize = 1_000_000;
    let old_lines = lines(old);
    let new_lines = lines(new);
    let mut ops: Vec<(char, &str)> = Vec::new();
    if old_lines.len() * new_lines.len() > MAX_LCS_CELLS {
        ops.extend(old_lines.iter().map(|l| ('-', *l)));
        ops.extend(new_lines.iter().map(|l| ('+', *l)));
    } else {
        let rows = old_lines.len() + 1;
        let cols = new_lines.len() + 1;
        let mut dp = vec![0u32; rows * cols];
        for i in (0..old_lines.len()).rev() {
            for j in (0..new_lines.len()).rev() {
                dp[i * cols + j] = if old_lines[i] == new_lines[j] {
                    dp[(i + 1) * cols + j + 1] + 1
                } else {
                    dp[(i + 1) * cols + j].max(dp[i * cols + j + 1])
                };
            }
        }
        let (mut i, mut j) = (0usize, 0usize);
        while i < old_lines.len() && j < new_lines.len() {
            if old_lines[i] == new_lines[j] {
                ops.push((' ', old_lines[i]));
                i += 1;
                j += 1;
            } else if dp[(i + 1) * cols + j] >= dp[i * cols + j + 1] {
                ops.push(('-', old_lines[i]));
                i += 1;
            } else {
                ops.push(('+', new_lines[j]));
                j += 1;
            }
        }
        while i < old_lines.len() {
            ops.push(('-', old_lines[i]));
            i += 1;
        }
        while j < new_lines.len() {
            ops.push(('+', new_lines[j]));
            j += 1;
        }
    }
    let old_start = if old_lines.is_empty() { 0 } else { 1 };
    let new_start = if new_lines.is_empty() { 0 } else { 1 };
    let mut out = format!(
        "--- a/{path}\n+++ b/{path}\n@@ -{old_start},{old_len} +{new_start},{new_len} @@\n",
        old_len = old_lines.len(),
        new_len = new_lines.len()
    );
    for (kind, line) in ops {
        out.push(kind);
        out.push_str(line);
        out.push('\n');
    }
    out
}

async fn run_command(
    pool: &SqlitePool,
    config: &Config,
    runtime: Runtime,
    session_id: &str,
    args: &Value,
) -> ToolResult {
    let Some(raw_command) = string_arg(args, "command") else {
        return ToolResult::err("缺少参数 command");
    };
    let command = match sandbox::validate_terminal_command(&raw_command) {
        Ok(command) => command,
        Err(err) => return ToolResult::err(format!("命令被拒绝：{err}")),
    };
    // 与运行 / 终端 / 预览共享后台任务闸门与全局并发上限，退出等待也会覆盖工具命令。
    let _background_guard =
        match sandbox::track_background_task_with_limit(config.max_concurrent_sandbox_tasks) {
            Ok(guard) => guard,
            Err(sandbox::BackgroundTaskError::ShuttingDown) => {
                return ToolResult::err("服务正在关闭，无法执行命令");
            }
            Err(sandbox::BackgroundTaskError::Busy) => {
                return ToolResult::err("沙箱后台任务数已达上限，请稍后重试");
            }
        };
    // 模拟运行时不启动容器，无需加载全部文件正文与会话镜像；仅在真实运行时准备挂载文件。
    let (mounted, image) = if runtime == Runtime::Simulated {
        (Vec::new(), String::new())
    } else {
        let files = match repo::list_files(pool, session_id).await {
            Ok(files) => files,
            Err(err) => {
                tracing::error!("工具 run_command 查询会话 {session_id} 文件列表失败：{err}");
                return ToolResult::err("读取工作区文件失败，请稍后重试");
            }
        };
        let mounted: Vec<(String, String)> =
            files.into_iter().map(|f| (f.path, f.content)).collect();
        let image = sandbox::resolve_session_image(pool, config, session_id).await;
        (mounted, image)
    };
    // 与运行 / 终端 / 预览共享同会话容器锁，避免并发重建容器。
    let _session_guard = if runtime == Runtime::Simulated {
        None
    } else {
        Some(sandbox::acquire_session_lock(session_id).await)
    };
    let container =
        match sandbox::ensure_container(config, runtime, session_id, &mounted, &image).await {
            Ok(container) => container,
            Err(err) => {
                // 真实运行时下容器准备失败必须显式报错，不能回退模拟执行让模型误以为命令成功。
                tracing::warn!("工具 run_command 启动沙箱容器失败：{err}");
                let mut output = format!("$ {command}\n[沙箱容器启动失败] {err}\n[exit code: 1]");
                if output.chars().count() > MAX_OUTPUT_CHARS {
                    output = truncate_chars(&output, MAX_OUTPUT_CHARS, true);
                }
                return ToolResult {
                    ok: false,
                    output,
                    events: Vec::new(),
                };
            }
        };
    // 仅模拟运行时（配置关闭或启动时未检测到运行时）才允许模拟执行。
    let runtime_used = runtime;
    // 不把工具命令输出混入前端运行面板的 SSE 事件流：丢弃接收端，exec_stream 仍返回完整输出与退出码。
    let (tx, rx) = tokio::sync::mpsc::channel(1);
    drop(rx);
    let run_id = repo::new_id("run");
    let (raw_output, code) = sandbox::exec_stream(
        config,
        runtime_used,
        container.as_deref(),
        session_id,
        &run_id,
        &command,
        "run",
        tx,
    )
    .await;
    let mut output = format!("$ {command}\n{raw_output}\n[exit code: {code}]");
    if output.chars().count() > MAX_OUTPUT_CHARS {
        output = truncate_chars(&output, MAX_OUTPUT_CHARS, true);
    }
    ToolResult {
        ok: code == 0,
        output,
        events: Vec::new(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tool_sets_are_scoped_by_role_and_stage() {
        let session = declarations();
        assert_eq!(session.len(), 6);
        assert!(session.contains_key("edit_file"));
        assert!(session.contains_key("search_files"));
        assert_eq!(action_label("edit_file"), "编辑文件");
        assert_eq!(action_label("search_files"), "搜索文件");
        assert_eq!(
            target_for("search_files", &json!({"query": "todo"})),
            "todo"
        );
        let lead = follow_up_lead_declarations();
        assert_eq!(lead.len(), 8);
        assert!(lead.contains_key("dispatch_agent"));
        assert!(lead.contains_key("AskUserQuestion"));
        let clarify = clarify_lead_declarations();
        assert_eq!(clarify.len(), 1);
        assert!(clarify.contains_key("AskUserQuestion"));
        assert_eq!(action_label("dispatch_agent"), "分派任务");
        assert_eq!(action_label("AskUserQuestion"), "询问用户");
    }

    #[tokio::test]
    async fn search_files_returns_ranked_line_matches_with_limit() {
        let pool = SqlitePool::connect("sqlite::memory:")
            .await
            .expect("connect");
        sqlx::migrate!("./migrations")
            .run(&pool)
            .await
            .expect("migrate");
        sqlx::query(
            "INSERT INTO projects (id, name, description, created_at, updated_at) VALUES ('prj_search', 's', '', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')",
        )
        .execute(&pool)
        .await
        .expect("insert project");
        sqlx::query(
            "INSERT INTO sessions (id, project_id, title, status, created_at, updated_at) VALUES ('ses_search', 'prj_search', 's', 'idle', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')",
        )
        .execute(&pool)
        .await
        .expect("insert session");
        for (id, name, path, content) in [
            (
                "fil_a",
                "a.py",
                "scripts/a.py",
                "alpha\nNEEDLE line\nneedle again\n",
            ),
            ("fil_b", "b.md", "docs/b.md", "intro\nneedle in docs\n"),
        ] {
            sqlx::query(
                "INSERT INTO file_artifacts (id, session_id, agent_id, name, path, language, size_bytes, summary, content, status, created_at) VALUES (?, 'ses_search', 'coder', ?, ?, 'text', ?, '', ?, 'done', '2026-01-01T00:00:00Z')",
            )
            .bind(id)
            .bind(name)
            .bind(path)
            .bind(content.len() as i64)
            .bind(content)
            .execute(&pool)
            .await
            .expect("insert file");
        }

        let result = search_files(
            &pool,
            "ses_search",
            &json!({ "query": "NEEDLE", "max_results": 2 }),
        )
        .await;
        assert!(result.ok, "search should succeed: {}", result.output);
        assert!(
            result.output.contains("在 2 个文件中找到 3 处匹配"),
            "{}",
            result.output
        );
        assert!(result.output.contains("显示前 2 条"), "{}", result.output);
        assert_eq!(
            result
                .output
                .lines()
                .filter(|line| line.contains("needle") || line.contains("NEEDLE"))
                .count(),
            2,
            "{}",
            result.output
        );
        assert!(
            result.output.contains("scripts/a.py:2: NEEDLE line")
                || result.output.contains("docs/b.md:2: needle in docs"),
            "{}",
            result.output
        );

        let missing = search_files(&pool, "ses_search", &json!({})).await;
        assert!(!missing.ok);
        let none = search_files(&pool, "ses_search", &json!({ "query": "zzz" })).await;
        assert!(none.ok);
        assert!(none.output.contains("未找到"));
    }

    #[test]
    fn dispatch_and_ask_labels_targets_and_previews() {
        let dispatch_args = json!({
            "agent": "coder",
            "title": "实现登录接口",
            "description": "长描述".repeat(100)
        });
        assert_eq!(
            target_for("dispatch_agent", &dispatch_args),
            "编码 Agent · 实现登录接口"
        );
        let preview: Value =
            serde_json::from_str(&input_preview("dispatch_agent", &dispatch_args)).unwrap();
        assert_eq!(
            preview["description"].as_str().unwrap().chars().count(),
            201
        );

        let ask_args = json!({ "questions": [ { "question": "选哪个？", "options": [] }, { "question": "继续吗？", "options": [] } ] });
        assert_eq!(target_for("AskUserQuestion", &ask_args), "2 个问题");
        assert_eq!(target_for("AskUserQuestion", &json!({})), "提问");
    }
}
