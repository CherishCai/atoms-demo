use serde::{Deserialize, Serialize};
use sqlx::FromRow;

/// 与前端 `Project` 对齐。
#[derive(Debug, Clone, Serialize, FromRow)]
pub struct Project {
    pub id: String,
    pub name: String,
    pub description: String,
    /// 项目规范（保存时 trim，最多 8000 字符；真实模型编排时注入 Agent 系统提示词）。
    pub instructions: String,
    pub created_at: String,
    pub updated_at: String,
}

/// 与前端 `Session` 对齐。status: idle | running | done
#[derive(Debug, Clone, Serialize, FromRow)]
pub struct Session {
    pub id: String,
    pub project_id: String,
    pub title: String,
    pub status: String,
    pub created_at: String,
    pub updated_at: String,
}

/// 与前端 `Message` 对齐。role: user | agent | system；status: streaming | done | error
/// kind: normal | summary | dispatch | activity | question | assignment；`run_ref` 标记活动卡片所属轮次；
/// `question` 为提问卡片（kind=question）的结构化内容，与前端 `Clarification` 一致
/// （`AskUserQuestion` 多问题卡片含 `questions` / `answers`，旧单问题卡片保留 `prompt` / `options` / `selected_option_id`）；
/// `assignment` 为指派卡片（kind=assignment）内容，与前端 `Assignment` 一致
/// （`status`: pending | accepted | done | cancelled，追问分派被取消时标记为 `cancelled`）；
/// `tools` 为工具调用列表（JSON 数组），与前端 `ToolCall[]` 一致；`parent_ref` 指向父消息（嵌套回复）。
#[derive(Debug, Clone, Serialize, Deserialize, FromRow)]
pub struct Message {
    pub id: String,
    pub session_id: String,
    pub seq: i64,
    pub role: String,
    pub agent_id: Option<String>,
    pub content: String,
    pub status: String,
    pub kind: Option<String>,
    pub task_ref: Option<String>,
    pub run_ref: Option<String>,
    #[sqlx(json(nullable))]
    pub question: Option<serde_json::Value>,
    #[sqlx(json(nullable))]
    pub assignment: Option<serde_json::Value>,
    #[sqlx(json(nullable))]
    pub tools: Option<serde_json::Value>,
    /// 有序过程分段（thinking / message / tool），与前端 `MessageSegment[]` 一致。
    #[sqlx(json(nullable))]
    pub segments: Option<serde_json::Value>,
    pub parent_ref: Option<String>,
    pub created_at: String,
    /// 发送该用户消息时携带的附件元数据（非表列，由 `repo::list_messages` / `get_message` 填充）。
    #[sqlx(skip)]
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub attachments: Vec<AttachmentMeta>,
}

/// 归一化提问卡片 JSON：`status=waiting` → `skipped` 并补齐 `answers: []`，
/// 供启动恢复、失败回收与分叉共用；非等待中的卡片不做修改并返回 `false`。
pub fn normalize_waiting_question(question: &mut serde_json::Value) -> bool {
    let Some(map) = question.as_object_mut() else {
        return false;
    };
    if map.get("status").and_then(serde_json::Value::as_str) != Some("waiting") {
        return false;
    }
    map.insert(
        "status".to_string(),
        serde_json::Value::String("skipped".to_string()),
    );
    map.insert("answers".to_string(), serde_json::Value::Array(Vec::new()));
    true
}

/// 附件元数据（列表 / 上传 / 消息内嵌共用；不含原始字节）。
/// `message_id` 在发送前为 null，运行启动时绑定到对应的用户消息；`materialized_path` 为文本附件物化到
/// 会话工作区的相对路径（如 `uploads/report.md`），二进制 / 无法按文本处理的附件为 null。
#[derive(Debug, Clone, Serialize, Deserialize, FromRow, PartialEq, Eq)]
pub struct AttachmentMeta {
    pub id: String,
    pub session_id: String,
    pub message_id: Option<String>,
    pub filename: String,
    pub mime: String,
    pub size_bytes: i64,
    pub materialized_path: Option<String>,
    pub created_at: String,
}

