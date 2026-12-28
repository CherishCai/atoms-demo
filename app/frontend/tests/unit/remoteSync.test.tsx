import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  toast: vi.fn(),
}));

vi.mock('@/components/ui/sonner', () => ({
  toast: mocks.toast,
  Toaster: () => null,
}));

import { useRemoteSync } from '@/lib/workspace/remoteSync';
import { createProject, resetRemoteState } from '@/lib/remoteData';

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
