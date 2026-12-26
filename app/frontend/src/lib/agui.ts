import type {
  AgentId,
  Clarification,
  EngineEvent,
  FileArtifact,
  Message,
  ProcessStep,
  RunRecord,
  RunStatus,
  SessionStatus,
  Task,
  ToolCall,
} from './types';
import { nowIso } from './format';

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
}

interface MessageTrack {
  message: Message;
  opened: boolean;
  closed: boolean;
  /** 由 CUSTOM 携带完整内容的消息（非流式）：不再接受 TEXT_MESSAGE_* 增量。 */
  complete: boolean;
  /** 流式消息由后端 CUSTOM `message_end` 显式收尾；TEXT_MESSAGE_END 只代表文本分段关闭（如工具调用前）。 */
  awaitCustomEnd: boolean;
}

/**
 * AG-UI → EngineEvent 适配层：把标准 AG-UI 事件（及本项目 CUSTOM 扩展）映射回现有 UI 数据模型。
 *
 * - 标准 `TEXT_MESSAGE_*` / `TOOL_CALL_*` / `STEP_*` / `RUN_*` 事件用于通用后端；
 * - `CUSTOM` 事件携带完整业务对象（消息、提问/指派卡片、任务、文件、步骤），保证无损映射；
 * - 同一 id 的文本消息只开启一次，与 AG-UI 顺序规则一致。
 */
export class AgUiDecoder {
  private readonly ctx: AgUiDecodeContext;
  private seq: number;
  private readonly messages = new Map<string, MessageTrack>();
  private readonly tools = new Map<string, { tool: ToolCall; messageId: string; synthetic: boolean }>();
  private readonly steps = new Map<string, ProcessStep>();
  private sawRunningStatus = false;
  private sawDone = false;

  constructor(ctx: AgUiDecodeContext) {
    this.ctx = ctx;
    this.seq = ctx.nextSeq;
  }

  push(event: AgUiEvent): EngineEvent[] {
    const out: EngineEvent[] = [];
    const e = event as Record<string, unknown> & { type: string };
    switch (e.type) {
      case 'RUN_STARTED': {
        if (!this.sawRunningStatus) {
          this.sawRunningStatus = true;
          out.push({ type: 'session_status', session_id: this.ctx.sessionId, status: 'running' });
        }
        break;
      }
      case 'RUN_FINISHED': {
        if (!this.sawDone) {
          this.sawDone = true;
          out.push({ type: 'session_done', session_id: this.ctx.sessionId });
        }
        break;
      }
      case 'RUN_ERROR': {
        out.push({
          type: 'error',
          message: String(e.message ?? 'AG-UI run failed'),
          session_id: this.ctx.sessionId,
        });
        break;
      }
      case 'TEXT_MESSAGE_START': {
        this.ensureMessage(e, out);
        break;
      }
      case 'TEXT_MESSAGE_CONTENT': {
        const track = this.messages.get(String(e.messageId));
        if (track && !track.closed && !track.complete) {
          out.push({ type: 'message_delta', message_id: track.message.id, delta: String(e.delta ?? '') });
        }
        break;
      }
      case 'TEXT_MESSAGE_END': {
        const track = this.messages.get(String(e.messageId));
        if (track && !track.complete) {
          track.closed = true;
          if (!track.awaitCustomEnd) {
            track.complete = true;
            track.message.status = 'done';
            out.push({ type: 'message_end', message_id: track.message.id, kind: track.message.kind });
          }
        }
        break;
      }
      case 'TOOL_CALL_START': {
        const id = String(e.toolCallId ?? '');
        if (!id || this.tools.has(id)) break;
        const messageId = typeof e.parentMessageId === 'string' ? e.parentMessageId : '';
        const tool: ToolCall = {
          id,
          name: String(e.toolCallName ?? 'tool'),
          action: String(e.toolCallName ?? '调用工具'),
          target: '',
          input: '',
          status: 'running',
          started_at: nowIso(),
        };
        this.tools.set(id, { tool, messageId, synthetic: true });
        if (messageId) out.push({ type: 'tool_update', message_id: messageId, tool });
        break;
      }
      case 'TOOL_CALL_ARGS': {
        const entry = this.tools.get(String(e.toolCallId ?? ''));
        // 只有纯标准事件兜底合成的工具调用才需要拼接参数；CUSTOM 工具对象已带完整 input。
        if (entry && entry.synthetic) entry.tool.input = `${entry.tool.input ?? ''}${String(e.delta ?? '')}`;
        break;
      }
      case 'TOOL_CALL_END': {
        break;
      }
      case 'TOOL_CALL_RESULT': {
        const entry = this.tools.get(String(e.toolCallId ?? ''));
        if (entry && entry.synthetic && entry.tool.status === 'running') {
          entry.tool = {
            ...entry.tool,
            status: 'done',
            output: String(e.content ?? ''),
            finished_at: nowIso(),
          };
          if (entry.messageId) {
            out.push({ type: 'tool_update', message_id: entry.messageId, tool: entry.tool });
          }
        }
        break;
      }
      case 'CUSTOM': {
        this.pushCustom(String(e.name ?? ''), e.value, out);
        break;
      }
      default:
        break;
    }
    return out;
  }