/// 下载接口使用的完整附件记录（含字节内容）。
#[derive(Debug, Clone, FromRow)]
pub struct AttachmentContent {
    pub id: String,
    pub session_id: String,
    pub message_id: Option<String>,
    pub filename: String,
    pub mime: String,
    pub size_bytes: i64,
    pub materialized_path: Option<String>,
    pub created_at: String,
    pub content: Vec<u8>,
}

/// 与前端 `Task` 对齐。status: pending | in_progress | done；
/// 追问分派被取消时任务回落为 `pending` 且 `result` 记为「已取消」（不新增 `cancelled` 任务状态）。
#[derive(Debug, Clone, Serialize, Deserialize, FromRow)]
pub struct Task {
    pub id: String,
    pub session_id: String,
    pub seq: i64,
    pub title: String,
    pub description: String,
    pub assignee_agent_id: String,
    pub status: String,
    pub result: Option<String>,
    pub created_at: String,
    pub updated_at: String,
}

/// 与前端 `FileArtifact` 对齐。status: streaming | done；`agent_id` 为产出该文件的子 Agent。
#[derive(Debug, Clone, Serialize, Deserialize, FromRow)]
pub struct FileArtifact {
    pub id: String,
    pub session_id: String,
    pub task_id: Option<String>,
    pub agent_id: Option<String>,
    pub name: String,
    pub path: String,
    pub language: String,
    pub size_bytes: i64,
    pub summary: String,
    pub content: String,
    pub status: String,
    pub created_at: String,
}

/// 会话级滚动上下文摘要（`session_summaries` 表）：scope 为 dialog 或 agent:<role>，
/// `covered_upto` 记录摘要已覆盖的最后一条消息 / 任务序号。
#[derive(Debug, Clone, Serialize, FromRow)]
pub struct SessionSummary {
    pub session_id: String,
    pub scope: String,
    pub summary: String,
    pub covered_upto: String,
    pub updated_at: String,
}

/// 文件版本元数据（列表接口不返回正文，避免响应过大）。
#[derive(Debug, Clone, Serialize, FromRow)]
pub struct FileVersionMeta {
    pub id: String,
    pub file_id: String,
    pub version: i64,
    pub size_bytes: i64,
    pub source: String,
    pub summary: String,
    pub created_at: String,
}

/// 单个文件版本（含完整正文）。
#[derive(Debug, Clone, Serialize, FromRow)]
pub struct FileVersion {
    pub id: String,
    pub file_id: String,
    pub session_id: String,
    pub version: i64,
    pub content: String,
    pub size_bytes: i64,
    pub source: String,
    pub summary: String,
    pub created_at: String,
}

/// 回滚到指定文件版本。
#[derive(Debug, Clone, serde::Deserialize)]
pub struct RollbackFileRequest {
    pub version: i64,
}

/// 回滚结果：更新后的文件与本次回滚产生的版本记录。
#[derive(Debug, Clone, Serialize)]
pub struct RollbackFileResponse {
    pub file: FileArtifact,
    pub version: FileVersionMeta,
}

/// 手动编辑保存文件：整体替换正文，并追加一条版本快照。
#[derive(Debug, Clone, serde::Deserialize)]
pub struct UpdateFileRequest {
    pub content: String,
    #[serde(default)]
    pub summary: Option<String>,
}

/// 手动编辑保存结果：更新后的文件与本次保存产生的版本记录。
#[derive(Debug, Clone, Serialize)]
pub struct UpdateFileResponse {
    pub file: FileArtifact,
    pub version: FileVersionMeta,
}

/// 与前端 `ProcessStep` 对齐。key: decompose | dispatch | execute | review | summarize
#[derive(Debug, Clone, Serialize, Deserialize, FromRow)]
pub struct ProcessStep {
    pub id: String,
    pub session_id: String,
    pub seq: i64,
    pub key: String,
    pub title: String,
    pub detail: String,
    pub agent_id: String,
    pub status: String,
    pub created_at: String,
    pub updated_at: String,
}

