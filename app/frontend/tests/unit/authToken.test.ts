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
import {
  clearConnectionOverride,
  resetConnectionOverrideCache,
  saveConnectionOverride,
} from '@/lib/config';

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
    resetConnectionOverrideCache();
    resetRemoteState();
    vi.stubEnv('VITE_AGUI_ENDPOINT', '');
    vi.stubEnv('VITE_API_BASE_URL', '');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    window.localStorage.clear();
    resetAuthTokenCache();
    clearConnectionOverride();
    resetConnectionOverrideCache();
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

  it('rejects tokens containing control characters or newlines', () => {
    saveAuthToken('valid-token');
    expect(window.localStorage.getItem(AUTH_TOKEN_KEY)).toBe('valid-token');

    expect(saveAuthToken('bad\r\nX-Injected: 1')).toBe('');
    expect(window.localStorage.getItem(AUTH_TOKEN_KEY)).toBeNull();
    expect(getAuthToken()).toBe('');
    expect(authHeaders()).toEqual({});
  });
});

describe('auth header injection on remote requests', () => {
  beforeEach(() => {
    window.localStorage.clear();
    resetAuthTokenCache();
    resetConnectionOverrideCache();
    resetRemoteState();
    vi.stubEnv('VITE_AGUI_ENDPOINT', 'http://127.0.0.1:8080/api/ag-ui');
    vi.stubEnv('VITE_API_BASE_URL', '');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    window.localStorage.clear();
    resetAuthTokenCache();
    clearConnectionOverride();
    resetConnectionOverrideCache();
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
    expect((init?.headers as Record<string, string> | undefined)?.Authorization).toBeUndefined();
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

  it('only attaches Authorization to secure targets', () => {
    saveAuthToken('secret-token');

    expect(authHeaders('http://127.0.0.1:8080/api/projects')).toEqual({
      Authorization: 'Bearer secret-token',
    });
    expect(authHeaders('/api/projects')).toEqual({ Authorization: 'Bearer secret-token' });
    expect(authHeaders('https://demo.example.com/api/projects')).toEqual({
      Authorization: 'Bearer secret-token',
    });
    expect(authHeaders('//evil.example.com/api/projects')).toEqual({});
    expect(authHeaders('http://192.168.1.20:8080/api/projects')).toEqual({});
    expect(authHeaders('http://evil.example.com/api/projects')).toEqual({});
  });

  it('does not send Authorization to insecure plain-http overrides or health tests', async () => {
    saveAuthToken('secret-token');
    saveConnectionOverride('http://192.168.1.20:8080');
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith('/api/health')) {
        return jsonResponse({ status: 'ok', service: 'multiagent-backend' });
      }
      return jsonResponse([]);
    });

    await listProjects();
    const projectsCall = fetchMock.mock.calls.find(([url]) =>
      String(url).endsWith('/api/projects'),
    );
    expect(String(projectsCall?.[0])).toBe('http://192.168.1.20:8080/api/projects');
    const projectsInit = projectsCall?.[1] as RequestInit | undefined;
    expect((projectsInit?.headers as Record<string, string> | undefined)?.Authorization).toBeUndefined();

    const healthResult = await testBackendConnection('http://192.168.1.20:8080');
    expect(healthResult.ok).toBe(true);
    const healthCall = fetchMock.mock.calls.find(([url]) => String(url).endsWith('/api/health'));
    const healthInit = healthCall?.[1] as RequestInit | undefined;
    expect((healthInit?.headers as Record<string, string> | undefined)?.Authorization).toBeUndefined();

    // 未显式传目标的 authHeaders() 也会根据当前不安全的连接配置拒绝注入。
    expect(authHeaders()).toEqual({});
  });
});
