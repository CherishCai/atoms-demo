import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useRemoteSync } from '@/lib/workspace/remoteSync';
import { resetRemoteState } from '@/lib/remoteData';
import {
  loadRuntimeConfig,
  resetConnectionOverrideCache,
  resetRuntimeConfigForTests,
} from '@/lib/config';

const mocks = vi.hoisted(() => ({
  toast: vi.fn(),
}));

vi.mock('@/components/ui/sonner', () => ({
  toast: mocks.toast,
  Toaster: () => null,
}));

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('runtime config late arrival recovery', () => {
  beforeEach(() => {
    resetRuntimeConfigForTests();
    resetConnectionOverrideCache();
    resetRemoteState();
    window.localStorage.clear();
    vi.clearAllMocks();
    vi.stubEnv('VITE_AGUI_ENDPOINT', '');
    vi.stubEnv('VITE_API_BASE_URL', '');
    vi.stubEnv('VITE_REMOTE_DATA', '');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    window.localStorage.clear();
    resetRemoteState();
    resetConnectionOverrideCache();
    resetRuntimeConfigForTests();
  });

  it('refreshes remote workspace hydration when runtime config arrives after mount', async () => {
    const configResponse = deferred<Response>();
    const requested: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(String(input), 'http://localhost');
      requested.push(url.toString());
      if (url.pathname === '/api/config') return configResponse.promise;
      if (url.pathname === '/api/health') return json({ status: 'ok' });
      if (url.pathname === '/api/projects') return json([]);
      if (url.pathname === '/api/sessions') return json([]);
      return json({}, 404);
    });

    const dispatch = vi.fn();
    const { result, unmount } = renderHook(() => useRemoteSync(dispatch));

    // 配置尚未加载：初始判定为本地 mock。
    await waitFor(() => expect(result.current.remoteLoading).toBe(false));
    expect(requested).toHaveLength(0);

    const loading = loadRuntimeConfig();
    expect(requested).toContain('http://localhost/api/config');

    configResponse.resolve(
      json({
        API_BASE_URL: 'http://127.0.0.1:8080',
        AGUI_ENDPOINT: 'http://127.0.0.1:8080/api/ag-ui',
      }),
    );
    await act(async () => {
      await loading;
    });

    await waitFor(() =>
      expect(dispatch).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'hydrate_remote', projects: [], sessions: [] }),
      ),
    );
    await waitFor(() => expect(result.current.remoteLoading).toBe(false));
    expect(requested).toContain('http://127.0.0.1:8080/api/health');
    expect(requested).toContain('http://127.0.0.1:8080/api/projects');
    unmount();
  });

  it('keeps local mock mode when runtime config loading fails', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
      const url = new URL(String(input), 'http://localhost');
      if (url.pathname === '/api/config') {
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(new DOMException('Aborted', 'AbortError'));
          });
        });
      }
      return Promise.reject(new Error(`unexpected ${url.pathname}`));
    });

    const dispatch = vi.fn();
    const { result, unmount } = renderHook(() => useRemoteSync(dispatch));
    await waitFor(() => expect(result.current.remoteLoading).toBe(false));

    await act(async () => {
      await loadRuntimeConfig({ timeoutMs: 10 });
    });

    expect(dispatch).not.toHaveBeenCalled();
    expect(result.current.remoteLoading).toBe(false);
    expect(result.current.remoteFallback).toBeNull();
    unmount();
  });
});
