/**
 * 可选访问令牌（对应后端 `API_TOKEN`）的本地存储与请求头注入辅助。
 *
 * - 存储键：`atoms.authToken.v1`（去首尾空白；空串等价于清空）；
 * - 模块级缓存：避免每次请求都同步读取 `localStorage`，保存 / 清除时同步更新；
 * - `authHeaders()` 统一生成 `Authorization: Bearer <token>`，未设置令牌时返回空对象。
 */

/** 本地存储键。 */
export const AUTH_TOKEN_KEY = 'atoms.authToken.v1';

let authTokenCache: string | null = null;

function normalizeAuthToken(raw: string): string {
  return raw.trim();
}

function readAuthTokenFromStorage(): string {
  try {
    return normalizeAuthToken(window.localStorage.getItem(AUTH_TOKEN_KEY) ?? '');
  } catch {
    return '';
  }
}

/** 读取已保存的访问令牌（未设置时返回空串）。 */
export function getAuthToken(): string {
  if (authTokenCache === null) {
    authTokenCache = readAuthTokenFromStorage();
  }
  return authTokenCache;
}

/** 保存访问令牌（空串等价于清空）；返回规范化后的令牌。 */
export function saveAuthToken(raw: string): string {
  const token = normalizeAuthToken(raw);
  authTokenCache = token;
  try {
    if (token) window.localStorage.setItem(AUTH_TOKEN_KEY, token);
    else window.localStorage.removeItem(AUTH_TOKEN_KEY);
  } catch {
    // localStorage 不可用时忽略（本次会话内仍生效）
  }
  return token;
}

/** 清除已保存的访问令牌。 */
export function clearAuthToken(): void {
  authTokenCache = '';
  try {
    window.localStorage.removeItem(AUTH_TOKEN_KEY);
  } catch {
    // ignore
  }
}

/** 测试辅助：丢弃模块缓存，下次读取重新从 localStorage 初始化。 */
export function resetAuthTokenCache(): void {
  authTokenCache = null;
}

/** 构造鉴权请求头：已设置令牌时返回 `{ Authorization: 'Bearer <token>' }`，否则返回 `{}`。 */
export function authHeaders(): Record<string, string> {
  const token = getAuthToken();
  return token ? { Authorization: `Bearer ${token}` } : {};
}
