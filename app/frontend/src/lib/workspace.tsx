import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import type {
  EditorState,
  EngineEvent,
  FileArtifact,
  FileVersion,
  FileVersionMeta,
  Message,
  ProcessStep,
  Project,
  QueuedMessage,
  RunRecord,
  Session,
  SessionStatus,
  Task,
  TerminalLine,
  ToolCall,
  WorkspaceState,
} from './types';
import { loadState, saveState } from './store';
import { appendTextSegment, resolveMessageSegments, upsertToolSegment } from './messageSegments';
import { byteLength, nowIso, uid } from './format';
import { provisionalTitle } from './sessionTitle';
import { toast } from '@/components/ui/sonner';
import {
  createProject as createProjectRemote,
  createSession as createSessionRemote,
  deleteProject as deleteProjectRemote,
  deleteSession as deleteSessionRemote,
  fetchSessionData,
  getFileVersion as getFileVersionRemote,
  isRemoteConflict,
  isRemoteDataEnabled,
  isRemoteNotFound,
  listFileVersions as listFileVersionsRemote,
  listProjects as listProjectsRemote,
  listSessions as listSessionsRemote,
  markBackendDegraded,
  probeBackendDetailed,
  remoteErrorMessage,
  remoteOperational,
  rollbackFileVersion as rollbackFileVersionRemote,
  updateProject as updateProjectRemote,
  updateSession as updateSessionRemote,
} from './remoteData';

type Action =
  | { type: 'create_project'; project: Project }
  | { type: 'update_project'; id: string; patch: Partial<Project> }
  | { type: 'sync_project'; project: Project }
  | { type: 'delete_project'; id: string }
  | { type: 'set_active_project'; id: string | null }
  | { type: 'create_session'; session: Session }
  | { type: 'update_session'; id: string; patch: Partial<Pick<Session, 'title' | 'status'>> }
  | { type: 'sync_session'; session: Session }
  | { type: 'delete_session'; id: string }
  | { type: 'set_active_session'; id: string | null }
  | { type: 'hydrate_remote'; projects: Project[]; sessions: Session[] }
  | {
      type: 'hydrate_session';
      sessionId: string;
      messages: Message[];
      tasks: Task[];
      files: FileArtifact[];
      steps: ProcessStep[];
      runs: RunRecord[];
    }
  | { type: 'add_user_message'; message: Message; session_status: SessionStatus; session_title?: string }
  | { type: 'enqueue_message'; item: QueuedMessage }
  | { type: 'remove_queued'; id: string }
  | { type: 'engine_event'; event: EngineEvent; recordVersions?: boolean }
  | { type: 'apply_file_rollback'; file: FileArtifact; version?: FileVersion }
  | { type: 'open_file'; sessionId: string; fileId: string }
  | { type: 'close_editor' }
  | { type: 'close_file_tab'; fileId: string }
  | { type: 'set_active_file'; fileId: string }
  | { type: 'clear_terminal'; sessionId?: string }
  | { type: 'interrupt_session'; sessionId: string };

/** Upserts a file artifact by id. */
function upsertFile(list: FileArtifact[], file: FileArtifact): FileArtifact[] {
  const idx = list.findIndex((f) => f.id === file.id);
  if (idx === -1) return [...list, file];
  const next = list.slice();
  next[idx] = file;
  return next;
}

/** Opens a file tab in the code panel (or focuses it when already open). */
function openEditorTab(state: WorkspaceState, sessionId: string, fileId: string): WorkspaceState {
  if (!state.files.some((f) => f.id === fileId && f.session_id === sessionId)) return state;
  const current: EditorState =
    state.editor && state.editor.session_id === sessionId
      ? state.editor
      : { session_id: sessionId, active_file_id: null, tabs: [] };
  const tabs = current.tabs.includes(fileId) ? current.tabs : [...current.tabs, fileId];
  return { ...state, editor: { ...current, active_file_id: fileId, tabs } };
}

/** Upserts a run record by id (newest last) so the run panel reflects live stdout deltas. */
function upsertRun(list: RunRecord[], run: RunRecord): RunRecord[] {
  const idx = list.findIndex((r) => r.id === run.id);
  if (idx === -1) return [...list, run].slice(-30);
  const next = list.slice();
  next[idx] = run;
  return next;
}

/** Appends terminal output: merges into the trailing open line of the same stream, else opens one. */
function appendTerminal(
  list: TerminalLine[],
  sessionId: string,
  stream: TerminalLine['stream'],
  delta: string,
): TerminalLine[] {
  if (!delta) return list;
  const last = list[list.length - 1];
  if (last && last.open && last.stream === stream && last.session_id === sessionId) {
    const next = list.slice();
    next[next.length - 1] = { ...last, text: last.text + delta };
    return next.slice(-400);
  }
  return [...list, { id: uid('term'), session_id: sessionId, stream, text: delta, open: true }].slice(
    -400,
  );
}

