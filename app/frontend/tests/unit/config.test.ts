import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  getAPIBaseURL,
  getAgUiEndpoint,
  getConfig,
  getRuntimeConfigError,
  getRuntimeConfigStatus,
  loadRuntimeConfig,
  resetConnectionOverrideCache,
  resetRuntimeConfigForTests,
  saveConnectionOverride,
  subscribeRuntimeConfig,
} from '@/lib/config';
import { isRemoteDataEnabled, resetRemoteState } from '@/lib/remoteData';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('runtime config loading', () => {
  beforeEach(() => {
    resetRuntimeConfigForTests();
    resetConnectionOverrideCache();
    resetRemoteState();
    window.localStorage.clear();
    vi.stubEnv('VITE_AGUI_ENDPOINT', '');
    vi.stubEnv('VITE_API_BASE_URL', '');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    window.localStorage.clear();
    resetConnectionOverrideCache();
    resetRemoteState();
    resetRuntimeConfigForTests();
  });

  it('loads runtime config, updates endpoint/base and notifies subscribers', async () => {
    const listener = vi.fn();
    const unsubscribe = subscribeRuntimeConfig(listener);
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      jsonResponse({
        API_BASE_URL: 'https://backend.example.com',
        AGUI_ENDPOINT: 'https://backend.example.com/api/ag-ui',
      }),
    );

    await loadRuntimeConfig();

    expect(fetchMock).toHaveBeenCalledWith(
      '/api/config',
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(getRuntimeConfigStatus()).toBe('loaded');
    expect(getRuntimeConfigError()).toBeNull();
    expect(listener).toHaveBeenCalledWith('loaded');
    expect(getAgUiEndpoint()).toBe('https://backend.example.com/api/ag-ui');
    expect(getAPIBaseURL()).toBe('https://backend.example.com');
    expect(getConfig().API_BASE_URL).toBe('https://backend.example.com');
    expect(isRemoteDataEnabled()).toBe(true);
    unsubscribe();
  });

  it('aborts the request on timeout, settles loading state and falls back to local mock', async () => {
    let requestSignal: AbortSignal | undefined;
    let aborted = false;
    vi.spyOn(globalThis, 'fetch').mockImplementation((_input, init) => {
      requestSignal = init?.signal ?? undefined;
      return new Promise<Response>((_resolve, reject) => {
        requestSignal?.addEventListener('abort', () => {
          aborted = true;
          reject(new DOMException('Aborted', 'AbortError'));
        });
      });
    });

    const listener = vi.fn();
    const unsubscribe = subscribeRuntimeConfig(listener);
    await loadRuntimeConfig({ timeoutMs: 15 });

    expect(aborted).toBe(true);
    expect(requestSignal?.aborted).toBe(true);
    expect(getRuntimeConfigStatus()).toBe('failed');
    expect(getRuntimeConfigError()).toBe('timeout');
    expect(listener).toHaveBeenCalledWith('failed');
    expect(getConfig().API_BASE_URL).toBe('http://127.0.0.1:8080');
    expect(getAgUiEndpoint()).toBe('');
    expect(isRemoteDataEnabled()).toBe(false);
    unsubscribe();
  });

  it('settles the loading state on timeout even when fetch ignores the abort signal', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(() => new Promise<Response>(() => {}));

    await loadRuntimeConfig({ timeoutMs: 10 });

    expect(getRuntimeConfigStatus()).toBe('failed');
    expect(getRuntimeConfigError()).toBe('timeout');
    expect(getConfig().API_BASE_URL).toBe('http://127.0.0.1:8080');
    expect(getAgUiEndpoint()).toBe('');
  });

  it('cancels the request when the external AbortSignal aborts', async () => {
    let requestSignal: AbortSignal | undefined;
    let aborted = false;
    vi.spyOn(globalThis, 'fetch').mockImplementation((_input, init) => {
      requestSignal = init?.signal ?? undefined;
      return new Promise<Response>((_resolve, reject) => {
        requestSignal?.addEventListener('abort', () => {
          aborted = true;
          reject(new DOMException('Aborted', 'AbortError'));
        });
      });
    });

    const controller = new AbortController();
    const pending = loadRuntimeConfig({ signal: controller.signal });
    controller.abort();
    await pending;

    expect(aborted).toBe(true);
    expect(requestSignal?.aborted).toBe(true);
    expect(getRuntimeConfigStatus()).toBe('failed');
    expect(getRuntimeConfigError()).toBe('aborted');
    expect(getAgUiEndpoint()).toBe('');
  });

  it('does not fetch when the signal is already aborted', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch');
    const controller = new AbortController();
    controller.abort();

    await loadRuntimeConfig({ signal: controller.signal });

    expect(fetchMock).not.toHaveBeenCalled();
    expect(getRuntimeConfigStatus()).toBe('failed');
    expect(getRuntimeConfigError()).toBe('aborted');
  });

  it('marks HTTP failures and malformed responses as failed without staying loading', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch');
    fetchMock.mockResolvedValueOnce(jsonResponse({ error: 'down' }, 500));
    await loadRuntimeConfig();
    expect(getRuntimeConfigStatus()).toBe('failed');
    expect(getRuntimeConfigError()).toBe('http_500');
    expect(getAgUiEndpoint()).toBe('');

    fetchMock.mockResolvedValueOnce(new Response('plain text', { status: 200 }));
    await loadRuntimeConfig();
    expect(getRuntimeConfigStatus()).toBe('failed');
    expect(getRuntimeConfigError()).toBe('invalid_content_type');

    fetchMock.mockResolvedValueOnce(jsonResponse(['not', 'an', 'object']));
    await loadRuntimeConfig();
    expect(getRuntimeConfigStatus()).toBe('failed');
    expect(getRuntimeConfigError()).toBe('invalid_response');

    // 失败后仍按默认配置 / 环境变量回退，且加载态已经结束。
    expect(getConfig().API_BASE_URL).toBe('http://127.0.0.1:8080');
    expect(isRemoteDataEnabled()).toBe(false);
  });

  it('rejects invalid runtime/env endpoints and connection overrides with userinfo or newlines', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      jsonResponse({
        API_BASE_URL: 'http://user:pass@evil.example.com',
        AGUI_ENDPOINT: 'http://user:pass@evil.example.com/api/ag-ui',
      }),
    );
    await loadRuntimeConfig();
    expect(getAgUiEndpoint()).toBe('');
    expect(getAPIBaseURL()).toBe('');

    vi.stubEnv('VITE_AGUI_ENDPOINT', 'https://demo.example.com/api/ag-ui\r\nX-Injected: 1');
    resetRuntimeConfigForTests();
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse({}, 404));
    await loadRuntimeConfig();
    expect(getAgUiEndpoint()).toBe('');

    vi.stubEnv('VITE_AGUI_ENDPOINT', '//evil.example.com/api/ag-ui');
    expect(getAgUiEndpoint()).toBe('');

    vi.stubEnv('VITE_AGUI_ENDPOINT', '/api/ag-ui');
    expect(getAgUiEndpoint()).toBe('/api/ag-ui');

    saveConnectionOverride('http://user@127.0.0.1:8080');
    expect(getAgUiEndpoint()).toBe('/api/ag-ui');
  });
});