  private ensureMessage(e: Record<string, unknown>, out: EngineEvent[]): void {
    const id = String(e.messageId ?? '');
    if (!id || this.messages.has(id)) return;
    // 远端后端会回显用户消息；UI 在发送时已写入用户消息，这里跳过避免重复。
    if (e.role === 'user' && this.ctx.skipUserEcho) return;
    const role = e.role === 'user' ? 'user' : e.role === 'system' ? 'system' : 'agent';
    const agentId = typeof e.name === 'string' && isAgentId(e.name) ? e.name : undefined;
    const message: Message = {
      id,
      session_id: this.ctx.sessionId,
      seq: (this.seq += 1),
      role,
      agent_id: agentId,
      content: '',
      status: 'streaming',
      created_at: nowIso(),
    };
    this.messages.set(id, {
      message,
      opened: true,
      closed: false,
      complete: false,
      awaitCustomEnd: false,
    });
    out.push({ type: 'message_start', message });
  }

  private pushCustom(name: string, value: unknown, out: EngineEvent[]): void {
    const v = (value ?? {}) as Record<string, unknown>;
    switch (name) {
      case AGUI_CUSTOM.message: {
        const message = v.message as Message | undefined;
        if (!message) break;
        if (message.role === 'user' && this.ctx.skipUserEcho) {
          // 已由 UI 写入的用户消息：只登记 id，过滤后端回显的文本事件。
          this.messages.set(message.id, {
            message,
            opened: false,
            closed: true,
            complete: true,
            awaitCustomEnd: false,
          });
          break;
        }
        const streaming = message.status === 'streaming';
        this.messages.set(message.id, {
          message,
          opened: false,
          closed: !streaming,
          complete: !streaming,
          awaitCustomEnd: streaming,
        });
        out.push({ type: 'message_start', message });
        break;
      }
      case AGUI_CUSTOM.messageEnd: {
        const messageId = typeof v.messageId === 'string' ? v.messageId : '';
        const track = messageId ? this.messages.get(messageId) : undefined;
        if (track && !track.complete) {
          track.complete = true;
          track.closed = true;
          track.message.status = 'done';
          out.push({
            type: 'message_end',
            message_id: track.message.id,
            kind: (v.kind as Message['kind'] | undefined) ?? track.message.kind,
          });
        }
        break;
      }
      case AGUI_CUSTOM.questionUpdate: {
        if (typeof v.messageId === 'string' && v.question) {
          out.push({
            type: 'question_update',
            message_id: v.messageId,
            question: v.question as Clarification,
          });
        }
        break;
      }
      case AGUI_CUSTOM.assignmentUpdate: {
        if (typeof v.messageId === 'string' && v.assignment) {
          out.push({
            type: 'assignment_update',
            message_id: v.messageId,
            assignment: v.assignment as NonNullable<Message['assignment']>,
          });
        }
        break;
      }
      case AGUI_CUSTOM.toolUpdate: {
        if (typeof v.messageId === 'string' && v.tool) {
          const tool = v.tool as ToolCall;
          this.tools.set(tool.id, { tool, messageId: v.messageId, synthetic: false });
          out.push({ type: 'tool_update', message_id: v.messageId, tool });
        }
        break;
      }
      case AGUI_CUSTOM.thinkingDelta: {
        if (typeof v.messageId === 'string' && typeof v.delta === 'string') {
          out.push({ type: 'thinking_delta', message_id: v.messageId, delta: v.delta });
        }
        break;
      }
      case AGUI_CUSTOM.replayComplete: {
        out.push({ type: 'replay_complete' });
        break;
      }
      case AGUI_CUSTOM.streamCursor: {
        if (typeof v.index === 'number' && typeof v.runId === 'string') {
          out.push({ type: 'stream_cursor', index: v.index, run_id: v.runId });
        }
        break;
      }
      case AGUI_CUSTOM.taskUpdate: {
        if (v.task) out.push({ type: 'task_update', task: v.task as Task });
        break;
      }
      case AGUI_CUSTOM.fileCreated: {
        if (v.file) out.push({ type: 'file_created', file: v.file as FileArtifact });
        break;
      }
      case AGUI_CUSTOM.fileDelta: {
        if (typeof v.fileId === 'string') {
          out.push({ type: 'file_delta', file_id: v.fileId, delta: String(v.delta ?? '') });
        }
        break;
      }
      case AGUI_CUSTOM.fileUpdate: {
        if (v.file) out.push({ type: 'file_update', file: v.file as FileArtifact });
        break;
      }
      case AGUI_CUSTOM.editorOpen: {
        if (typeof v.fileId === 'string') {
          out.push({
            type: 'editor_open',
            session_id: String(v.sessionId ?? this.ctx.sessionId),
            file_id: v.fileId,
          });
        }
        break;
      }
      case AGUI_CUSTOM.runStarted: {
        if (v.run) out.push({ type: 'run_started', run: v.run as RunRecord });
        break;
      }
      case AGUI_CUSTOM.runOutput: {
        if (typeof v.runId === 'string') {
          out.push({
            type: 'run_output',
            run_id: v.runId,
            stream: String(v.stream ?? 'stdout'),
            delta: String(v.delta ?? ''),
          });
        }
        break;
      }
      case AGUI_CUSTOM.runFinished: {
        if (v.run) out.push({ type: 'run_finished', run: v.run as RunRecord });
        break;
      }
      case AGUI_CUSTOM.terminalOutput: {
        out.push({
          type: 'terminal_output',
          session_id: String(v.sessionId ?? this.ctx.sessionId),
          stream: String(v.stream ?? 'stdout'),
          delta: String(v.delta ?? ''),
        });
        break;
      }
      case AGUI_CUSTOM.terminalDone: {
        out.push({
          type: 'terminal_done',
          session_id: String(v.sessionId ?? this.ctx.sessionId),
          command: String(v.command ?? ''),
          exit_code: typeof v.exitCode === 'number' ? v.exitCode : 0,
        });
        break;
      }
      case AGUI_CUSTOM.stepUpdate: {
        if (v.step) {
          const step = v.step as ProcessStep;
          this.steps.set(`${step.key}:${step.title}`, step);
          out.push({ type: 'step_update', step });
        }
        break;
      }
      case AGUI_CUSTOM.sessionStatus: {
        if (v.status === 'running') this.sawRunningStatus = true;
        out.push({
          type: 'session_status',
          session_id: String(v.sessionId ?? this.ctx.sessionId),
          status: (v.status as SessionStatus) ?? 'running',
        });
        break;
      }
      case AGUI_CUSTOM.sessionTitle: {
        const raw = typeof v.source === 'string' ? v.source : 'fallback';
        out.push({
          type: 'session_title',
          session_id: String(v.sessionId ?? this.ctx.sessionId),
          title: String(v.title ?? ''),
          source: raw === 'message' || raw === 'llm' ? raw : 'fallback',
        });
        break;
      }
      case AGUI_CUSTOM.sessionDone: {
        this.sawDone = true;
        out.push({ type: 'session_done', session_id: String(v.sessionId ?? this.ctx.sessionId) });
        break;
      }
      case AGUI_CUSTOM.warning: {
        // 非终止告警（例如真实模型某阶段失败后回退演示文案）：不改会话状态，由界面以 toast 提示。
        out.push({
          type: 'warning',
          message: String(v.message ?? ''),
          session_id: this.ctx.sessionId,
        });
        break;
      }
      default:
        break;
    }
  }
}