function closeOpenTerminalLines(list: TerminalLine[], sessionId?: string): TerminalLine[] {
  const shouldClose = (line: TerminalLine) =>
    line.open && (!sessionId || line.session_id === sessionId);
  if (!list.some(shouldClose)) return list;
  return list.map((line) => (shouldClose(line) ? { ...line, open: false } : line));
}

function upsertBySeq<T extends { id: string; seq: number }>(list: T[], item: T): T[] {
  const idx = list.findIndex((x) => x.id === item.id);
  if (idx === -1) return [...list, item].sort((a, b) => a.seq - b.seq);
  const next = list.slice();
  next[idx] = item;
  return next;
}

/** 项目按 `updated_at` 降序排列（最近更新在前），与后端 `list_projects` 的排序保持一致。 */
function sortProjects(list: Project[]): Project[] {
  return list.slice().sort((a, b) => (a.updated_at < b.updated_at ? 1 : a.updated_at > b.updated_at ? -1 : 0));
}

function nextLocalFileVersion(versions: FileVersion[], fileId: string): number {
  return versions
    .filter((v) => v.file_id === fileId)
    .reduce((max, v) => Math.max(max, v.version), 0) + 1;
}

function makeLocalFileVersion(
  file: FileArtifact,
  version: number,
  content: string,
  sizeBytes: number,
  source: string,
  summary: string,
): FileVersion {
  return {
    id: `filv_${file.id}_${version}`,
    file_id: file.id,
    session_id: file.session_id,
    version,
    content,
    size_bytes: sizeBytes,
    source,
    summary,
    created_at: nowIso(),
  };
}

function settleTool(tool: ToolCall, at: string): ToolCall {
  return tool.status === 'running'
    ? { ...tool, status: 'error' as const, finished_at: tool.finished_at ?? at }
    : tool;
}

/** Settle leftover running tools (top-level and tool segments) after an interrupted / errored / finished run. */
function settleMessageTools(message: Message, at: string): Message {
  const tools = message.tools?.map((tool) => settleTool(tool, at));
  const segments = message.segments?.map((segment) =>
    segment.type === 'tool' && segment.tool
      ? { ...segment, tool: settleTool(segment.tool, at) }
      : segment,
  );
  if (tools === message.tools && segments === message.segments) return message;
  return { ...message, tools, segments };
}

function settleRunningRuns(runs: RunRecord[] | undefined, sessionId: string, at: string): RunRecord[] | undefined {
  if (!runs) return runs;
  let changed = false;
  const next = runs.map((run) => {
    if (run.session_id === sessionId && run.status === 'running') {
      changed = true;
      return { ...run, status: 'failed' as const, finished_at: run.finished_at ?? at };
    }
    return run;
  });
  return changed ? next : runs;
}

