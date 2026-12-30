import { sonnerMock } from '../helpers/mocks';
import { jsonResponse as json } from '../helpers/http';
import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  toast: vi.fn(),
}));

vi.mock('@/components/ui/sonner', () => sonnerMock(mocks.toast));

import {
  WRITE_RETRY_BASE_MS,
  WRITE_RETRY_MAX_MS,
  useRemoteSync,
} from '@/lib/workspace/remoteSync';
import {
  PROBE_TTL_MS,
  createProject,
  createSession,
} from '@/lib/remoteData';
import { saveWriteQueue } from '@/lib/queueStore';
import { setupRemoteTestEnv, teardownRemoteTestEnv } from '../helpers/remote';

const ENDPOINT = 'http://127.0.0.1:8080/api/ag-ui';
const BASE = 'http://127.0.0.1:8080';

describe('useRemoteSync write conflicts', () => {
  beforeEach(() => {
    setupRemoteTestEnv(ENDPOINT);
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.useRealTimers();
    teardownRemoteTestEnv();
  });

  it('reconciles with the remote list and shows a toast on 409 writes without replaying them later', async () => {
    const calls: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      const method = (init?.method ?? 'GET').toUpperCase();
      calls.push(`${method} ${url.pathname}`);
      if (url.pathname === '/api/health') return json({ status: 'ok' });
      if (url.pathname === '/api/projects' && method === 'GET') return json([]);
      if (url.pathname === '/api/sessions' && method === 'GET') return json([]);
      if (url.pathname === '/api/projects' && method === 'POST') {
        return json({ error: { code: 'conflict', message: '项目 id 已存在' } }, 409);
      }
      return json({}, 404);
    });

    const dispatch = vi.fn();
    const { result, unmount } = renderHook(() => useRemoteSync(dispatch));
    await waitFor(() => expect(result.current.remoteLoading).toBe(false));
    const dispatchCount = dispatch.mock.calls.length;

    result.current.runRemoteWrite(async () => {
      await createProject({ id: 'prj_dup', name: '重复项目' });
    });
    await waitFor(() => expect(mocks.toast).toHaveBeenCalled());
    expect(mocks.toast).toHaveBeenCalledWith(
      '远端写入冲突',
      expect.objectContaining({ description: '项目 id 已存在' }),
    );
    expect(result.current.remoteFallback).toBeNull();
    // 冲突不可静默忽略：以远端列表重新水合对账（远端为空时清掉本地乐观冲突实体）。
    await waitFor(() =>
      expect(dispatch).toHaveBeenLastCalledWith(
        expect.objectContaining({ type: 'hydrate_remote', projects: [], sessions: [] }),
      ),
    );
    expect(dispatch.mock.calls.length).toBeGreaterThan(dispatchCount);

    // 冲突写操作被跳过而不是进入重试队列。
    const postsBefore = calls.filter((c) => c === 'POST /api/projects').length;
    await result.current.refreshRemoteWorkspace();
    expect(calls.filter((c) => c === 'POST /api/projects').length).toBe(postsBefore);
    unmount();
  });

  it('queues writes while the backend is degraded and replays them after a successful probe', async () => {
    let healthy = false;
    const calls: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      const method = (init?.method ?? 'GET').toUpperCase();
      calls.push(`${method} ${url.pathname}`);
      if (url.pathname === '/api/health') {
        return healthy ? json({ status: 'ok' }) : json({ error: { message: 'down' } }, 500);
      }
      if (url.pathname === '/api/projects' && method === 'GET') return json([]);
      if (url.pathname === '/api/sessions' && method === 'GET') return json([]);
      if (url.pathname === '/api/projects' && method === 'POST') return json({ id: 'prj_1', name: 'n', description: '', created_at: '', updated_at: '' }, 201);
      return json({}, 404);
    });

    const dispatch = vi.fn();
    const { result, unmount } = renderHook(() => useRemoteSync(dispatch));
    await waitFor(() => expect(result.current.remoteLoading).toBe(false));
    expect(result.current.remoteFallback).toBeTruthy();

    const task = vi.fn(async () => {
      await fetch(`${BASE}/api/projects`, { method: 'POST' });
    });
    result.current.runRemoteWrite(task);
    await Promise.resolve();
    expect(task).not.toHaveBeenCalled();
    expect(calls.some((c) => c === 'POST /api/projects')).toBe(false);

    healthy = true;
    await act(async () => {
      await result.current.refreshRemoteWorkspace();
    });
    expect(task).toHaveBeenCalledTimes(1);
    expect(calls.filter((c) => c === 'POST /api/projects')).toHaveLength(1);
    expect(result.current.remoteFallback).toBeNull();

    // 队列已清空：再次刷新不会重复补发。
    await act(async () => {
      await result.current.refreshRemoteWorkspace();
    });
    expect(task).toHaveBeenCalledTimes(1);
    expect(result.current.recoveryGeneration).toBe(2);
    unmount();
  });

  it('schedules retry when mount hydration list fetch fails with a restored write queue', async () => {
    window.localStorage.clear();
    saveWriteQueue([
      {
        id: 'wq_mount_list_fail',
        createdAt: 1,
        meta: { entity: 'project', id: 'prj_mount_fail', operation: 'delete' },
      },
    ]);
    let projectsCalls = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      const method = (init?.method ?? 'GET').toUpperCase();
      if (url.pathname === '/api/health') return json({ status: 'ok' });
      if (url.pathname === '/api/projects' && method === 'GET') {
        projectsCalls += 1;
        if (projectsCalls === 1) {
          return json({ error: { message: '列表暂不可用' } }, 500);
        }
        return json([]);
      }
      if (url.pathname === '/api/sessions' && method === 'GET') return json([]);
      if (method === 'DELETE') return new Response(null, { status: 204 });
      return json({}, 404);
    });

    const dispatch = vi.fn();
    const { result, unmount } = renderHook(() => useRemoteSync(dispatch));
    await waitFor(() => expect(result.current.remoteLoading).toBe(false));
    expect(result.current.remoteFallback).toBeTruthy();
    await waitFor(() => expect(result.current.pendingWriteCount).toBe(1));
    expect(result.current.recoveryGeneration).toBe(0);

    // 探测成功但列表拉取失败：队列非空时应继续退避重试并最终恢复。
    await waitFor(() => expect(result.current.remoteFallback).toBeNull(), {
      timeout: 4000,
      interval: 50,
    });
    expect(projectsCalls).toBe(2);
    expect(result.current.pendingWriteCount).toBe(0);
    expect(result.current.recoveryGeneration).toBe(1);
    unmount();
    window.localStorage.clear();
  });

  it('drops permanent 4xx writes without degrading or blocking later writes', async () => {
    let postCount = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      const method = (init?.method ?? 'GET').toUpperCase();
      if (url.pathname === '/api/health') return json({ status: 'ok' });
      if (method === 'GET') return json([]);
      if (url.pathname === '/api/projects' && method === 'POST') {
        postCount += 1;
        if (postCount === 1) return json({ error: { message: '名称非法' } }, 400);
        return json(
          { id: 'prj_ok', name: 'ok', description: '', created_at: '', updated_at: '' },
          201,
        );
      }
      return json({}, 404);
    });

    const dispatch = vi.fn();
    const { result, unmount } = renderHook(() => useRemoteSync(dispatch));
    await waitFor(() => expect(result.current.remoteLoading).toBe(false));

    result.current.runRemoteWrite(async () => {
      await createProject({ id: 'prj_bad', name: 'bad' });
    });
    await waitFor(() =>
      expect(mocks.toast).toHaveBeenCalledWith(
        '远端写入失败',
        expect.objectContaining({ description: '名称非法' }),
      ),
    );
    expect(result.current.remoteFallback).toBeNull();

    result.current.runRemoteWrite(async () => {
      await createProject({ id: 'prj_ok', name: 'ok' });
    });
    await waitFor(() => expect(postCount).toBe(2));
    expect(result.current.remoteFallback).toBeNull();
    unmount();
  });

  it('reports 401 as requiring an access token and keeps the rejected write queued for recovery', async () => {
    let postCount = 0;
    let allowWrite = false;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      const method = (init?.method ?? 'GET').toUpperCase();
      if (url.pathname === '/api/health') return json({ status: 'ok' });
      if (method === 'GET') return json([]);
      if (url.pathname === '/api/projects' && method === 'POST') {
        postCount += 1;
        if (!allowWrite) {
          return json({ error: { message: '缺少或无效的访问令牌' } }, 401);
        }
        return json({ id: 'prj_auth', name: 'auth', description: '', created_at: '', updated_at: '' }, 201);
      }
      return json({}, 404);
    });

    const dispatch = vi.fn();
    const { result, unmount } = renderHook(() => useRemoteSync(dispatch));
    await waitFor(() => expect(result.current.remoteLoading).toBe(false));

    result.current.runRemoteWrite(async () => {
      await createProject({ id: 'prj_auth', name: 'auth' });
    });
    await waitFor(() =>
      expect(mocks.toast).toHaveBeenCalledWith(
        '需要访问令牌',
        expect.objectContaining({ description: '缺少或无效的访问令牌' }),
      ),
    );
    expect(postCount).toBe(1);
    expect(result.current.remoteFallback).toBe('缺少或无效的访问令牌');
    expect(result.current.remoteFallbackTitle).toBe('需要访问令牌');

    // 令牌仍无效时手动刷新会重新尝试补发，但失败后写操作仍保留在队列中。
    await act(async () => {
      await result.current.refreshRemoteWorkspace();
    });
    expect(postCount).toBe(2);
    expect(result.current.remoteFallbackTitle).toBe('需要访问令牌');

    // 令牌恢复后再次刷新，队列中的写操作被补发成功并清理鉴权提示。
    allowWrite = true;
    await act(async () => {
      await result.current.refreshRemoteWorkspace();
    });
    expect(postCount).toBe(3);
    expect(result.current.remoteFallback).toBeNull();
    expect(result.current.remoteFallbackTitle).toBeNull();
    unmount();
  });
});

