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

/** Upserts a file artifact by id. */
export function upsertFile(list: FileArtifact[], file: FileArtifact): FileArtifact[] {
  const idx = list.findIndex((f) => f.id === file.id);
  if (idx === -1) return [...list, file];
  const next = list.slice();
  next[idx] = file;
  return next;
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
  if (idx === -1) return [...list, item].sort((a, b) => a.seq - b.seq);
  const next = list.slice();
  next[idx] = item;
  return next;
}

/** 项目按 `updated_at` 降序排列（最近更新在前），与后端 `list_projects` 的排序保持一致。 */
export function sortProjects(list: Project[]): Project[] {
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
