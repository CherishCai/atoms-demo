import { act, renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WorkspaceProvider, useWorkspace } from '@/lib/workspace';
import { resetRemoteState } from '@/lib/remoteData';
import type { FileArtifact, Project, Session } from '@/lib/types';

const wrapper = ({ children }: { children: ReactNode }) => (
  <WorkspaceProvider>{children}</WorkspaceProvider>
);

const ts = '2026-01-01T00:00:00.000Z';

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('workspace Task 6 local actions', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    resetRemoteState();
  });

  it('creates and updates project instructions locally', () => {
    const { result } = renderHook(() => useWorkspace(), { wrapper });
    let projectId = '';
    act(() => {
      const created = result.current.createProject('规范项目', '说明', '  代码须通过 lint  ');
      projectId = created.id;
      expect(created.instructions).toBe('代码须通过 lint');
    });
    expect(result.current.state.projects.find((p) => p.id === projectId)?.instructions).toBe(
      '代码须通过 lint',
    );
    act(() => result.current.updateProject(projectId, { instructions: '新的项目规范' }));
    expect(result.current.state.projects.find((p) => p.id === projectId)?.instructions).toBe(
      '新的项目规范',
    );
  });

  it('creates, renames and deletes files in local mock mode', async () => {
    const { result } = renderHook(() => useWorkspace(), { wrapper });
    let created!: FileArtifact;
    await act(async () => {
      created = await result.current.createFile('ses_demo', {
        path: 'scripts/hello.py',
        content: "print('hi')\n",
      });
    });
    expect(created.name).toBe('hello.py');
    expect(created.path).toBe('scripts/hello.py');
    expect(created.language).toBe('python');
    expect(
      result.current.state.files.find((f) => f.session_id === 'ses_demo' && f.path === 'scripts/hello.py'),
    ).toBeTruthy();
    expect(result.current.state.file_versions?.some((v) => v.file_id === created.id)).toBe(true);

    // 重名路径被拒绝。
    await expect(
      result.current.createFile('ses_demo', { path: 'scripts/hello.py' }),
    ).rejects.toThrow('文件路径已存在');

    // 仅提供 name 时保留原目录。
    let renamed!: FileArtifact;
    await act(async () => {
      renamed = await result.current.renameFile(created.id, { name: 'world.py' });
    });
    expect(renamed.path).toBe('scripts/world.py');
    expect(renamed.name).toBe('world.py');
    expect(
      result.current.state.files.find((f) => f.id === created.id)?.path,
    ).toBe('scripts/world.py');

    // 打开文件页签后删除，页签同步清理。
    act(() => result.current.openFile('ses_demo', created.id));
    expect(result.current.state.editor?.tabs).toContain(created.id);
    await act(async () => {
      await result.current.deleteFile(created.id);
    });
    expect(result.current.state.files.some((f) => f.id === created.id)).toBe(false);
    expect(result.current.state.editor).toBeNull();
  });

  it('rejects invalid file paths and rename without a target', async () => {
    const { result } = renderHook(() => useWorkspace(), { wrapper });
    await expect(result.current.createFile('ses_demo', { path: '../escape.md' })).rejects.toThrow(
      '文件路径不允许包含 ..',
    );
    await expect(result.current.createFile('ses_demo', { path: '/abs.md' })).rejects.toThrow(
      '文件路径必须是相对路径',
    );
    await expect(result.current.renameFile('fil_demo_research', {})).rejects.toThrow(
      '至少需要提供文件名或路径',
    );
  });

  it('forks a session locally with remapped ids and optional message cutoff', async () => {
    const { result } = renderHook(() => useWorkspace(), { wrapper });
    const sourceMessages = result.current.state.messages
      .filter((m) => m.session_id === 'ses_demo')
      .sort((a, b) => a.seq - b.seq);
    expect(sourceMessages.length).toBeGreaterThan(1);
    const cutoff = sourceMessages[0];

    let forked!: Session;
    await act(async () => {
      forked = await result.current.forkSession('ses_demo', {
        up_to_message_id: cutoff.id,
      });
    });
    expect(forked.project_id).toBe('prj_demo');
    expect(forked.title).toBe('多智能体协作初版方案 (副本)');
    expect(forked.status).toBe('idle');
    expect(result.current.state.active_session_id).toBe(forked.id);
    const copiedMessages = result.current.state.messages.filter(
      (m) => m.session_id === forked.id,
    );
    expect(copiedMessages).toHaveLength(1);
    expect(copiedMessages[0].content).toBe(cutoff.content);
    expect(copiedMessages[0].id).not.toBe(cutoff.id);
    expect(
      result.current.state.files.filter((f) => f.session_id === forked.id).length,
    ).toBeGreaterThan(0);
    expect(
      result.current.state.files.find((f) => f.session_id === forked.id)!.id,
    ).not.toBe('fil_demo_research');
  });

  it('normalizes in-flight states and copies file versions when forking locally', async () => {
    const { result } = renderHook(() => useWorkspace(), { wrapper });
    await act(async () => {
      await result.current.createFile('ses_demo', { path: 'docs/forked.md', content: '# v1\n' });
    });
    const sourceFile = result.current.state.files.find(
      (f) => f.session_id === 'ses_demo' && f.path === 'docs/forked.md',
    )!;
    expect(
      result.current.state.file_versions?.some((v) => v.file_id === sourceFile.id),
    ).toBe(true);

    act(() => {
      result.current.applyEngineEvent({
        type: 'message_start',
        message: {
          id: 'msg_inflight',
          session_id: 'ses_demo',
          seq: 999,
          role: 'agent',
          agent_id: 'lead',
          content: '等待中',
          status: 'streaming',
          kind: 'question',
          question: { prompt: '确认？', options: [], status: 'waiting' },
          tools: [
            {
              id: 'tool_inflight',
              name: 'write_file',
              action: '写文件',
              target: 'a.md',
              status: 'awaiting_approval',
              started_at: ts,
            },
          ],
          created_at: ts,
        },
      });
      result.current.applyEngineEvent({
        type: 'task_update',
        task: {
          id: 'tsk_inflight',
          session_id: 'ses_demo',
          seq: 999,
          title: '进行中任务',
          description: '',
          assignee_agent_id: 'coder',
          status: 'in_progress',
          created_at: ts,
          updated_at: ts,
        },
      });
      result.current.applyEngineEvent({
        type: 'step_update',
        step: {
          id: 'stp_inflight',
          session_id: 'ses_demo',
          seq: 999,
          key: 'execute',
          title: '执行中步骤',
          detail: '',
          agent_id: 'coder',
          status: 'in_progress',
          created_at: ts,
          updated_at: ts,
        },
      });
    });

    let forked!: Session;
    await act(async () => {
      forked = await result.current.forkSession('ses_demo');
    });

    const forkedMessage = result.current.state.messages.find(
      (m) => m.session_id === forked.id && m.content === '等待中',
    )!;
    expect(forkedMessage.status).toBe('done');
    expect(forkedMessage.question?.status).toBe('skipped');
    expect(forkedMessage.tools?.[0].status).toBe('error');

    const forkedTask = result.current.state.tasks.find(
      (t) => t.session_id === forked.id && t.title === '进行中任务',
    )!;
    expect(forkedTask.status).toBe('pending');

    const forkedStep = result.current.state.steps.find(
      (s) => s.session_id === forked.id && s.title === '执行中步骤',
    )!;
    expect(forkedStep.status).toBe('pending');

    const forkedFile = result.current.state.files.find(
      (f) => f.session_id === forked.id && f.path === 'docs/forked.md',
    )!;
    expect(forkedFile.id).not.toBe(sourceFile.id);
    const forkedVersions = (result.current.state.file_versions ?? []).filter(
      (v) => v.file_id === forkedFile.id,
    );
    expect(forkedVersions.length).toBeGreaterThan(0);
    expect(forkedVersions[0].session_id).toBe(forked.id);
  });
});

