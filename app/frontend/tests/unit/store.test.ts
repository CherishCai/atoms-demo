import { beforeEach, describe, expect, it, vi } from 'vitest';
import { clearState, loadState, saveState, STORAGE_KEY } from '@/lib/store';
import type { WorkspaceState } from '@/lib/types';

function rawState(overrides: Partial<WorkspaceState> = {}): WorkspaceState {
  const ts = new Date().toISOString();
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

    expect(loaded.sessions[0].status).toBe('done');
    expect(loaded.messages[0].status).toBe('done');
    expect(loaded.messages[1].question?.status).toBe('skipped');
    expect(loaded.messages[2].tools?.[0].status).toBe('done');
    expect(loaded.messages[2].tools?.[1].status).toBe('done');
    expect(loaded.tasks[0].status).toBe('pending');
    expect(loaded.steps[0].status).toBe('pending');
    expect(loaded.files[0].status).toBe('done');
    expect(loaded.queued).toEqual([]);
    expect(loaded.runs[0].status).toBe('failed');
    expect(loaded.runs[0].exit_code).toBe(130);
    expect(loaded.runs[0].finished_at).toBeTruthy();
    expect(loaded.terminal[0].open).toBe(false);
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
    } finally {
      spy.mockRestore();
    }
  });
});
