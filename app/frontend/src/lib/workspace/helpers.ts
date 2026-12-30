import type {
  EditorState,
  FileArtifact,
  FileVersion,
  Message,
  Project,
  RunRecord,
  TerminalLine,
  ToolCall,
  WorkspaceState,
} from '../types';
import { nowIso, uid } from '../format';
import { compareIsoAsc, compareIsoDesc, compareSeqAsc } from '../sort';

/**
 * 按 id 定位更新列表项：未命中或更新函数未产生新对象时返回原列表（引用稳定），
 * 命中时仅复制数组并替换目标项，避免高频流式 delta 全量 map 处理无关元素。
 */
export function updateById<T extends { id: string }>(
  list: T[],
  id: string,
  update: (item: T) => T,
): T[] {
  const idx = list.findIndex((item) => item.id === id);
  if (idx === -1) return list;
  const current = list[idx]!;
  const next = update(current);
  if (next === current) return list;
  const result = list.slice();
  result[idx] = next;
  return result;
}

/** Upserts a file artifact by id. */
export function upsertFile(list: FileArtifact[], file: FileArtifact): FileArtifact[] {
  const idx = list.findIndex((f) => f.id === file.id);
  if (idx === -1) return [...list, file];
  const next = list.slice();
  next[idx] = file;
  return next;
}

/** 判定文件正文尚未加载：非流式、声明有正文体积，但 meta 列表返回空正文。 */
export function isFileContentPending(
  file: Pick<FileArtifact, 'status' | 'size_bytes' | 'content'>,
): boolean {
  return file.status !== 'streaming' && file.size_bytes > 0 && file.content === '';
}

/** Opens a file tab in the code panel (or focuses it when already open). */
export function openEditorTab(state: WorkspaceState, sessionId: string, fileId: string): WorkspaceState {
  if (!state.files.some((f) => f.id === fileId && f.session_id === sessionId)) return state;
  const current: EditorState =
    state.editor && state.editor.session_id === sessionId
      ? state.editor
      : { session_id: sessionId, active_file_id: null, tabs: [] };
  const tabs = current.tabs.includes(fileId) ? current.tabs : [...current.tabs, fileId];
  return { ...state, editor: { ...current, active_file_id: fileId, tabs } };
}

/** Upserts a run record by id (newest last) so the terminal run bar reflects live stdout deltas. */
export function upsertRun(list: RunRecord[], run: RunRecord): RunRecord[] {
  const idx = list.findIndex((r) => r.id === run.id);
  if (idx === -1) return [...list, run].slice(-30);
  const next = list.slice();
  next[idx] = run;
  return next;
}