/// 沙箱运行记录：在容器内对会话产物执行构建 / 运行命令的结果。
/// runtime: podman | docker | simulated；status: running | success | failed
#[derive(Debug, Clone, Serialize, Deserialize, FromRow)]
pub struct RunRecord {
    pub id: String,
    pub session_id: String,
    pub file_id: Option<String>,
    pub command: String,
    pub status: String,
    pub output: String,
    pub exit_code: Option<i64>,
    pub container_id: Option<String>,
    pub runtime: String,
    pub created_at: String,
    pub finished_at: Option<String>,
}

/// 支持持久化的 Agent 角色描述（与前端 `Agent` 对齐）。
#[derive(Debug, Clone, Serialize)]
pub struct AgentRole {
    pub id: String,
    pub name: String,
    /// 与前端 `Agent.personName` 对齐（camelCase，其余实体字段保持 snake_case）。
    #[serde(rename = "personName")]
    pub person_name: Option<String>,
    pub role: String,
    pub description: String,
    pub accent: String,
    pub status: String,
}

/// 会话流式事件。JSON 形如 `{"type":"message_delta","message_id":"...","delta":"..."}`，
/// 与前端 `EngineEvent` 定义一致；SSE 中同时写入 `event:` 字段。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum EngineEvent {
    SessionStatus {
        session_id: String,
        status: String,
    },
    /// 会话标题（首条用户消息生成：≤10 词直接取消息 / 模型总结 / 本地回退）。
    SessionTitle {
        session_id: String,
        title: String,
        source: String,
    },
    MessageStart {
        message: Message,
    },
    MessageDelta {
        message_id: String,
        delta: String,
    },
    /// 模型思考过程增量（思考、正文与工具卡片按事件顺序渲染）。
    ThinkingDelta {
        message_id: String,
        delta: String,
    },
    /// 重连流中的历史事件重放结束标记（其后为实时事件）。
    ReplayComplete,
    /// 重连流的绝对事件游标（仅 attach 重放/续听流发出，用于断线后从游标续接）。
    StreamCursor {
        index: u64,
        run_id: String,
    },
    MessageEnd {
        message_id: String,
        kind: Option<String>,
    },
    /// 提问卡片状态更新（已回答 / 跳过 / 自动继续），`question` 为更新后的完整 Clarification 对象
    /// （多问题卡片同时写入逐题 `answers`）。
    QuestionUpdate {
        message_id: String,
        question: serde_json::Value,
    },
    /// 指派卡片状态更新（pending → accepted → done，追问分派被取消时标记为 cancelled），
    /// `assignment` 为更新后的完整 Assignment 对象。
    AssignmentUpdate {
        message_id: String,
        assignment: serde_json::Value,
    },
    /// 工具调用新增或状态更新（running → awaiting_approval → done / error），`tool` 为更新后的完整 ToolCall 对象。
    ToolUpdate {
        message_id: String,
        tool: serde_json::Value,
    },
    /// Agent 写文件前审批状态更新（pending → approved / rejected / expired / cancelled），
    /// `approval` 为完整审批记录（含文件路径、变更类型与统一 diff）。
    WriteApprovalUpdate {
        approval: WriteApproval,
    },
    StepUpdate {
        step: ProcessStep,
    },
    TaskUpdate {
        task: Task,
    },
    FileCreated {
        file: FileArtifact,
    },
    /// 文件内容流式增量（代码面板实时刷新正在生成的报告 / 代码）。
    FileDelta {
        file_id: String,
        delta: String,
    },
    /// 文件状态或完整内容更新（流式生成结束）。
    FileUpdate {
        file: FileArtifact,
    },
    /// 打开代码面板并聚焦到指定文件。
    EditorOpen {
        session_id: String,
        file_id: String,
    },
    /// 沙箱运行开始（容器已就绪或进入模拟模式）。
    RunStarted {
        run: RunRecord,
    },
    /// 运行输出增量（stdout / stderr）。
    RunOutput {
        run_id: String,
        stream: String,
        delta: String,
    },
    /// 沙箱运行结束（含退出码与完整输出）。
    RunFinished {
        run: RunRecord,
    },
    /// 终端输出增量。
    TerminalOutput {
        session_id: String,
        stream: String,
        delta: String,
    },
    /// 终端命令结束（退出码）。
    TerminalDone {
        session_id: String,
        command: String,
        exit_code: i64,
    },
    SessionDone {
        session_id: String,
    },
    /// 非终止告警（例如真实模型某阶段失败后回退演示文案），不影响本轮继续输出。
    Warning {
        message: String,
    },
    /// 致命错误（终止本轮）；`session_id` 用于前端只收尾出错的那个会话（旧版本缺省为 None 时按全局收尾）。
    Error {
        message: String,
        #[serde(default)]
        session_id: Option<String>,
    },
}

