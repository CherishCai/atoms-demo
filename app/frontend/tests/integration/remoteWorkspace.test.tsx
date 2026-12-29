import { act, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';
import { WorkspaceProvider, isFileContentPending, useWorkspace } from '@/lib/workspace';
import { WRITE_RETRY_BASE_MS } from '@/lib/workspace/remoteSync';
import { remoteOperational, resetRemoteState } from '@/lib/remoteData';
import SessionPage from '@/pages/SessionPage';
import { ComingSoonProvider } from '@/components/common/ComingSoon';
import type {
  FileArtifact,
  Message,
  ProcessStep,
  Project,
  RunRecord,
  Session,
  Task,
} from '@/lib/types';

const ENDPOINT = 'http://127.0.0.1:8080/api/ag-ui';
const ts = '2026-01-01T00:00:00.000Z';

const project: Project = {
  id: 'prj_remote',
  name: '远端项目',
  description: '来自后端',
  instructions: '',
  created_at: ts,
  updated_at: ts,
};

const session: Session = {
  id: 'ses_remote',
  project_id: 'prj_remote',
  title: '远端会话标题',
  status: 'done',
  created_at: ts,
  updated_at: ts,
};

const message: Message = {
  id: 'msg_remote_1',
  session_id: 'ses_remote',
  seq: 1,
  role: 'user',
  content: '远端历史消息',
  status: 'done',
  created_at: ts,
};

const task: Task = {
  id: 'tsk_remote_1',
  session_id: 'ses_remote',
  seq: 1,
  title: '远端调研任务',
  description: '',
  assignee_agent_id: 'research',
  status: 'done',
  created_at: ts,
  updated_at: ts,
};

const file: FileArtifact = {
  id: 'fil_remote_1',
  session_id: 'ses_remote',
  name: '远端报告.md',
  path: 'docs/远端报告.md',
  language: 'markdown',
  size_bytes: 10,
  summary: '远端文件',
  content: '# 远端报告',
  status: 'done',
  created_at: ts,
};

const step: ProcessStep = {
  id: 'stp_run_remote_1_decompose',
  session_id: 'ses_remote',
  seq: 1,
  key: 'decompose',
  title: '主控拆解',
  detail: '',
  agent_id: 'lead',
  status: 'done',
  created_at: ts,
  updated_at: ts,
};

const run: RunRecord = {
  id: 'run_remote_1',
  session_id: 'ses_remote',
  command: 'ls',
  status: 'success',
  output: 'docs/远端报告.md\n',
  exit_code: 0,
  runtime: 'simulated',
  created_at: ts,
  finished_at: ts,
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

interface BackendState {
  projects: Project[];
  sessions: Session[];
  healthy: boolean;
  filePatchStatus?: number;
  writeFailures: Array<{
    method: string;
    path: string | RegExp;
    status: number;
    message?: string;
    remaining?: number;
  }>;
}

/** Minimal in-memory REST backend mirroring rust-backend routes. */
function mockBackend(initial: Partial<BackendState> = {}) {
  const state: BackendState = {
    projects: initial.projects ?? [],
    sessions: initial.sessions ?? [],
    healthy: initial.healthy ?? true,
    filePatchStatus: initial.filePatchStatus,
    writeFailures: initial.writeFailures?.map((item) => ({ ...item })) ?? [],
  };
  const calls: Array<{ method: string; path: string; body?: unknown }> = [];
  const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = new URL(String(input));
    const method = (init?.method ?? 'GET').toUpperCase();
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    const path = url.pathname;
    calls.push({ method, path, body });

    if (path === '/api/health') {
      return state.healthy
        ? json({ status: 'ok', service: 'multiagent-backend' })
        : json({ error: { code: 'internal_error', message: 'down' } }, 500);
    }
    const failure = state.writeFailures.find(
      (item) =>
        item.method === method &&
        (typeof item.path === 'string' ? item.path === path : item.path.test(path)) &&
        (item.remaining === undefined || item.remaining > 0),
    );
    if (failure) {
      if (failure.remaining !== undefined) failure.remaining -= 1;
      const code =
        failure.status === 409 ? 'conflict' : failure.status === 404 ? 'not_found' : 'internal_error';
      return json(
        { error: { code, message: failure.message ?? `mock ${failure.status}` } },
        failure.status,
      );
    }
    if (path === '/api/projects' && method === 'GET') return json(state.projects);
    if (path === '/api/projects' && method === 'POST') {
      const created: Project = {
        id: (body?.id as string) ?? 'prj_generated',
        name: body?.name as string,
        description: (body?.description as string) ?? '',
        instructions: '',
        created_at: ts,
        updated_at: ts,
      };
      state.projects = [created, ...state.projects];
      return json(created, 201);
    }
    if (path.startsWith('/api/projects/') && method === 'PATCH') {
      const id = path.split('/').pop()!;
      const current = state.projects.find((p) => p.id === id);
      if (!current) {
        return json({ error: { code: 'not_found', message: '项目不存在' } }, 404);
      }
      const updated = { ...current, ...(body as Partial<Project>) };
      state.projects = state.projects.map((p) => (p.id === id ? updated : p));
      return json(updated);
    }
    if (path.startsWith('/api/projects/') && method === 'DELETE') {
      const id = path.split('/').pop()!;
      if (!state.projects.some((p) => p.id === id)) {
        return json({ error: { code: 'not_found', message: '项目不存在' } }, 404);
      }
      state.projects = state.projects.filter((p) => p.id !== id);
      state.sessions = state.sessions.filter((s) => s.project_id !== id);
      return new Response(null, { status: 204 });
    }
    if (path === '/api/sessions' && method === 'GET') return json(state.sessions);
    if (path === '/api/sessions' && method === 'POST') {
      const created: Session = {
        id: (body?.id as string) ?? 'ses_generated',
        project_id: body?.project_id as string,
        title: (body?.title as string) ?? '新的协作会话',
        status: 'idle',
        created_at: ts,
        updated_at: ts,
      };
      state.sessions = [created, ...state.sessions];
      return json(created, 201);
    }
    if (path.startsWith('/api/sessions/') && method === 'PATCH') {
      const id = path.split('/').pop()!;
      const current = state.sessions.find((s) => s.id === id);
      if (!current) {
        return json({ error: { code: 'not_found', message: '会话不存在' } }, 404);
      }
      const updated = { ...current, ...(body as Partial<Session>) };
      state.sessions = state.sessions.map((s) => (s.id === id ? updated : s));
      return json(updated);
    }
    if (path.startsWith('/api/sessions/') && method === 'DELETE') {
      const id = path.split('/').pop()!;
      if (!state.sessions.some((s) => s.id === id)) {
        return json({ error: { code: 'not_found', message: '会话不存在' } }, 404);
      }
      state.sessions = state.sessions.filter((s) => s.id !== id);
      return new Response(null, { status: 204 });
    }
    if (path === '/api/sessions/ses_remote/messages') return json([message]);
    if (path === '/api/sessions/ses_remote/tasks') return json([task]);
    if (path === '/api/sessions/ses_remote/files') {
      const isMeta = url.searchParams.get('meta') === '1';
      return json(isMeta ? [{ ...file, content: '' }] : [file]);
    }
    if (path.startsWith('/api/files/') && method === 'GET') {
      const id = path.split('/').pop()!;
      return json({ ...file, id });
    }
    if (path.startsWith('/api/files/') && method === 'PATCH') {
      const status = state.filePatchStatus ?? 200;
      if (status >= 400) {
        return json(
          {
            error: {
              code: status === 409 ? 'conflict' : 'bad_request',
              message: status === 409 ? '文件正在生成中' : '业务校验失败',
            },
          },
          status,
        );
      }
      const id = path.split('/').pop()!;
      const content = String(body?.content ?? '');
      const updated: FileArtifact = {
        ...file,
        id,
        content,
        size_bytes: new TextEncoder().encode(content).length,
        status: 'done',
      };
      return json({
        file: updated,
        version: {
          id: 'filv_saved_2',
          file_id: id,
          version: 2,
          size_bytes: updated.size_bytes,
          source: 'user',
          summary: '手动编辑保存',
          created_at: ts,
        },
      });
    }
    if (path === '/api/sessions/ses_remote/steps') return json([step]);
    if (path === '/api/sessions/ses_remote/runs') return json([run]);
    if (path.endsWith('/messages') || path.endsWith('/tasks') || path.endsWith('/files')) {
      return json([]);
    }
    if (path.endsWith('/steps') || path.endsWith('/runs')) return json([]);
    return json({ error: { code: 'not_found', message: `unhandled ${method} ${path}` } }, 404);
  });
  return { state, calls, spy };
}

