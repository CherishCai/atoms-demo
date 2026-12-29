import type { Message, WorkspaceState } from './types';
import { createSeedState } from './seed';
import { settleMessageTools } from './workspace/helpers';

export const STORAGE_KEY = 'atoms.multiagent.v1';
/** 标记 localStorage 中存在因 IndexedDB 不可用/写入失败而落盘的较新回退快照。 */
export const STORAGE_FALLBACK_KEY = 'atoms.multiagent.storageFallback';
/** 损坏快照的原始内容备份 key，便于手动排查或恢复。 */
export const STORAGE_BACKUP_KEY = 'atoms.multiagent.v1.corrupt-backup';

/** 配额不足降级时最多保留的终端行数 / 运行记录数与输出长度。 */
const DEGRADED_TERMINAL_LIMIT = 80;
const DEGRADED_RUN_LIMIT = 10;
const DEGRADED_RUN_OUTPUT_LIMIT = 4000;

export type StorageLoadIssueKind = 'parse' | 'invalid';

export interface StorageLoadIssue {
  kind: StorageLoadIssueKind;
  backupSaved: boolean;
  message: string;
}

let lastLoadIssue: StorageLoadIssue | null = null;

/** 读取一次加载期损坏告警（读取后清空，避免重挂载重复提示）；正常加载返回 null。 */
export function consumeLoadWarning(): StorageLoadIssue | null {
  const issue = lastLoadIssue;
  lastLoadIssue = null;
  return issue;
}

export type StorageSaveStatus = 'saved' | 'degraded' | 'failed';

export interface StorageSaveResult {
  ok: boolean;
  status: StorageSaveStatus;
}

let lastSaveResult: StorageSaveResult = { ok: true, status: 'saved' };

/** 最近一次持久化结果（用于诊断与测试，不因成功而隐藏历史失败信息由调用方决定）。 */
export function getLastSaveStatus(): StorageSaveResult {
  return lastSaveResult;
}

/** Interrupted runs (page reloaded mid-stream) are normalized back to a stable state. */
function normalize(state: WorkspaceState): WorkspaceState {
  const now = new Date().toISOString();
  const messages = state.messages.map((m) => {
    const base =
      m.status === 'streaming'
        ? { ...m, status: 'done' as const }
        : m.kind === 'question' && m.question?.status === 'waiting'
          ? { ...m, question: { ...m.question, status: 'skipped' as const } }
          : m;
    // Tool calls left running by an interrupted run settle as failed (error), matching error recovery.
    return settleMessageTools(base, now);
  });
  // A session left running by a page reload has no active local loop: return to idle, not done.
  const sessions = state.sessions.map((s) =>
    s.status === 'running' ? { ...s, status: 'idle' as const } : s,
  );
  const tasks = state.tasks.map((t) =>
    t.status === 'in_progress' ? { ...t, status: 'pending' as const } : t,
  );
  const steps = state.steps.map((s) =>
    s.status === 'in_progress' ? { ...s, status: 'pending' as const } : s,
  );
  const queued = Array.isArray(state.queued) ? state.queued : [];
  // 旧版本快照中的项目可能缺少 instructions 字段：归一化为空串，避免表单/展示读取 undefined。
  const projects = state.projects.map((p) => ({
    ...p,
    instructions: typeof p.instructions === 'string' ? p.instructions : '',
  }));
  const files = state.files.map((f) =>
    f.status === 'streaming' ? { ...f, status: 'done' as const } : f,
  );
  const editor = state.editor ?? null;
  const fileVersions = Array.isArray(state.file_versions) ? state.file_versions : [];
  // Keep pending approvals pending: refreshing/reconnecting may still receive the remote
  // decision (or a live pending event), so local reload must not settle them into cancelled.
  const writeApprovals = Array.isArray(state.write_approvals) ? state.write_approvals : [];
  // Runs left "running" by a page reload settle into a stable failed state.
  const runs = (Array.isArray(state.runs) ? state.runs : []).map((r) =>
    r.status === 'running'
      ? { ...r, status: 'failed' as const, exit_code: r.exit_code ?? 130, finished_at: r.finished_at ?? new Date().toISOString() }
      : r,
  );
  const terminal = (Array.isArray(state.terminal) ? state.terminal : []).map((l) =>
    l.open ? { ...l, open: false } : l,
  );
  return {
    ...state,
    projects,
    messages,
    sessions,
    tasks,
    steps,
    queued,
    files,
    file_versions: fileVersions,
    write_approvals: writeApprovals,
    editor,
    runs,
    terminal,
  };
}