impl EngineEvent {
    /// SSE `event:` 名称，与 `type` 字段一致。
    pub fn event_name(&self) -> &'static str {
        match self {
            EngineEvent::SessionStatus { .. } => "session_status",
            EngineEvent::SessionTitle { .. } => "session_title",
            EngineEvent::MessageStart { .. } => "message_start",
            EngineEvent::MessageDelta { .. } => "message_delta",
            EngineEvent::ThinkingDelta { .. } => "thinking_delta",
            EngineEvent::ReplayComplete => "replay_complete",
            EngineEvent::StreamCursor { .. } => "stream_cursor",
            EngineEvent::MessageEnd { .. } => "message_end",
            EngineEvent::QuestionUpdate { .. } => "question_update",
            EngineEvent::AssignmentUpdate { .. } => "assignment_update",
            EngineEvent::ToolUpdate { .. } => "tool_update",
            EngineEvent::WriteApprovalUpdate { .. } => "write_approval_update",
            EngineEvent::StepUpdate { .. } => "step_update",
            EngineEvent::TaskUpdate { .. } => "task_update",
            EngineEvent::FileCreated { .. } => "file_created",
            EngineEvent::FileDelta { .. } => "file_delta",
            EngineEvent::FileUpdate { .. } => "file_update",
            EngineEvent::EditorOpen { .. } => "editor_open",
            EngineEvent::RunStarted { .. } => "run_started",
            EngineEvent::RunOutput { .. } => "run_output",
            EngineEvent::RunFinished { .. } => "run_finished",
            EngineEvent::TerminalOutput { .. } => "terminal_output",
            EngineEvent::TerminalDone { .. } => "terminal_done",
            EngineEvent::SessionDone { .. } => "session_done",
            EngineEvent::Warning { .. } => "warning",
            EngineEvent::Error { .. } => "error",
        }
    }
}

// ===== 请求体 =====

#[derive(Debug, Clone, serde::Deserialize)]
pub struct CreateProject {
    /// 可选：调用方（前端）预先分配的 id，便于本地状态与后端记录保持一致；缺省时由后端生成 `prj_*`。
    pub id: Option<String>,
    pub name: String,
    #[serde(default)]
    pub description: String,
    /// 可选项目规范（缺省为空串），保存时 trim 且最多 8000 字符。
    #[serde(default)]
    pub instructions: Option<String>,
}

#[derive(Debug, Clone, serde::Deserialize)]
pub struct UpdateProject {
    pub name: Option<String>,
    pub description: Option<String>,
    /// 缺省（None）表示保持原项目规范不变；`Some("")` 表示清空。
    #[serde(default)]
    pub instructions: Option<String>,
}

/// 重命名文件请求体：`name` 与 `path` 至少提供一个非空值。
/// 仅提供 `name` 时保持原目录；仅提供 `path` 时文件名取自路径末段。
#[derive(Debug, Clone, serde::Deserialize)]
pub struct RenameFileRequest {
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub path: Option<String>,
}

#[derive(Debug, Clone, serde::Deserialize)]
pub struct CreateSession {
    /// 可选：调用方（前端）预先分配的 id，便于本地状态与后端记录保持一致；缺省时由后端生成 `ses_*`。
    pub id: Option<String>,
    pub project_id: String,
    pub title: Option<String>,
}

#[derive(Debug, Clone, serde::Deserialize)]
pub struct UpdateSession {
    pub title: Option<String>,
    pub status: Option<String>,
}

/// 会话分叉请求体（可选）：`up_to_message_id` 仅复制到指定消息（含）为止；
/// `from_checkpoint_id` 用该快照文件生成目标会话的工作区文件（忽略当前文件）。
#[derive(Debug, Clone, Default, serde::Deserialize)]
pub struct ForkSessionRequest {
    #[serde(default)]
    pub up_to_message_id: Option<String>,
    #[serde(default)]
    pub from_checkpoint_id: Option<String>,
}