/** Appends terminal output: merges into the trailing open line of the same stream, else opens one. */
export function appendTerminal(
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

export function closeOpenTerminalLines(list: TerminalLine[], sessionId?: string): TerminalLine[] {
  const shouldClose = (line: TerminalLine) =>
    line.open && (!sessionId || line.session_id === sessionId);
  if (!list.some(shouldClose)) return list;
  return list.map((line) => (shouldClose(line) ? { ...line, open: false } : line));
}

/** Appends a closed system line (run completion summary) to the terminal transcript. */
export function appendTerminalSystem(list: TerminalLine[], sessionId: string, text: string): TerminalLine[] {
  return [
    ...list,
    { id: uid('term'), session_id: sessionId, stream: 'system' as const, text, open: false },
  ].slice(-400);
}

export function upsertBySeq<T extends { id: string; seq: number }>(list: T[], item: T): T[] {
  const idx = list.findIndex((x) => x.id === item.id);
  if (idx === -1) return [...list, item].sort(compareSeqAsc);
  const next = list.slice();
  next[idx] = item;
  return next;
}

/** 项目按 `updated_at` 降序排列（最近更新在前），与后端 `list_projects` 的排序保持一致。 */
export function sortProjects(list: Project[]): Project[] {
  return list.slice().sort((a, b) => compareIsoDesc(a.updated_at, b.updated_at));
}

/** 按 id 合并两组实体：快照中的同 id 项默认覆盖本地，`preferLocal` 为 true 时保留本地较新/乐观项。 */
function mergeById<T extends { id: string }>(
  local: T[],
  snapshot: T[],
  preferLocal: (localItem: T, snapshotItem: T) => boolean,
): T[] {
  const map = new Map<string, T>();
  for (const item of local) map.set(item.id, item);
  for (const item of snapshot) {
    const current = map.get(item.id);
    map.set(item.id, current && preferLocal(current, item) ? current : item);
  }
  return [...map.values()];
}

function sortBySeq<T extends { seq: number; created_at?: string }>(list: T[]): T[] {
  return list.slice().sort((a, b) => {
    const bySeq = compareSeqAsc(a, b);
    if (bySeq !== 0) return bySeq;
    return compareIsoAsc(a.created_at ?? '', b.created_at ?? '');
  });
}

/**
 * 合并会话消息：以快照为权威，只保留仍在途的本地消息（乐观 user 消息 / 流式输出）；
 * 快照中已包含的同一用户消息（按内容匹配）不会因本地临时 id 不同而重复显示；
 * 快照中已删除的本地非在途消息不再残留。同 id 时流式取内容更长一方，收尾态优先于流式态。
 */
export function mergeMessages(local: Message[], snapshot: Message[]): Message[] {
  const snapshotIds = new Set(snapshot.map((m) => m.id));
  const snapshotUserContents = new Map<string, number>();
  for (const message of snapshot) {
    if (message.role === 'user') {
      const key = message.content.trim();
      snapshotUserContents.set(key, (snapshotUserContents.get(key) ?? 0) + 1);
    }
  }
  const merged = mergeById(local, snapshot, (l, s) => {
    if (l.status === 'streaming' && s.status === 'streaming') {
      return l.content.length >= s.content.length;
    }
    if (l.status !== 'streaming' && s.status === 'streaming') return true;
    return false;
  });
  const kept = merged.filter((message) => {
    if (snapshotIds.has(message.id)) return true;
    // 本地乐观 user 消息：与快照中已落库的同内容用户消息配对后丢弃。
    if (message.role === 'user') {
      const key = message.content.trim();
      const remaining = snapshotUserContents.get(key) ?? 0;
      if (remaining > 0) {
        snapshotUserContents.set(key, remaining - 1);
        return false;
      }
      return true;
    }
    // 其它本地独有消息仅在仍处于流式状态时保留。
    return message.status === 'streaming';
  });
  return sortBySeq(kept);
}

/** 合并按 `updated_at` 判断新鲜度的实体（任务 / 步骤）：快照权威，只保留本地在途项。 */
export function mergeByUpdatedAt<T extends { id: string; updated_at: string; seq: number }>(
  local: T[],
  snapshot: T[],
): T[] {
  const snapshotIds = new Set(snapshot.map((item) => item.id));
  const merged = mergeById(local, snapshot, (l, s) => l.updated_at > s.updated_at);
  const kept = merged.filter((item) => {
    if (snapshotIds.has(item.id)) return true;
    const status = (item as unknown as { status?: string }).status;
    return status === 'in_progress';
  });
  return sortBySeq(kept);
}

/** 合并文件产物：快照权威，只保留本地仍在流式的文件；同 id 流式取内容更长一方。
 *  列表元数据快照（`?meta=1`）正文为空且大小未变时保留本地已加载/编辑中的正文，避免后台刷新清空。 */
export function mergeFiles(local: FileArtifact[], snapshot: FileArtifact[]): FileArtifact[] {
  const snapshotIds = new Set(snapshot.map((file) => file.id));
  const localById = new Map(local.map((file) => [file.id, file]));
  const snapshotById = new Map(snapshot.map((file) => [file.id, file]));
  const merged = mergeById(local, snapshot, (l, s) => {
    if (l.status === 'streaming' && s.status === 'streaming') {
      return l.content.length >= s.content.length;
    }
    if (l.status !== 'streaming' && s.status === 'streaming') return true;
    return false;
  });
  return merged
    .filter((file) => snapshotIds.has(file.id) || file.status === 'streaming')
    .map((file) => {
      const snap = snapshotById.get(file.id);
      const previous = localById.get(file.id);
      if (
        !snap ||
        !previous ||
        snap.content !== '' ||
        snap.size_bytes <= 0 ||
        snap.size_bytes !== previous.size_bytes ||
        previous.content === '' ||
        snap.status === 'streaming' ||
        previous.status === 'streaming'
      ) {
        return file;
      }
      return { ...file, content: previous.content };
    });
}

/** 合并运行记录：快照权威，只保留本地仍在运行的记录；同 id 完成态优先于运行中。 */
export function mergeRuns(local: RunRecord[], snapshot: RunRecord[]): RunRecord[] {
  const snapshotIds = new Set(snapshot.map((run) => run.id));
  const merged = mergeById(local, snapshot, (l, s) => {
    if (l.status === 'running' && s.status === 'running') {
      return (l.output?.length ?? 0) >= (s.output?.length ?? 0);
    }
    if (l.status !== 'running' && s.status === 'running') return true;
    return false;
  });
  return merged.filter((run) => snapshotIds.has(run.id) || run.status === 'running');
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
  return tool.status === 'running' || tool.status === 'awaiting_approval'
    ? { ...tool, status: 'error' as const, finished_at: tool.finished_at ?? at }
    : tool;
}

/** Settle leftover running tools (top-level and tool segments) after an interrupted / errored / finished run. */
export function settleMessageTools(message: Message, at: string): Message {
  const tools = message.tools?.map((tool) => settleTool(tool, at));
  const segments = message.segments?.map((segment) =>
    segment.type === 'tool' && segment.tool
      ? { ...segment, tool: settleTool(segment.tool, at) }
      : segment,
  );
  if (tools === message.tools && segments === message.segments) return message;
  return { ...message, tools, segments };
}

export function settleRunningRuns(runs: RunRecord[] | undefined, sessionId: string, at: string): RunRecord[] | undefined {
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

export interface SettleSessionEntitiesOptions {
  /** 目标会话；缺省表示收尾全部会话（兼容不带 session_id 的旧 error 事件）。 */
  sessionId?: string;
  messageStatus: 'done' | 'error';
  /** 是否把等待作答的提问卡片置为 skipped（中断 / 出错时）。 */
  skipWaitingQuestions: boolean;
  /** 是否把进行中的任务与步骤回落为 pending（中断 / 出错时）。 */
  settleTasksAndSteps: boolean;
  /** pending 审批被收束为 cancelled 时的默认原因。 */
  approvalReason: string;
}

/**
 * 统一的会话收尾实体归约：流式文件归位、流式消息与工具收尾、运行记录失败收尾、
 * pending 审批取消、可选的任务 / 步骤回落与等待提问跳过。
 */
export function settleSessionEntities(
  state: WorkspaceState,
  at: string,
  options: SettleSessionEntitiesOptions,
): Pick<WorkspaceState, 'files' | 'messages' | 'runs' | 'write_approvals' | 'tasks' | 'steps'> {
  const sessionId = options.sessionId;
  const global = sessionId === undefined;
  const affects = (id: string) => global || id === sessionId;
  const runs =
    sessionId === undefined
      ? state.runs?.map((run) =>
          run.status === 'running'
            ? { ...run, status: 'failed' as const, finished_at: run.finished_at ?? at }
            : run,
        )
      : settleRunningRuns(state.runs, sessionId, at);
  let writeApprovals = state.write_approvals;
  if (writeApprovals) {
    let changed = false;
    const next = writeApprovals.map((a) => {
      if (!(affects(a.session_id) && a.status === 'pending')) return a;
      changed = true;
      return {
        ...a,
        status: 'cancelled' as const,
        reason: a.reason || options.approvalReason,
        decided_at: a.decided_at ?? at,
        decided_by: a.decided_by || 'system',
      };
    });
    if (changed) writeApprovals = next;
  }
  return {
    files: state.files.map((f) =>
      affects(f.session_id) && f.status === 'streaming'
        ? { ...f, status: 'done' as const }
        : f,
    ),
    messages: state.messages.map((m) => {
      if (!affects(m.session_id)) return m;
      let next = settleMessageTools(m, at);
      // 缺少 message_end 的流式消息随会话结束收尾，避免永久显示“输出中”。
      if (next.status === 'streaming') next = { ...next, status: options.messageStatus };
      if (
        options.skipWaitingQuestions &&
        next.kind === 'question' &&
        next.question?.status === 'waiting'
      ) {
        next = { ...next, question: { ...next.question, status: 'skipped' as const } };
      }
      return next;
    }),
    runs,
    write_approvals: writeApprovals,
    tasks: options.settleTasksAndSteps
      ? state.tasks.map((t) =>
          affects(t.session_id) && t.status === 'in_progress'
            ? { ...t, status: 'pending', updated_at: at }
            : t,
        )
      : state.tasks,
    steps: options.settleTasksAndSteps
      ? state.steps.map((s) =>
          affects(s.session_id) && s.status === 'in_progress'
            ? { ...s, status: 'pending', updated_at: at }
            : s,
        )
      : state.steps,
  };
}