const wrapper = ({ children }: { children: ReactNode }) => (
  <WorkspaceProvider>{children}</WorkspaceProvider>
);

describe('remote workspace data layer', () => {
  beforeEach(() => {
    resetRemoteState();
    vi.stubEnv('VITE_AGUI_ENDPOINT', ENDPOINT);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    resetRemoteState();
  });

  it('hydrates projects and sessions from the backend on mount while keeping local demo entities', async () => {
    const { state } = mockBackend({ projects: [project], sessions: [session] });
    const { result } = renderHook(() => useWorkspace(), { wrapper });

    await waitFor(() => expect(result.current.remoteLoading).toBe(false));
    // 远端与本地项目/会话按 id 合并：远端数据加入，本地演示会话及数据不被清空。
    expect(result.current.state.projects.map((p) => p.id)).toEqual(
      expect.arrayContaining([project.id, 'prj_demo']),
    );
    expect(result.current.state.sessions.map((s) => s.id)).toEqual(
      expect.arrayContaining([session.id, 'ses_demo']),
    );
    expect(result.current.state.projects.find((p) => p.id === project.id)).toEqual({
      ...project,
      origin: 'remote',
    });
    expect(result.current.state.sessions.find((s) => s.id === session.id)).toEqual({
      ...session,
      origin: 'remote',
    });
    expect(result.current.state.messages.some((m) => m.session_id === 'ses_demo')).toBe(true);
    expect(
      result.current.state.projects.some((p) => p.id === result.current.state.active_project_id),
    ).toBe(true);
    expect(result.current.remoteFallback).toBeNull();
    expect(state.projects).toHaveLength(1);
  });

  it('queues writes during degradation and replays them in order after recovery', async () => {
    const backend = mockBackend({ healthy: false });
    const { result } = renderHook(() => useWorkspace(), { wrapper });

    await waitFor(() => expect(result.current.remoteLoading).toBe(false));
    expect(result.current.remoteFallback).toBeTruthy();

    let projectId = '';
    let sessionId = '';
    act(() => {
      const createdProject = result.current.createProject('离线创建的项目', '恢复后补发');
      projectId = createdProject.id;
      const createdSession = result.current.createSession(createdProject.id, '离线会话', 'idle');
      sessionId = createdSession.id;
    });
    // 降级期不发写请求，只入队。
    expect(backend.calls.some((c) => c.method === 'POST' && c.path === '/api/projects')).toBe(false);
    expect(backend.calls.some((c) => c.method === 'POST' && c.path === '/api/sessions')).toBe(false);
    expect(backend.state.projects.some((p) => p.id === projectId)).toBe(false);

    backend.state.healthy = true;
    await act(async () => {
      await result.current.refreshRemoteWorkspace();
    });

    expect(backend.state.projects.some((p) => p.id === projectId)).toBe(true);
    expect(backend.state.sessions.some((s) => s.id === sessionId)).toBe(true);
    const posts = backend.calls.filter(
      (c) =>
        c.method === 'POST' &&
        (c.path === '/api/projects' || c.path === '/api/sessions') &&
        c.body !== undefined &&
        (c.body as { id?: string }).id &&
        ((c.body as { id?: string }).id === projectId || (c.body as { id?: string }).id === sessionId),
    );
    expect(posts.map((c) => c.path)).toEqual(['/api/projects', '/api/sessions']);
    expect(result.current.remoteFallback).toBeNull();

    // 队列补发后清空：再次刷新不会重复 POST。
    await act(async () => {
      await result.current.refreshRemoteWorkspace();
    });
    expect(
      backend.calls.filter(
        (c) =>
          c.method === 'POST' &&
          c.path === '/api/projects' &&
          (c.body as { id?: string } | undefined)?.id === projectId,
      ),
    ).toHaveLength(1);
  });

  it('auto-replays queued writes after the backend recovers without manual refresh', async () => {
    const backend = mockBackend({ healthy: false });
    const { result } = renderHook(() => useWorkspace(), { wrapper });

    await waitFor(() => expect(result.current.remoteLoading).toBe(false));
    expect(result.current.remoteFallback).toBeTruthy();

    vi.useFakeTimers();
    let projectId = '';
    let sessionId = '';
    act(() => {
      const createdProject = result.current.createProject('自动补发项目', '恢复后自动补发');
      projectId = createdProject.id;
      const createdSession = result.current.createSession(createdProject.id, '自动补发会话', 'idle');
      sessionId = createdSession.id;
    });
    expect(backend.calls.some((c) => c.method === 'POST')).toBe(false);
    expect(result.current.state.projects.some((p) => p.id === projectId)).toBe(true);
    expect(result.current.state.sessions.some((s) => s.id === sessionId)).toBe(true);

    backend.state.healthy = true;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(WRITE_RETRY_BASE_MS);
    });

    expect(backend.state.projects.some((p) => p.id === projectId)).toBe(true);
    expect(backend.state.sessions.some((s) => s.id === sessionId)).toBe(true);
    // 自动补发与恢复水合后，本地乐观创建的项目/会话仍然保留。
    expect(result.current.state.projects.some((p) => p.id === projectId)).toBe(true);
    expect(result.current.state.sessions.some((s) => s.id === sessionId)).toBe(true);
    expect(result.current.remoteFallback).toBeNull();
    const posts = backend.calls.filter(
      (c) =>
        c.method === 'POST' &&
        (c.path === '/api/projects' || c.path === '/api/sessions') &&
        ((c.body as { id?: string } | undefined)?.id === projectId ||
          (c.body as { id?: string } | undefined)?.id === sessionId),
    );
    expect(posts.map((c) => c.path)).toEqual(['/api/projects', '/api/sessions']);

    // 成功后自动重试定时器已清理：继续推进时间不会重复补发。
    await act(async () => {
      await vi.advanceTimersByTimeAsync(WRITE_RETRY_BASE_MS * 8);
    });
    expect(
      backend.calls.filter(
        (c) =>
          c.method === 'POST' &&
          (c.path === '/api/projects' || c.path === '/api/sessions') &&
          ((c.body as { id?: string } | undefined)?.id === projectId ||
            (c.body as { id?: string } | undefined)?.id === sessionId),
      ),
    ).toHaveLength(2);
  });

  it('keeps local seed state and notifies fallback when the backend is unreachable', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockRejectedValue(new TypeError('Failed to fetch'));
    const { result } = renderHook(() => useWorkspace(), { wrapper });

    await waitFor(() => expect(result.current.remoteLoading).toBe(false));
    expect(result.current.remoteFallback).toBe('Failed to fetch');
    // The local seed workspace stays intact and usable.
    expect(result.current.state.projects[0].id).toBe('prj_demo');
    expect(result.current.state.sessions[0].id).toBe('ses_demo');

    // While degraded, writes stay local and do not hit the network again.
    const callsBefore = fetchSpy.mock.calls.length;
    act(() => {
      result.current.createProject('离线项目', '');
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(fetchSpy.mock.calls.length).toBe(callsBefore);
    expect(result.current.state.projects.some((p) => p.name === '离线项目')).toBe(true);

    act(() => result.current.dismissRemoteFallback());
    expect(result.current.remoteFallback).toBeNull();
  });

  it('writes new projects and sessions to the backend and keeps ids aligned', async () => {
    const backend = mockBackend();
    const { result } = renderHook(() => useWorkspace(), { wrapper });
    await waitFor(() => expect(result.current.remoteLoading).toBe(false));

    let createdProjectId = '';
    let createdSessionId = '';
    act(() => {
      const created = result.current.createProject('远端创建的项目', '说明');
      createdProjectId = created.id;
      const createdSession = result.current.createSession(created.id, '新的协作会话', 'idle');
      createdSessionId = createdSession.id;
    });

    await waitFor(() => {
      expect(backend.state.sessions.some((s) => s.id === createdSessionId)).toBe(true);
    });
    expect(backend.state.projects.some((p) => p.id === createdProjectId)).toBe(true);

    const postProject = backend.calls.find(
      (c) => c.method === 'POST' && c.path === '/api/projects',
    );
    expect(postProject?.body).toMatchObject({
      id: createdProjectId,
      name: '远端创建的项目',
      description: '说明',
    });
    const postSession = backend.calls.find(
      (c) => c.method === 'POST' && c.path === '/api/sessions',
    );
    expect(postSession?.body).toMatchObject({
      id: createdSessionId,
      project_id: createdProjectId,
    });

    // Deleting the project is also mirrored to the backend.
    act(() => result.current.deleteProject(createdProjectId));
    await waitFor(() => {
      expect(backend.state.projects.some((p) => p.id === createdProjectId)).toBe(false);
    });
  });

  it('restores messages, tasks, files, steps and runs for a session after reload', async () => {
    mockBackend({ projects: [project], sessions: [session] });
    const { result } = renderHook(() => useWorkspace(), { wrapper });
    await waitFor(() => expect(result.current.remoteLoading).toBe(false));

    await act(async () => {
      await result.current.refreshSession(session.id);
    });

    expect(result.current.state.messages.filter((m) => m.session_id === session.id)).toEqual([
      message,
    ]);
    expect(result.current.state.tasks.filter((t) => t.session_id === session.id)).toEqual([task]);
    // meta 模式只返回元数据：正文为空但 size_bytes 等元数据保留。
    expect(result.current.state.files.filter((f) => f.session_id === session.id)).toEqual([
      { ...file, content: '' },
    ]);
    expect(result.current.state.steps.filter((s) => s.session_id === session.id)).toEqual([step]);
    expect(result.current.state.runs?.filter((r) => r.session_id === session.id)).toEqual([run]);
  });

  it('reports a fallback when refreshing a session fails with a server error', async () => {
    const backend = mockBackend({ projects: [project], sessions: [session] });
    backend.spy.mockImplementation(async (input, init) => {
      const path = new URL(String(input)).pathname;
      const method = (init?.method ?? 'GET').toUpperCase();
      if (path === '/api/health') return json({ status: 'ok' });
      if (path === '/api/projects') return json([project]);
      if (path === '/api/sessions') return json([session]);
      if (method === 'GET' && path.endsWith('/messages')) {
        return json({ error: { code: 'internal_error', message: 'db down' } }, 500);
      }
      return json([]);
    });
    const { result } = renderHook(() => useWorkspace(), { wrapper });
    await waitFor(() => expect(result.current.remoteLoading).toBe(false));

    await act(async () => {
      await result.current.refreshSession(session.id);
    });
    expect(result.current.remoteFallback).toBe('db down');
  });

  it('replays failed creates on refresh without losing locally created project and session', async () => {
    const backend = mockBackend();
    backend.state.writeFailures.push({
      method: 'POST',
      path: '/api/projects',
      status: 500,
      message: '暂时不可写',
    });
    const { result } = renderHook(() => useWorkspace(), { wrapper });
    await waitFor(() => expect(result.current.remoteLoading).toBe(false));

    let projectId = '';
    let sessionId = '';
    act(() => {
      const createdProject = result.current.createProject('失败后重放项目', '恢复后补发');
      projectId = createdProject.id;
      const createdSession = result.current.createSession(createdProject.id, '失败后重放会话', 'idle');
      sessionId = createdSession.id;
    });
    await waitFor(() => expect(result.current.remoteFallback).toBe('暂时不可写'));
    expect(result.current.state.projects.some((p) => p.id === projectId)).toBe(true);
    expect(result.current.state.sessions.some((s) => s.id === sessionId)).toBe(true);

    backend.state.writeFailures = [];
    await act(async () => {
      await result.current.refreshRemoteWorkspace();
    });

    expect(backend.state.projects.some((p) => p.id === projectId)).toBe(true);
    expect(backend.state.sessions.some((s) => s.id === sessionId)).toBe(true);
    // 恢复水合先重放再拉取远端列表：本地乐观创建的项目/会话不能丢失。
    expect(result.current.state.projects.some((p) => p.id === projectId)).toBe(true);
    expect(result.current.state.sessions.some((s) => s.id === sessionId)).toBe(true);
    expect(result.current.remoteFallback).toBeNull();
  });

  it('replays failed update and delete writes before hydration so local matches remote', async () => {
    const backend = mockBackend({ projects: [project], sessions: [session] });
    backend.state.writeFailures.push({
      method: 'PATCH',
      path: `/api/projects/${project.id}`,
      status: 500,
      message: '写入暂时失败',
    });
    const { result } = renderHook(() => useWorkspace(), { wrapper });
    await waitFor(() => expect(result.current.remoteLoading).toBe(false));

    act(() => result.current.updateProject(project.id, { name: '重放后的项目名' }));
    await waitFor(() => expect(result.current.remoteFallback).toBe('写入暂时失败'));
    act(() => result.current.deleteSession(session.id));
    expect(result.current.state.sessions.some((s) => s.id === session.id)).toBe(false);

    backend.state.writeFailures = [];
    await act(async () => {
      await result.current.refreshRemoteWorkspace();
    });

    expect(backend.state.projects.find((p) => p.id === project.id)?.name).toBe('重放后的项目名');
    expect(backend.state.sessions.some((s) => s.id === session.id)).toBe(false);
    expect(result.current.state.projects.find((p) => p.id === project.id)?.name).toBe(
      '重放后的项目名',
    );
    expect(result.current.state.sessions.some((s) => s.id === session.id)).toBe(false);
    expect(result.current.remoteFallback).toBeNull();
  });

  it('reconciles local optimistic edits with the remote value when an update conflicts (409)', async () => {
    const backend = mockBackend({ projects: [project], sessions: [] });
    backend.state.writeFailures.push({
      method: 'PATCH',
      path: `/api/projects/${project.id}`,
      status: 409,
      message: '项目已被他人修改',
    });
    const { result } = renderHook(() => useWorkspace(), { wrapper });
    await waitFor(() => expect(result.current.remoteLoading).toBe(false));

    act(() => result.current.updateProject(project.id, { name: '本地冲突修改' }));
    expect(result.current.state.projects.find((p) => p.id === project.id)?.name).toBe(
      '本地冲突修改',
    );

    await waitFor(() =>
      expect(result.current.state.projects.find((p) => p.id === project.id)?.name).toBe(
        '远端项目',
      ),
    );
    expect(backend.state.projects.find((p) => p.id === project.id)?.name).toBe('远端项目');
    expect(result.current.remoteFallback).toBeNull();
  });

  it('removes a local entity when a non-delete update returns 404 and the remote no longer has it', async () => {
    const backend = mockBackend({ projects: [project], sessions: [session] });
    const { result } = renderHook(() => useWorkspace(), { wrapper });
    await waitFor(() => expect(result.current.remoteLoading).toBe(false));

    backend.state.projects = [];
    backend.state.sessions = [];
    act(() => result.current.updateProject(project.id, { name: '已不存在' }));

    await waitFor(() =>
      expect(result.current.state.projects.some((p) => p.id === project.id)).toBe(false),
    );
    expect(result.current.remoteFallback).toBeNull();
  });

  it('treats delete 404 as idempotent success without degrading or refetching', async () => {
    const backend = mockBackend({ projects: [project], sessions: [] });
    const { result } = renderHook(() => useWorkspace(), { wrapper });
    await waitFor(() => expect(result.current.remoteLoading).toBe(false));

    backend.state.projects = [];
    act(() => result.current.deleteProject(project.id));
    await waitFor(() =>
      expect(
        backend.calls.some(
          (c) => c.method === 'DELETE' && c.path === `/api/projects/${project.id}`,
        ),
      ).toBe(true),
    );
    await act(async () => {
      await result.current.waitForRemoteWrites();
    });

    expect(result.current.state.projects.some((p) => p.id === project.id)).toBe(false);
    expect(result.current.remoteFallback).toBeNull();
    // 幂等成功不触发冲突对账刷新，除挂载水合外不再额外拉取项目列表。
    expect(
      backend.calls.filter((c) => c.method === 'GET' && c.path === '/api/projects'),
    ).toHaveLength(1);
  });

  it('restores the remote entity when a delete conflicts (409)', async () => {
    const backend = mockBackend({ projects: [project], sessions: [] });
    backend.state.writeFailures.push({
      method: 'DELETE',
      path: `/api/projects/${project.id}`,
      status: 409,
      message: '项目正在运行中',
    });
    const { result } = renderHook(() => useWorkspace(), { wrapper });
    await waitFor(() => expect(result.current.remoteLoading).toBe(false));

    act(() => result.current.deleteProject(project.id));
    expect(result.current.state.projects.some((p) => p.id === project.id)).toBe(false);

    await waitFor(() =>
      expect(result.current.state.projects.some((p) => p.id === project.id)).toBe(true),
    );
    expect(backend.state.projects.some((p) => p.id === project.id)).toBe(true);
    expect(result.current.remoteFallback).toBeNull();
  });
});

