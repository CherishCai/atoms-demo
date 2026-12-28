/**
 * 可选访问令牌（对应后端 `API_TOKEN`）的本地存储与请求头注入辅助。
 *
 * - 存储键：`atoms.authToken.v1`（去首尾空白；空串等价于清空；含控制字符/换行的值视为非法并清空）；
 * - 模块级缓存：避免每次请求都同步读取 `localStorage`，保存 / 清除时同步更新；
 * - `authHeaders(target?)` 统一生成 `Authorization: Bearer <token>`，未设置令牌时返回空对象；
 *   传入请求目标时会校验目标安全性：仅 https、同源相对路径或本机回环 http 才携带令牌，
 *   避免把 Bearer 令牌发送到用户填写的任意明文 http 来源。
 * - 注意：`localStorage` 为明文存储，请仅在可信设备上保存令牌。
 */
import { getAPIBaseURL, getAgUiEndpoint, isSecureAuthTarget } from './config';

/** 本地存储键。 */
export const AUTH_TOKEN_KEY = 'atoms.authToken.v1';

let authTokenCache: string | null = null;

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function normalizeAuthToken(raw: string): string {
  const trimmed = raw.trim();
  // 拒绝头注入 / 控制字符：非法令牌等价于清空，不写入存储。
  if (hasControlChars(trimmed)) return '';
  return trimmed;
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

function currentConfiguredTarget(): string {
  const endpoint = getAgUiEndpoint();
  if (endpoint) return endpoint;
  return getAPIBaseURL();
}

/**
 * 构造鉴权请求头：已设置令牌时返回 `{ Authorization: 'Bearer <token>' }`，否则返回 `{}`。
 * 传入 `target`（请求 URL）时，仅对安全目标（https / 同源相对 / 本机回环 http / 当前同源 http）
 * 注入令牌；未传入时按当前配置的连接目标判断，未配置连接（本地 mock）时保持兼容直接返回令牌头。
 */
export function authHeaders(target?: string): Record<string, string> {
  const token = getAuthToken();
  if (!token) return {};
  if (target !== undefined) {
    if (!isSecureAuthTarget(target)) return {};
  } else {
    const configured = currentConfiguredTarget();
    if (configured && !isSecureAuthTarget(configured)) return {};
  }
  return { Authorization: `Bearer ${token}` };
}
