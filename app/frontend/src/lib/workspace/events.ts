import type {
  EngineEvent,
  FileVersion,
  Message,
  ProcessStep,
  Task,
  WorkspaceState,
  WriteApproval,
} from '../types';
import { byteLength, nowIso } from '../format';
import { appendTextSegment, resolveMessageSegments, upsertToolSegment } from '../messageSegments';
import {
  appendTerminal,
  appendTerminalSystem,
  closeOpenTerminalLines,
  makeLocalFileVersion,
  nextLocalFileVersion,
  openEditorTab,
  settleSessionEntities,
  upsertBySeq,
  upsertFile,
  upsertRun,
} from './helpers';
import { capFileVersions } from './fileVersions';

export { MAX_LOCAL_FILE_VERSIONS } from './fileVersions';

/** 按 id upsert 审批记录：已决终态不被迟到的 pending 事件回退。 */
export function upsertApproval(list: WriteApproval[], approval: WriteApproval): WriteApproval[] {
  const idx = list.findIndex((a) => a.id === approval.id);
  if (idx === -1) return [...list, approval];
  const existing = list[idx]!;
  if (existing.status !== 'pending' && approval.status === 'pending') return list;
  const next = list.slice();
  next[idx] = approval;
  return next;
}

export function applyEngineEvent(
  state: WorkspaceState,
  event: EngineEvent,
  recordVersions: boolean,
): WorkspaceState {
  switch (event.type) {
    case 'session_title':
      return {
        ...state,
        sessions: state.sessions.map((s) =>
          s.id === event.session_id ? { ...s, title: event.title, updated_at: nowIso() } : s,
        ),
      };
    case 'session_status':
      return {
        ...state,
        sessions: state.sessions.map((s) =>
          s.id === event.session_id
            ? { ...s, status: event.status, updated_at: nowIso() }
            : s,
        ),
      };
    case 'message_start':
      return {
        ...state,
        messages: upsertBySeq<Message>(state.messages, event.message),
      };
    case 'message_delta':
      return {
        ...state,
        messages: state.messages.map((m) => {
          if (m.id !== event.message_id) return m;
          const content = m.content + event.delta;
          // 纯文本消息直接由 content 渲染，无需同时维护一份重复的 segments 正文副本；
          // 出现 thinking / tool 分段后再按需物化，保持时间顺序不变。
          if ((!m.segments || m.segments.length === 0) && (m.tools?.length ?? 0) === 0) {
            return { ...m, content };
          }
          return {
            ...m,
            content,
            segments: appendTextSegment(
              resolveMessageSegments(m),
              'message',
              event.delta,
              m.id,
            ),
          };
        }),
      };
    case 'thinking_delta':
      return {
        ...state,
        messages: state.messages.map((m) =>
          m.id === event.message_id
            ? {
                ...m,
                segments: appendTextSegment(
                  resolveMessageSegments(m),
                  'thinking',
                  event.delta,
                  m.id,
                ),
              }
            : m,
        ),
      };
    case 'message_end':
      return {
        ...state,
        messages: state.messages.map((m) =>
          m.id === event.message_id
            ? { ...m, status: 'done', kind: event.kind ?? m.kind }
            : m,
        ),
      };
    case 'question_update':
      return {
        ...state,
        messages: state.messages.map((m) =>
          m.id === event.message_id ? { ...m, question: event.question } : m,
        ),
      };
    case 'assignment_update':
      return {
        ...state,
        messages: state.messages.map((m) =>
          m.id === event.message_id ? { ...m, assignment: event.assignment } : m,
        ),
      };
    case 'write_approval_update':
      return {
        ...state,
        write_approvals: upsertApproval(state.write_approvals ?? [], event.approval),
      };
    case 'tool_update':
      return {
        ...state,
        messages: state.messages.map((m) => {
          if (m.id !== event.message_id) return m;
          const tools = m.tools ?? [];
          const idx = tools.findIndex((t) => t.id === event.tool.id);
          const next = idx === -1 ? [...tools, event.tool] : tools.map((t) => (t.id === event.tool.id ? event.tool : t));
          return {
            ...m,
            tools: next,
            segments: upsertToolSegment(resolveMessageSegments(m), event.tool, m.id),
          };
        }),
      };
    case 'step_update':
      return { ...state, steps: upsertBySeq<ProcessStep>(state.steps, event.step) };
    case 'task_update':
      return { ...state, tasks: upsertBySeq<Task>(state.tasks, event.task) };
    case 'file_created': {
      const versions = state.file_versions ?? [];
      const shouldRecord =
        recordVersions &&
        event.file.content !== '' &&
        event.file.status !== 'streaming' &&
        !versions.some((v) => v.file_id === event.file.id);
      const nextVersions = shouldRecord
        ? capFileVersions(
            [
              ...versions,
              makeLocalFileVersion(
                event.file,
                1,
                event.file.content,
                event.file.size_bytes,
                'model',
                event.file.summary || '生成文件',
              ),
            ],
            event.file.id,
          )
        : versions;
      return {
        ...state,
        files: upsertFile(state.files, event.file),
        file_versions: nextVersions,
      };
    }
    case 'file_delta':
      return {
        ...state,
        files: state.files.map((f) =>
          f.id === event.file_id
            ? (() => {
                const content = f.content + event.delta;
                return { ...f, content, size_bytes: byteLength(content) };
              })()
            : f,
        ),
      };
    case 'file_update': {
      const previous = state.files.find((f) => f.id === event.file.id);
      let versions = state.file_versions ?? [];
      // 流式中的文件更新只是中间态，完成后才值得落一份完整版本快照。
      if (recordVersions && event.file.status !== 'streaming') {
        const existing = versions.filter((v) => v.file_id === event.file.id);
        // 已有文件首次被覆盖时，先保存原内容作为初始版本，保证可以对比与回滚。
        if (
          existing.length === 0 &&
          previous &&
          previous.content !== '' &&
          previous.content !== event.file.content
        ) {
          versions = [
            ...versions,
            makeLocalFileVersion(
              event.file,
              1,
              previous.content,
              previous.size_bytes,
              'initial',
              '历史版本',
            ),
          ];
        }
        const latest = versions
          .filter((v) => v.file_id === event.file.id)
          .reduce<FileVersion | null>(
            (acc, v) => (!acc || v.version > acc.version ? v : acc),
            null,
          );
        if (latest?.content !== event.file.content) {
          versions = [
            ...versions,
            makeLocalFileVersion(
              event.file,
              nextLocalFileVersion(versions, event.file.id),
              event.file.content,
              event.file.size_bytes,
              'model',
              event.file.summary || '更新文件',
            ),
          ];
        }
        versions = capFileVersions(versions, event.file.id);
      }
      return {
        ...state,
        files: upsertFile(state.files, event.file),
        file_versions: versions,
      };
    }
    case 'editor_open':
      return openEditorTab(state, event.session_id, event.file_id);
    case 'run_started':
      return { ...state, runs: upsertRun(state.runs ?? [], event.run) };
    case 'run_output': {
      const list = state.runs ?? [];
      const existing = list.find((r) => r.id === event.run_id);
      // 事件本身不带 session_id：只有已登记的运行才追加输出，避免把无法归属的增量串到当前活动会话。
      if (!existing) return state;
      return {
        ...state,
        runs: upsertRun(list, { ...existing, output: (existing.output ?? '') + event.delta }),
        terminal: appendTerminal(
          state.terminal ?? [],
          existing.session_id,
          event.stream === 'stderr' ? 'stderr' : 'stdout',
          event.delta,
        ),
      };
    }
    case 'run_finished': {
      const finished = event.run;
      const label = finished.status === 'success' ? '运行成功' : finished.status === 'failed' ? '运行失败' : '运行结束';
      const exitCode =
        finished.exit_code !== null && finished.exit_code !== undefined ? ` · 退出码 ${finished.exit_code}` : '';
      return {
        ...state,
        runs: upsertRun(state.runs ?? [], finished),
        terminal: appendTerminalSystem(
          closeOpenTerminalLines(state.terminal ?? [], finished.session_id),
          finished.session_id,
          `${label}${exitCode}\n`,
        ),
      };
    }
    case 'terminal_output':
      return {
        ...state,
        terminal: appendTerminal(
          state.terminal ?? [],
          event.session_id,
          event.stream === 'stderr' ? 'stderr' : event.stream === 'input' ? 'input' : 'stdout',
          event.delta,
        ),
      };
    case 'terminal_done':
      return {
        ...state,
        terminal: closeOpenTerminalLines(state.terminal ?? [], event.session_id),
      };
    case 'session_done': {
      const now = nowIso();
      return {
        ...state,
        ...settleSessionEntities(state, now, {
          sessionId: event.session_id,
          messageStatus: 'done',
          skipWaitingQuestions: false,
          settleTasksAndSteps: false,
          approvalReason: '运行已结束',
        }),
        sessions: state.sessions.map((s) =>
          s.id === event.session_id ? { ...s, status: 'done', updated_at: now } : s,
        ),
        terminal: closeOpenTerminalLines(state.terminal ?? [], event.session_id),
      };
    }
    case 'warning':
      // 非终止告警不改变任何状态（提示由 WorkspaceProvider 的 applyEngineEvent 以 toast 呈现）。
      return state;
    case 'error': {
      // 带 session_id 时只收尾出错的那个会话（其他运行中的会话不受影响）；旧事件缺省时保持全局收尾。
      const target = event.session_id;
      const affects = (sessionId: string) => !target || sessionId === target;
      const now = nowIso();
      return {
        ...state,
        ...settleSessionEntities(state, now, {
          // 保持旧行为：缺省或空串 session_id 的 error 事件按全局收尾处理。
          sessionId: target || undefined,
          messageStatus: 'error',
          skipWaitingQuestions: true,
          settleTasksAndSteps: true,
          approvalReason: '运行异常结束',
        }),
        sessions: state.sessions.map((s) =>
          affects(s.id) && s.status === 'running' ? { ...s, status: 'done', updated_at: now } : s,
        ),
        terminal: closeOpenTerminalLines(state.terminal ?? [], target),
      };
    }
    default:
      return state;
  }
}