describe('SessionPage remote hydration', () => {
  beforeEach(() => {
    resetRemoteState();
    vi.stubEnv('VITE_AGUI_ENDPOINT', ENDPOINT);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    resetRemoteState();
  });

  it('loads the remote session timeline from the backend when opened directly', async () => {
    mockBackend({ projects: [project], sessions: [session] });
    render(
      <MemoryRouter initialEntries={[`/sessions/${session.id}`]}>
        <WorkspaceProvider>
          <ComingSoonProvider>
            <Routes>
              <Route path="/sessions/:sessionId" element={<SessionPage />} />
            </Routes>
          </ComingSoonProvider>
        </WorkspaceProvider>
      </MemoryRouter>,
    );

    expect(await screen.findByRole('heading', { name: '远端会话标题' })).toBeInTheDocument();
    expect(await screen.findByText('远端历史消息')).toBeInTheDocument();
    expect(screen.queryByTestId('backend-fallback-notice')).not.toBeInTheDocument();
  });

  it('loads the full body on demand when opening a meta-hydrated file in the code panel', async () => {
    const backend = mockBackend({ projects: [project], sessions: [session] });
    render(
      <MemoryRouter initialEntries={[`/sessions/${session.id}`]}>
        <WorkspaceProvider>
          <ComingSoonProvider>
            <Routes>
              <Route path="/sessions/:sessionId" element={<SessionPage />} />
            </Routes>
          </ComingSoonProvider>
        </WorkspaceProvider>
      </MemoryRouter>,
    );

    expect(await screen.findByRole('heading', { name: '远端会话标题' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('tab', { name: /文件/ }));
    fireEvent.click(
      await screen.findByRole('button', { name: '在代码面板打开 远端报告.md' }),
    );

    const codePanel = await screen.findByTestId('code-panel');
    await waitFor(() =>
      expect(within(codePanel).getByTestId('code-panel-body')).toHaveTextContent('# 远端报告'),
    );
    expect(
      backend.calls.filter((c) => c.method === 'GET' && c.path === `/api/files/${file.id}`),
    ).toHaveLength(1);
    // Meta 列表用于水合，正文通过 GET /api/files/{id} 按需加载。
    expect(
      backend.calls.some((c) => c.method === 'GET' && c.path === `/api/sessions/${session.id}/files`),
    ).toBe(true);
  });
});

describe('SessionPage remote reconnect on refresh', () => {
  beforeEach(() => {
    resetRemoteState();
    vi.stubEnv('VITE_AGUI_ENDPOINT', ENDPOINT);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    resetRemoteState();
  });

  it('reattaches to a running session instead of interrupting and applies replayed events', async () => {
    const runningSession: Session = { ...session, status: 'running' };
    const calls: Array<{ method: string; path: string }> = [];
    const sse = [
      'data: {"type":"CUSTOM","name":"session_status","value":{"sessionId":"ses_remote","status":"running"}}\n\n',
      'data: {"type":"CUSTOM","name":"message","value":{"message":{"id":"msg_live","session_id":"ses_remote","seq":2,"role":"agent","agent_id":"lead","content":"","status":"streaming","kind":"normal","created_at":"2026-01-01T00:00:00.000Z"}}}\n\n',
      'data: {"type":"CUSTOM","name":"thinking_delta","value":{"messageId":"msg_live","delta":"重新连接后继续思考"}}\n\n',
      'data: {"type":"CUSTOM","name":"tool_update","value":{"messageId":"msg_live","tool":{"id":"tool_live","name":"read_file","action":"读取文件","target":"a.md","input":"{}","status":"running","started_at":"2026-01-01T00:00:00.000Z"}}}\n\n',
      'data: {"type":"CUSTOM","name":"tool_update","value":{"messageId":"msg_live","tool":{"id":"tool_live","name":"read_file","action":"读取文件","target":"a.md","input":"{}","output":"ok","status":"done","started_at":"2026-01-01T00:00:00.000Z"}}}\n\n',
      'data: {"type":"TEXT_MESSAGE_START","messageId":"msg_live","role":"assistant"}\n\n',
      'data: {"type":"TEXT_MESSAGE_CONTENT","messageId":"msg_live","delta":"重连后的回复"}\n\n',
      'data: {"type":"TEXT_MESSAGE_END","messageId":"msg_live"}\n\n',
      'data: {"type":"CUSTOM","name":"replay_complete","value":{}}\n\n',
      'data: {"type":"CUSTOM","name":"session_done","value":{"sessionId":"ses_remote"}}\n\n',
      'data: {"type":"RUN_FINISHED","threadId":"ses_remote","runId":"run_live"}\n\n',
    ].join('');

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const path = new URL(String(input)).pathname;
      const method = (init?.method ?? 'GET').toUpperCase();
      calls.push({ method, path });
      if (path === '/api/health') return json({ status: 'ok' });
      if (path === '/api/projects') return json([project]);
      if (path === '/api/sessions') return json([runningSession]);
      if (path === '/api/sessions/ses_remote/messages') return json([message]);
      if (path === '/api/sessions/ses_remote/tasks') return json([]);
      if (path === '/api/sessions/ses_remote/files') return json([]);
      if (path === '/api/sessions/ses_remote/steps') return json([]);
      if (path === '/api/sessions/ses_remote/runs') return json([]);
      if (path === '/api/ag-ui/sessions/ses_remote/stream' && method === 'GET') {
        return new Response(sse, {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        });
      }
      return json({ error: { code: 'not_found', message: `unhandled ${method} ${path}` } }, 404);
    });

    render(
      <MemoryRouter initialEntries={[`/sessions/${runningSession.id}`]}>
        <WorkspaceProvider>
          <ComingSoonProvider>
            <Routes>
              <Route path="/sessions/:sessionId" element={<SessionPage />} />
            </Routes>
          </ComingSoonProvider>
        </WorkspaceProvider>
      </MemoryRouter>,
    );

    expect(await screen.findByText('重连后的回复')).toBeInTheDocument();
    expect(screen.getByText('重新连接后继续思考')).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByText('协作中')).not.toBeInTheDocument());

    // Give the old 400ms "settle stuck running" timer time to fire if it still existed.
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(calls.some((c) => c.method === 'GET' && c.path === '/api/ag-ui/sessions/ses_remote/stream')).toBe(true);
    expect(calls.some((c) => c.path.endsWith('/interrupt'))).toBe(false);
  });

  it('retries attaching when the stream ends without a terminal event instead of settling', async () => {
    const runningSession: Session = { ...session, status: 'running' };
    let streamCalls = 0;
    const calls: Array<{ method: string; path: string }> = [];
    const replayEnded = [
      'data: {"type":"RUN_STARTED","threadId":"ses_remote","runId":"run_1"}\n\n',
      'data: {"type":"CUSTOM","name":"replay_complete","value":{}}\n\n',
    ].join('');
    const finished = [
      'data: {"type":"RUN_STARTED","threadId":"ses_remote","runId":"run_1"}\n\n',
      'data: {"type":"CUSTOM","name":"replay_complete","value":{}}\n\n',
      'data: {"type":"CUSTOM","name":"message","value":{"message":{"id":"msg_retry","session_id":"ses_remote","seq":2,"role":"agent","agent_id":"lead","content":"重试后的回复","status":"done","kind":"normal","created_at":"2026-01-01T00:00:00.000Z"}}}\n\n',
      'data: {"type":"CUSTOM","name":"session_done","value":{"sessionId":"ses_remote"}}\n\n',
      'data: {"type":"RUN_FINISHED","threadId":"ses_remote","runId":"run_1"}\n\n',
    ].join('');
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const path = new URL(String(input)).pathname;
      const method = (init?.method ?? 'GET').toUpperCase();
      calls.push({ method, path });
      if (path === '/api/health') return json({ status: 'ok' });
      if (path === '/api/projects') return json([project]);
      if (path === '/api/sessions') return json([runningSession]);
      if (path === '/api/sessions/ses_remote/messages') return json([message]);
      if (path === '/api/sessions/ses_remote/tasks') return json([]);
      if (path === '/api/sessions/ses_remote/files') return json([]);
      if (path === '/api/sessions/ses_remote/steps') return json([]);
      if (path === '/api/sessions/ses_remote/runs') return json([]);
      if (path === '/api/ag-ui/sessions/ses_remote/stream' && method === 'GET') {
        streamCalls += 1;
        return new Response(streamCalls === 1 ? replayEnded : finished, {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        });
      }
      return json({ error: { code: 'not_found', message: `unhandled ${method} ${path}` } }, 404);
    });

    render(
      <MemoryRouter initialEntries={[`/sessions/${runningSession.id}`]}>
        <WorkspaceProvider>
          <ComingSoonProvider>
            <Routes>
              <Route path="/sessions/:sessionId" element={<SessionPage />} />
            </Routes>
          </ComingSoonProvider>
        </WorkspaceProvider>
      </MemoryRouter>,
    );

    expect(await screen.findByText('重试后的回复', {}, { timeout: 3000 })).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByText('协作中')).not.toBeInTheDocument());
    expect(streamCalls).toBeGreaterThanOrEqual(2);
    expect(calls.some((c) => c.path.endsWith('/interrupt'))).toBe(false);
  });
});

