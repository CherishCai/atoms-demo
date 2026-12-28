import type { AgentId, Message } from '../types';


/**
 * AG-UI 1.0 协议事件（SSE `data:` 帧 JSON），字段与 rust-backend 采用 `ag-ui` crate 输出保持一致。
 * 仅列出本项目用到的 standard 事件；其余事件按 tolerant reader 忽略。
 */
export type AgUiEvent =
  | { type: 'RUN_STARTED'; threadId: string; runId: string; protocolVersion?: string }
  | {
      type: 'RUN_FINISHED';
      threadId: string;
      runId: string;
      outcome?: { type: 'success' | 'interrupt' | 'cancelled' };
    }
  | { type: 'RUN_ERROR'; message: string; code?: string }
  | { type: 'TEXT_MESSAGE_START'; messageId: string; role: 'assistant' | 'user' | 'system'; name?: string }
  | { type: 'TEXT_MESSAGE_CONTENT'; messageId: string; delta: string }
  | { type: 'TEXT_MESSAGE_END'; messageId: string }
  | { type: 'TOOL_CALL_START'; toolCallId: string; toolCallName: string; parentMessageId?: string }
  | { type: 'TOOL_CALL_ARGS'; toolCallId: string; delta: string }
  | { type: 'TOOL_CALL_END'; toolCallId: string }
  | { type: 'TOOL_CALL_RESULT'; messageId: string; toolCallId: string; content: string }
  | { type: 'STEP_STARTED'; stepName: string }
  | { type: 'STEP_FINISHED'; stepName: string }
  | { type: 'CUSTOM'; name: string; value: unknown }
  | (Record<string, unknown> & { type: string });

/** 业务 CUSTOM 事件名称（与 rust-backend/src/agui.rs 中的常量一致）。 */
export const AGUI_CUSTOM = {
  message: 'message',
  messageEnd: 'message_end',
  questionUpdate: 'question_update',
  assignmentUpdate: 'assignment_update',
  toolUpdate: 'tool_update',
  writeApprovalUpdate: 'write_approval_update',
  thinkingDelta: 'thinking_delta',
  replayComplete: 'replay_complete',
  streamCursor: 'stream_cursor',
  taskUpdate: 'task_update',
  fileCreated: 'file_created',
  fileDelta: 'file_delta',
  fileUpdate: 'file_update',
  editorOpen: 'editor_open',
  runStarted: 'run_started',
  runOutput: 'run_output',
  runFinished: 'run_finished',
  terminalOutput: 'terminal_output',
  terminalDone: 'terminal_done',
  stepUpdate: 'step_update',
  sessionStatus: 'session_status',
  sessionTitle: 'session_title',
  sessionDone: 'session_done',
  warning: 'warning',
} as const;

/** 解码器所需的最小会话上下文（用于标准事件缺少 CUSTOM 消息对象时兜底合成）。 */
export interface AgUiDecodeContext {
  sessionId: string;
  /** 下一条消息的 seq 起点。 */
  nextSeq: number;
  /** 为 true 时忽略远端回显的 user 消息（UI 已在发送时写入用户消息）。 */
  skipUserEcho?: boolean;
  /**
   * 已有消息快照（重连时传入）：用于恢复进行中消息的 track，
   * 这样从事件游标中途重放的 `TEXT_MESSAGE_CONTENT` 能追加到已有消息而不是被丢弃。
   */
  existingMessages?: readonly Message[];
  /**
   * 流是否从头重放（例如不带 after 游标的断线重连，默认 true）。
   * 从头重放时，若 CUSTOM 预置的 streaming 消息已包含部分正文，而标准
   * `TEXT_MESSAGE_START/CONTENT` 又从零重发，解码器会跳过与已有正文重复的前缀；
   * 设为 false（游标续传 / 全新运行）时所有 `TEXT_MESSAGE_CONTENT` 都按新增量处理。
   */
  replayFromStart?: boolean;
}

export function isAgentId(value: string): value is AgentId {
  return value === 'lead' || value === 'research' || value === 'writer' || value === 'coder' || value === 'reviewer';
}
