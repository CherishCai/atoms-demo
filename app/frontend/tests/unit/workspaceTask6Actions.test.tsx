import { jsonResponse as json } from '../helpers/http';
import { act, renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WorkspaceProvider, useWorkspace } from '@/lib/workspace';
import { MAX_LOCAL_FILE_VERSIONS } from '@/lib/workspace/fileVersions';
import { runKeyOfStep } from '@/lib/demoEngine';
import { resetRemoteState } from '@/lib/remoteData';
import { setupRemoteTestEnv, teardownRemoteTestEnv } from '../helpers/remote';
import type { FileArtifact, Project, Session } from '@/lib/types';

const wrapper = ({ children }: { children: ReactNode }) => (
  <WorkspaceProvider>{children}</WorkspaceProvider>
);

const ts = '2026-01-01T00:00:00.000Z';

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
          run_ref: 'run_source',
          task_ref: 'tsk_inflight',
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
        type: 'message_start',
        message: {
          id: 'msg_assignment',
          session_id: 'ses_demo',
          seq: 1000,
          role: 'agent',
          agent_id: 'lead',
          content: '',
          status: 'done',
          kind: 'assignment',
          assignment: {
            from: 'lead',
            to: 'coder',
            title: '进行中任务',
            task_ref: 'tsk_inflight',
            status: 'accepted',
          },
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
    expect(forkedMessage.question?.answers).toEqual([]);
    expect(forkedMessage.tools?.[0].status).toBe('error');
    // 运行记录不随会话复制：副本消息清空 run_ref。
    expect(forkedMessage.run_ref).toBeUndefined();

    const forkedTask = result.current.state.tasks.find(
      (t) => t.session_id === forked.id && t.title === '进行中任务',
    )!;
    expect(forkedTask.status).toBe('pending');
    expect(forkedMessage.task_ref).toBe(forkedTask.id);

    // 指派卡片的 task_ref 按任务 id 重映射到副本任务（不再指向源任务）。
    const forkedAssignment = result.current.state.messages.find(
      (m) =>
        m.session_id === forked.id &&
        m.kind === 'assignment' &&
        m.assignment?.title === '进行中任务',
    )!;
    expect(forkedAssignment.assignment?.task_ref).toBe(forkedTask.id);
    expect(forkedAssignment.assignment?.task_ref).not.toBe('tsk_inflight');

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
    expect(forkedVersions.every((v) => v.session_id === forked.id)).toBe(true);
    // 与后端一致：分叉为每个副本文件追加一条 `fork` 初始版本。
    const forkVersions = forkedVersions.filter((v) => v.source === 'fork');
    expect(forkVersions).toHaveLength(1);
    expect(forkVersions[0].content).toBe('# v1\n');
    expect(forkVersions[0].version).toBe(
      Math.max(...forkedVersions.filter((v) => v.source !== 'fork').map((v) => v.version)) + 1,
    );
  });

  it('generates forked task/step ids following the run convention so resume matches copied tasks', async () => {
    const { result } = renderHook(() => useWorkspace(), { wrapper });
    let forked!: Session;
    await act(async () => {
      forked = await result.current.forkSession('ses_demo');
    });
    const copiedTasks = result.current.state.tasks.filter((t) => t.session_id === forked.id);
    const copiedSteps = result.current.state.steps.filter((s) => s.session_id === forked.id);
    expect(copiedTasks.length).toBeGreaterThan(0);
    expect(copiedSteps.length).toBeGreaterThan(0);
    const runKey = runKeyOfStep(copiedSteps[0]!);
    expect(runKey).not.toBe('');
    for (const step of copiedSteps) {
      expect(step.id).toMatch(/^stp_.+_[^_]+$/);
      expect(runKeyOfStep(step)).toBe(runKey);
    }
    for (const task of copiedTasks) {
      expect(task.id).toMatch(new RegExp(`^tsk_${runKey}_\\d+$`));
      expect(task.id.startsWith(`tsk_${runKey}_`)).toBe(true);
    }
    // 副本任务 id 不再与源会话任务冲突。
    const sourceTaskIds = new Set(
      result.current.state.tasks.filter((t) => t.session_id === 'ses_demo').map((t) => t.id),
    );
    expect(copiedTasks.every((t) => !sourceTaskIds.has(t.id))).toBe(true);
  });

  it('caps forked file versions at MAX_LOCAL_FILE_VERSIONS per file', async () => {
    const { result } = renderHook(() => useWorkspace(), { wrapper });
    await act(async () => {
      await result.current.createFile('ses_demo', { path: 'docs/many.md', content: '# v1\n' });
    });
    const sourceFile = result.current.state.files.find(
      (f) => f.session_id === 'ses_demo' && f.path === 'docs/many.md',
    )!;
    for (let version = 2; version <= MAX_LOCAL_FILE_VERSIONS; version += 1) {
      await act(async () => {
        await result.current.saveFileContent(sourceFile.id, `# v${version}\n`);
      });
    }
    const sourceVersions = (result.current.state.file_versions ?? []).filter(
      (v) => v.file_id === sourceFile.id,
    );
    expect(sourceVersions).toHaveLength(MAX_LOCAL_FILE_VERSIONS);

    let forked!: Session;
    await act(async () => {
      forked = await result.current.forkSession('ses_demo');
    });
    const forkedFile = result.current.state.files.find(
      (f) => f.session_id === forked.id && f.path === 'docs/many.md',
    )!;
    const forkedVersions = (result.current.state.file_versions ?? []).filter(
      (v) => v.file_id === forkedFile.id,
    );
    expect(forkedVersions).toHaveLength(MAX_LOCAL_FILE_VERSIONS);
    const forkVersion = forkedVersions.find((v) => v.source === 'fork');
    expect(forkVersion).toBeTruthy();
    expect(forkVersion?.version).toBe(MAX_LOCAL_FILE_VERSIONS + 1);
    expect(forkedVersions.some((v) => v.version === 1)).toBe(false);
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
    filePatchStatus?: number;
    writePolicyStatus?: number;
  }

  function mockBackend(initial: Partial<RemoteState> = {}) {
    const state: RemoteState = {
      projects: initial.projects ?? [remoteProject],
      sessions: initial.sessions ?? [remoteSession],
      files: initial.files ?? [remoteFile],
      forkStatus: initial.forkStatus,
      createFileStatus: initial.createFileStatus,
      filePatchStatus: initial.filePatchStatus,
      writePolicyStatus: initial.writePolicyStatus,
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
      if (path === '/api/files/fil_remote_1' && method === 'PATCH') {
        if (state.filePatchStatus && state.filePatchStatus >= 400) {
          return json(
            { error: { code: 'rejected', message: `保存被拒绝 ${state.filePatchStatus}` } },
            state.filePatchStatus,
          );
        }
        const content = String((body as { content?: string })?.content ?? '');
        const updated = { ...remoteFile, content, size_bytes: content.length };
        state.files = state.files.map((f) => (f.id === updated.id ? updated : f));
        return json({
          file: updated,
          version: {
            id: 'filv_fil_remote_1_2',
            file_id: updated.id,
            version: 2,
            size_bytes: content.length,
            source: 'user',
            summary: '手动编辑保存',
            created_at: ts,
          },
        });
      }
      if (path === '/api/sessions/ses_remote/write-policy') {
        if (state.writePolicyStatus && state.writePolicyStatus >= 400) {
          return json(
            { error: { code: 'rejected', message: `策略被拒绝 ${state.writePolicyStatus}` } },
            state.writePolicyStatus,
          );
        }
        return json({
          session_id: 'ses_remote',
          policy: method === 'PUT' ? (body as { policy: string }).policy : 'auto',
        });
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
    setupRemoteTestEnv();
  });

  afterEach(() => {
    teardownRemoteTestEnv();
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

  it('rejects file mutations while the remote backend is degraded instead of mutating local only', async () => {
    mockBackend();
    const { result } = renderHook(() => useWorkspace(), { wrapper });
    await waitFor(() => expect(result.current.remoteLoading).toBe(false));
    const filesBefore = result.current.state.files;

    act(() => {
      result.current.notifyRemoteFallback('后端不可用');
    });
    await expect(
      result.current.createFile('ses_remote', { path: 'docs/offline.md' }),
    ).rejects.toThrow('后端暂不可用');
    await expect(
      result.current.renameFile('fil_remote_1', { name: 'b.md' }),
    ).rejects.toThrow('后端暂不可用');
    await expect(result.current.deleteFile('fil_remote_1')).rejects.toThrow('后端暂不可用');
    await expect(
      result.current.saveFileContent('fil_remote_1', 'changed'),
    ).rejects.toThrow('后端暂不可用');
    await expect(
      result.current.rollbackFileVersion('fil_remote_1', 1),
    ).rejects.toThrow('后端暂不可用');
    // 不把离线修改写入本地乐观状态，避免恢复后被远端快照覆盖丢失。
    expect(result.current.state.files).toEqual(filesBefore);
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

  it.each([503, 429])(
    'does not degrade on HTTP %i file save / write policy business rejections',
    async (status) => {
      mockBackend({ filePatchStatus: status, writePolicyStatus: status });
      const { result } = renderHook(() => useWorkspace(), { wrapper });
      await waitFor(() => expect(result.current.remoteLoading).toBe(false));

      await act(async () => {
        await expect(result.current.saveFileContent('fil_remote_1', 'new')).rejects.toThrow();
      });
      await expect(result.current.getWritePolicy('ses_remote')).resolves.toBe('auto');
      await expect(result.current.setWritePolicy('ses_remote', 'ask')).rejects.toThrow();
      expect(result.current.remoteFallback).toBeNull();
      expect(result.current.remoteFallbackTitle).toBeNull();
    },
  );

  it('degrades on HTTP 500 file save / write policy failures and shows the auth prompt on 401', async () => {
    const backend500 = mockBackend({ filePatchStatus: 500, writePolicyStatus: 500 });
    const first = renderHook(() => useWorkspace(), { wrapper });
    await waitFor(() => expect(first.result.current.remoteLoading).toBe(false));
    await act(async () => {
      await expect(first.result.current.saveFileContent('fil_remote_1', 'new')).rejects.toThrow();
    });
    await waitFor(() => expect(first.result.current.remoteFallback).not.toBeNull());
    expect(backend500.calls.some((c) => c.method === 'PATCH')).toBe(true);
    first.unmount();

    vi.restoreAllMocks();
    resetRemoteState();
    mockBackend({ filePatchStatus: 401, writePolicyStatus: 401 });
    const second = renderHook(() => useWorkspace(), { wrapper });
    await waitFor(() => expect(second.result.current.remoteLoading).toBe(false));
    await act(async () => {
      await expect(
        second.result.current.setWritePolicy('ses_remote', 'ask'),
      ).rejects.toThrow();
    });
    await waitFor(() =>
      expect(second.result.current.remoteFallbackTitle).toBe('需要访问令牌'),
    );
    expect(second.result.current.remoteFallback).not.toBeNull();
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
