import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  clearState,
  consumeLoadWarning,
  getLastSaveStatus,
  loadState,
  saveState,
  saveStateWithStatus,
  STORAGE_BACKUP_KEY,
  STORAGE_KEY,
} from '@/lib/store';
import type { WorkspaceState } from '@/lib/types';

function rawState(overrides: Partial<WorkspaceState> = {}): WorkspaceState {
  return {
    version: 1,
    projects: [],
    sessions: [],
    messages: [],
    tasks: [],
    files: [],
    steps: [],
    queued: [],
    editor: null,
    runs: [],
    terminal: [],
    active_project_id: null,
    active_session_id: null,
    ...overrides,
  };
}

describe('store', () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  it('returns the seed state when nothing is stored', () => {
    const state = loadState();
    expect(state.projects).toHaveLength(1);
    expect(state.sessions[0].id).toBe('ses_demo');
    expect(state.files).toHaveLength(4);
    expect(state.runs).toEqual([]);
    expect(state.terminal).toEqual([]);
  });

  it('falls back to the seed state for corrupted or incompatible data', () => {
    window.localStorage.setItem(STORAGE_KEY, '{not json');
    expect(loadState().sessions[0].id).toBe('ses_demo');

    window.localStorage.setItem(STORAGE_KEY, JSON.stringify({ ...rawState(), version: 2 }));
    expect(loadState().sessions[0].id).toBe('ses_demo');

    window.localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({ ...rawState(), sessions: 'nope' }),
    );
    expect(loadState().sessions[0].id).toBe('ses_demo');
  });

  it('keeps pending write approvals pending across page reload for remote reconciliation', () => {
    const ts = '2026-01-01T00:00:00.000Z';
    window.localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify(
        rawState({
          write_approvals: [
            {
              id: 'appr_pending',
              session_id: 'ses_1',
              message_id: null,
              tool_id: 'tool_1',
              tool_name: 'write_file',
              agent_id: 'lead',
              path: 'scripts/a.py',
              change_type: 'create',
              old_content: '',
              new_content: 'print(1)\n',
              diff: '',
              status: 'pending',
              reason: '',
              requested_at: ts,
              decided_at: null,
              decided_by: '',
            },
          ],
        }),
      ),
    );
    expect(loadState().write_approvals?.[0]?.status).toBe('pending');
  });

  it('normalizes interrupted runs, streaming messages, cards and terminal lines', () => {
    const ts = new Date().toISOString();
    const state = rawState({
      sessions: [
        {
          id: 'ses_1',
          project_id: 'prj_1',
          title: 't',
          status: 'running',
          created_at: ts,
          updated_at: ts,
        },
      ],
      messages: [
        {
          id: 'm1',
          session_id: 'ses_1',
          seq: 1,
          role: 'agent',
          content: 'partial',
          status: 'streaming',
          created_at: ts,
        },
        {
          id: 'm2',
          session_id: 'ses_1',
          seq: 2,
          role: 'agent',
          content: '',
          status: 'done',
          kind: 'question',
          question: { prompt: 'q', options: [], status: 'waiting' },
          created_at: ts,
        },
        {
          id: 'm3',
          session_id: 'ses_1',
          seq: 3,
          role: 'agent',
          content: 'x',
          status: 'done',
          tools: [
            {
              id: 't1',
              name: 'read_file',
              action: '读取文件',
              target: 'a',
              status: 'running',
              started_at: ts,
            },
            {
              id: 't2',
              name: 'write_file',
              action: '写入文件',
              target: 'b',
              status: 'done',
              started_at: ts,
            },
          ],
          segments: [
            {
              id: 'seg_t1',
              type: 'tool',
              tool: {
                id: 't1',
                name: 'read_file',
                action: '读取文件',
                target: 'a',
                status: 'running',
                started_at: ts,
              },
              created_at: ts,
            },
          ],
          created_at: ts,
        },
      ],
      tasks: [
        {
          id: 'k1',
          session_id: 'ses_1',
          seq: 1,
          title: 'task',
          description: '',
          assignee_agent_id: 'coder',
          status: 'in_progress',
          created_at: ts,
          updated_at: ts,
        },
      ],
      steps: [
        {
          id: 'stp_run_1_decompose',
          session_id: 'ses_1',
          seq: 1,
          key: 'decompose',
          title: '拆解',
          detail: '',
          agent_id: 'lead',
          status: 'in_progress',
          created_at: ts,
          updated_at: ts,
        },
      ],
      files: [
        {
          id: 'fil_1',
          session_id: 'ses_1',
          name: 'a.md',
          path: 'docs/a.md',
          language: 'markdown',
          size_bytes: 1,
          summary: '',
          content: 'x',
          status: 'streaming',
          created_at: ts,
        },
      ],
      queued: undefined as unknown as WorkspaceState['queued'],
      runs: [
        {
          id: 'run_1',
          session_id: 'ses_1',
          command: 'rustc a.rs',
          status: 'running',
          output: 'partial',
          runtime: 'podman',
          created_at: ts,
        },
      ],
      terminal: [{ id: 'term_1', stream: 'stdout', text: 'line', open: true }],
    });

    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
    const loaded = loadState();

    expect(loaded.sessions[0].status).toBe('idle');
    expect(loaded.messages[0].status).toBe('done');
    expect(loaded.messages[1].question?.status).toBe('skipped');
    // 中途刷新的工具按错误回收语义结算，已完成的工具保持不变。
    expect(loaded.messages[2].tools?.[0].status).toBe('error');
    expect(loaded.messages[2].tools?.[0].finished_at).toBeTruthy();
    expect(loaded.messages[2].tools?.[1].status).toBe('done');
    expect(loaded.messages[2].segments?.[0].tool?.status).toBe('error');
    expect(loaded.tasks[0].status).toBe('pending');
    expect(loaded.steps[0].status).toBe('pending');
    expect(loaded.files[0].status).toBe('done');
    expect(loaded.queued).toEqual([]);
    expect(loaded.runs?.[0]?.status).toBe('failed');
    expect(loaded.runs?.[0]?.exit_code).toBe(130);
    expect(loaded.runs?.[0]?.finished_at).toBeTruthy();
    expect(loaded.terminal?.[0]?.open).toBe(false);
    expect(loaded.editor).toBeNull();
  });

  it('saves and clears state through localStorage', () => {
    const state = rawState({ active_session_id: 'ses_x' });
    saveState(state);
    expect(JSON.parse(window.localStorage.getItem(STORAGE_KEY)!).active_session_id).toBe('ses_x');
    expect(loadState().active_session_id).toBe('ses_x');

    clearState();
    expect(window.localStorage.getItem(STORAGE_KEY)).toBeNull();
  });

  it('reports quota failures from saveState instead of silently throwing', () => {
    const spy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('quota exceeded', 'QuotaExceededError');
    });
    try {
      expect(saveState(rawState())).toBe(false);
      expect(getLastSaveStatus()).toEqual({ ok: false, status: 'failed' });
    } finally {
      spy.mockRestore();
    }
  });

  it('backs up corrupted JSON and exposes a load warning', () => {
    const corrupted = '{not json';
    window.localStorage.setItem(STORAGE_KEY, corrupted);

    const state = loadState();
    expect(state.sessions[0].id).toBe('ses_demo');
    expect(window.localStorage.getItem(STORAGE_BACKUP_KEY)).toBe(corrupted);
    const issue = consumeLoadWarning();
    expect(issue).toMatchObject({ kind: 'parse', backupSaved: true });
    expect(issue?.message).toContain('备份');
    // 告警只消费一次。
    expect(consumeLoadWarning()).toBeNull();
  });

  it('backs up structurally invalid data with missing fields and warns', () => {
    const corrupted = JSON.stringify({ ...rawState(), messages: undefined });
    window.localStorage.setItem(STORAGE_KEY, corrupted);

    const state = loadState();
    expect(state.sessions[0].id).toBe('ses_demo');
    expect(window.localStorage.getItem(STORAGE_BACKUP_KEY)).toBe(corrupted);
    expect(consumeLoadWarning()).toMatchObject({ kind: 'invalid', backupSaved: true });
  });

  it('still returns a warning when backing up corrupted data itself fails', () => {
    window.localStorage.setItem(STORAGE_KEY, '{not json');
    const originalSetItem = Storage.prototype.setItem;
    const spy = vi
      .spyOn(Storage.prototype, 'setItem')
      .mockImplementation(function (this: Storage, key: string, value: string) {
        if (key === STORAGE_BACKUP_KEY) {
          throw new DOMException('quota exceeded', 'QuotaExceededError');
        }
        return originalSetItem.call(this, key, value);
      });
    try {
      const state = loadState();
      expect(state.sessions[0].id).toBe('ses_demo');
      expect(window.localStorage.getItem(STORAGE_BACKUP_KEY)).toBeNull();
      const issue = consumeLoadWarning();
      expect(issue).toMatchObject({ kind: 'parse', backupSaved: false });
      expect(issue?.message).toContain('备份失败');
    } finally {
      spy.mockRestore();
    }
  });

  it('does not warn or create a backup for normal data', () => {
    window.localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify(rawState({ active_session_id: 'ses_ok' })),
    );

    expect(loadState().active_session_id).toBe('ses_ok');
    expect(consumeLoadWarning()).toBeNull();
    expect(window.localStorage.getItem(STORAGE_BACKUP_KEY)).toBeNull();
  });

  it('persists message text once when segments already carry it and restores content on load', () => {
    const state = rawState({
      messages: [
        {
          id: 'm_seg',
          session_id: 'ses_1',
          seq: 1,
          role: 'agent',
          content: '完整正文',
          status: 'done',
          created_at: '2026-01-01T00:00:00.000Z',
          segments: [{ id: 'm_seg:message:0', type: 'message', content: '完整正文' }],
        },
      ],
    });

    expect(saveState(state)).toBe(true);
    const raw = window.localStorage.getItem(STORAGE_KEY)!;
    expect(raw.match(/"完整正文"/g) ?? []).toHaveLength(1);
    const loaded = loadState();
    expect(loaded.messages[0].content).toBe('完整正文');
    expect(loaded.messages[0].segments?.[0].content).toBe('完整正文');
  });

  it('degrades by dropping file versions on quota errors and retries persistence', () => {
    const state = rawState({
      active_session_id: 'ses_keep',
      file_versions: [
        {
          id: 'filv_1',
          file_id: 'fil_1',
          session_id: 'ses_1',
          version: 1,
          content: 'x'.repeat(600),
          size_bytes: 600,
          source: 'model',
          summary: '大版本',
          created_at: '2026-01-01T00:00:00.000Z',
        },
      ],
    });
    const fullLength = JSON.stringify(state).length;
    const limit = fullLength - 100;
    const originalSetItem = Storage.prototype.setItem;
    const spy = vi
      .spyOn(Storage.prototype, 'setItem')
      .mockImplementation(function (this: Storage, key: string, value: string) {
        if (value.length > limit) {
          throw new DOMException('quota exceeded', 'QuotaExceededError');
        }
        return originalSetItem.call(this, key, value);
      });
    try {
      const result = saveStateWithStatus(state);
      expect(result).toEqual({ ok: true, status: 'degraded' });
      expect(getLastSaveStatus()).toEqual({ ok: true, status: 'degraded' });
      const saved = JSON.parse(window.localStorage.getItem(STORAGE_KEY)!);
      expect(saved.active_session_id).toBe('ses_keep');
      expect(saved.file_versions).toEqual([]);
      // 降级数据仍可正常恢复。
      expect(loadState().active_session_id).toBe('ses_keep');
    } finally {
      spy.mockRestore();
    }
  });

  it('falls back to trimming old terminal and run output when dropping versions is not enough', () => {
    const state = rawState({
      active_session_id: 'ses_trim',
      file_versions: [
        {
          id: 'filv_1',
          file_id: 'fil_1',
          session_id: 'ses_1',
          version: 1,
          content: 'v'.repeat(400),
          size_bytes: 400,
          source: 'model',
          summary: '版本',
          created_at: '2026-01-01T00:00:00.000Z',
        },
      ],
      terminal: Array.from({ length: 200 }, (_, index) => ({
        id: `term_${index}`,
        stream: 'stdout' as const,
        text: `line-${index}-${'t'.repeat(20)}`,
        open: false,
      })),
      runs: [
        {
          id: 'run_long',
          session_id: 'ses_1',
          command: 'echo',
          status: 'success' as const,
          output: 'o'.repeat(6000),
          runtime: 'podman',
          created_at: '2026-01-01T00:00:00.000Z',
        },
      ],
    });
    const noVersionsLength = JSON.stringify({ ...state, file_versions: [] }).length;
    const limit = noVersionsLength - 100;
    const originalSetItem = Storage.prototype.setItem;
    const spy = vi
      .spyOn(Storage.prototype, 'setItem')
      .mockImplementation(function (this: Storage, key: string, value: string) {
        if (value.length > limit) {
          throw new DOMException('quota exceeded', 'QuotaExceededError');
        }
        return originalSetItem.call(this, key, value);
      });
    try {
      const result = saveStateWithStatus(state);
      expect(result).toEqual({ ok: true, status: 'degraded' });
      const saved = JSON.parse(window.localStorage.getItem(STORAGE_KEY)!);
      expect(saved.file_versions).toEqual([]);
      expect(saved.terminal).toHaveLength(80);
      expect(saved.terminal[0].id).toBe('term_120');
      expect(saved.runs[0].output.length).toBe(4000);
    } finally {
      spy.mockRestore();
    }
  });
});
