import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  toast: vi.fn(),
}));

vi.mock('@/components/ui/sonner', () => ({
  toast: mocks.toast,
  Toaster: () => null,
}));

import {
  WRITE_RETRY_BASE_MS,
  WRITE_RETRY_MAX_MS,
  useRemoteSync,
} from '@/lib/workspace/remoteSync';
import {
  PROBE_TTL_MS,
  createProject,
  createSession,
  resetRemoteState,
} from '@/lib/remoteData';

const ENDPOINT = 'http://127.0.0.1:8080/api/ag-ui';
const BASE = 'http://127.0.0.1:8080';

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('useRemoteSync write conflicts', () => {
  beforeEach(() => {
    resetRemoteState();
    vi.clearAllMocks();
    vi.stubEnv('VITE_AGUI_ENDPOINT', ENDPOINT);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    resetRemoteState();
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
    unmount();
  });
});

describe('useRemoteSync automatic recovery', () => {
  beforeEach(() => {
    resetRemoteState();
    vi.clearAllMocks();
    vi.stubEnv('VITE_AGUI_ENDPOINT', ENDPOINT);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    resetRemoteState();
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
