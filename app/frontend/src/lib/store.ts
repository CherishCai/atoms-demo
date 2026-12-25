import type { WorkspaceState } from './types';
import { createSeedState } from './seed';

export const STORAGE_KEY = 'atoms.multiagent.v1';

/** Interrupted runs (page reloaded mid-stream) are normalized back to a stable state. */
function normalize(state: WorkspaceState): WorkspaceState {
  const messages = state.messages.map((m) => {
    const base =
      m.status === 'streaming'
        ? { ...m, status: 'done' as const }
        : m.kind === 'question' && m.question?.status === 'waiting'
          ? { ...m, question: { ...m.question, status: 'skipped' as const } }
          : m;
    // Tool calls left running by an interrupted run settle into a non-spinning state.
    if (base.tools?.some((t) => t.status === 'running')) {
      return { ...base, tools: base.tools.map((t) => (t.status === 'running' ? { ...t, status: 'done' as const } : t)) };
    }
    return base;
  });
  const sessions = state.sessions.map((s) =>
    s.status === 'running' ? { ...s, status: 'done' as const } : s,
  );
  const tasks = state.tasks.map((t) =>
    t.status === 'in_progress' ? { ...t, status: 'pending' as const } : t,
  );
  const steps = state.steps.map((s) =>
    s.status === 'in_progress' ? { ...s, status: 'pending' as const } : s,
  );
  const queued = Array.isArray(state.queued) ? state.queued : [];
  const files = state.files.map((f) =>
    f.status === 'streaming' ? { ...f, status: 'done' as const } : f,
  );
  const editor = state.editor ?? null;
  const fileVersions = Array.isArray(state.file_versions) ? state.file_versions : [];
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
    messages,
    sessions,
    tasks,
    steps,
    queued,
    files,
    file_versions: fileVersions,
    editor,
    runs,
    terminal,
  };
}

export function loadState(): WorkspaceState {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return createSeedState();
    const parsed = JSON.parse(raw) as WorkspaceState;
    if (
      !parsed ||
      parsed.version !== 1 ||
      !Array.isArray(parsed.projects) ||
      !Array.isArray(parsed.sessions) ||
      !Array.isArray(parsed.messages)
    ) {
      return createSeedState();
    }
    return normalize(parsed);
  } catch {
    return createSeedState();
  }
}

export function saveState(state: WorkspaceState): boolean {
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
    return true;
  } catch {
    // Storage quota exceeded or unavailable: keep the in-memory state usable and report failure.
    return false;
  }
}

export function clearState(): void {
  try {
    window.localStorage.removeItem(STORAGE_KEY);
  } catch {
    // ignore
  }
}