describe('remote file save degradation rules', () => {
  beforeEach(() => {
    resetRemoteState();
    vi.stubEnv('VITE_AGUI_ENDPOINT', ENDPOINT);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    resetRemoteState();
  });

  it('saves through PATCH and caches the returned user version locally', async () => {
    const { calls } = mockBackend({ projects: [project], sessions: [session] });
    const { result } = renderHook(() => useWorkspace(), { wrapper });
    await waitFor(() => expect(result.current.remoteLoading).toBe(false));
    await act(async () => {
      await result.current.refreshSession(session.id);
    });

    await act(async () => {
      await result.current.saveFileContent(file.id, '远端手动编辑\n');
    });
    expect(calls.some((c) => c.method === 'PATCH' && c.path === `/api/files/${file.id}`)).toBe(true);
    expect(result.current.state.files.find((f) => f.id === file.id)?.content).toBe('远端手动编辑\n');
    expect(
      (result.current.state.file_versions ?? []).some(
        (v) => v.file_id === file.id && v.source === 'user' && v.content === '远端手动编辑\n',
      ),
    ).toBe(true);
    expect(result.current.remoteFallback).toBeNull();
  });

  it('does not degrade the backend on 4xx business errors', async () => {
    const { calls } = mockBackend({
      projects: [project],
      sessions: [session],
      filePatchStatus: 409,
    });
    const { result } = renderHook(() => useWorkspace(), { wrapper });
    await waitFor(() => expect(result.current.remoteLoading).toBe(false));
    await act(async () => {
      await result.current.refreshSession(session.id);
    });

    await act(async () => {
      await expect(result.current.saveFileContent(file.id, 'new')).rejects.toThrow(/文件正在生成中/);
    });
    expect(result.current.remoteFallback).toBeNull();
    // 仍保持远端可用：再次保存会继续发起 PATCH，而不是转本地保存。
    const before = calls.filter((c) => c.method === 'PATCH').length;
    await act(async () => {
      await expect(result.current.saveFileContent(file.id, 'new2')).rejects.toThrow();
    });
    expect(calls.filter((c) => c.method === 'PATCH').length).toBe(before + 1);
    expect(result.current.state.files.find((f) => f.id === file.id)?.content).toBe('');
  });

  it('treats a 401 file save as auth failure without degrading to local saves', async () => {
    const { calls } = mockBackend({
      projects: [project],
      sessions: [session],
      filePatchStatus: 401,
    });
    const { result } = renderHook(() => useWorkspace(), { wrapper });
    await waitFor(() => expect(result.current.remoteLoading).toBe(false));
    await act(async () => {
      await result.current.refreshSession(session.id);
    });

    await act(async () => {
      await expect(result.current.saveFileContent(file.id, 'first')).rejects.toThrow();
    });
    await waitFor(() => expect(result.current.remoteFallbackTitle).toBe('需要访问令牌'));
    const before = calls.filter((c) => c.method === 'PATCH').length;
    expect(before).toBe(1);

    // 401 不应把远端标记为离线降级：第二次保存仍应尝试远端 PATCH，而不是静默生成本地版本。
    await act(async () => {
      await expect(result.current.saveFileContent(file.id, 'second')).rejects.toThrow();
    });
    expect(calls.filter((c) => c.method === 'PATCH').length).toBe(before + 1);
    expect(result.current.state.files.find((f) => f.id === file.id)?.content).toBe('');
  });

  it('degrades to local mode when the save request fails with 5xx', async () => {
    mockBackend({
      projects: [project],
      sessions: [session],
      filePatchStatus: 500,
    });
    const { result } = renderHook(() => useWorkspace(), { wrapper });
    await waitFor(() => expect(result.current.remoteLoading).toBe(false));
    await act(async () => {
      await result.current.refreshSession(session.id);
    });

    await act(async () => {
      await expect(result.current.saveFileContent(file.id, 'new')).rejects.toThrow();
    });
    await waitFor(() => expect(result.current.remoteFallback).not.toBeNull());
  });
});

