import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AUTH_TOKEN_KEY,
  authHeaders,
  clearAuthToken,
  getAuthToken,
  resetAuthTokenCache,
  saveAuthToken,
} from '@/lib/authToken';
import { listProjects, probeBackendDetailed, resetRemoteState } from '@/lib/remoteData';
import { testBackendConnection } from '@/lib/connection';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('authToken storage helper', () => {
  beforeEach(() => {
    window.localStorage.clear();
    resetAuthTokenCache();
    resetRemoteState();
    vi.stubEnv('VITE_AGUI_ENDPOINT', '');
    vi.stubEnv('VITE_API_BASE_URL', '');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    window.localStorage.clear();
    resetAuthTokenCache();
    resetRemoteState();
  });

  it('saves, trims, caches and clears the token in localStorage', () => {
    expect(getAuthToken()).toBe('');
    expect(authHeaders()).toEqual({});

    expect(saveAuthToken('  my-token  ')).toBe('my-token');
    expect(window.localStorage.getItem(AUTH_TOKEN_KEY)).toBe('my-token');
    expect(getAuthToken()).toBe('my-token');
    expect(authHeaders()).toEqual({ Authorization: 'Bearer my-token' });

    // 清空等价于移除存储项
    saveAuthToken('   ');
    expect(window.localStorage.getItem(AUTH_TOKEN_KEY)).toBeNull();
    expect(getAuthToken()).toBe('');
    expect(authHeaders()).toEqual({});

    saveAuthToken('another');
    clearAuthToken();
    expect(window.localStorage.getItem(AUTH_TOKEN_KEY)).toBeNull();
    expect(getAuthToken()).toBe('');
  });

  it('reloads the cached token from localStorage after reset', () => {
    window.localStorage.setItem(AUTH_TOKEN_KEY, 'persisted');
    resetAuthTokenCache();
    expect(getAuthToken()).toBe('persisted');
  });
});

describe('auth header injection on remote requests', () => {
  beforeEach(() => {
    window.localStorage.clear();
    resetAuthTokenCache();
    resetRemoteState();
    vi.stubEnv('VITE_AGUI_ENDPOINT', 'http://127.0.0.1:8080/api/ag-ui');
    vi.stubEnv('VITE_API_BASE_URL', '');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    window.localStorage.clear();
    resetAuthTokenCache();
    resetRemoteState();
  });

  it('adds Authorization to remoteData REST requests and health probes', async () => {
    saveAuthToken('secret-token');
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith('/api/health')) return jsonResponse({ status: 'ok' });
      return jsonResponse([]);
    });

    await listProjects();
    expect(fetchMock).toHaveBeenCalledWith(
      'http://127.0.0.1:8080/api/projects',
      expect.objectContaining({
        headers: expect.objectContaining({ Authorization: 'Bearer secret-token' }),
      }),
    );

    await probeBackendDetailed(true);
    const healthCall = fetchMock.mock.calls.find(([url]) => String(url).endsWith('/api/health'));
    expect(healthCall?.[1]).toEqual(
      expect.objectContaining({
        headers: expect.objectContaining({ Authorization: 'Bearer secret-token' }),
      }),
    );
  });

  it('does not add Authorization when no token is set', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(jsonResponse([]));

    await listProjects();
    const init = fetchMock.mock.calls[0]?.[1] as RequestInit | undefined;
    expect((init?.headers as Record<string, string>).Authorization).toBeUndefined();
  });

  it('adds Authorization to the connection health test request', async () => {
    saveAuthToken('secret-token');
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(jsonResponse({ status: 'ok', service: 'multiagent-backend' }));

    const result = await testBackendConnection('http://127.0.0.1:8080');
    expect(result.ok).toBe(true);
    expect(fetchMock).toHaveBeenCalledWith(
      'http://127.0.0.1:8080/api/health',
      expect.objectContaining({
        headers: expect.objectContaining({ Authorization: 'Bearer secret-token' }),
      }),
    );
  });
});