describe('useRemoteSync waitForRemoteWrites', () => {
  beforeEach(() => {
    setupRemoteTestEnv(ENDPOINT);
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.useRealTimers();
    teardownRemoteTestEnv();
  });

  it('waits for queued writes replayed during recovery before resolving', async () => {
    let failPost = true;
    let holdPost = false;
    let resolvePost: ((response: Response) => void) | null = null;
    let postCalls = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      const method = (init?.method ?? 'GET').toUpperCase();
      if (url.pathname === '/api/health') return json({ status: 'ok' });
      if (method === 'GET') return json([]);
      if (url.pathname === '/api/projects' && method === 'POST') {
        postCalls += 1;
        if (failPost) throw new Error('network down');
        if (holdPost) {
          return new Promise<Response>((resolve) => {
            resolvePost = resolve;
          });
        }
        return json(
          { id: 'prj_wait', name: 'wait', description: '', created_at: '', updated_at: '' },
          201,
        );
      }
      return json({}, 404);
    });

    const dispatch = vi.fn();
    const { result, unmount } = renderHook(() => useRemoteSync(dispatch));
    await waitFor(() => expect(result.current.remoteLoading).toBe(false));

    result.current.runRemoteWrite(
      async () => {
        await createProject({ id: 'prj_wait', name: 'wait' });
      },
      { entity: 'project', id: 'prj_wait', operation: 'create' },
    );
    await waitFor(() => expect(result.current.pendingWriteCount).toBe(1));
    expect(result.current.remoteFallback).toBeTruthy();

    // 离线 / 降级且未恢复时不无限挂起。
    await expect(result.current.waitForRemoteWrites()).resolves.toBeUndefined();

    failPost = false;
    holdPost = true;
    const refresh = result.current.refreshRemoteWorkspace();
    const wait = result.current.waitForRemoteWrites();
    let waited = false;
    void wait.then(() => {
      waited = true;
    });
    await waitFor(() => expect(resolvePost).toBeTypeOf('function'));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    // 补发尚未落库：waitForRemoteWrites 必须继续等待而不是提前返回（避免后续请求 404 / 回退 mock）。
    expect(waited).toBe(false);
    expect(postCalls).toBe(2);

    await act(async () => {
      resolvePost!(
        json(
          { id: 'prj_wait', name: 'wait', description: '', created_at: '', updated_at: '' },
          201,
        ),
      );
      await Promise.all([refresh, wait]);
    });
    expect(waited).toBe(true);
    expect(result.current.pendingWriteCount).toBe(0);
    expect(result.current.remoteFallback).toBeNull();
    unmount();
  });

  it('resolves immediately when auth-blocked with a queued write', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      const method = (init?.method ?? 'GET').toUpperCase();
      if (url.pathname === '/api/health') return json({ status: 'ok' });
      if (method === 'GET') return json([]);
      if (url.pathname === '/api/projects' && method === 'POST') {
        return json({ error: { message: '缺少或无效的访问令牌' } }, 401);
      }
      return json({}, 404);
    });

    const dispatch = vi.fn();
    const { result, unmount } = renderHook(() => useRemoteSync(dispatch));
    await waitFor(() => expect(result.current.remoteLoading).toBe(false));
    result.current.runRemoteWrite(
      async () => {
        await createProject({ id: 'prj_auth_blocked', name: 'auth' });
      },
      { entity: 'project', id: 'prj_auth_blocked', operation: 'create' },
    );
    await waitFor(() => expect(result.current.remoteFallbackTitle).toBe('需要访问令牌'));
    expect(result.current.pendingWriteCount).toBe(1);
    await expect(result.current.waitForRemoteWrites()).resolves.toBeUndefined();
    unmount();
  });
});