#[derive(Debug, Clone, serde::Deserialize)]
pub struct CreateMessage {
    pub role: String,
    pub agent_id: Option<String>,
    pub content: String,
    pub kind: Option<String>,
    pub task_ref: Option<String>,
    pub run_ref: Option<String>,
    /// 仅当 `kind=question` 时使用，结构同前端 `Clarification`。
    pub question: Option<serde_json::Value>,
    /// 仅当 `kind=assignment` 时使用，结构同前端 `Assignment`。
    pub assignment: Option<serde_json::Value>,
    /// 工具调用列表，结构同前端 `ToolCall[]`。
    pub tools: Option<serde_json::Value>,
    /// 有序过程分段，结构同前端 `MessageSegment[]`。
    pub segments: Option<serde_json::Value>,
    /// 嵌套回复的父消息 id。
    pub parent_ref: Option<String>,
}

#[derive(Debug, Clone, serde::Deserialize)]
pub struct UpdateMessage {
    pub content: Option<String>,
    pub status: Option<String>,
    pub kind: Option<String>,
    pub question: Option<serde_json::Value>,
    pub assignment: Option<serde_json::Value>,
    pub tools: Option<serde_json::Value>,
    pub segments: Option<serde_json::Value>,
    pub parent_ref: Option<String>,
}

#[derive(Debug, Clone, serde::Deserialize)]
pub struct CreateTask {
    pub title: String,
    #[serde(default)]
    pub description: String,
    pub assignee_agent_id: String,
    pub seq: Option<i64>,
}

#[derive(Debug, Clone, serde::Deserialize)]
pub struct UpdateTask {
    pub title: Option<String>,
    pub description: Option<String>,
    pub assignee_agent_id: Option<String>,
    pub status: Option<String>,
    pub result: Option<String>,
}

#[derive(Debug, Clone, serde::Deserialize)]
pub struct CreateFile {
    pub task_id: Option<String>,
    /// 产出该文件的子 Agent（可选）。
    pub agent_id: Option<String>,
    pub name: String,
    pub path: String,
    pub language: Option<String>,
    pub size_bytes: Option<i64>,
    pub summary: Option<String>,
    #[serde(default)]
    pub content: String,
}

#[derive(Debug, Clone, serde::Deserialize)]
pub struct RunSessionRequest {
    pub prompt: String,
    /// 本次消息携带的附件 id（可选，须属于同一会话且尚未绑定到其它消息）。
    #[serde(default)]
    pub attachment_ids: Vec<String>,
}

/// 会话标题生成请求：优先使用 `prompt`，缺省时取会话的第一条用户消息。
#[derive(Debug, Clone, serde::Deserialize)]
pub struct TitleRequest {
    pub prompt: Option<String>,
}

/// 运行请求：指定产物文件（可选）与自定义命令（可选，缺省按文件类型推导）。
#[derive(Debug, Clone, serde::Deserialize)]
pub struct RunCommandRequest {
    pub file_id: Option<String>,
    pub command: Option<String>,
}

/// 终端命令请求（白名单校验 + 超时）。
#[derive(Debug, Clone, serde::Deserialize)]
pub struct TerminalRequest {
    pub command: String,
}

/// 平台系统配置：单个 Agent 角色的系统提示词（含内置默认值与当前生效值）。
#[derive(Debug, Clone, Serialize)]
pub struct AgentPromptEntry {
    pub id: String,
    pub name: String,
    pub role: String,
    pub description: String,
    pub default_prompt: String,
    pub prompt: String,
    pub customized: bool,
    pub updated_at: Option<String>,
}

/// 更新 Agent 系统提示词请求。
#[derive(Debug, Clone, serde::Deserialize)]
pub struct UpdateAgentPrompt {
    pub prompt: String,
}

// ===== 会话级工作区 checkpoint =====

/// 会话工作区快照元数据（列表接口不返回文件正文）。`kind`: manual | auto。
#[derive(Debug, Clone, Serialize, FromRow)]
pub struct WorkspaceCheckpoint {
    pub id: String,
    pub session_id: String,
    pub kind: String,
    pub reason: String,
    pub file_count: i64,
    pub total_bytes: i64,
    pub created_at: String,
}

