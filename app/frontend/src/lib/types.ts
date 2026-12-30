export type AgentId = 'lead' | 'research' | 'writer' | 'coder' | 'reviewer';

export type AgentStatus = 'idle' | 'working' | 'done';

export interface Agent {
  id: AgentId;
  name: string;
  /** Human teammate name shown next to the role (e.g. Mike, Alex). */
  personName?: string;
  role: string;
  description: string;
  accent: string;
  status: AgentStatus;
}

export type MessageRole = 'user' | 'agent' | 'system';
export type RunStatus = 'streaming' | 'done' | 'error';

export interface ClarificationOption {
  id: string;
  label: string;
  /** Secondary explanatory text shown under the option label. */
  description?: string;
}

export interface ClarificationQuestionOption {
  id: string;
  label: string;
  description?: string;
}

export interface ClarificationQuestion {
  id: string;
  prompt: string;
  /** Short chip label shown above the prompt, e.g. `范围`. */
  header?: string;
  multi_select?: boolean;
  options: ClarificationQuestionOption[];
}

export interface ClarificationAnswerItem {
  question_id: string;
  selected_option_ids?: string[];
  custom_text?: string | null;
}

/** Interactive question the lead posts before starting a run. */
export interface Clarification {
  /** Legacy single-question prompt (mock templates / local demo). */
  prompt?: string;
  /** Legacy single-question options. */
  options?: ClarificationOption[];
  /** Multi-question payload; when non-empty the card renders per-question controls. */
  questions?: ClarificationQuestion[];
  /** Answers for multi-question cards, keyed by `question_id`. */
  answers?: ClarificationAnswerItem[];
  /** Allow the user to type a free-form answer instead of picking an option. */
  allow_custom?: boolean;
  selected_option_id?: string;
  custom_text?: string;
  status: 'waiting' | 'answered' | 'skipped' | 'expired';
  /** ISO timestamp when the card auto-continues with the default option. */
  auto_continue_at?: string;
}

/** User's response to a `kind=question` card. */
export interface QuestionAnswer {
  optionId?: string;
  customText?: string;
  skip?: boolean;
  /** Multi-question answers (one item per question in the card). */
  answers?: ClarificationAnswerItem[];
  /** True when the countdown ran out and the card auto-continued. */
  expired?: boolean;
}

export type ToolStatus = 'running' | 'awaiting_approval' | 'done' | 'error';

/** A single tool invocation attached to an agent message (rendered as a nested tree). */
export interface ToolCall {
  id: string;
  /** Machine name, e.g. `read_file` / `write_file` / `update_file` / `run_tests` / `search_notes`. */
  name: string;
  /** Localized action shown in the card header, e.g. `读取文件`. */
  action: string;
  /** Target of the action: file name, command, or index. */
  target: string;
  /** Short thought shown above the tool card (e.g. "先读取文件确认当前状态"). */
  note?: string;
  /** Serialized arguments (JSON text) shown in the expanded 入参 block. */
  input?: string;
  /** Result summary shown in the expanded 结果 block. */
  output?: string;
  status: ToolStatus;
  started_at: string;
  finished_at?: string;
  /** ask 模式下关联的写文件审批 id（供工具卡片定位审批详情）。 */
  approval_id?: string;
}

export type AssignmentStatus = 'pending' | 'accepted' | 'done' | 'cancelled';

/** One chronological block inside an agent output (thinking → message → tool → …). */
export interface MessageSegment {
  id: string;
  type: 'thinking' | 'message' | 'tool';
  /** Text for `thinking` / `message` segments. */
  content?: string;
  /** Tool call for `tool` segments. */
  tool?: ToolCall;
  created_at?: string;
}

/** Lead → sub-agent handoff displayed as a dispatch card (`kind=assignment`). */
export interface Assignment {
  from: AgentId;
  to: AgentId;
  title: string;
  detail?: string;
  task_ref?: string;
  status: AssignmentStatus;
}

/** 会话附件元数据（与后端 `AttachmentMeta` 对齐；字节仅远端保存，本地 mock 只保留元数据）。 */
export interface AttachmentMeta {
  id: string;
  session_id: string;
  message_id?: string | null;
  filename: string;
  mime: string;
  size_bytes: number;
  /** 文本附件物化到会话工作区的相对路径（如 `uploads/report.md`）；二进制为 null。 */
  materialized_path?: string | null;
  created_at: string;
  /** 本地来源标记（不发给后端）：`local` 表示仅本地元数据、无远端字节与下载。 */
  origin?: 'local' | 'remote';
}

