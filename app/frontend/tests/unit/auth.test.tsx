import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import {
  AUTH_REQUIRED_EVENT,
  authFetch,
  getCsrfToken,
  loginWithPassword,
  logoutSession,
  probeAuthSession,
  resetAuthStateForTests,
  setCsrfToken,
} from '@/lib/auth';
import { resetAuthTokenCache, saveAuthToken } from '@/lib/authToken';
import { clearConnectionOverride, resetConnectionOverrideCache, resetRuntimeConfigForTests } from '@/lib/config';
import { resetRemoteState } from '@/lib/remoteData';
import AuthGate from '@/components/auth/AuthGate';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('frontend auth helpers', () => {
  beforeEach(() => {
    window.localStorage.clear();
    resetAuthStateForTests();
    resetAuthTokenCache();
    resetConnectionOverrideCache();
    resetRemoteState();
    resetRuntimeConfigForTests();
    vi.stubEnv('VITE_AGUI_ENDPOINT', '');
    vi.stubEnv('VITE_API_BASE_URL', '');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    window.localStorage.clear();
    resetAuthStateForTests();
    resetAuthTokenCache();
    clearConnectionOverride();
    resetConnectionOverrideCache();
    resetRemoteState();
  });

  it('probeAuthSession reads session state and stores csrf token in memory only', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      jsonResponse({
        auth_enabled: true,
        authenticated: true,
        username: 'admin',
        csrf_token: 'csrf-123',
      }),
    );
    vi.stubGlobal('fetch', fetchMock);
    const result = await probeAuthSession();
    expect(result.auth_enabled).toBe(true);
    expect(result.authenticated).toBe(true);
    expect(result.username).toBe('admin');
    expect(getCsrfToken()).toBe('csrf-123');
    expect(window.localStorage.length).toBe(0);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toMatch(/\/api\/auth\/session$/);
    expect(init.credentials).toBe('include');
  });

  it('probeAuthSession degrades to auth disabled when backend is unreachable', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('network down')));
    const result = await probeAuthSession();
    expect(result.reachable).toBe(false);
    expect(result.auth_enabled).toBe(false);
    expect(getCsrfToken()).toBeNull();
  });

  it('loginWithPassword saves csrf token and surfaces backend error messages', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ username: 'admin', csrf_token: 'csrf-after-login' }))
      .mockResolvedValueOnce(
        jsonResponse({ error: { code: 'invalid_credentials', message: '用户名或密码错误' } }, 401),
      );
    vi.stubGlobal('fetch', fetchMock);

    const ok = await loginWithPassword('admin', 'secret-password');
    expect(ok.username).toBe('admin');
    expect(getCsrfToken()).toBe('csrf-after-login');
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toMatch(/\/api\/auth\/login$/);
    expect(init.method).toBe('POST');
    expect(init.credentials).toBe('include');
    expect(JSON.parse(String(init.body))).toEqual({ username: 'admin', password: 'secret-password' });

    await expect(loginWithPassword('admin', 'wrong')).rejects.toMatchObject({
      message: '用户名或密码错误',
      status: 401,
    });
  });

  it('authFetch injects bearer token, csrf header and credentials, and emits auth-required on 401', async () => {
    saveAuthToken('api-token');
    setCsrfToken('csrf-xyz');
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ ok: true }))
      .mockResolvedValueOnce(jsonResponse({ error: { code: 'unauthorized', message: 'x' } }, 401));
    vi.stubGlobal('fetch', fetchMock);

    // 同源请求默认携带 Cookie 凭据
    await authFetch('/api/projects', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
    });
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(init.credentials).toBe('include');
    expect(init.headers).toMatchObject({
      'Content-Type': 'application/json',
      Authorization: 'Bearer api-token',
      'X-CSRF-Token': 'csrf-xyz',
    });

    const listener = vi.fn();
    window.addEventListener(AUTH_REQUIRED_EVENT, listener);
    await authFetch('/api/projects');
    expect(listener).toHaveBeenCalledTimes(1);
    window.removeEventListener(AUTH_REQUIRED_EVENT, listener);
  });

  it('authFetch uses same-origin credentials for cross-origin token mode so wildcard CORS still works', async () => {
    saveAuthToken('api-token');
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ ok: true }));
    vi.stubGlobal('fetch', fetchMock);
    await authFetch('http://127.0.0.1:8080/api/projects');
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(init.credentials).toBe('same-origin');
    expect(init.headers).toMatchObject({ Authorization: 'Bearer api-token' });
  });

  it('authFetch includes cookies for cross-origin requests when session auth is enabled', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        jsonResponse({ auth_enabled: true, authenticated: true, username: 'admin', csrf_token: 'c1' }),
      )
      .mockResolvedValueOnce(jsonResponse({ ok: true }));
    vi.stubGlobal('fetch', fetchMock);
    await probeAuthSession();
    await authFetch('http://localhost:8080/api/projects');
    const [, init] = fetchMock.mock.calls[1] as [string, RequestInit];
    expect(init.credentials).toBe('include');
    expect(init.headers).toMatchObject({ 'X-CSRF-Token': 'c1' });
  });

  it('logoutSession sends csrf token and clears memory csrf', async () => {
    setCsrfToken('csrf-logout');
    const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', fetchMock);
    await logoutSession();
    expect(getCsrfToken()).toBeNull();
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toMatch(/\/api\/auth\/logout$/);
    expect(init.method).toBe('POST');
    expect(init.credentials).toBe('include');
    expect(init.headers).toMatchObject({ 'X-CSRF-Token': 'csrf-logout' });
  });
});