/**
 * 分段（message segments）已完整承载正文时返回拼接后的正文，否则返回 null。
 * 用于在持久化副本中避免同一条正文同时写入 `message.content` 与分段，并在加载时无损还原。
 */
function derivedMessageText(message: Message): string | null {
  if (!message.segments || message.segments.length === 0) return null;
  let hasMessageSegment = false;
  let text = '';
  for (const segment of message.segments) {
    if (segment.type === 'message' && typeof segment.content === 'string') {
      hasMessageSegment = true;
      text += segment.content;
    }
  }
  return hasMessageSegment ? text : null;
}

function compactMessageForStorage(message: Message): Message {
  const derived = derivedMessageText(message);
  if (derived !== null && message.content !== '' && derived === message.content) {
    return { ...message, content: '' };
  }
  return message;
}

function expandMessageFromStorage(message: Message): Message {
  if (message.segments && (typeof message.content !== 'string' || message.content === '')) {
    const derived = derivedMessageText(message);
    if (derived) return { ...message, content: derived };
  }
  return message;
}

/** 序列化工作区状态（消息正文与分段去重），供 localStorage 与异步持久化复用。 */
export function serializeWorkspaceState(state: WorkspaceState): string {
  const compacted: WorkspaceState =
    state.messages.length > 0
      ? { ...state, messages: state.messages.map(compactMessageForStorage) }
      : state;
  return JSON.stringify(compacted);
}

function isWorkspaceState(value: unknown): value is WorkspaceState {
  if (!value || typeof value !== 'object') return false;
  const state = value as Record<string, unknown>;
  return (
    state.version === 1 &&
    Array.isArray(state.projects) &&
    Array.isArray(state.sessions) &&
    Array.isArray(state.messages) &&
    Array.isArray(state.tasks) &&
    Array.isArray(state.files) &&
    Array.isArray(state.steps)
  );
}

function recordLoadIssue(kind: StorageLoadIssueKind, raw: string): void {
  let backupSaved = false;
  try {
    window.localStorage.setItem(STORAGE_BACKUP_KEY, raw);
    backupSaved = true;
  } catch {
    // 备份本身也可能因配额不足或存储不可用而失败；不阻断恢复，仍返回可感知告警。
  }
  lastLoadIssue = {
    kind,
    backupSaved,
    message: backupSaved
      ? '本地快照数据异常，原始内容已备份到本地存储并恢复为演示数据。'
      : '本地快照数据异常，且原始内容备份失败；已恢复为演示数据。',
  };
}

export interface DecodedPersistedSnapshot {
  state: WorkspaceState | null;
  issue: StorageLoadIssue | null;
}

function pureLoadIssue(kind: StorageLoadIssueKind): StorageLoadIssue {
  return {
    kind,
    backupSaved: false,
    message: '本地快照数据异常，已恢复为演示数据。',
  };
}

/**
 * 纯函数：解码持久化 JSON 快照并做结构校验与中断状态归一化。
 * 损坏/非法时只返回 issue 与 null，不写 localStorage、不修改模块级 lastLoadIssue。
 */
export function decodePersistedSnapshot(raw: string): DecodedPersistedSnapshot {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { state: null, issue: pureLoadIssue('parse') };
  }

  if (!isWorkspaceState(parsed)) {
    return { state: null, issue: pureLoadIssue('invalid') };
  }

  try {
    return {
      state: normalize({
        ...parsed,
        messages: parsed.messages.map(expandMessageFromStorage),
      }),
      issue: null,
    };
  } catch {
    return { state: null, issue: pureLoadIssue('invalid') };
  }
}