function isAgentId(value: string): value is AgentId {
  return value === 'lead' || value === 'research' || value === 'writer' || value === 'coder' || value === 'reviewer';
}

interface MockMessageMeta {
  role: 'assistant' | 'user';
  name?: string;
  status: RunStatus;
  content: string;
  /** 卡片类消息（提问 / 指派 / 进度）不参与文本消息生命周期。 */
  card: boolean;
}

/**
 * 本地 mock 数据源的编码器：把现有演示脚本的 EngineEvent 序列编码成标准 AG-UI 事件序列，
 * 再经 `AgUiDecoder` 还原给 UI —— 与直连 Rust 后端走的是同一条 AG-UI 协议通路。
 */
export class MockAgUiEncoder {
  private readonly threadId: string;
  private readonly runId: string;
  private started = false;
  private readonly openMessages = new Set<string>();
  private readonly messageMeta = new Map<string, MockMessageMeta>();
  private readonly openTools = new Set<string>();
  private readonly openSteps = new Set<string>();

  constructor(threadId: string, runId: string) {
    this.threadId = threadId;
    this.runId = runId;
  }

  push(event: EngineEvent): AgUiEvent[] {
    const out: AgUiEvent[] = [];
    switch (event.type) {
      case 'session_status': {
        if (event.status === 'running' && !this.started) {
          this.started = true;
          out.push({ type: 'RUN_STARTED', threadId: this.threadId, runId: this.runId, protocolVersion: '1.0' });
        }
        out.push({
          type: 'CUSTOM',
          name: AGUI_CUSTOM.sessionStatus,
          value: { sessionId: event.session_id, status: event.status },
        });
        break;
      }
      case 'message_start': {
        out.push({ type: 'CUSTOM', name: AGUI_CUSTOM.message, value: { message: event.message } });
        const m = event.message;
        this.messageMeta.set(m.id, {
          role: m.role === 'user' ? 'user' : 'assistant',
          name: m.agent_id && m.agent_id !== 'lead' ? m.agent_id : undefined,
          status: m.status,
          content: m.content,
          card: m.kind === 'question' || m.kind === 'assignment' || m.kind === 'activity',
        });
        if (m.kind === 'question' || m.kind === 'assignment' || m.kind === 'activity') break;
        if (m.status !== 'streaming') {
          this.openText(out, m.id);
          if (m.content) out.push({ type: 'TEXT_MESSAGE_CONTENT', messageId: m.id, delta: m.content });
          this.closeText(out, m.id);
        }
        break;
      }
      case 'message_delta': {
        const meta = this.messageMeta.get(event.message_id);
        if (!meta) break;
        this.openText(out, event.message_id);
        out.push({ type: 'TEXT_MESSAGE_CONTENT', messageId: event.message_id, delta: event.delta });
        break;
      }
      case 'thinking_delta': {
        out.push({
          type: 'CUSTOM',
          name: AGUI_CUSTOM.thinkingDelta,
          value: { messageId: event.message_id, delta: event.delta },
        });
        break;
      }
      case 'message_end': {
        const meta = this.messageMeta.get(event.message_id);
        if (!meta || meta.card) break;
        if (meta.status === 'streaming') {
          this.openText(out, event.message_id);
          this.closeText(out, event.message_id);
        }
        out.push({
          type: 'CUSTOM',
          name: AGUI_CUSTOM.messageEnd,
          value: { messageId: event.message_id, kind: event.kind },
        });
        break;
      }
      case 'question_update': {
        out.push({
          type: 'CUSTOM',
          name: AGUI_CUSTOM.questionUpdate,
          value: { messageId: event.message_id, question: event.question },
        });
        break;
      }
      case 'assignment_update': {
        out.push({
          type: 'CUSTOM',
          name: AGUI_CUSTOM.assignmentUpdate,
          value: { messageId: event.message_id, assignment: event.assignment },
        });
        break;
      }
      case 'tool_update': {
        this.onTool(out, event.message_id, event.tool);
        break;
      }
      case 'step_update': {
        this.onStep(out, event.step);
        break;
      }
      case 'task_update': {
        out.push({ type: 'CUSTOM', name: AGUI_CUSTOM.taskUpdate, value: { task: event.task } });
        break;
      }
      case 'file_created': {
        out.push({ type: 'CUSTOM', name: AGUI_CUSTOM.fileCreated, value: { file: event.file } });
        break;
      }
      case 'file_delta': {
        out.push({
          type: 'CUSTOM',
          name: AGUI_CUSTOM.fileDelta,
          value: { fileId: event.file_id, delta: event.delta },
        });
        break;
      }
      case 'file_update': {
        out.push({ type: 'CUSTOM', name: AGUI_CUSTOM.fileUpdate, value: { file: event.file } });
        break;
      }
      case 'editor_open': {
        out.push({
          type: 'CUSTOM',
          name: AGUI_CUSTOM.editorOpen,
          value: { sessionId: event.session_id, fileId: event.file_id },
        });
        break;
      }
      case 'run_started': {
        out.push({ type: 'CUSTOM', name: AGUI_CUSTOM.runStarted, value: { run: event.run } });
        break;
      }
      case 'run_output': {
        out.push({
          type: 'CUSTOM',
          name: AGUI_CUSTOM.runOutput,
          value: { runId: event.run_id, stream: event.stream, delta: event.delta },
        });
        break;
      }
      case 'run_finished': {
        out.push({ type: 'CUSTOM', name: AGUI_CUSTOM.runFinished, value: { run: event.run } });
        break;
      }
      case 'terminal_output': {
        out.push({
          type: 'CUSTOM',
          name: AGUI_CUSTOM.terminalOutput,
          value: { sessionId: event.session_id, stream: event.stream, delta: event.delta },
        });
        break;
      }
      case 'terminal_done': {
        out.push({
          type: 'CUSTOM',
          name: AGUI_CUSTOM.terminalDone,
          value: { sessionId: event.session_id, command: event.command, exitCode: event.exit_code },
        });
        break;
      }
      case 'session_title': {
        out.push({
          type: 'CUSTOM',
          name: AGUI_CUSTOM.sessionTitle,
          value: { sessionId: event.session_id, title: event.title, source: event.source },
        });
        break;
      }
      case 'session_done': {
        this.closeAll(out);
        out.push({ type: 'CUSTOM', name: AGUI_CUSTOM.sessionDone, value: { sessionId: event.session_id } });
        if (this.started) {
          out.push({
            type: 'RUN_FINISHED',
            threadId: this.threadId,
            runId: this.runId,
            outcome: { type: 'success' },
          });
        }
        break;
      }
      case 'error': {
        this.closeAll(out);
        out.push({ type: 'RUN_ERROR', message: event.message });
        break;
      }
      case 'warning': {
        out.push({ type: 'CUSTOM', name: AGUI_CUSTOM.warning, value: { message: event.message } });
        break;
      }
      default:
        break;
    }
    return out;
  }