describe('remote file content on-demand loading', () => {
  beforeEach(() => {
    resetRemoteState();
    vi.stubEnv('VITE_AGUI_ENDPOINT', ENDPOINT);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    resetRemoteState();
  });

  const fileGetCalls = (backend: ReturnType<typeof mockBackend>) =>
    backend.calls.filter((c) => c.method === 'GET' && c.path === `/api/files/${file.id}`);

  it('hydrates meta files with empty content and preserves size_bytes', async () => {
    const backend = mockBackend({ projects: [project], sessions: [session] });
    const { result } = renderHook(() => useWorkspace(), { wrapper });
    await waitFor(() => expect(result.current.remoteLoading).toBe(false));

    await act(async () => {
      await result.current.refreshSession(session.id);
    });

    const meta = result.current.state.files.find((f) => f.id === file.id);
    expect(meta).toMatchObject({ content: '', size_bytes: file.size_bytes, status: 'done' });
    expect(meta && isFileContentPending(meta)).toBe(true);
    expect(fileGetCalls(backend)).toHaveLength(0);
  });

  it('loads full content on demand, updates the file and skips repeated requests', async () => {
    const backend = mockBackend({ projects: [project], sessions: [session] });
    const { result } = renderHook(() => useWorkspace(), { wrapper });
    await waitFor(() => expect(result.current.remoteLoading).toBe(false));
    await act(async () => {
      await result.current.refreshSession(session.id);
    });

    await act(async () => {
      const loadedResult = await result.current.loadFileContent(file.id);
      expect(loadedResult).toMatchObject({ content: file.content, size_bytes: file.size_bytes });
    });

    const loaded = result.current.state.files.find((f) => f.id === file.id);
    expect(loaded).toMatchObject({ content: file.content, size_bytes: file.size_bytes });
    expect(loaded && isFileContentPending(loaded)).toBe(false);
    expect(fileGetCalls(backend)).toHaveLength(1);

    // 已加载正文后再次调用直接返回，不重复请求远端。
    await act(async () => {
      await expect(result.current.loadFileContent(file.id)).resolves.toBeUndefined();
    });
    expect(fileGetCalls(backend)).toHaveLength(1);
  });

  it('dedupes concurrent requests for the same file', async () => {
    const backend = mockBackend({ projects: [project], sessions: [session] });
    const { result } = renderHook(() => useWorkspace(), { wrapper });
    await waitFor(() => expect(result.current.remoteLoading).toBe(false));
    await act(async () => {
      await result.current.refreshSession(session.id);
    });

    await act(async () => {
      await Promise.all([
        result.current.loadFileContent(file.id),
        result.current.loadFileContent(file.id),
      ]);
    });
    expect(fileGetCalls(backend)).toHaveLength(1);
    expect(result.current.state.files.find((f) => f.id === file.id)?.content).toBe(file.content);
  });

  it('treats network/5xx failures as degradation and rejects to the caller', async () => {
    const backend = mockBackend({
      projects: [project],
      sessions: [session],
      writeFailures: [{ method: 'GET', path: `/api/files/${file.id}`, status: 500, message: 'file down' }],
    });
    const { result } = renderHook(() => useWorkspace(), { wrapper });
    await waitFor(() => expect(result.current.remoteLoading).toBe(false));
    await act(async () => {
      await result.current.refreshSession(session.id);
    });

    await act(async () => {
      await expect(result.current.loadFileContent(file.id)).rejects.toThrow(/file down/);
    });
    await waitFor(() => expect(result.current.remoteFallback).toBe('file down'));
    expect(remoteOperational()).toBe(false);
    expect(result.current.state.files.find((f) => f.id === file.id)?.content).toBe('');
    expect(fileGetCalls(backend)).toHaveLength(1);
  });

  it.each([
    [404, '文件不存在'],
    [409, '文件发生冲突'],
  ] as const)(
    'rejects loadFileContent with HTTP %i without degrading or showing a fallback notice',
    async (status, message) => {
      const backend = mockBackend({
        projects: [project],
        sessions: [session],
        writeFailures: [
          { method: 'GET', path: `/api/files/${file.id}`, status, message },
        ],
      });
      const { result } = renderHook(() => useWorkspace(), { wrapper });
      await waitFor(() => expect(result.current.remoteLoading).toBe(false));
      await act(async () => {
        await result.current.refreshSession(session.id);
      });

      await act(async () => {
        await expect(result.current.loadFileContent(file.id)).rejects.toThrow(message);
      });
      expect(result.current.remoteFallback).toBeNull();
      expect(result.current.remoteFallbackTitle).toBeNull();
      expect(remoteOperational()).toBe(true);
      expect(result.current.state.files.find((f) => f.id === file.id)?.content).toBe('');
      expect(fileGetCalls(backend)).toHaveLength(1);

      // 未降级：再次调用仍会真正请求远端。
      await act(async () => {
        await expect(result.current.loadFileContent(file.id)).rejects.toThrow(message);
      });
      expect(fileGetCalls(backend)).toHaveLength(2);
      expect(result.current.remoteFallback).toBeNull();
      expect(remoteOperational()).toBe(true);
    },
  );

  it('shows the auth prompt on 401 without degrading and keeps retrying remote on consecutive 401s', async () => {
    const backend = mockBackend({
      projects: [project],
      sessions: [session],
      writeFailures: [
        {
          method: 'GET',
          path: `/api/files/${file.id}`,
          status: 401,
          message: '缺少或无效的访问令牌',
        },
      ],
    });
    const { result } = renderHook(() => useWorkspace(), { wrapper });
    await waitFor(() => expect(result.current.remoteLoading).toBe(false));
    await act(async () => {
      await result.current.refreshSession(session.id);
    });

    await act(async () => {
      await expect(result.current.loadFileContent(file.id)).rejects.toThrow(/访问令牌/);
    });
    await waitFor(() => expect(result.current.remoteFallbackTitle).toBe('需要访问令牌'));
    expect(result.current.remoteFallback).toBe('缺少或无效的访问令牌');
    expect(remoteOperational()).toBe(true);
    expect(fileGetCalls(backend)).toHaveLength(1);

    // 401 不降级：第二次请求仍会真正尝试远端，而不是静默回退本地。
    await act(async () => {
      await expect(result.current.loadFileContent(file.id)).rejects.toThrow(/访问令牌/);
    });
    expect(fileGetCalls(backend)).toHaveLength(2);
    expect(result.current.state.files.find((f) => f.id === file.id)?.content).toBe('');
  });

  it('preserves loaded content when refreshSession returns same-size meta content', async () => {
    const backend = mockBackend({ projects: [project], sessions: [session] });
    const { result } = renderHook(() => useWorkspace(), { wrapper });
    await waitFor(() => expect(result.current.remoteLoading).toBe(false));
    await act(async () => {
      await result.current.refreshSession(session.id);
    });
    await act(async () => {
      await result.current.loadFileContent(file.id);
    });
    expect(fileGetCalls(backend)).toHaveLength(1);
    expect(result.current.state.files.find((f) => f.id === file.id)?.content).toBe(file.content);

    await act(async () => {
      await result.current.refreshSession(session.id);
    });
    const afterRefresh = result.current.state.files.find((f) => f.id === file.id);
    expect(afterRefresh?.content).toBe(file.content);
    expect(afterRefresh && isFileContentPending(afterRefresh)).toBe(false);

    await act(async () => {
      await result.current.loadFileContent(file.id);
    });
    expect(fileGetCalls(backend)).toHaveLength(1);
  });
});
