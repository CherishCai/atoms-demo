import type {
  Assignment,
  Clarification,
  Message,
  MessageSegment,
  ToolCall,
} from '../types';

/**
 * 分叉归一化共享 helper：与后端 `repo/sessions.rs::fork_session` 的归一化规则保持一致，
 * 供本地分叉（`workspace/fork.ts`）与测试复用，避免两端对副本在途状态 / 引用映射产生偏差。
 */

/** 消息在途状态归一化：`streaming` → `done`。 */
export function normalizeForkMessageStatus(status: Message['status']): Message['status'] {
  return status === 'streaming' ? 'done' : status;
}

/** 任务 / 步骤 / 流式状态归一化：`in_progress` → `pending`。 */
export function normalizeForkProgressStatus<T extends 'pending' | 'in_progress' | 'done'>(
  status: T,
): T {
  return (status === 'in_progress' ? 'pending' : status) as T;
}

/**
 * 提问卡片归一化：`status=waiting` → `skipped` 并补齐 `answers: []`，
 * 避免副本停留在等待回答状态（对齐后端 `normalize_waiting_question`）。
 */
export function normalizeForkQuestion(
  question: Clarification | undefined,
): Clarification | undefined {
  if (!question || question.status !== 'waiting') return question;
  return { ...question, status: 'skipped', answers: [] };
}

/** 单个工具调用归一化：移除审批关联，在途工具状态统一收尾为 `error`。 */
export function normalizeForkTool(tool: ToolCall): ToolCall {
  const next: ToolCall = { ...tool };
  // 审批记录不随会话复制，避免副本引用源会话审批。
  delete next.approval_id;
  if (next.status === 'running' || next.status === 'awaiting_approval') next.status = 'error';
  return next;
}

export function normalizeForkTools(tools: ToolCall[] | undefined): ToolCall[] | undefined {
  return tools?.map((tool) => normalizeForkTool(tool));
}

export function normalizeForkSegments(segments: MessageSegment[] | undefined): MessageSegment[] | undefined {
  return segments?.map((segment) =>
    segment.type === 'tool' && segment.tool
      ? { ...segment, tool: normalizeForkTool(segment.tool) }
      : segment,
  );
}

/**
 * 指派卡片 `task_ref` 按任务 id 映射重映射到副本任务；未知 / 缺失映射时清空，
 * 与后端 `normalize_fork_assignment`（写回 Null）保持一致。
 */
export function normalizeForkAssignment(
  assignment: Assignment | undefined,
  taskIdMap: Map<string, string>,
): Assignment | undefined {
  if (!assignment) return assignment;
  const mapped = assignment.task_ref ? taskIdMap.get(assignment.task_ref) : undefined;
  return { ...assignment, task_ref: mapped };
}

export interface ForkMessageMapping {
  /** 副本消息 id。 */
  id: string;
  /** 副本会话 id。 */
  sessionId: string;
  /** 源任务 id → 副本任务 id。 */
  taskIdMap: Map<string, string>;
  /** 源消息 id → 副本消息 id。 */
  messageIdMap: Map<string, string>;
}

/**
 * 将源消息复制为副本消息：重建 id / session_id，重映射 `task_ref` / `assignment.task_ref` /
 * `parent_ref`，清空 `run_ref` 并对在途工具 / 提问 / 状态做归一化；附件不随会话复制。
 */
export function cloneForkMessage(source: Message, mapping: ForkMessageMapping): Message {
  const clone: Message = {
    id: mapping.id,
    session_id: mapping.sessionId,
    seq: source.seq,
    role: source.role,
    agent_id: source.agent_id,
    content: source.content,
    status: normalizeForkMessageStatus(source.status),
    kind: source.kind,
    task_ref: source.task_ref ? mapping.taskIdMap.get(source.task_ref) : undefined,
    // 运行记录不随会话复制，副本消息不再引用源会话的 run_ref。
    run_ref: undefined,
    question: normalizeForkQuestion(source.question),
    assignment: normalizeForkAssignment(source.assignment, mapping.taskIdMap),
    tools: normalizeForkTools(source.tools),
    segments: normalizeForkSegments(source.segments),
    parent_ref: source.parent_ref ? mapping.messageIdMap.get(source.parent_ref) : undefined,
    created_at: source.created_at,
  };
  return clone;
}
