import type { EngineEvent, ProcessStep, RunStatus, ToolCall } from '../types';
import { AGUI_CUSTOM } from './types';
import type { AgUiEvent } from './types';

interface MockMessageMeta {
  role: 'assistant' | 'user';
  name?: string;
  status: RunStatus;
  content: string;
  /** 是否已经为这条流式消息开启过文本分段（用于 message_end 只在从未开启时补空分段）。 */
  segmented: boolean;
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
          segmented: false,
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
          if (this.openMessages.has(event.message_id)) {
            this.closeText(out, event.message_id);
          } else if (!meta.segmented) {
            // 空流式消息也要成对出现 START / END。
            this.openText(out, event.message_id);
            this.closeText(out, event.message_id);
          }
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
      case 'write_approval_update': {
        out.push({
          type: 'CUSTOM',
          name: AGUI_CUSTOM.writeApprovalUpdate,
          value: { approval: event.approval },
        });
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
    meta.segmented = true;
    out.push({ type: 'TEXT_MESSAGE_START', messageId, role: meta.role, name: meta.name });
  }

  private closeText(out: AgUiEvent[], messageId: string): void {
    if (!this.openMessages.delete(messageId)) return;
    out.push({ type: 'TEXT_MESSAGE_END', messageId });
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
      // 工具调用前先关闭所属消息的文本分段（AG-UI 顺序规则）；并行子 Agent 的其他消息保持开放，
      // 避免交错流式输出被误关闭或重复开启。
      this.closeText(out, messageId);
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
    if (
      tool.status !== 'running' &&
      tool.status !== 'awaiting_approval' &&
      this.openTools.delete(tool.id)
    ) {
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
