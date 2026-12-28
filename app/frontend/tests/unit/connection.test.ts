import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CONNECTION_OVERRIDE_KEY,
  clearConnectionOverride,
  getAPIBaseURL,
  getAgUiEndpoint,
  getConnectionOverride,
  isInsecureBackendBase,
  isLoopbackHostname,
  isSecureAuthTarget,
  loadRuntimeConfig,
  normalizeBackendBase,
  resetConnectionOverrideCache,
  resetRuntimeConfigForTests,
  saveConnectionOverride,
} from '@/lib/config';
import { healthUrl, parseHealthPayload, testBackendConnection } from '@/lib/connection';
import { clearAuthToken, resetAuthTokenCache, saveAuthToken } from '@/lib/authToken';
import { isRemoteDataEnabled, remoteApiBase, resetRemoteState } from '@/lib/remoteData';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('connection override priority', () => {
  beforeEach(() => {
    resetRemoteState();
    window.localStorage.clear();
    resetConnectionOverrideCache();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    window.localStorage.clear();
    resetConnectionOverrideCache();
    resetRuntimeConfigForTests();
    resetRemoteState();
  });

  it('normalizes backend addresses and strips /api or /ag-ui suffixes', () => {
    expect(normalizeBackendBase('  http://127.0.0.1:8080/ ')).toBe('http://127.0.0.1:8080');
    expect(normalizeBackendBase('http://127.0.0.1:8080/api')).toBe('http://127.0.0.1:8080');
    expect(normalizeBackendBase('http://127.0.0.1:8080/api/ag-ui/')).toBe('http://127.0.0.1:8080');
    expect(normalizeBackendBase('https://demo.example.com/')).toBe('https://demo.example.com');
    expect(normalizeBackendBase('')).toBe('');
    expect(normalizeBackendBase('127.0.0.1:8080')).toBe('');
    expect(normalizeBackendBase('ftp://127.0.0.1')).toBe('');
  });

  it('rejects backend addresses with userinfo, control characters, whitespace or query/hash', () => {
    expect(normalizeBackendBase('http://user:pass@127.0.0.1:8080')).toBe('');
    expect(normalizeBackendBase('http://user@127.0.0.1:8080')).toBe('');
    expect(normalizeBackendBase('http://127.0.0.1:8080\nhttp://evil.example.com')).toBe('');
    expect(normalizeBackendBase('http://127.0.0.1:8080\r\nX-Test: 1')).toBe('');
    expect(normalizeBackendBase('http://127.0.0.1:8080/ evil')).toBe('');
    expect(normalizeBackendBase('http://127.0.0.1:8080?redirect=http://evil.example.com')).toBe('');
    expect(normalizeBackendBase('http://127.0.0.1:8080#fragment')).toBe('');
    expect(normalizeBackendBase('http://127.0.0.1:8080\\@evil.example.com')).toBe('');
    expect(normalizeBackendBase('https://demo.example.com/base')).toBe(
      'https://demo.example.com/base',
    );
  });

  it('classifies loopback and insecure plain-http targets', () => {
    expect(isLoopbackHostname('localhost')).toBe(true);
    expect(isLoopbackHostname('app.localhost')).toBe(true);
    expect(isLoopbackHostname('127.0.0.1')).toBe(true);
    expect(isLoopbackHostname('127.8.0.1')).toBe(true);
    expect(isLoopbackHostname('[::1]')).toBe(true);
    expect(isLoopbackHostname('192.168.1.20')).toBe(false);

    expect(isInsecureBackendBase('http://127.0.0.1:8080')).toBe(false);
    expect(isInsecureBackendBase('http://localhost:8080')).toBe(false);
    expect(isInsecureBackendBase('https://demo.example.com')).toBe(false);
    expect(isInsecureBackendBase('http://192.168.1.20:8080')).toBe(true);
    expect(isInsecureBackendBase('http://evil.example.com')).toBe(true);
    expect(isInsecureBackendBase('not-a-url')).toBe(false);
  });

  it('allows auth only for https, relative same-origin and loopback http targets', () => {
    expect(isSecureAuthTarget('/api/projects')).toBe(true);
    expect(isSecureAuthTarget('//evil.example.com/api/projects')).toBe(false);
    expect(isSecureAuthTarget('http://127.0.0.1:8080/api/health')).toBe(true);
    expect(isSecureAuthTarget('http://localhost:8080/api/health')).toBe(true);
    expect(isSecureAuthTarget('https://demo.example.com/api/health')).toBe(true);
    expect(isSecureAuthTarget('http://192.168.1.20:8080/api/health')).toBe(false);
    expect(isSecureAuthTarget('http://evil.example.com/api/health')).toBe(false);
    expect(isSecureAuthTarget('http://user@127.0.0.1:8080')).toBe(false);
  });

  it('rejects invalid env AG-UI endpoints and accepts same-origin relative paths', () => {
    vi.stubEnv('VITE_AGUI_ENDPOINT', 'https://demo.example.com/api/ag-ui');
    expect(getAgUiEndpoint()).toBe('https://demo.example.com/api/ag-ui');

    vi.stubEnv('VITE_AGUI_ENDPOINT', 'http://user:pass@evil.example.com/api/ag-ui');
    expect(getAgUiEndpoint()).toBe('');

    vi.stubEnv('VITE_AGUI_ENDPOINT', 'https://demo.example.com/api/ag-ui\r\nX-Test: 1');
    expect(getAgUiEndpoint()).toBe('');

    vi.stubEnv('VITE_AGUI_ENDPOINT', '//evil.example.com/api/ag-ui');
    expect(getAgUiEndpoint()).toBe('');

    vi.stubEnv('VITE_AGUI_ENDPOINT', '/api/ag-ui/');
    expect(getAgUiEndpoint()).toBe('/api/ag-ui');
  });

  it('rejects invalid API base URLs while keeping relative same-origin paths', async () => {
    resetRuntimeConfigForTests();
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('not found', { status: 404 }));
    await loadRuntimeConfig();

    vi.stubEnv('VITE_API_BASE_URL', 'http://user:pass@evil.example.com');
    resetConnectionOverrideCache();
    expect(getAPIBaseURL()).toBe('');

    vi.stubEnv('VITE_API_BASE_URL', 'http://127.0.0.1:8080\nhttp://evil.example.com');
    expect(getAPIBaseURL()).toBe('');

    vi.stubEnv('VITE_API_BASE_URL', '/backend/');
    expect(getAPIBaseURL()).toBe('/backend');
  });

  it('keeps the default local mock behaviour when no override is saved', () => {
    expect(getConnectionOverride()).toBe('');
    expect(getAgUiEndpoint()).toBe('');
    expect(isRemoteDataEnabled()).toBe(false);
    expect(remoteApiBase()).toBe('');
  });

  it('lets the localStorage override win over environment variables', () => {
    vi.stubEnv('VITE_AGUI_ENDPOINT', 'http://env-host:9000/api/ag-ui');
    vi.stubEnv('VITE_API_BASE_URL', 'http://env-host:9000');

    expect(getAgUiEndpoint()).toBe('http://env-host:9000/api/ag-ui');
    expect(isRemoteDataEnabled()).toBe(true);

    saveConnectionOverride('http://127.0.0.1:8080');
    expect(window.localStorage.getItem(CONNECTION_OVERRIDE_KEY)).toBe('http://127.0.0.1:8080');
    expect(getAgUiEndpoint()).toBe('http://127.0.0.1:8080/api/ag-ui');
    expect(getAPIBaseURL()).toBe('http://127.0.0.1:8080');
    expect(remoteApiBase()).toBe('http://127.0.0.1:8080');
    expect(isRemoteDataEnabled()).toBe(true);
  });

  it('enables remote mode from a saved override even without env variables', () => {
    vi.stubEnv('VITE_AGUI_ENDPOINT', '');
    expect(isRemoteDataEnabled()).toBe(false);

    saveConnectionOverride('http://127.0.0.1:8080/api');
    expect(getConnectionOverride()).toBe('http://127.0.0.1:8080');
    expect(getAgUiEndpoint()).toBe('http://127.0.0.1:8080/api/ag-ui');
    expect(isRemoteDataEnabled()).toBe(true);
    expect(remoteApiBase()).toBe('http://127.0.0.1:8080');
  });

  it('clears the override and restores env defaults or local mock', () => {
    vi.stubEnv('VITE_AGUI_ENDPOINT', '');
    saveConnectionOverride('http://127.0.0.1:8080');
    expect(getAgUiEndpoint()).toBe('http://127.0.0.1:8080/api/ag-ui');

    clearConnectionOverride();
    expect(window.localStorage.getItem(CONNECTION_OVERRIDE_KEY)).toBeNull();
    expect(getAgUiEndpoint()).toBe('');
    expect(isRemoteDataEnabled()).toBe(false);

    // An empty or invalid value also clears the stored override.
    saveConnectionOverride('http://127.0.0.1:8080');
    saveConnectionOverride('not-a-url');
    expect(window.localStorage.getItem(CONNECTION_OVERRIDE_KEY)).toBeNull();
  });

  it('falls back to the env endpoint after clearing an override that shadowed it', () => {
    vi.stubEnv('VITE_AGUI_ENDPOINT', 'http://env-host:9000/api/ag-ui');
    saveConnectionOverride('http://127.0.0.1:8080');
    expect(getAgUiEndpoint()).toBe('http://127.0.0.1:8080/api/ag-ui');

    clearConnectionOverride();
    expect(getAgUiEndpoint()).toBe('http://env-host:9000/api/ag-ui');
  });

  it('caches the override in memory instead of reading localStorage on every access', () => {
    const getItemSpy = vi.spyOn(Storage.prototype, 'getItem');
    // 首次读取会从 localStorage 初始化缓存。
    expect(getConnectionOverride()).toBe('');
    const initialReads = getItemSpy.mock.calls.length;
    expect(getConnectionOverride()).toBe('');
    expect(getAgUiEndpoint()).toBe('');
    expect(getItemSpy.mock.calls.length).toBe(initialReads);

    saveConnectionOverride('http://127.0.0.1:8080');
    const readsAfterSave = getItemSpy.mock.calls.length;
    expect(getConnectionOverride()).toBe('http://127.0.0.1:8080');
    expect(getAgUiEndpoint()).toBe('http://127.0.0.1:8080/api/ag-ui');
    expect(getItemSpy.mock.calls.length).toBe(readsAfterSave);

    clearConnectionOverride();
    expect(getConnectionOverride()).toBe('');
  });
});