function reducer(state: WorkspaceState, action: Action): WorkspaceState {
  switch (action.type) {
    case 'create_project':
      return {
        ...state,
        projects: sortProjects([action.project, ...state.projects]),
        active_project_id: action.project.id,
      };
    case 'update_project':
      return {
        ...state,
        projects: sortProjects(
          state.projects.map((p) =>
            p.id === action.id ? { ...p, ...action.patch, updated_at: nowIso() } : p,
          ),
        ),
      };
    case 'sync_project':
      return {
        ...state,
        projects: sortProjects(
          state.projects.map((p) => (p.id === action.project.id ? action.project : p)),
        ),
      };
    case 'delete_project': {
      const sessionIds = state.sessions
        .filter((s) => s.project_id === action.id)
        .map((s) => s.id);
      const projects = state.projects.filter((p) => p.id !== action.id);
      const active_project_id =
        state.active_project_id === action.id
          ? projects[0]?.id ?? null
          : state.active_project_id;
      return {
        ...state,
        projects,
        sessions: state.sessions.filter((s) => s.project_id !== action.id),
        messages: state.messages.filter((m) => !sessionIds.includes(m.session_id)),
        tasks: state.tasks.filter((t) => !sessionIds.includes(t.session_id)),
        files: state.files.filter((f) => !sessionIds.includes(f.session_id)),
        file_versions: (state.file_versions ?? []).filter(
          (v) => !sessionIds.includes(v.session_id),
        ),
        steps: state.steps.filter((s) => !sessionIds.includes(s.session_id)),
        queued: state.queued.filter((q) => !sessionIds.includes(q.session_id)),
        runs: (state.runs ?? []).filter((r) => !sessionIds.includes(r.session_id)),
        editor:
          state.editor && sessionIds.includes(state.editor.session_id) ? null : state.editor ?? null,
        active_project_id,
        active_session_id:
          state.active_session_id && sessionIds.includes(state.active_session_id)
            ? null
            : state.active_session_id,
      };
    }
    case 'set_active_project':
      return { ...state, active_project_id: action.id };
    case 'create_session':
      return {
        ...state,
        sessions: [action.session, ...state.sessions],
        active_session_id: action.session.id,
      };
    case 'update_session':
      return {
        ...state,
        sessions: state.sessions.map((s) =>
          s.id === action.id ? { ...s, ...action.patch, updated_at: nowIso() } : s,
        ),
      };
    case 'sync_session':
      return {
        ...state,
        sessions: state.sessions.map((s) => (s.id === action.session.id ? action.session : s)),
      };
    case 'hydrate_remote': {
      const projects = sortProjects(action.projects);
      const sessions = action.sessions;
      const sessionIds = new Set(sessions.map((s) => s.id));
      const projectIds = new Set(projects.map((p) => p.id));
      const active_project_id =
        state.active_project_id && projectIds.has(state.active_project_id)
          ? state.active_project_id
          : projects[0]?.id ?? null;
      const active_session_id =
        state.active_session_id && sessionIds.has(state.active_session_id)
          ? state.active_session_id
          : null;
      return {
        ...state,
        projects,
        sessions,
        messages: state.messages.filter((m) => sessionIds.has(m.session_id)),
        tasks: state.tasks.filter((t) => sessionIds.has(t.session_id)),
        files: state.files.filter((f) => sessionIds.has(f.session_id)),
        file_versions: (state.file_versions ?? []).filter((v) => sessionIds.has(v.session_id)),
        steps: state.steps.filter((s) => sessionIds.has(s.session_id)),
        queued: state.queued.filter((q) => sessionIds.has(q.session_id)),
        runs: (state.runs ?? []).filter((r) => sessionIds.has(r.session_id)),
        editor: state.editor && sessionIds.has(state.editor.session_id) ? state.editor : null,
        active_project_id,
        active_session_id,
      };
    }
    case 'hydrate_session': {
      const { sessionId } = action;
      const fileIds = new Set(action.files.map((f) => f.id));
      const editor =
        state.editor && state.editor.session_id === sessionId
          ? (() => {
              const tabs = state.editor.tabs.filter((id) => fileIds.has(id));
              if (tabs.length === 0) return null;
              const active =
                state.editor.active_file_id && fileIds.has(state.editor.active_file_id)
                  ? state.editor.active_file_id
                  : tabs[0];
              return { ...state.editor, tabs, active_file_id: active };
            })()
          : state.editor ?? null;
      return {
        ...state,
        messages: [...state.messages.filter((m) => m.session_id !== sessionId), ...action.messages],
        tasks: [...state.tasks.filter((t) => t.session_id !== sessionId), ...action.tasks],
        files: [...state.files.filter((f) => f.session_id !== sessionId), ...action.files],
        file_versions: (state.file_versions ?? []).filter((v) => v.session_id !== sessionId),
        steps: [...state.steps.filter((s) => s.session_id !== sessionId), ...action.steps],
        runs: [...(state.runs ?? []).filter((r) => r.session_id !== sessionId), ...action.runs],
        editor,
      };
    }
    case 'delete_session': {
      const sessions = state.sessions.filter((s) => s.id !== action.id);
      return {
        ...state,
        sessions,
        messages: state.messages.filter((m) => m.session_id !== action.id),
        tasks: state.tasks.filter((t) => t.session_id !== action.id),
        files: state.files.filter((f) => f.session_id !== action.id),
        file_versions: (state.file_versions ?? []).filter((v) => v.session_id !== action.id),
        steps: state.steps.filter((s) => s.session_id !== action.id),
        queued: state.queued.filter((q) => q.session_id !== action.id),
        runs: (state.runs ?? []).filter((r) => r.session_id !== action.id),
        editor: state.editor?.session_id === action.id ? null : state.editor ?? null,
        active_session_id:
          state.active_session_id === action.id ? null : state.active_session_id,
      };
    }
    case 'set_active_session':
      return { ...state, active_session_id: action.id };
    case 'add_user_message': {
      const message = action.message;
      return {
        ...state,
        messages: upsertBySeq<Message>(state.messages, message),
        sessions: state.sessions.map((s) =>
          s.id === message.session_id
            ? {
                ...s,
                status: action.session_status,
                updated_at: nowIso(),
                title: action.session_title ?? s.title,
              }
            : s,
        ),
      };
    }
    case 'enqueue_message':
      return { ...state, queued: [...state.queued, action.item] };
    case 'remove_queued':
      return { ...state, queued: state.queued.filter((q) => q.id !== action.id) };
    case 'engine_event':
      return applyEngineEvent(state, action.event, action.recordVersions ?? false);
    case 'apply_file_rollback': {
      const versions = state.file_versions ?? [];
      const nextVersions =
        action.version && !versions.some((v) => v.id === action.version!.id)
          ? [...versions, action.version]
          : versions;
      return {
        ...state,
        files: upsertFile(state.files, action.file),
        file_versions: nextVersions,
      };
    }
    case 'open_file':
      return openEditorTab(state, action.sessionId, action.fileId);
    case 'close_editor':
      return { ...state, editor: null };
    case 'close_file_tab': {
      const editor = state.editor;
      if (!editor) return state;
      const removedIdx = editor.tabs.indexOf(action.fileId);
      const tabs = editor.tabs.filter((id) => id !== action.fileId);
      if (tabs.length === 0) return { ...state, editor: null };
      const active =
        editor.active_file_id === action.fileId
          ? tabs[Math.min(Math.max(removedIdx, 0), tabs.length - 1)]
          : editor.active_file_id;
      return { ...state, editor: { ...editor, tabs, active_file_id: active } };
    }
    case 'set_active_file': {
      const editor = state.editor;
      if (!editor || !editor.tabs.includes(action.fileId)) return state;
      return { ...state, editor: { ...editor, active_file_id: action.fileId } };
    }
    case 'clear_terminal':
      return action.sessionId
        ? {
            ...state,
            // 同时清理旧版本遗留的无归属终端行，避免它们无法清除且跨会话可见。
            terminal: (state.terminal ?? []).filter(
              (line) => Boolean(line.session_id) && line.session_id !== action.sessionId,
            ),
          }
        : { ...state, terminal: [] };
    case 'interrupt_session': {
      const now = nowIso();
      return {
        ...state,
        files: state.files.map((f) =>
          f.session_id === action.sessionId && f.status === 'streaming'
            ? { ...f, status: 'done' as const }
            : f,
        ),
        sessions: state.sessions.map((s) =>
          s.id === action.sessionId ? { ...s, status: 'done', updated_at: now } : s,
        ),
        messages: state.messages.map((m) => {
          if (m.session_id !== action.sessionId) return m;
          let next = settleMessageTools(m, now);
          if (next.status === 'streaming') next = { ...next, status: 'done' as const };
          if (next.kind === 'question' && next.question?.status === 'waiting') {
            next = { ...next, question: { ...next.question, status: 'skipped' as const } };
          }
          return next;
        }),
        runs: settleRunningRuns(state.runs, action.sessionId, now),
        tasks: state.tasks.map((t) =>
          t.session_id === action.sessionId && t.status === 'in_progress'
            ? { ...t, status: 'pending', updated_at: now }
            : t,
        ),
        steps: state.steps.map((s) =>
          s.session_id === action.sessionId && s.status === 'in_progress'
            ? { ...s, status: 'pending', updated_at: now }
            : s,
        ),
      };
    }
    default:
      return state;
  }
}