/** Composer 中待发送附件（上传中 / 失败 / 就绪）。 */
export type PendingAttachmentStatus = 'ready' | 'uploading' | 'error';

export interface PendingAttachment {
  /** 本地列表 key（不发给后端）。 */
  key: string;
  filename: string;
  mime: string;
  size_bytes: number;
  status: PendingAttachmentStatus;
  error?: string;
  /** 上传完成（远端）或本地模式构造的元数据。 */
  attachment?: AttachmentMeta;
  /** 原始文件，用于上传 / 失败重试（不持久化）。 */
  file?: File;
}

export interface Message {
  id: string;
  session_id: string;
  seq: number;
  role: MessageRole;
  agent_id?: AgentId;
  content: string;
  status: RunStatus;
  kind?: 'normal' | 'summary' | 'dispatch' | 'activity' | 'question' | 'assignment';
  task_ref?: string;
  /** Run id that an `activity` card belongs to (matches `stp_<run_ref>_*` step ids). */
  run_ref?: string;
  /** Payload for `kind=question` cards (backend stores it as a JSON text column). */
  question?: Clarification;
  /** Payload for `kind=assignment` handoff cards. */
  assignment?: Assignment;
  /** Nested tool invocations of this agent message, in execution order. */
  tools?: ToolCall[];
  /** Ordered thinking / message / tool segments preserving chronological output. */
  segments?: MessageSegment[];
  /** Parent message id: nested messages are indented under their parent in the timeline. */
  parent_ref?: string;
  created_at: string;
  /** 用户消息携带的附件元数据（远端由消息接口内嵌返回，本地 mock 由本地元数据持久化）。 */
  attachments?: AttachmentMeta[];
}

/** A user message waiting for the active run to finish before it is sent. */
export interface QueuedMessage {
  id: string;
  session_id: string;
  content: string;
  created_at: string;
  /** 排队消息携带的附件元数据（发送时一并提交 / 展示）。 */
  attachments?: AttachmentMeta[];
}

export type TaskStatus = 'pending' | 'in_progress' | 'done';

export interface Task {
  id: string;
  session_id: string;
  seq: number;
  title: string;
  description: string;
  assignee_agent_id: AgentId;
  status: TaskStatus;
  result?: string;
  created_at: string;
  updated_at: string;
}

export interface FileArtifact {
  id: string;
  session_id: string;
  task_id?: string;
  /** Agent that produced the file (research / writer / coder / reviewer). */
  agent_id?: AgentId;
  name: string;
  path: string;
  language: string;
  size_bytes: number;
  summary: string;
  content: string;
  /** `streaming` while the agent is still writing the file (code panel updates live). */
  status?: 'streaming' | 'done';
  created_at: string;
}

/** File version metadata (list endpoint excludes content). */
export interface FileVersionMeta {
  id: string;
  file_id: string;
  version: number;
  size_bytes: number;
  /** api | model | tool | rollback | recovery | initial */
  source: string;
  summary: string;
  created_at: string;
}

/** A single file snapshot including its full content. */
export interface FileVersion extends FileVersionMeta {
  session_id: string;
  content: string;
}

/** 会话级写文件审批策略：auto（自动应用，默认）| ask（写前审批）。 */
export type WriteApprovalPolicy = 'auto' | 'ask';

/** 会话级命令执行审批策略：auto（自动执行，默认）| ask（执行前审批）。 */
export type ExecPolicy = 'auto' | 'ask';

/** 会话命令执行审批策略响应。 */
export interface ExecPolicyResponse {
  session_id: string;
  policy: ExecPolicy;
}

/** 按角色 / 模型分组的模型用量汇总。 */
export interface UsageByRole {
  role: string;
  model: string;
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
  cost: number;
  calls: number;
}

/** 单个会话的模型用量汇总（总计 + 按角色 / 模型明细）。 */
export interface SessionUsage {
  session_id: string;
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
  cost: number;
  calls: number;
  by_role: UsageByRole[];
}

/** 全局用量汇总中的单个会话条目。 */
export interface SessionUsageSummary {
  session_id: string;
  title: string;
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
  cost: number;
  calls: number;
}