/// 快照内单个文件的快照（包含完整正文，用于恢复与文件清单查看）。
#[derive(Debug, Clone, Serialize, FromRow)]
pub struct CheckpointFile {
    pub checkpoint_id: String,
    pub file_id: String,
    pub path: String,
    pub name: String,
    pub language: String,
    pub summary: String,
    pub size_bytes: i64,
    pub content: String,
    pub agent_id: Option<String>,
    pub task_id: Option<String>,
    pub status: String,
    pub created_at: String,
}

/// 快照详情：元数据 + 文件清单（含正文）。
#[derive(Debug, Clone, Serialize)]
pub struct CheckpointDetail {
    #[serde(flatten)]
    pub checkpoint: WorkspaceCheckpoint,
    pub files: Vec<CheckpointFile>,
}

/// 创建手动快照请求体；`reason` 缺省时使用默认说明。
#[derive(Debug, Clone, Default, serde::Deserialize)]
pub struct CreateCheckpointRequest {
    #[serde(default)]
    pub reason: Option<String>,
}

/// 恢复快照请求体：`prune_extra` 默认 true（精确恢复到快照状态，删除快照之后新增的文件；
/// 文件仅软删除，版本历史保留）。传 false 时保留快照之后新增的文件。
#[derive(Debug, Clone, serde::Deserialize)]
pub struct RestoreCheckpointRequest {
    #[serde(default = "default_true")]
    pub prune_extra: bool,
}

fn default_true() -> bool {
    true
}

impl Default for RestoreCheckpointRequest {
    fn default() -> Self {
        Self { prune_extra: true }
    }
}

/// 恢复快照的受影响文件条目。action: created | updated | deleted | unchanged。
#[derive(Debug, Clone, Serialize)]
pub struct RestoreAffectedFile {
    pub path: String,
    pub action: String,
    pub file_id: Option<String>,
}

/// 恢复整个工作区到指定快照的结果：受影响文件列表 + 分类路径 + 恢复后的快照内文件。
#[derive(Debug, Clone, Serialize)]
pub struct RestoreCheckpointResponse {
    pub checkpoint: WorkspaceCheckpoint,
    pub restored: Vec<FileArtifact>,
    pub created: Vec<String>,
    pub updated: Vec<String>,
    pub unchanged: Vec<String>,
    pub deleted: Vec<String>,
    pub affected: Vec<RestoreAffectedFile>,
    pub prune_extra: bool,
}

// ===== Agent 写文件前审批 =====

/// 写文件审批记录（数据库落库 + 事件推送 + 审计查询共用）。
/// status: pending | approved | rejected | expired | cancelled；change_type: create | update。
#[derive(Debug, Clone, Serialize, Deserialize, FromRow)]
pub struct WriteApproval {
    pub id: String,
    pub session_id: String,
    pub message_id: Option<String>,
    pub tool_id: Option<String>,
    pub tool_name: String,
    pub agent_id: String,
    pub path: String,
    pub change_type: String,
    pub old_content: String,
    pub new_content: String,
    pub diff: String,
    pub status: String,
    pub reason: String,
    pub requested_at: String,
    pub decided_at: Option<String>,
    pub decided_by: String,
}

/// 会话级写文件审批策略：auto | ask。
#[derive(Debug, Clone, Serialize)]
pub struct WriteApprovalPolicy {
    pub session_id: String,
    pub policy: String,
}

/// 更新会话写文件审批策略请求体。
#[derive(Debug, Clone, serde::Deserialize)]
pub struct UpdateWritePolicyRequest {
    pub policy: String,
}

/// 提交审批决定请求体：decision = approve | reject，reason 为可选拒绝原因。
#[derive(Debug, Clone, serde::Deserialize)]
pub struct WriteApprovalDecisionRequest {
    pub decision: String,
    #[serde(default)]
    pub reason: Option<String>,
}

// ===== 命令执行前审批策略 =====