export function loadState(): WorkspaceState {
  lastLoadIssue = null;
  let raw: string | null;
  try {
    raw = window.localStorage.getItem(STORAGE_KEY);
  } catch {
    return createSeedState();
  }
  if (!raw) return createSeedState();

  const decoded = decodePersistedSnapshot(raw);
  if (!decoded.state) {
    if (decoded.issue) recordLoadIssue(decoded.issue.kind, raw);
    return createSeedState();
  }
  return decoded.state;
}

/** 判断错误是否为存储配额不足（localStorage 与 IndexedDB 共用）。 */
export function isQuotaError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const error = err as { name?: string; code?: number; message?: string };
  if (
    error.name === 'QuotaExceededError' ||
    error.name === 'NS_ERROR_DOM_QUOTA_REACHED' ||
    error.code === 22 ||
    error.code === 1014
  ) {
    return true;
  }
  return typeof error.message === 'string' && /quota/i.test(error.message);
}

/** 降级候选 1：丢弃可再生的文件历史版本（完整正文快照，最占空间）。 */
function withoutFileVersions(state: WorkspaceState): WorkspaceState | null {
  if (!state.file_versions || state.file_versions.length === 0) return null;
  return { ...state, file_versions: [] };
}

/** 降级候选 2：在丢弃版本的基础上裁剪旧终端输出与运行记录。 */
function withTrimmedOldData(state: WorkspaceState): WorkspaceState | null {
  const terminal = state.terminal ?? [];
  const terminalChanged = terminal.length > DEGRADED_TERMINAL_LIMIT;
  const trimmedTerminal = terminalChanged ? terminal.slice(-DEGRADED_TERMINAL_LIMIT) : terminal;

  const runs = state.runs ?? [];
  let runsChanged = runs.length > DEGRADED_RUN_LIMIT;
  const trimmedRuns = runs.slice(-DEGRADED_RUN_LIMIT).map((run) => {
    if (run.output && run.output.length > DEGRADED_RUN_OUTPUT_LIMIT) {
      runsChanged = true;
      return { ...run, output: run.output.slice(-DEGRADED_RUN_OUTPUT_LIMIT) };
    }
    return run;
  });

  if (!terminalChanged && !runsChanged) return null;
  return { ...state, terminal: trimmedTerminal, runs: trimmedRuns };
}

/**
 * 降级裁剪候选（按空间收益从大到小）：丢弃文件历史版本，再裁剪旧终端与运行输出。
 * 供 localStorage 与 IndexedDB 配额失败时重试。
 */
export function buildDegradedStateCandidates(state: WorkspaceState): WorkspaceState[] {
  const candidates: WorkspaceState[] = [];
  const noVersions = withoutFileVersions(state);
  if (noVersions) candidates.push(noVersions);
  const trimmed = withTrimmedOldData(noVersions ?? state);
  if (trimmed) candidates.push(trimmed);
  return candidates;
}

/**
 * 保存状态；正常路径与旧版完全一致。
 * 配额失败时依次尝试裁剪非必要历史版本 / 旧输出后重试，并明确返回降级或失败状态，
 * 避免高配额占用时持久化静默永久停止。
 */
export function saveStateWithStatus(state: WorkspaceState): StorageSaveResult {
  try {
    window.localStorage.setItem(STORAGE_KEY, serializeWorkspaceState(state));
    lastSaveResult = { ok: true, status: 'saved' };
    return lastSaveResult;
  } catch (err) {
    if (!isQuotaError(err)) {
      lastSaveResult = { ok: false, status: 'failed' };
      return lastSaveResult;
    }
  }

  for (const candidate of buildDegradedStateCandidates(state)) {
    try {
      window.localStorage.setItem(STORAGE_KEY, serializeWorkspaceState(candidate));
      lastSaveResult = { ok: true, status: 'degraded' };
      return lastSaveResult;
    } catch (err) {
      if (!isQuotaError(err)) {
        lastSaveResult = { ok: false, status: 'failed' };
        return lastSaveResult;
      }
    }
  }

  lastSaveResult = { ok: false, status: 'failed' };
  return lastSaveResult;
}

export function saveState(state: WorkspaceState): boolean {
  return saveStateWithStatus(state).ok;
}

export function clearState(): void {
  try {
    window.localStorage.removeItem(STORAGE_KEY);
    window.localStorage.removeItem(STORAGE_BACKUP_KEY);
  } catch {
    // ignore
  }
}