function applyEngineEvent(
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
        messages: state.messages.map((m) =>
          m.id === event.message_id
            ? {
                ...m,
                content: m.content + event.delta,
                segments: appendTextSegment(
                  resolveMessageSegments(m),
                  'message',
                  event.delta,
                  m.id,
                ),
              }
            : m,
        ),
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
        ? [
            ...versions,
            makeLocalFileVersion(
              event.file,
              1,
              event.file.content,
              event.file.size_bytes,
              'model',
              event.file.summary || '生成文件',
            ),
          ]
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
      if (recordVersions) {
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
      };
    }
    case 'run_finished':
      return { ...state, runs: upsertRun(state.runs ?? [], event.run) };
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
        files: state.files.map((f) =>
          f.session_id === event.session_id && f.status === 'streaming'
            ? { ...f, status: 'done' as const }
            : f,
        ),
        messages: state.messages.map((m) =>
          m.session_id === event.session_id ? settleMessageTools(m, now) : m,
        ),
        runs: settleRunningRuns(state.runs, event.session_id, now),
        sessions: state.sessions.map((s) =>
          s.id === event.session_id ? { ...s, status: 'done', updated_at: now } : s,
        ),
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
      const runs = state.runs
        ? state.runs.map((run) =>
            affects(run.session_id) && run.status === 'running'
              ? { ...run, status: 'failed' as const, finished_at: run.finished_at ?? now }
              : run,
          )
        : state.runs;
      return {
        ...state,
        files: state.files.map((f) =>
          affects(f.session_id) && f.status === 'streaming' ? { ...f, status: 'done' as const } : f,
        ),
        messages: state.messages.map((m) => {
          if (!affects(m.session_id)) return m;
          let next = settleMessageTools(m, now);
          if (next.status === 'streaming') next = { ...next, status: 'error' as const };
          if (next.kind === 'question' && next.question?.status === 'waiting') {
            next = { ...next, question: { ...next.question, status: 'skipped' as const } };
          }
          return next;
        }),
        runs,
        sessions: state.sessions.map((s) =>
          affects(s.id) && s.status === 'running' ? { ...s, status: 'done', updated_at: now } : s,
        ),
        tasks: state.tasks.map((t) =>
          affects(t.session_id) && t.status === 'in_progress'
            ? { ...t, status: 'pending', updated_at: now }
            : t,
        ),
        steps: state.steps.map((s) =>
          affects(s.session_id) && s.status === 'in_progress'
            ? { ...s, status: 'pending', updated_at: now }
            : s,
        ),
      };
    }
    default:
      return state;
  }
}