describe('useRemoteSync automatic recovery', () => {
  beforeEach(() => {
    setupRemoteTestEnv(ENDPOINT);
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.useRealTimers();
    teardownRemoteTestEnv();
  });

  it('stops automatic retries when a queued write is rejected with 401 after recovery', async () => {
    let healthy = false;
    let postCount = 0;
    let healthCalls = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      const method = (init?.method ?? 'GET').toUpperCase();
      if (url.pathname === '/api/health') {
        healthCalls += 1;
        return healthy ? json({ status: 'ok' }) : json({ error: { message: 'down' } }, 500);
      }
      if (url.pathname === '/api/projects' && method === 'POST') {
        postCount += 1;
        return json({ error: { message: '缺少或无效的访问令牌' } }, 401);
      }
      if (method === 'GET') return json([]);
      return json({}, 404);
    });

    const dispatch = vi.fn();
    const { result, unmount } = renderHook(() => useRemoteSync(dispatch));
    await waitFor(() => expect(result.current.remoteLoading).toBe(false));
    expect(result.current.remoteFallback).toBeTruthy();

    vi.useFakeTimers();
    result.current.runRemoteWrite(async () => {
      await createProject({ id: 'prj_auth', name: 'auth' });
    });

    healthy = true;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(WRITE_RETRY_BASE_MS);
    });
    expect(postCount).toBe(1);
    expect(result.current.remoteFallbackTitle).toBe('需要访问令牌');

    // 401 后不再排期探测重试，且鉴权回退提示与标题保持存在。
    const callsAfterAuth = healthCalls;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(WRITE_RETRY_MAX_MS * 2);
    });
    expect(healthCalls).toBe(callsAfterAuth);
    expect(postCount).toBe(1);
    expect(result.current.remoteFallback).toBe('缺少或无效的访问令牌');
    expect(result.current.remoteFallbackTitle).toBe('需要访问令牌');
    unmount();
  });

  it('auto-probes with exponential backoff and replays queued writes in order after recovery', async () => {
    let healthy = false;
    const calls: string[] = [];
    const writes: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      const method = (init?.method ?? 'GET').toUpperCase();
      calls.push(`${method} ${url.pathname}`);
      if (url.pathname === '/api/health') {
        return healthy ? json({ status: 'ok' }) : json({ error: { message: 'down' } }, 500);
      }
      if (url.pathname === '/api/projects' && method === 'GET') return json([]);
      if (url.pathname === '/api/sessions' && method === 'GET') return json([]);
      if (url.pathname === '/api/projects' && method === 'POST') {
        const body = JSON.parse(String(init?.body)) as { id: string };
        writes.push(`project:${body.id}`);
        return json(
          { id: body.id, name: 'n', description: '', created_at: '', updated_at: '' },
          201,
        );
      }
      if (url.pathname === '/api/sessions' && method === 'POST') {
        const body = JSON.parse(String(init?.body)) as { id: string };
        writes.push(`session:${body.id}`);
        return json(
          {
            id: body.id,
            project_id: 'prj_a',
            title: 't',
            status: 'idle',
            created_at: '',
            updated_at: '',
          },
          201,
        );
      }
      return json({}, 404);
    });

    const dispatch = vi.fn();
    const { result, unmount } = renderHook(() => useRemoteSync(dispatch));
    await waitFor(() => expect(result.current.remoteLoading).toBe(false));
    expect(result.current.remoteFallback).toBeTruthy();

    vi.useFakeTimers();
    const healthCalls = () => calls.filter((c) => c === 'GET /api/health').length;
    const healthAfterMount = healthCalls();

    const projectTask = vi.fn(async () => {
      await createProject({ id: 'prj_a', name: 'A' });
    });
    const sessionTask = vi.fn(async () => {
      await createSession({ id: 'ses_b', project_id: 'prj_a', title: 'B' });
    });
    result.current.runRemoteWrite(projectTask, {
      entity: 'project',
      id: 'prj_a',
      operation: 'create',
    });
    result.current.runRemoteWrite(sessionTask, {
      entity: 'session',
      id: 'ses_b',
      operation: 'create',
    });
    expect(projectTask).not.toHaveBeenCalled();
    expect(sessionTask).not.toHaveBeenCalled();
    expect(calls.some((c) => c.includes('POST'))).toBe(false);

    // 第一次自动探测在 1s 退避后触发；后端仍不可用时按 2s、4s 指数退避，不提前重复探测。
    await act(async () => {
      await vi.advanceTimersByTimeAsync(WRITE_RETRY_BASE_MS - 1);
    });
    expect(healthCalls()).toBe(healthAfterMount);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(healthCalls()).toBe(healthAfterMount + 1);
    expect(projectTask).not.toHaveBeenCalled();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(WRITE_RETRY_BASE_MS * 2 - 1);
    });
    expect(healthCalls()).toBe(healthAfterMount + 1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(healthCalls()).toBe(healthAfterMount + 2);
    expect(projectTask).not.toHaveBeenCalled();

    // 后端恢复：下一次退避（4s）后自动探测成功，按入队顺序补发并清理降级提示。
    healthy = true;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(WRITE_RETRY_BASE_MS * 4);
    });
    expect(projectTask).toHaveBeenCalledTimes(1);
    expect(sessionTask).toHaveBeenCalledTimes(1);
    expect(writes).toEqual(['project:prj_a', 'session:ses_b']);
    expect(result.current.remoteFallback).toBeNull();

    // 补发成功后 unsettled 写集合已清空：恢复水合不再携带乐观实体保护字段。
    const hydrateActions = dispatch.mock.calls
      .map(([action]) => action as Record<string, unknown>)
      .filter((action) => action.type === 'hydrate_remote');
    const lastHydrate = hydrateActions.at(-1);
    expect(lastHydrate).toEqual({ type: 'hydrate_remote', projects: [], sessions: [] });

    // 队列已清空且定时器已清理：继续等待不会重复探测或重复补发。
    const callsAfterRecovery = calls.length;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(WRITE_RETRY_MAX_MS * 4);
    });
    expect(calls.length).toBe(callsAfterRecovery);
    expect(projectTask).toHaveBeenCalledTimes(1);
    expect(sessionTask).toHaveBeenCalledTimes(1);
    unmount();
  });

  it('does not let new writes bypass a pending queue after the probe cache expires', async () => {
    let healthy = false;
    const calls: string[] = [];
    const writes: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      const method = (init?.method ?? 'GET').toUpperCase();
      calls.push(`${method} ${url.pathname}`);
      if (url.pathname === '/api/health') {
        return healthy ? json({ status: 'ok' }) : json({ error: { message: 'down' } }, 500);
      }
      if (url.pathname === '/api/projects' && method === 'GET') return json([]);
      if (url.pathname === '/api/sessions' && method === 'GET') return json([]);
      if (url.pathname === '/api/projects' && method === 'POST') {
        const body = JSON.parse(String(init?.body)) as { id: string };
        writes.push(body.id);
        return json(
          { id: body.id, name: 'n', description: '', created_at: '', updated_at: '' },
          201,
        );
      }
      return json({}, 404);
    });

    const dispatch = vi.fn();
    const { result, unmount } = renderHook(() => useRemoteSync(dispatch));
    await waitFor(() => expect(result.current.remoteLoading).toBe(false));
    expect(result.current.remoteFallback).toBeTruthy();

    vi.useFakeTimers();
    const firstTask = vi.fn(async () => {
      await createProject({ id: 'prj_first', name: 'first' });
    });
    result.current.runRemoteWrite(firstTask);
    expect(firstTask).not.toHaveBeenCalled();

    // 模拟探测失败缓存 TTL 过期（但不触发自动恢复定时器）：此时 remoteOperational() 回落为 true。
    vi.setSystemTime(Date.now() + PROBE_TTL_MS + 1_000);

    const secondTask = vi.fn(async () => {
      await createProject({ id: 'prj_second', name: 'second' });
    });
    result.current.runRemoteWrite(secondTask);
    await act(async () => {
      await Promise.resolve();
    });
    // 存在未完成旧队列时，新写操作必须排在队尾而不是绕过队列直接发送。
    expect(secondTask).not.toHaveBeenCalled();
    expect(firstTask).not.toHaveBeenCalled();
    expect(writes).toEqual([]);

    healthy = true;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(WRITE_RETRY_BASE_MS);
    });
    expect(firstTask).toHaveBeenCalledTimes(1);
    expect(secondTask).toHaveBeenCalledTimes(1);
    expect(writes).toEqual(['prj_first', 'prj_second']);
    expect(result.current.remoteFallback).toBeNull();
    unmount();
  });

  it('re-fetches remote lists when manual refresh overlaps an in-flight recovery', async () => {
    let resolveProjects: ((response: Response) => void) | null = null;
    let projectListCalls = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      const method = (init?.method ?? 'GET').toUpperCase();
      if (url.pathname === '/api/health') return json({ status: 'ok' });
      if (url.pathname === '/api/projects' && method === 'GET') {
        projectListCalls += 1;
        if (projectListCalls === 2) {
          return new Promise<Response>((resolve) => {
            resolveProjects = resolve;
          });
        }
        return json([]);
      }
      if (url.pathname === '/api/sessions' && method === 'GET') return json([]);
      return json({}, 404);
    });

    const dispatch = vi.fn();
    const { result, unmount } = renderHook(() => useRemoteSync(dispatch));
    await waitFor(() => expect(result.current.remoteLoading).toBe(false));
    expect(projectListCalls).toBe(1);

    const first = result.current.refreshRemoteWorkspace();
    await waitFor(() => expect(projectListCalls).toBe(2));
    expect(resolveProjects).toBeTypeOf('function');
    const second = result.current.refreshRemoteWorkspace();
    resolveProjects!(json([]));
    await act(async () => {
      await Promise.all([first, second]);
    });
    expect(projectListCalls).toBe(3);
    unmount();
  });

  it('drops an in-flight recovery result after unmount without replaying or hydrating', async () => {
    let resolveHealth: ((value: Response) => void) | null = null;
    let healthCalls = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/health') {
        healthCalls += 1;
        if (healthCalls === 1) return json({ error: { message: 'down' } }, 500);
        return new Promise<Response>((resolve) => {
          resolveHealth = resolve;
        });
      }
      return json({}, 404);
    });

    const dispatch = vi.fn();
    const { result, unmount } = renderHook(() => useRemoteSync(dispatch));
    await waitFor(() => expect(result.current.remoteLoading).toBe(false));
    expect(result.current.remoteFallback).toBeTruthy();

    vi.useFakeTimers();
    const task = vi.fn(async () => {
      await createProject({ id: 'prj_unmount_recovery', name: 'unmount' });
    });
    result.current.runRemoteWrite(task);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(WRITE_RETRY_BASE_MS);
    });
    expect(healthCalls).toBe(2);
    expect(resolveHealth).toBeTypeOf('function');

    const dispatchBeforeUnmount = dispatch.mock.calls.length;
    unmount();
    await act(async () => {
      resolveHealth!(json({ status: 'ok' }));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(healthCalls).toBe(2);
    expect(task).not.toHaveBeenCalled();
    expect(dispatch.mock.calls.length).toBe(dispatchBeforeUnmount);
  });

  it('clears the retry timer on unmount without probing or writing again', async () => {
    const calls: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      const method = (init?.method ?? 'GET').toUpperCase();
      calls.push(`${method} ${url.pathname}`);
      if (url.pathname === '/api/health') {
        return json({ error: { message: 'down' } }, 500);
      }
      return json({}, 404);
    });

    const dispatch = vi.fn();
    const { result, unmount } = renderHook(() => useRemoteSync(dispatch));
    await waitFor(() => expect(result.current.remoteLoading).toBe(false));
    expect(result.current.remoteFallback).toBeTruthy();

    vi.useFakeTimers();
    const task = vi.fn(async () => {
      await createProject({ id: 'prj_unmount', name: 'unmount' });
    });
    result.current.runRemoteWrite(task);
    expect(task).not.toHaveBeenCalled();

    const callsBeforeUnmount = calls.length;
    unmount();
    await vi.advanceTimersByTimeAsync(WRITE_RETRY_MAX_MS * 4);
    expect(calls.length).toBe(callsBeforeUnmount);
    expect(task).not.toHaveBeenCalled();
  });
});