describe('connection test helpers', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('builds the health url and rejects invalid bases', () => {
    expect(healthUrl('http://127.0.0.1:8080')).toBe('http://127.0.0.1:8080/api/health');
    expect(healthUrl('http://127.0.0.1:8080/api/')).toBe('http://127.0.0.1:8080/api/health');
    expect(healthUrl('')).toBe('');
    expect(healthUrl('localhost:8080')).toBe('');
  });

  it('parses health payloads and rejects malformed bodies', () => {
    expect(parseHealthPayload({ status: 'ok', llm_mode: 'mock' })).toEqual({
      status: 'ok',
      llm_mode: 'mock',
    });
    expect(parseHealthPayload({ status: 'ok' })).not.toBeNull();
    expect(parseHealthPayload({})).toBeNull();
    expect(parseHealthPayload({ status: 1 })).toBeNull();
    expect(parseHealthPayload(null)).toBeNull();
    expect(parseHealthPayload([])).toBeNull();
  });

  it('reports success with llm_mode and sandbox_runtime from /api/health', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      jsonResponse({
        status: 'ok',
        service: 'multiagent-backend',
        llm_mode: 'mock',
        llm_model: null,
        sandbox_runtime: 'none',
        sandbox_image: 'rust:latest',
        sandbox_enabled: true,
      }),
    );

    const result = await testBackendConnection('http://127.0.0.1:8080/');
    expect(fetchMock).toHaveBeenCalledWith(
      'http://127.0.0.1:8080/api/health',
      expect.objectContaining({ headers: { Accept: 'application/json' } }),
    );
    expect(result.ok).toBe(true);
    expect(result.base).toBe('http://127.0.0.1:8080');
    expect(result.health?.llm_mode).toBe('mock');
    expect(result.health?.sandbox_runtime).toBe('none');
    expect(fetchMock).toHaveBeenCalledWith(
      'http://127.0.0.1:8080/api/projects',
      expect.objectContaining({ headers: { Accept: 'application/json' } }),
    );
  });

  it('fails the connection test when the protected endpoint rejects the token', async () => {
    saveAuthToken('secret-token');
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith('/api/health')) return jsonResponse({ status: 'ok' });
      if (url.endsWith('/api/projects')) {
        return jsonResponse({ error: { code: 'unauthorized', message: '缺少或无效的访问令牌' } }, 401);
      }
      return jsonResponse({}, 404);
    });

    try {
      const result = await testBackendConnection('http://127.0.0.1:8080');
      expect(result.ok).toBe(false);
      expect(result.reason).toBe('后端已启用访问控制：访问令牌缺失或无效');
      expect(result.health?.status).toBe('ok');
      const [, authCall] = fetchMock.mock.calls;
      expect(String(authCall[0])).toBe('http://127.0.0.1:8080/api/projects');
      expect(authCall[1]).toEqual(
        expect.objectContaining({
          headers: expect.objectContaining({ Authorization: 'Bearer secret-token' }),
        }),
      );
    } finally {
      clearAuthToken();
      resetAuthTokenCache();
    }
  });

  it('reports the reason for HTTP errors, abnormal status and network failures', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch');

    fetchMock.mockResolvedValueOnce(jsonResponse({ error: { message: 'boom' } }, 500));
    expect(await testBackendConnection('http://127.0.0.1:8080')).toEqual({
      ok: false,
      base: 'http://127.0.0.1:8080',
      reason: '健康检查失败（HTTP 500）',
    });

    fetchMock.mockResolvedValueOnce(jsonResponse({ status: 'degraded' }));
    const degraded = await testBackendConnection('http://127.0.0.1:8080');
    expect(degraded.ok).toBe(false);
    expect(degraded.reason).toBe('健康检查返回异常状态');

    fetchMock.mockResolvedValueOnce(new Response('not json', { status: 200 }));
    const badBody = await testBackendConnection('http://127.0.0.1:8080');
    expect(badBody.ok).toBe(false);
    expect(badBody.reason).toBe('健康检查返回了无法解析的响应');

    fetchMock.mockRejectedValueOnce(new Error('Failed to fetch'));
    expect(await testBackendConnection('http://127.0.0.1:8080')).toEqual({
      ok: false,
      base: 'http://127.0.0.1:8080',
      reason: 'Failed to fetch',
    });
  });

  it('reports a timeout and rejects an empty address without fetching', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(new DOMException('Aborted', 'AbortError'));
          });
        }),
    );

    const timeout = await testBackendConnection('http://127.0.0.1:8080', 10);
    expect(timeout.ok).toBe(false);
    expect(timeout.reason).toBe('请求超时');
    expect(fetchMock).toHaveBeenCalledTimes(1);

    fetchMock.mockClear();
    const empty = await testBackendConnection('   ');
    expect(empty.ok).toBe(false);
    expect(empty.reason).toContain('请先填写有效的后端地址');
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