interface WorkspaceContextValue {
  state: WorkspaceState;
  createProject: (name: string, description: string) => Project;
  updateProject: (id: string, patch: Partial<Project>) => void;
  deleteProject: (id: string) => void;
  setActiveProject: (id: string | null) => void;
  /** Creates a session in the given project; `titleSource` is truncated into the title. */
  createSession: (projectId: string, titleSource: string, status?: SessionStatus) => Session;
  /** Updates a session's title or status (remote mode also PATCHes `/api/sessions/{id}`). */
  updateSession: (id: string, patch: Partial<Pick<Session, 'title' | 'status'>>) => void;
  deleteSession: (id: string) => void;
  setActiveSession: (id: string | null) => void;
  /**
   * Appends a user message and marks the session as running. Only the first user
   * message of a session may set its title: ≤ 10 words directly, longer messages
   * get a provisional title until the run emits `session_title` (summary).
   */
  addUserMessage: (sessionId: string, content: string) => Message;
  /** Adds a message to the session queue while a run is active. */
  enqueueMessage: (sessionId: string, content: string) => QueuedMessage;
  removeQueued: (id: string) => void;
  applyEngineEvent: (event: EngineEvent, options?: { silent?: boolean }) => void;
  /** Opens a file artifact in the code panel (adds a tab and focuses it). */
  openFile: (sessionId: string, fileId: string) => void;
  closeEditor: () => void;
  closeFileTab: (fileId: string) => void;
  setActiveFile: (fileId: string) => void;
  /** Clears terminal lines; pass a sessionId to clear only that session. */
  clearTerminal: (sessionId?: string) => void;
  interruptSession: (sessionId: string) => void;
  /** 远端后端不可用时的回退原因（用于提示条）；为 null 表示未回退。 */
  remoteFallback: string | null;
  /** 记录一次后端回退：显示提示条并弹出 toast。 */
  notifyRemoteFallback: (reason: string) => void;
  dismissRemoteFallback: () => void;
  /** 远端模式：拉取指定会话的消息 / 任务 / 文件 / 步骤 / 运行记录并写入本地状态；成功返回 true。 */
  refreshSession: (sessionId: string) => Promise<boolean>;
  /** 远端模式：从后端重新拉取项目与会话列表，并刷新当前会话详情。 */
  refreshRemoteWorkspace: () => Promise<void>;
  /** 远端模式初始水合是否进行中（用于页面显示加载占位，避免闪现空状态）。 */
  remoteLoading: boolean;
  /** 等待已排队的远端写操作（例如新建项目 / 会话）完成，再发起依赖它们的流式请求。 */
  waitForRemoteWrites: () => Promise<void>;
  /** 文件版本列表（远端读取后端；本地演示读取 localStorage 中的版本记录）。 */
  listFileVersions: (fileId: string) => Promise<FileVersionMeta[]>;
  /** 读取单个版本正文（用于前端计算 Diff）。 */
  getFileVersion: (fileId: string, version: number) => Promise<FileVersion>;
  /** 回滚文件到指定版本（非破坏性：追加新版本并更新文件内容），返回本次回滚产生的版本元数据。 */
  rollbackFileVersion: (fileId: string, version: number) => Promise<FileVersionMeta>;
}

const WorkspaceContext = createContext<WorkspaceContextValue | null>(null);

