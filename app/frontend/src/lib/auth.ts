/**
 * 管理员登录会话辅助：会话探测、登录 / 退出、CSRF 令牌与统一鉴权 fetch 封装。
 *
 * - 后端开启 `AUTH_ENABLED=true` 时使用 HttpOnly + SameSite=Strict 会话 Cookie 认证，
 *   非安全请求通过 `X-CSRF-Token` 请求头防 CSRF；令牌保存在内存，不写入 localStorage。
 * - `authFetch` 统一注入 `Authorization`（若配置了 API_TOKEN）/ `X-CSRF-Token` 并开启
 *   `credentials: 'include'`；收到 401 时派发 `atoms:auth-required` 事件，由登录门禁重新探测。
 */
import { getAPIBaseURL, getAgUiEndpoint } from './config';
import { authHeaders } from './authToken';
import { idbClearSnapshot } from './persistence';
import { apiBaseFromEndpoint } from './async';

export interface AuthSessionInfo {
  auth_enabled: boolean;
  authenticated: boolean;
  username?: string | null;
  csrf_token?: string | null;
  method?: string;
  config_error?: boolean;
}

export interface ProbeAuthResult extends AuthSessionInfo {
  /** 是否能连接到后端；后端不可达时按「未启用登录」处理，避免阻塞本地 mock 演示。 */
  reachable: boolean;
}

/** 401 事件名：任意 API 返回 401 时派发，登录门禁监听后重新探测会话。 */
export const AUTH_REQUIRED_EVENT = 'atoms:auth-required';
/** CSRF 请求头名称（与后端一致）。 */
export const CSRF_HEADER = 'X-CSRF-Token';

let csrfToken: string | null = null;
let sessionAuthEnabled = false;

/** 当前会话 CSRF 令牌（仅内存保存）。 */
export function getCsrfToken(): string | null {
  return csrfToken;
}

/** 设置 / 清除 CSRF 令牌。 */
export function setCsrfToken(token: string | null): void {
  csrfToken = token && token.trim() ? token.trim() : null;
}

/** 当前后端是否启用了管理员登录认证（最近一次探测结果）。 */
export function isSessionAuthEnabled(): boolean {
  return sessionAuthEnabled;
}

/** 测试辅助：重置内存中的认证状态。 */
export function resetAuthStateForTests(): void {
  csrfToken = null;
  sessionAuthEnabled = false;
}

/**
 * 清理本地工作区缓存（localStorage 中的工作区快照 / 草稿 / 运行来源与 IndexedDB 快照），
 * 避免退出或切换会话后残留此前加载的项目、会话与文件正文。
 * 默认保留连接设置与访问令牌；退出登录时一并移除访问令牌。
 */
export async function clearLocalWorkspaceCache(includeAuthToken = false): Promise<void> {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      const removable: string[] = [];
      for (let i = 0; i < window.localStorage.length; i += 1) {
        const key = window.localStorage.key(i);
        if (!key) continue;
        const isWorkspaceCache =
          key.startsWith('atoms.multiagent.') ||
          key.startsWith('atoms.composer.draft.') ||
          key.startsWith('atoms.runSource.');
        if (isWorkspaceCache || (includeAuthToken && key === 'atoms.authToken.v1')) {
          removable.push(key);
        }
      }
      for (const key of removable) window.localStorage.removeItem(key);
    }
  } catch {
    // localStorage 不可用时忽略
  }
  try {
    await idbClearSnapshot();
  } catch {
    // IndexedDB 不可用或清理失败时忽略
  }
}

/** 拼接后端 API 地址（复用统一的端点基址推导，与 remoteData / sandboxClient 保持一致）。 */
export function authApiUrl(path: string): string {
  const endpoint = getAgUiEndpoint();
  if (endpoint) {
    return `${apiBaseFromEndpoint(endpoint)}${path}`;
  }
  const raw = getAPIBaseURL().replace(/\/+$/, '');
  return `${raw}/api${path}`;
}

function mergeHeaders(base: HeadersInit | undefined, extra: Record<string, string>): HeadersInit {
  if (base instanceof Headers) {
    const merged = new Headers(base);
    for (const [key, value] of Object.entries(extra)) merged.set(key, value);
    return merged;
  }
  if (Array.isArray(base)) {
    const merged = new Headers(base);
    for (const [key, value] of Object.entries(extra)) merged.set(key, value);
    return merged;
  }
  return { ...(base ?? {}), ...extra };
}

function notifyAuthRequired(): void {
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
    window.dispatchEvent(new Event(AUTH_REQUIRED_EVENT));
  }
}

