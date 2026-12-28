import type {
  Clarification,
  EngineEvent,
  FileArtifact,
  Message,
  ProcessStep,
  RunRecord,
  SessionStatus,
  Task,
  ToolCall,
  WriteApproval,
} from '../types';
import { nowIso } from '../format';
import { AGUI_CUSTOM, isAgentId } from './types';
import type { AgUiDecodeContext, AgUiEvent } from './types';

interface MessageTrack {
  message: Message;
  opened: boolean;
  closed: boolean;
  /** 由 CUSTOM 携带完整内容的消息（非流式）：不再接受 TEXT_MESSAGE_* 增量。 */
  complete: boolean;
  /** 流式消息由后端 CUSTOM `message_end` 显式收尾；TEXT_MESSAGE_END 只代表文本分段关闭（如工具调用前）。 */
  awaitCustomEnd: boolean;
  /** 是否已针对 CUSTOM 预置正文检查过重放重复前缀。 */
  replayChecked: boolean;
  /** 从头重放时用于跳过已存在于 CUSTOM 快照中的正文前缀。 */
  replaySkip: { base: string; offset: number } | null;
}

/**
 * AG-UI → EngineEvent 适配层：把标准 AG-UI 事件（及本项目 CUSTOM 扩展）映射回现有 UI 数据模型。
 *
 * - 标准 `TEXT_MESSAGE_*` / `TOOL_CALL_*` / `STEP_*` / `RUN_*` 事件用于通用后端；
 * - `CUSTOM` 事件携带完整业务对象（消息、提问/指派卡片、任务、文件、步骤），保证无损映射；
 * - 同一 id 的文本消息在整条消息结束前可因工具调用关闭并重开文本分段（再次 `TEXT_MESSAGE_START`），
 *   解码器只重新打开分段，不重复产出 `message_start`。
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
    // 重连时用已有消息预置 track：从游标中途重放时不会看到 TEXT_MESSAGE_START / CUSTOM message，
    // 但后续增量需要关联到这条已有消息上。
    for (const existing of ctx.existingMessages ?? []) {
      if (!existing?.id) continue;
      const streaming = existing.status === 'streaming';
      this.messages.set(existing.id, {
        message: { ...existing },
        opened: false,
        closed: !streaming,
        complete: !streaming,
        awaitCustomEnd: streaming,
        replayChecked: !streaming,
        replaySkip: null,
      });
    }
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
        // 标准 AG-UI 流可能只以 RUN_FINISHED 收尾（没有 CUSTOM message_end）：结算仍未完成的消息 track。
        this.settleOpenMessages(out);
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
        const id = String(e.messageId ?? '');
        const existing = id ? this.messages.get(id) : undefined;
        if (existing) {
          // 非流式 / 用户回显消息不接受后续标准文本事件。
          if (existing.complete) break;
          if (!existing.replayChecked) this.activateReplaySkip(existing);
          // 同一流式消息在工具调用前后可能多次开启文本分段：重开分段但不丢失前序正文。
          existing.opened = true;
          existing.closed = false;
          break;
        }
        this.ensureMessage(e, out);
        break;
      }
      case 'TEXT_MESSAGE_CONTENT': {
        const track = this.messages.get(String(e.messageId));
        if (track && !track.closed && !track.complete) {
          if (!track.replayChecked) this.activateReplaySkip(track);
          const delta = this.consumeReplayPrefix(track, String(e.delta ?? ''));
          if (delta) {
            out.push({ type: 'message_delta', message_id: track.message.id, delta });
          }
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
    if (!id) return;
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
      replayChecked: true,
      replaySkip: null,
    });
    out.push({ type: 'message_start', message });
  }

  /** 仅在从头重放且 CUSTOM 预置消息已含正文时启用前缀去重。 */
  private activateReplaySkip(track: MessageTrack): void {
    track.replayChecked = true;
    if (this.ctx.replayFromStart === false) {
      track.replaySkip = null;
      return;
    }
    const base = track.message.content;
    track.replaySkip = base.length > 0 ? { base, offset: 0 } : null;
  }

  /**
   * 从头重放时，TEXT_MESSAGE_CONTENT 可能从零重发 CUSTOM 快照里已有的正文；
   * 跳过与已有正文一致的前缀，仅返回真正新增的尾部增量。
   */
  private consumeReplayPrefix(track: MessageTrack, delta: string): string {
    const skip = track.replaySkip;
    if (!skip) return delta;
    const { base } = skip;
    let index = 0;
    let offset = skip.offset;
    while (index < delta.length && offset < base.length && delta[index] === base[offset]) {
      index += 1;
      offset += 1;
    }
    if (index === delta.length && offset < base.length) {
      // 整个增量仍在已有正文前缀内：记录进度并跳过。
      skip.offset = offset;
      return '';
    }
    track.replaySkip = null;
    if (offset >= base.length) {
      // 已追平已有正文，剩余部分（若有）作为新增量输出。
      return delta.slice(index);
    }
    if (index === 0) {
      // 首字符即不匹配（例如游标续传或内容已分叉）：正常输出整个增量。
      return delta;
    }
    // 前缀匹配后出现分歧：跳过已匹配部分，输出剩余内容。
    return delta.slice(index);
  }

  /** RUN_FINISHED / 流结束时结算所有未完成的流式消息，避免永久停在 streaming。 */
  private settleOpenMessages(out: EngineEvent[]): void {
    for (const track of this.messages.values()) {
      if (track.complete) continue;
      track.complete = true;
      track.closed = true;
      track.replaySkip = null;
      track.message.status = 'done';
      out.push({
        type: 'message_end',
        message_id: track.message.id,
        kind: track.message.kind,
      });
    }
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
            replayChecked: true,
            replaySkip: null,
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
          replayChecked: !streaming,
          replaySkip: null,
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
      case AGUI_CUSTOM.writeApprovalUpdate: {
        if (v.approval && typeof (v.approval as WriteApproval).id === 'string') {
          out.push({
            type: 'write_approval_update',
            approval: v.approval as WriteApproval,
          });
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

