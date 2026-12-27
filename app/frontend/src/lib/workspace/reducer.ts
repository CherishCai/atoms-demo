import type {
  EditorState,
  EngineEvent,
  FileArtifact,
  FileVersion,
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
} from '../types';
import { appendTextSegment, resolveMessageSegments, upsertToolSegment } from '../messageSegments';
import { byteLength, nowIso, uid } from '../format';

export type Action =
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

/** Upserts a run record by id (newest last) so the terminal run bar reflects live stdout deltas. */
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

/** Appends a closed system line (run completion summary) to the terminal transcript. */
function appendTerminalSystem(list: TerminalLine[], sessionId: string, text: string): TerminalLine[] {
  return [
    ...list,
    { id: uid('term'), session_id: sessionId, stream: 'system' as const, text, open: false },
  ].slice(-400);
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

export function nextLocalFileVersion(versions: FileVersion[], fileId: string): number {
  return versions
    .filter((v) => v.file_id === fileId)
    .reduce((max, v) => Math.max(max, v.version), 0) + 1;
}

export function makeLocalFileVersion(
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

export function reducer(state: WorkspaceState, action: Action): WorkspaceState {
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