function isSameOriginUrl(url: string): boolean {
  if (typeof window === 'undefined' || !window.location?.origin) return false;
  try {
    return new URL(url, window.location.href).origin === window.location.origin;
  } catch {
    return false;
  }
}

/**
 * 鉴权 fetch 的默认凭据策略：启用管理员登录或同源请求时携带 Cookie；
 * 跨源且未启用登录（例如 `API_TOKEN` + `CORS_ORIGIN=*` 本地开发）使用 `same-origin`，
 * 避免浏览器因通配 CORS 不允许凭据而拒绝整个请求。
 */
function credentialsFor(url: string): RequestCredentials {
  if (sessionAuthEnabled) return 'include';
  return isSameOriginUrl(url) ? 'include' : 'same-origin';
}

/**
 * 统一鉴权 fetch：合并调用方请求头、Bearer 令牌（如已配置）与 CSRF 令牌，
 * 按目标与登录模式携带凭据 Cookie；401 时通知登录门禁重新探测。
 */
export async function authFetch(
  input: RequestInfo | URL,
  init: RequestInit = {},
): Promise<Response> {
  const url =
    typeof input === 'string'
      ? input
      : input instanceof URL
        ? input.toString()
        : input.url;
  const extra: Record<string, string> = { ...authHeaders(url) };
  if (csrfToken) extra[CSRF_HEADER] = csrfToken;
  const response = await fetch(input, {
    ...init,
    headers: mergeHeaders(init.headers, extra),
    credentials: init.credentials ?? credentialsFor(url),
  });
  if (response.status === 401) notifyAuthRequired();
  return response;
}

/** 探测当前后端认证状态与登录会话。 */
export async function probeAuthSession(): Promise<ProbeAuthResult> {
  try {
    const url = authApiUrl('/auth/session');
    const response = await fetch(url, {
      method: 'GET',
      headers: { Accept: 'application/json', ...authHeaders(url) },
      credentials: 'include',
    });
    if (!response.ok) {
      sessionAuthEnabled = false;
      csrfToken = null;
      return { reachable: true, auth_enabled: false, authenticated: false };
    }
    const body = (await response.json()) as Partial<AuthSessionInfo> | null;
    const authEnabled = body?.auth_enabled === true;
    const authenticated = body?.authenticated === true;
    sessionAuthEnabled = authEnabled;
    csrfToken =
      authEnabled && authenticated && typeof body?.csrf_token === 'string' && body.csrf_token
        ? body.csrf_token
        : null;
    return {
      reachable: true,
      auth_enabled: authEnabled,
      authenticated,
      username: typeof body?.username === 'string' ? body.username : null,
      csrf_token: csrfToken,
      ...(typeof body?.method === 'string' ? { method: body.method } : {}),
      ...(body?.config_error === true ? { config_error: true } : {}),
    };
  } catch {
    sessionAuthEnabled = false;
    csrfToken = null;
    return { reachable: false, auth_enabled: false, authenticated: false };
  }
}

/** 管理员账号密码登录；成功后保存内存 CSRF 令牌。 */
export async function loginWithPassword(
  username: string,
  password: string,
): Promise<{ username: string }> {
  const url = authApiUrl('/auth/login');
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    credentials: 'include',
    body: JSON.stringify({ username, password }),
  });
  if (response.ok) {
    let body: { username?: string; csrf_token?: string } = {};
    try {
      body = (await response.json()) as { username?: string; csrf_token?: string };
    } catch {
      // 响应体解析失败时仍按成功处理（Cookie 已下发）
    }
    csrfToken = typeof body.csrf_token === 'string' && body.csrf_token ? body.csrf_token : null;
    sessionAuthEnabled = true;
    await clearLocalWorkspaceCache(false);
    return { username: typeof body.username === 'string' ? body.username : username };
  }
  let message = '登录失败，请稍后重试';
  let code = '';
  try {
    const body = (await response.json()) as { error?: { message?: string; code?: string } };
    if (body?.error?.message) message = body.error.message;
    if (body?.error?.code) code = body.error.code;
  } catch {
    // 非 JSON 错误：使用默认提示
  }
  const error = new Error(message) as Error & { status?: number; code?: string };
  error.status = response.status;
  if (code) error.code = code;
  throw error;
}

/** 退出登录：调用后端删除会话并清除本地 CSRF 令牌。 */
export async function logoutSession(): Promise<void> {
  try {
    const url = authApiUrl('/auth/logout');
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (csrfToken) headers[CSRF_HEADER] = csrfToken;
    await fetch(url, { method: 'POST', headers, credentials: 'include' });
  } catch {
    // 网络失败时仍清理本地状态
  } finally {
    csrfToken = null;
    await clearLocalWorkspaceCache(true);
  }
}