describe('workspace Task 6 remote actions', () => {
  const remoteProject: Project = {
    id: 'prj_remote',
    name: '远端项目',
    description: '',
    instructions: '初始规范',
    created_at: ts,
    updated_at: ts,
  };
  const remoteSession: Session = {
    id: 'ses_remote',
    project_id: remoteProject.id,
    title: '远端会话',
    status: 'done',
    created_at: ts,
    updated_at: ts,
  };
  const remoteFile: FileArtifact = {
    id: 'fil_remote_1',
    session_id: remoteSession.id,
    name: 'a.md',
    path: 'docs/a.md',
    language: 'markdown',
    size_bytes: 1,
    summary: '',
    content: '#',
    status: 'done',
    created_at: ts,
  };

  interface RemoteState {
    projects: Project[];
    sessions: Session[];
    files: FileArtifact[];
    forkStatus?: number;
    createFileStatus?: number;
  }

  function mockBackend(initial: Partial<RemoteState> = {}) {
    const state: RemoteState = {
      projects: initial.projects ?? [remoteProject],
      sessions: initial.sessions ?? [remoteSession],
      files: initial.files ?? [remoteFile],
      forkStatus: initial.forkStatus,
      createFileStatus: initial.createFileStatus,
    };
    const calls: Array<{ method: string; path: string; body?: unknown }> = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      const method = (init?.method ?? 'GET').toUpperCase();
      const path = url.pathname;
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ method, path, body });
      if (path === '/api/health') return json({ status: 'ok' });
      if (path === '/api/projects' && method === 'GET') return json(state.projects);
      if (path === '/api/sessions' && method === 'GET') return json(state.sessions);
      if (path === '/api/sessions/ses_remote/messages') return json([]);
      if (path === '/api/sessions/ses_remote/tasks') return json([]);
      if (path === '/api/sessions/ses_remote/steps') return json([]);
      if (path === '/api/sessions/ses_remote/runs') return json([]);
      if (path === '/api/sessions/ses_remote/files' && method === 'GET') return json(state.files);
      if (path.startsWith('/api/projects/') && method === 'PATCH') {
        return json({ ...remoteProject, ...(body as Partial<Project>) });
      }
      if (path === '/api/sessions/ses_remote/fork' && method === 'POST') {
        if (state.forkStatus && state.forkStatus >= 400) {
          return json({ error: { code: 'conflict', message: '分叉被拒绝' } }, state.forkStatus);
        }
        const created: Session = {
          id: 'ses_forked',
          project_id: remoteSession.project_id,
          title: `${remoteSession.title} (副本)`,
          status: 'idle',
          created_at: ts,
          updated_at: ts,
        };
        state.sessions = [created, ...state.sessions];
        return json(created, 201);
      }
      if (path === '/api/sessions/ses_remote/files' && method === 'POST') {
        if (state.createFileStatus && state.createFileStatus >= 400) {
          return json(
            { error: { code: 'unavailable', message: '服务暂不可用' } },
            state.createFileStatus,
          );
        }
        const created: FileArtifact = {
          id: 'fil_created',
          session_id: remoteSession.id,
          name: String((body as { name?: string })?.name ?? 'b.md'),
          path: String((body as { path?: string })?.path ?? 'docs/b.md'),
          language: 'markdown',
          size_bytes: 0,
          summary: '',
          content: String((body as { content?: string })?.content ?? ''),
          status: 'done',
          created_at: ts,
        };
        state.files = [...state.files, created];
        return json(created, 201);
      }
      if (path === '/api/files/fil_remote_1/rename' && method === 'POST') {
        const input = body as { name?: string; path?: string };
        const updated: FileArtifact = {
          ...remoteFile,
          name: input.name ?? 'b.md',
          path: input.path ?? 'docs/b.md',
        };
        state.files = state.files.map((f) => (f.id === updated.id ? updated : f));
        return json(updated);
      }
      if (path === '/api/files/fil_remote_1' && method === 'DELETE') {
        state.files = state.files.filter((f) => f.id !== 'fil_remote_1');
        return new Response(null, { status: 204 });
      }
      if (path === '/api/sessions/ses_remote/exec-policy') {
        return json({
          session_id: 'ses_remote',
          policy: method === 'PUT' ? (body as { policy: string }).policy : 'auto',
        });
      }
      return json({ error: { code: 'not_found', message: `unhandled ${method} ${path}` } }, 404);
    });
    return { state, calls };
  }

  beforeEach(() => {
    resetRemoteState();
    vi.stubEnv('VITE_AGUI_ENDPOINT', 'http://127.0.0.1:8080/api/ag-ui');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    resetRemoteState();
  });

  it('creates, renames and deletes files through remote endpoints', async () => {
    const backend = mockBackend();
    const { result } = renderHook(() => useWorkspace(), { wrapper });
    await waitFor(() => expect(result.current.remoteLoading).toBe(false));

    let created!: FileArtifact;
    await act(async () => {
      created = await result.current.createFile('ses_remote', {
        path: 'docs/b.md',
        content: '# b',
      });
    });
    expect(created.id).toBe('fil_created');
    expect(result.current.state.files.some((f) => f.id === 'fil_created')).toBe(true);
    expect(
      backend.calls.some(
        (c) =>
          c.method === 'POST' &&
          c.path === '/api/sessions/ses_remote/files' &&
          (c.body as { path?: string })?.path === 'docs/b.md',
      ),
    ).toBe(true);

    await act(async () => {
      const renamed = await result.current.renameFile('fil_remote_1', { path: 'docs/b.md' });
      expect(renamed.path).toBe('docs/b.md');
    });
    expect(
      result.current.state.files.find((f) => f.id === 'fil_remote_1')?.path,
    ).toBe('docs/b.md');

    await act(async () => {
      await result.current.deleteFile('fil_remote_1');
    });
    expect(result.current.state.files.some((f) => f.id === 'fil_remote_1')).toBe(false);
    expect(
      backend.calls.some((c) => c.method === 'DELETE' && c.path === '/api/files/fil_remote_1'),
    ).toBe(true);
  });

  it('rejects duplicate remote file paths locally without sending a create request', async () => {
    const backend = mockBackend();
    const { result } = renderHook(() => useWorkspace(), { wrapper });
    await waitFor(() => expect(result.current.remoteLoading).toBe(false));

    await act(async () => {
      await result.current.createFile('ses_remote', { path: 'docs/remote-new.md' });
    });
    const postsBefore = backend.calls.filter(
      (c) => c.method === 'POST' && c.path === '/api/sessions/ses_remote/files',
    ).length;
    await expect(
      result.current.createFile('ses_remote', { path: 'docs/remote-new.md' }),
    ).rejects.toThrow('文件路径已存在');
    expect(
      backend.calls.filter(
        (c) => c.method === 'POST' && c.path === '/api/sessions/ses_remote/files',
      ).length,
    ).toBe(postsBefore);
  });

  it('propagates business rejection (503) without falling back to a local file', async () => {
    mockBackend({ createFileStatus: 503 });
    const { result } = renderHook(() => useWorkspace(), { wrapper });
    await waitFor(() => expect(result.current.remoteLoading).toBe(false));

    await expect(
      result.current.createFile('ses_remote', { path: 'docs/rejected.md' }),
    ).rejects.toThrow('服务暂不可用');
    // 不回退本地 mock：状态中不存在该文件，也不标记后端降级。
    expect(result.current.state.files.some((f) => f.path === 'docs/rejected.md')).toBe(false);
    expect(result.current.remoteFallback).toBeNull();
  });

  it('forks a remote session, adds it to sessions and switches active session', async () => {
    const backend = mockBackend();
    const { result } = renderHook(() => useWorkspace(), { wrapper });
    await waitFor(() => expect(result.current.remoteLoading).toBe(false));

    let forked!: Session;
    await act(async () => {
      forked = await result.current.forkSession('ses_remote');
    });
    expect(forked.id).toBe('ses_forked');
    expect(result.current.state.sessions.some((s) => s.id === 'ses_forked')).toBe(true);
    expect(result.current.state.active_session_id).toBe('ses_forked');
    expect(
      backend.calls.some(
        (c) =>
          c.method === 'POST' && c.path === '/api/sessions/ses_remote/fork',
      ),
    ).toBe(true);
  });

  it('does not fall back to a local session when remote fork is rejected with 429', async () => {
    mockBackend({ forkStatus: 429 });
    const { result } = renderHook(() => useWorkspace(), { wrapper });
    await waitFor(() => expect(result.current.remoteLoading).toBe(false));

    const before = result.current.state.sessions.length;
    await expect(result.current.forkSession('ses_remote')).rejects.toThrow('分叉被拒绝');
    expect(result.current.state.sessions).toHaveLength(before);
    expect(result.current.state.sessions.some((s) => s.title.includes('副本'))).toBe(false);
  });

  it('updates project instructions through PATCH and syncs the response', async () => {
    const backend = mockBackend();
    const { result } = renderHook(() => useWorkspace(), { wrapper });
    await waitFor(() => expect(result.current.remoteLoading).toBe(false));

    act(() => {
      result.current.updateProject('prj_remote', { instructions: '新规范' });
    });
    await waitFor(() =>
      expect(
        result.current.state.projects.find((p) => p.id === 'prj_remote')?.instructions,
      ).toBe('新规范'),
    );
    await act(async () => {
      await result.current.waitForRemoteWrites();
    });
    const patch = backend.calls.find(
      (c) => c.method === 'PATCH' && c.path === '/api/projects/prj_remote',
    );
    expect(patch?.body).toMatchObject({ instructions: '新规范' });
  });

  it('reads and writes exec policy through the workspace actions', async () => {
    const backend = mockBackend();
    const { result } = renderHook(() => useWorkspace(), { wrapper });
    await waitFor(() => expect(result.current.remoteLoading).toBe(false));

    await expect(result.current.getExecPolicy('ses_remote')).resolves.toBe('auto');
    await expect(result.current.setExecPolicy('ses_remote', 'ask')).resolves.toBe('ask');
    const put = backend.calls.find(
      (c) => c.method === 'PUT' && c.path === '/api/sessions/ses_remote/exec-policy',
    );
    expect(put?.body).toEqual({ policy: 'ask' });
  });
});