/// 会话级命令执行审批策略：auto（默认，直接执行）| ask（执行前审批）。
#[derive(Debug, Clone, Serialize)]
pub struct ExecPolicy {
    pub session_id: String,
    pub policy: String,
}

/// 更新会话命令执行审批策略请求体。
#[derive(Debug, Clone, serde::Deserialize)]
pub struct UpdateExecPolicyRequest {
    pub policy: String,
}

// ===== 模型用量统计 =====

/// 单次真实模型调用的用量（token 计数与可选费用估算），由 adk-rust `UsageMetadata` 转换而来。
#[derive(Debug, Clone, Default, PartialEq)]
pub struct LlmUsage {
    pub prompt_tokens: i64,
    pub candidates_tokens: i64,
    pub total_tokens: i64,
    pub cost: Option<f64>,
}

/// 按角色 / 模型分组的用量汇总（接口字段 `candidates_tokens` 映射为 `completion_tokens`）。
#[derive(Debug, Clone, Serialize, FromRow)]
pub struct UsageByRole {
    pub role: String,
    pub model: String,
    pub prompt_tokens: i64,
    pub completion_tokens: i64,
    pub total_tokens: i64,
    pub cost: f64,
    pub calls: i64,
}

/// 单个会话的用量汇总：总计 + 按角色 / 模型明细。
#[derive(Debug, Clone, Serialize)]
pub struct SessionUsage {
    pub session_id: String,
    pub prompt_tokens: i64,
    pub completion_tokens: i64,
    pub total_tokens: i64,
    pub cost: f64,
    pub calls: i64,
    pub by_role: Vec<UsageByRole>,
}

/// 全局用量汇总中的会话 Top 条目（设置页展示各会话用量）。
#[derive(Debug, Clone, Serialize, FromRow)]
pub struct SessionUsageSummary {
    pub session_id: String,
    pub title: String,
    pub prompt_tokens: i64,
    pub completion_tokens: i64,
    pub total_tokens: i64,
    pub cost: f64,
    pub calls: i64,
}

/// 全局用量预算状态：配置阈值（0 表示该维度不启用）与已用 / 超限 / 剩余。`cost` 与 `llm_usage.cost` 同单位。
#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct UsageBudget {
    /// 任一维度阈值大于 0 即启用预算。
    pub enabled: bool,
    pub tokens_limit: i64,
    pub cost_limit: f64,
    pub tokens_used: i64,
    pub cost_used: f64,
    /// 未启用对应维度预算时为 `None`；已超限时剩余为 `Some(0)`。
    pub tokens_remaining: Option<i64>,
    pub cost_remaining: Option<f64>,
    pub tokens_exceeded: bool,
    pub cost_exceeded: bool,
    /// 任一已启用维度达到 / 超过阈值。
    pub exceeded: bool,
}

/// 全局用量汇总：总计 + 按角色 / 模型明细 + 会话 Top 列表 + 预算状态。
#[derive(Debug, Clone, Serialize)]
pub struct GlobalUsage {
    pub prompt_tokens: i64,
    pub completion_tokens: i64,
    pub total_tokens: i64,
    pub cost: f64,
    pub calls: i64,
    pub by_role: Vec<UsageByRole>,
    pub sessions: Vec<SessionUsageSummary>,
    pub budget: UsageBudget,
}

// ===== 跨会话搜索 =====

/// 跨会话搜索命中的消息条目（`snippet` 为命中上下文片段）。
#[derive(Debug, Clone, Serialize)]
pub struct SearchMessageHit {
    pub session_id: String,
    pub session_title: String,
    pub message_id: String,
    pub role: String,
    pub snippet: String,
    pub created_at: String,
}

/// 跨会话搜索命中的工作区文件条目（忽略已软删除文件）。
#[derive(Debug, Clone, Serialize)]
pub struct SearchFileHit {
    pub session_id: String,
    pub session_title: String,
    pub file_id: String,
    pub path: String,
    pub snippet: String,
}

/// 跨会话搜索结果：查询词 + 消息命中列表 + 文件命中列表。
#[derive(Debug, Clone, Serialize)]
pub struct SearchResponse {
    pub query: String,
    pub messages: Vec<SearchMessageHit>,
    pub files: Vec<SearchFileHit>,
}