describe('AuthGate', () => {
  beforeEach(() => {
    resetAuthStateForTests();
    resetConnectionOverrideCache();
    resetRuntimeConfigForTests();
    vi.stubEnv('VITE_AGUI_ENDPOINT', '');
    vi.stubEnv('VITE_API_BASE_URL', '');
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    resetAuthStateForTests();
  });

  it('renders children directly when auth is disabled', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        jsonResponse({ auth_enabled: false, authenticated: false }),
      ),
    );
    render(
      <AuthGate>
        <div>工作台内容</div>
      </AuthGate>,
    );
    expect(await screen.findByText('工作台内容')).toBeInTheDocument();
  });

  it('shows login form when auth is enabled and unauthenticated, then reveals app after login', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/api/auth/session')) {
        // 登录前后探测结果不同：首次未登录，LoginPage 登录成功后应用直接切换
        return jsonResponse({ auth_enabled: true, authenticated: false });
      }
      if (url.endsWith('/api/auth/login') && init?.method === 'POST') {
        return jsonResponse({ username: 'admin', csrf_token: 'csrf-login' });
      }
      return jsonResponse({ error: { code: 'not_found', message: 'not found' } }, 404);
    });
    vi.stubGlobal('fetch', fetchMock);

    render(
      <AuthGate>
        <div>工作台内容</div>
      </AuthGate>,
    );

    expect(await screen.findByRole('heading', { name: '管理员登录' })).toBeInTheDocument();
    expect(screen.queryByText('工作台内容')).not.toBeInTheDocument();

    fireEvent.change(screen.getByLabelText('用户名'), { target: { value: 'admin' } });
    fireEvent.change(screen.getByLabelText('密码'), { target: { value: 'Str0ng-Pass-123!' } });
    fireEvent.click(screen.getByRole('button', { name: '登录' }));

    await waitFor(() => {
      expect(screen.getByText('工作台内容')).toBeInTheDocument();
    });
    expect(getCsrfToken()).toBe('csrf-login');
  });

  it('shows login error and stays on login page when credentials are rejected', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/api/auth/session')) {
        return jsonResponse({ auth_enabled: true, authenticated: false });
      }
      if (url.endsWith('/api/auth/login') && init?.method === 'POST') {
        return jsonResponse(
          { error: { code: 'invalid_credentials', message: '用户名或密码错误' } },
          401,
        );
      }
      return jsonResponse({}, 404);
    });
    vi.stubGlobal('fetch', fetchMock);

    render(
      <AuthGate>
        <div>工作台内容</div>
      </AuthGate>,
    );
    expect(await screen.findByRole('heading', { name: '管理员登录' })).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('用户名'), { target: { value: 'admin' } });
    fireEvent.change(screen.getByLabelText('密码'), { target: { value: 'wrong-password' } });
    fireEvent.click(screen.getByRole('button', { name: '登录' }));

    expect(await screen.findByTestId('login-error')).toHaveTextContent('用户名或密码错误');
    expect(screen.queryByText('工作台内容')).not.toBeInTheDocument();
  });
});