  private openText(out: AgUiEvent[], messageId: string): void {
    const meta = this.messageMeta.get(messageId);
    if (!meta || this.openMessages.has(messageId)) return;
    this.openMessages.add(messageId);
    out.push({ type: 'TEXT_MESSAGE_START', messageId, role: meta.role, name: meta.name });
  }

  private closeText(out: AgUiEvent[], messageId: string): void {
    if (!this.openMessages.delete(messageId)) return;
    out.push({ type: 'TEXT_MESSAGE_END', messageId });
    const meta = this.messageMeta.get(messageId);
    if (meta) meta.status = 'done';
  }

  private closeAll(out: AgUiEvent[]): void {
    for (const id of [...this.openMessages]) this.closeText(out, id);
    for (const id of [...this.openTools]) out.push({ type: 'TOOL_CALL_END', toolCallId: id });
    this.openTools.clear();
    for (const name of [...this.openSteps]) out.push({ type: 'STEP_FINISHED', stepName: name });
    this.openSteps.clear();
  }

  private onTool(out: AgUiEvent[], messageId: string, tool: ToolCall): void {
    if (tool.status === 'running' && !this.openTools.has(tool.id)) {
      out.push({ type: 'CUSTOM', name: AGUI_CUSTOM.toolUpdate, value: { messageId, tool } });
      // 工具调用前先关闭打开的文本消息（AG-UI 顺序规则）。
      for (const id of [...this.openMessages]) this.closeText(out, id);
      out.push({
        type: 'TOOL_CALL_START',
        toolCallId: tool.id,
        toolCallName: tool.name,
        parentMessageId: messageId,
      });
      this.openTools.add(tool.id);
      out.push({ type: 'TOOL_CALL_ARGS', toolCallId: tool.id, delta: tool.input ?? '{}' });
      return;
    }
    out.push({ type: 'CUSTOM', name: AGUI_CUSTOM.toolUpdate, value: { messageId, tool } });
    if (tool.status !== 'running' && this.openTools.delete(tool.id)) {
      out.push({ type: 'TOOL_CALL_END', toolCallId: tool.id });
      out.push({
        type: 'TOOL_CALL_RESULT',
        messageId: `${tool.id}_result`,
        toolCallId: tool.id,
        content: tool.output ?? '',
      });
    }
  }

  private onStep(out: AgUiEvent[], step: ProcessStep): void {
    const name = `${step.key}:${step.title}`;
    if (step.status === 'in_progress' && this.started && !this.openSteps.has(name)) {
      this.openSteps.add(name);
      out.push({ type: 'STEP_STARTED', stepName: name });
    } else if (step.status === 'done' && this.openSteps.delete(name)) {
      out.push({ type: 'STEP_FINISHED', stepName: name });
    }
    out.push({ type: 'CUSTOM', name: AGUI_CUSTOM.stepUpdate, value: { step } });
  }
}