/** 全局模型用量预算状态（与后端 `models.rs` `UsageBudget` 完全对齐）。 */
export interface UsageBudget {
  /** 任一维度阈值大于 0 即启用预算。 */
  enabled: boolean;
  tokens_limit: number;
  cost_limit: number;
  tokens_used: number;
  cost_used: number;
  /** 未启用对应维度预算时为 null；已超限时剩余为 0。 */
  tokens_remaining: number | null;
  cost_remaining: number | null;
  tokens_exceeded: boolean;
  cost_exceeded: boolean;
  /** 任一已启用维度达到 / 超过阈值。 */
  exceeded: boolean;
}

/** 全局模型用量汇总（总计 + 按角色明细 + 会话 Top 列表 + 预算状态）。 */
export interface GlobalUsage {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
  cost: number;
  calls: number;
  by_role: UsageByRole[];
  sessions: SessionUsageSummary[];
  budget: UsageBudget;
}

/** 跨会话搜索命中的消息条目。 */
export interface SearchMessageHit {
  session_id: string;
  session_title: string;
  message_id: string;
  role: string;
  snippet: string;
  created_at: string;
}

/** 跨会话搜索命中的文件条目。 */
export interface SearchFileHit {
  session_id: string;
  session_title: string;
  file_id: string;
  path: string;
  snippet: string;
}

/** 跨会话搜索结果。 */
export interface SearchResponse {
  query: string;
  messages: SearchMessageHit[];
  files: SearchFileHit[];
}

/** 写文件审批状态：pending → approved / rejected / expired / cancelled。 */
export type WriteApprovalStatus = 'pending' | 'approved' | 'rejected' | 'expired' | 'cancelled';

/** Agent 写文件前审批记录（与后端 `write_approvals` 对齐）。 */
export interface WriteApproval {
  id: string;
  session_id: string;
  message_id?: string | null;
  tool_id?: string | null;
  tool_name: string;
  agent_id: string;
  path: string;
  /** create | update | command（命令执行审批） */
  change_type: string;
  old_content: string;
  new_content: string;
  /** 后端生成的统一 diff 文本（UI 仍用 diffLines 渲染行级对比）。 */
  diff: string;
  status: WriteApprovalStatus;
  reason: string;
  requested_at: string;
  decided_at?: string | null;
  decided_by?: string;
}

/** 会话级工作区快照元数据（列表接口不含文件明细）。 */
export interface WorkspaceCheckpoint {
  id: string;
  session_id: string;
  /** manual | auto */
  kind: 'manual' | 'auto' | string;
  reason: string;
  file_count: number;
  total_bytes: number;
  created_at: string;
}

/** 快照内单个文件的快照（含正文）。 */
export interface CheckpointFile {
  checkpoint_id: string;
  file_id?: string;
  path: string;
  name: string;
  language: string;
  summary: string;
  size_bytes: number;
  content: string;
  agent_id?: string;
  task_id?: string;
  status?: string;
  created_at: string;
}

/** 快照详情：元数据 + 文件清单。 */
export interface CheckpointDetail extends WorkspaceCheckpoint {
  files: CheckpointFile[];
}

export interface RestoreAffectedFile {
  path: string;
  /** created | updated | deleted | unchanged */
  action: string;
  file_id?: string | null;
}

/** 恢复快照结果：受影响文件列表（created / updated / deleted / unchanged）与恢复后的快照内文件。 */
export interface RestoreCheckpointResponse {
  checkpoint: WorkspaceCheckpoint;
  restored: FileArtifact[];
  created: string[];
  updated: string[];
  unchanged: string[];
  deleted: string[];
  affected: RestoreAffectedFile[];
  prune_extra: boolean;
}

/** Code panel state: open file tabs and the active tab (driven by AG-UI `editor_open` events). */
export interface EditorState {
  session_id: string;
  active_file_id: string | null;
  tabs: string[];
}

/** Sandbox run record: a command executed inside the session container (or simulated fallback). */
export interface RunRecord {
  id: string;
  session_id: string;
  file_id?: string | null;
  command: string;
  status: 'running' | 'success' | 'failed';
  output: string;
  exit_code?: number | null;
  container_id?: string | null;
  /** `podman` | `docker` | `simulated` | `rejected` */
  runtime: string;
  created_at: string;
  finished_at?: string | null;
}