export function WorkspaceProvider({ children }: { children: ReactNode }) {
  const [state, dispatch] = useReducer(reducer, undefined, loadState);
  const stateRef = useRef(state);
  stateRef.current = state;

  /** 远端回退提示（提示条 + toast）；由 `notifyRemoteFallback` 统一写入。 */
  const [remoteFallback, setRemoteFallback] = useState<string | null>(null);
  const [remoteLoading, setRemoteLoading] = useState<boolean>(() => isRemoteDataEnabled());
  const hydratedRef = useRef(false);
  const storageWarnedRef = useRef(false);
  /** 远端写操作串行队列：保证先创建项目再创建会话等依赖顺序。 */
  const remoteChainRef = useRef<Promise<void>>(Promise.resolve());

  const notifyRemoteFallback = useCallback((reason: string) => {
    setRemoteFallback(reason);
    markBackendDegraded(reason);
    toast('后端不可用，已回退本地演示', { description: reason, duration: 6000 });
  }, []);

  const dismissRemoteFallback = useCallback(() => setRemoteFallback(null), []);

  /** 远端写操作：仅在远端启用且可用时执行，失败（非 404/409）标记降级并提示。 */
  const runRemoteWrite = useCallback(
    (task: () => Promise<void>) => {
      if (!isRemoteDataEnabled() || !remoteOperational()) return;
      remoteChainRef.current = remoteChainRef.current.then(async () => {
        if (!remoteOperational()) return;
        try {
          await task();
        } catch (err) {
          if (isRemoteNotFound(err) || isRemoteConflict(err)) return;
          const reason = remoteErrorMessage(err);
          markBackendDegraded(reason);
          notifyRemoteFallback(reason);
        }
      });
    },
    [notifyRemoteFallback],
  );

  // Debounced persistence: streaming deltas arrive every ~30ms, so batch writes.
  useEffect(() => {
    const timer = window.setTimeout(() => {
      if (!saveState(state) && !storageWarnedRef.current) {
        storageWarnedRef.current = true;
        toast('本地存储空间不足', {
          description: '最新会话数据未写入浏览器缓存，请导出或删除旧会话；刷新页面可能丢失未保存改动。',
          duration: 8000,
        });
      }
    }, 300);
    return () => window.clearTimeout(timer);
  }, [state]);

  useEffect(() => {
    const flush = () => {
      saveState(stateRef.current);
    };
    window.addEventListener('pagehide', flush);
    document.addEventListener('visibilitychange', flush);
    return () => {
      window.removeEventListener('pagehide', flush);
      document.removeEventListener('visibilitychange', flush);
      flush();
    };
  }, []);

  /** 拉取单个会话的消息 / 任务 / 文件 / 步骤 / 运行记录并写入本地状态。 */
  const loadSessionIntoStore = useCallback(async (sessionId: string) => {
    const data = await fetchSessionData(sessionId);
    dispatch({ type: 'hydrate_session', sessionId, ...data });
  }, []);

  const refreshSession = useCallback(
    async (sessionId: string): Promise<boolean> => {
      if (!isRemoteDataEnabled() || !remoteOperational()) return false;
      try {
        await loadSessionIntoStore(sessionId);
        setRemoteFallback(null);
        return true;
      } catch (err) {
        if (isRemoteNotFound(err)) return false;
        const reason = remoteErrorMessage(err);
        markBackendDegraded(reason);
        notifyRemoteFallback(reason);
        return false;
      }
    },
    [loadSessionIntoStore, notifyRemoteFallback],
  );

  const refreshRemoteWorkspace = useCallback(async () => {
    if (!isRemoteDataEnabled()) return;
    const probe = await probeBackendDetailed();
    if (!probe.ok) {
      markBackendDegraded(probe.reason);
      notifyRemoteFallback(probe.reason ?? '后端不可用');
      return;
    }
    try {
      const [projects, sessions] = await Promise.all([listProjectsRemote(), listSessionsRemote()]);
      dispatch({ type: 'hydrate_remote', projects, sessions });
      setRemoteFallback(null);
    } catch (err) {
      const reason = remoteErrorMessage(err);
      markBackendDegraded(reason);
      notifyRemoteFallback(reason);
    }
  }, [notifyRemoteFallback]);

  // Remote hydration: on mount, probe the backend and pull projects + sessions into the store.
  useEffect(() => {
    if (hydratedRef.current) return;
    hydratedRef.current = true;
    if (!isRemoteDataEnabled()) {
      setRemoteLoading(false);
      return;
    }
    let cancelled = false;
    const hydrate = async () => {
      const probe = await probeBackendDetailed();
      if (cancelled) return;
      if (!probe.ok) {
        markBackendDegraded(probe.reason);
        notifyRemoteFallback(probe.reason ?? '后端不可用');
        setRemoteLoading(false);
        return;
      }
      try {
        const [projects, sessions] = await Promise.all([
          listProjectsRemote(),
          listSessionsRemote(),
        ]);
        if (cancelled) return;
        // Session detail is loaded by SessionPage (and then reattached if still running);
        // avoid a second in-flight snapshot that could overwrite replayed live events.
        dispatch({ type: 'hydrate_remote', projects, sessions });
      } catch (err) {
        if (cancelled) return;
        const reason = remoteErrorMessage(err);
        markBackendDegraded(reason);
        notifyRemoteFallback(reason);
      } finally {
        if (!cancelled) setRemoteLoading(false);
      }
    };
    void hydrate();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const createProject = useCallback((name: string, description: string) => {
    const ts = nowIso();
    const project: Project = {
      id: uid('prj'),
      name: name.trim() || '未命名项目',
      description: description.trim(),
      created_at: ts,
      updated_at: ts,
    };
    dispatch({ type: 'create_project', project });
    runRemoteWrite(async () => {
      const saved = await createProjectRemote({
        id: project.id,
        name: project.name,
        description: project.description,
      });
      dispatch({ type: 'sync_project', project: saved });
    });
    return project;
  }, [runRemoteWrite]);

  const updateProject = useCallback((id: string, patch: Partial<Project>) => {
    dispatch({ type: 'update_project', id, patch });
    const remotePatch: Partial<Pick<Project, 'name' | 'description'>> = {};
    if (patch.name !== undefined) remotePatch.name = patch.name;
    if (patch.description !== undefined) remotePatch.description = patch.description;
    if (Object.keys(remotePatch).length > 0) {
      runRemoteWrite(async () => {
        const saved = await updateProjectRemote(id, remotePatch);
        dispatch({ type: 'sync_project', project: saved });
      });
    }
  }, [runRemoteWrite]);

  const deleteProject = useCallback((id: string) => {
    dispatch({ type: 'delete_project', id });
    runRemoteWrite(async () => {
      await deleteProjectRemote(id);
    });
  }, [runRemoteWrite]);

  const setActiveProject = useCallback((id: string | null) => {
    dispatch({ type: 'set_active_project', id });
  }, []);

  const createSession = useCallback(
    (projectId: string, titleSource: string, status: SessionStatus = 'idle') => {
      const ts = nowIso();
      const session: Session = {
        id: uid('ses'),
        project_id: projectId,
        title: provisionalTitle(titleSource) || '新的协作会话',
        status,
        created_at: ts,
        updated_at: ts,
      };
      dispatch({ type: 'create_session', session });
      dispatch({
        type: 'update_project',
        id: projectId,
        patch: { updated_at: ts },
      });
      runRemoteWrite(async () => {
        const saved = await createSessionRemote({
          id: session.id,
          project_id: session.project_id,
          title: session.title,
        });
        // 后端 `create_session` 固定以 idle 落库，运行态由流式端点接管；本地保留调用方期望的状态，
        // 避免 sync 后把 `?new=1` 待启动的会话重置为 idle。
        dispatch({ type: 'sync_session', session: { ...saved, status } });
      });
      return session;
    },
    [runRemoteWrite],
  );

  const updateSession = useCallback(
    (id: string, patch: Partial<Pick<Session, 'title' | 'status'>>) => {
      dispatch({ type: 'update_session', id, patch });
      runRemoteWrite(async () => {
        const saved = await updateSessionRemote(id, patch);
        dispatch({ type: 'sync_session', session: saved });
      });
    },
    [runRemoteWrite],
  );

  const addUserMessage = useCallback((sessionId: string, content: string): Message => {
    const current = stateRef.current;
    const existing = current.messages.filter((m) => m.session_id === sessionId);
    const isFirstUserMessage = !existing.some((m) => m.role === 'user');
    const seq = existing.reduce((max, m) => Math.max(max, m.seq), 0) + 1;
    const message: Message = {
      id: uid('msg'),
      session_id: sessionId,
      seq,
      role: 'user',
      content,
      status: 'done',
      created_at: nowIso(),
    };
    dispatch({
      type: 'add_user_message',
      message,
      session_status: 'running',
      session_title: isFirstUserMessage ? provisionalTitle(content) : undefined,
    });
    // 远端模式下 user 消息与 running 状态由流式端点（AG-UI / stream）统一落库，
    // 这里不再 POST 消息或提前 PATCH status（否则会与流式端点的 409 校验冲突）。
    return message;
  }, []);

  const enqueueMessage = useCallback((sessionId: string, content: string): QueuedMessage => {
    const item: QueuedMessage = {
      id: uid('que'),
      session_id: sessionId,
      content,
      created_at: nowIso(),
    };
    dispatch({ type: 'enqueue_message', item });
    return item;
  }, []);

  const removeQueued = useCallback((id: string) => {
    dispatch({ type: 'remove_queued', id });
  }, []);

  const deleteSession = useCallback((id: string) => {
    dispatch({ type: 'delete_session', id });
    runRemoteWrite(async () => {
      await deleteSessionRemote(id);
    });
  }, [runRemoteWrite]);

  const setActiveSession = useCallback((id: string | null) => {
    dispatch({ type: 'set_active_session', id });
  }, []);

  const applyEngineEvent = useCallback((event: EngineEvent, options?: { silent?: boolean }) => {
    if (options?.silent) {
      // 重放历史事件只恢复数据，不重复触发通知、编辑器弹窗或会话排序副作用。
      if (event.type === 'warning' || event.type === 'editor_open' || event.type === 'session_title') {
        return;
      }
    }
    if (event.type === 'warning') {
      // 非终止告警：工具循环触达上限会明确提示终止原因，其余阶段回退告警沿用原提示；不改会话状态。
      const terminated = event.message.includes('工具调用已终止');
      toast(terminated ? '工具调用已终止' : '部分阶段已回退演示文案', {
        description: event.message,
        duration: terminated ? 12000 : 6000,
      });
    }
    dispatch({ type: 'engine_event', event, recordVersions: !isRemoteDataEnabled() });
  }, []);

  const openFile = useCallback((sessionId: string, fileId: string) => {
    dispatch({ type: 'open_file', sessionId, fileId });
  }, []);

  const closeEditor = useCallback(() => {
    dispatch({ type: 'close_editor' });
  }, []);

  const closeFileTab = useCallback((fileId: string) => {
    dispatch({ type: 'close_file_tab', fileId });
  }, []);

  const setActiveFile = useCallback((fileId: string) => {
    dispatch({ type: 'set_active_file', fileId });
  }, []);

  const clearTerminal = useCallback((sessionId?: string) => {
    dispatch({ type: 'clear_terminal', sessionId });
  }, []);

  const interruptSession = useCallback((sessionId: string) => {
    dispatch({ type: 'interrupt_session', sessionId });
  }, []);

  const waitForRemoteWrites = useCallback(() => remoteChainRef.current.catch(() => undefined), []);

  const listFileVersions = useCallback(
    async (fileId: string): Promise<FileVersionMeta[]> => {
      if (isRemoteDataEnabled() && remoteOperational()) {
        try {
          return await listFileVersionsRemote(fileId);
        } catch (err) {
          if (!isRemoteNotFound(err)) {
            const reason = remoteErrorMessage(err);
            markBackendDegraded(reason);
            notifyRemoteFallback(reason);
          }
        }
      }
      return (stateRef.current.file_versions ?? [])
        .filter((v) => v.file_id === fileId)
        .sort((a, b) => b.version - a.version)
        .map(({ id, file_id, version, size_bytes, source, summary, created_at }) => ({
          id,
          file_id,
          version,
          size_bytes,
          source,
          summary,
          created_at,
        }));
    },
    [notifyRemoteFallback],
  );

  const getFileVersion = useCallback(
    async (fileId: string, version: number): Promise<FileVersion> => {
      if (isRemoteDataEnabled() && remoteOperational()) {
        return getFileVersionRemote(fileId, version);
      }
      const found = (stateRef.current.file_versions ?? []).find(
        (v) => v.file_id === fileId && v.version === version,
      );
      if (!found) throw new Error(`版本 v${version} 不存在`);
      return found;
    },
    [],
  );

  const rollbackFileVersion = useCallback(
    async (fileId: string, version: number): Promise<FileVersionMeta> => {
      if (isRemoteDataEnabled() && remoteOperational()) {
        try {
          const result = await rollbackFileVersionRemote(fileId, version);
          dispatch({ type: 'apply_file_rollback', file: result.file });
          return result.version;
        } catch (err) {
          if (!isRemoteNotFound(err)) {
            const reason = remoteErrorMessage(err);
            markBackendDegraded(reason);
            notifyRemoteFallback(reason);
          }
          throw err;
        }
      }
      const currentState = stateRef.current;
      const target = (currentState.file_versions ?? []).find(
        (v) => v.file_id === fileId && v.version === version,
      );
      if (!target) throw new Error(`版本 v${version} 不存在`);
      const current = currentState.files.find((f) => f.id === fileId);
      if (!current) throw new Error('文件不存在');
      const updated: FileArtifact = {
        ...current,
        content: target.content,
        size_bytes: target.size_bytes,
        status: 'done',
      };
      const nextVersion = makeLocalFileVersion(
        updated,
        nextLocalFileVersion(currentState.file_versions ?? [], fileId),
        target.content,
        target.size_bytes,
        'rollback',
        `回滚到 v${version}`,
      );
      dispatch({ type: 'apply_file_rollback', file: updated, version: nextVersion });
      return nextVersion;
    },
    [notifyRemoteFallback],
  );

  const value = useMemo<WorkspaceContextValue>(
    () => ({
      state,
      createProject,
      updateProject,
      deleteProject,
      setActiveProject,
      createSession,
      updateSession,
      deleteSession,
      setActiveSession,
      addUserMessage,
      enqueueMessage,
      removeQueued,
      applyEngineEvent,
      openFile,
      closeEditor,
      closeFileTab,
      setActiveFile,
      clearTerminal,
      interruptSession,
      remoteFallback,
      notifyRemoteFallback,
      dismissRemoteFallback,
      refreshSession,
      refreshRemoteWorkspace,
      remoteLoading,
      waitForRemoteWrites,
      listFileVersions,
      getFileVersion,
      rollbackFileVersion,
    }),
    [
      state,
      createProject,
      updateProject,
      deleteProject,
      setActiveProject,
      createSession,
      updateSession,
      deleteSession,
      setActiveSession,
      addUserMessage,
      enqueueMessage,
      removeQueued,
      applyEngineEvent,
      openFile,
      closeEditor,
      closeFileTab,
      setActiveFile,
      clearTerminal,
      interruptSession,
      remoteFallback,
      notifyRemoteFallback,
      dismissRemoteFallback,
      refreshSession,
      refreshRemoteWorkspace,
      remoteLoading,
      waitForRemoteWrites,
      listFileVersions,
      getFileVersion,
      rollbackFileVersion,
    ],
  );

  return <WorkspaceContext.Provider value={value}>{children}</WorkspaceContext.Provider>;
}

export function useWorkspace(): WorkspaceContextValue {
  const ctx = useContext(WorkspaceContext);
  if (!ctx) throw new Error('useWorkspace must be used inside WorkspaceProvider');
  return ctx;
}

export type { FileArtifact };