/** One line group in the interactive terminal panel. */
export interface TerminalLine {
  id: string;
  /** Session that owns the line (the terminal is isolated per session). */
  session_id?: string;
  stream: 'stdout' | 'stderr' | 'input' | 'system';
  text: string;
  /** True while the line is still receiving `terminal_output` deltas. */
  open?: boolean;
}

export type StepStatus = 'pending' | 'in_progress' | 'done';
export type StepKey = 'decompose' | 'dispatch' | 'execute' | 'review' | 'summarize';

export interface ProcessStep {
  id: string;
  session_id: string;
  seq: number;
  key: StepKey;
  title: string;
  detail: string;
  agent_id: AgentId;
  status: StepStatus;
  created_at: string;
  updated_at: string;
}

export type SessionStatus = 'idle' | 'running' | 'done';

export interface Session {
  id: string;
  project_id: string;
  title: string;
  status: SessionStatus;
  created_at: string;
  updated_at: string;
  /** 本地来源标记（不发给后端）：用于连接远端时保留本地演示数据、清理已从远端删除的旧数据。 */
  origin?: 'local' | 'remote';
}

export interface Project {
  id: string;
  name: string;
  description: string;
  /** 项目规范 / 协作约定（可选，最多 8000 字符）。 */
  instructions: string;
  created_at: string;
  updated_at: string;
  /** 本地来源标记（不发给后端）：用于连接远端时保留本地演示数据、清理已从远端删除的旧数据。 */
  origin?: 'local' | 'remote';
}

export interface WorkspaceState {
  version: 1;
  projects: Project[];
  sessions: Session[];
  messages: Message[];
  tasks: Task[];
  files: FileArtifact[];
  /** Local demo-mode file version history (remote mode reads versions from the backend). */
  file_versions?: FileVersion[];
  /** 写文件审批记录（事件 / 远端刷新恢复；仅 ask 模式下出现 pending）。 */
  write_approvals?: WriteApproval[];
  steps: ProcessStep[];
  queued: QueuedMessage[];
  /** Code panel (file tabs + active file); `null` when closed. */
  editor?: EditorState | null;
  /** Sandbox run records (the latest run feeds the terminal run status bar and rerun). */
  runs?: RunRecord[];
  /** Terminal transcript lines (persisted so a refresh keeps the output). */
  terminal?: TerminalLine[];
  active_project_id: string | null;
  active_session_id: string | null;
}

/** 会话标题来源：直接取首条消息 / 模型总结 / 本地规则回退。 */
export type SessionTitleSource = 'message' | 'llm' | 'fallback';

/** SSE / demo-engine event payloads. Mirrors rust-backend/src/models.rs */
export type EngineEvent =
  | { type: 'session_status'; session_id: string; status: SessionStatus }
  | { type: 'session_title'; session_id: string; title: string; source: SessionTitleSource }
  | { type: 'message_start'; message: Message }
  | { type: 'message_delta'; message_id: string; delta: string }
  | { type: 'thinking_delta'; message_id: string; delta: string }
  | { type: 'replay_complete' }
  | { type: 'stream_cursor'; index: number; run_id: string }
  | { type: 'message_end'; message_id: string; kind?: Message['kind'] }
  | { type: 'question_update'; message_id: string; question: Clarification }
  | { type: 'assignment_update'; message_id: string; assignment: Assignment }
  | { type: 'tool_update'; message_id: string; tool: ToolCall }
  | { type: 'write_approval_update'; approval: WriteApproval }
  | { type: 'step_update'; step: ProcessStep }
  | { type: 'task_update'; task: Task }
  | { type: 'file_created'; file: FileArtifact }
  | { type: 'file_delta'; file_id: string; delta: string }
  | { type: 'file_update'; file: FileArtifact }
  | { type: 'editor_open'; session_id: string; file_id: string }
  | { type: 'run_started'; run: RunRecord }
  | { type: 'run_output'; run_id: string; stream: string; delta: string }
  | { type: 'run_finished'; run: RunRecord }
  | { type: 'terminal_output'; session_id: string; stream: string; delta: string }
  | { type: 'terminal_done'; session_id: string; command: string; exit_code: number }
  | { type: 'session_done'; session_id: string }
  | { type: 'warning'; message: string; session_id?: string }
  | { type: 'error'; message: string; session_id?: string };
