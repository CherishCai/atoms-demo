// Runtime configuration
interface RuntimeConfig {
  API_BASE_URL: string;
  AGUI_ENDPOINT?: string;
}

let runtimeConfig: RuntimeConfig | null = null;

// Configuration loading state
let configLoading = true;

/** 运行时配置加载状态：用于区分「加载中」「已加载」「失败（超时/网络/响应异常）」。 */
export type RuntimeConfigStatus = 'loading' | 'loaded' | 'failed';

let runtimeConfigStatus: RuntimeConfigStatus = 'loading';
let runtimeConfigError: string | null = null;

type RuntimeConfigListener = (status: RuntimeConfigStatus) => void;
const runtimeConfigListeners = new Set<RuntimeConfigListener>();

// Default fallback configuration
const defaultConfig = {
  API_BASE_URL: 'http://127.0.0.1:8080', // Only used if runtime config fails to load
};

export interface LoadRuntimeConfigOptions {
  /** 外部取消信号：中止时立即取消请求并结束加载态（不再永久悬空）。 */
  signal?: AbortSignal;
  /** 超时时间（毫秒）：超时后取消请求、结束加载态并标记失败。 */
  timeoutMs?: number;
}

function createAbortError(): Error {
  if (typeof DOMException !== 'undefined') return new DOMException('Aborted', 'AbortError');
  const err = new Error('Aborted');
  err.name = 'AbortError';
  return err;
}

function isAbortError(err: unknown): boolean {
  return (
    (typeof DOMException !== 'undefined' && err instanceof DOMException && err.name === 'AbortError') ||
    (err instanceof Error && err.name === 'AbortError')
  );
}

/** 让读取响应头/响应体的阶段也能被取消信号中断（即使底层 fetch 忽略 signal）。 */
function raceWithAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(createAbortError());
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const cleanup = () => signal.removeEventListener('abort', onAbort);
    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(createAbortError());
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(value);
      },
      (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      },
    );
  });
}

function notifyRuntimeConfigListeners(): void {
  for (const listener of [...runtimeConfigListeners]) {
    try {
      listener(runtimeConfigStatus);
    } catch {
      // 监听方异常不应影响配置加载完成
    }
  }
}

function finishRuntimeConfigLoad(
  status: Exclude<RuntimeConfigStatus, 'loading'>,
  error: string | null,
): void {
  runtimeConfigStatus = status;
  runtimeConfigError = error;
  configLoading = false;
  notifyRuntimeConfigListeners();
}

/**
 * 订阅运行时配置状态变化（加载完成、失败或恢复成功后触发）。
 * 用于在配置晚于应用挂载到达时刷新远端连接 / 重新水合。
 */
export function subscribeRuntimeConfig(listener: RuntimeConfigListener): () => void {
  runtimeConfigListeners.add(listener);
  return () => {
    runtimeConfigListeners.delete(listener);
  };
}

/** 当前运行时配置加载状态（不触发网络请求）。 */
export function getRuntimeConfigStatus(): RuntimeConfigStatus {
  return runtimeConfigStatus;
}

/** 最近一次配置加载失败原因（成功或加载中返回 null）。 */
export function getRuntimeConfigError(): string | null {
  return runtimeConfigError;
}

/** 测试辅助：把运行时配置与加载状态恢复到模块初始状态。 */
export function resetRuntimeConfigForTests(): void {
  runtimeConfig = null;
  configLoading = true;
  runtimeConfigStatus = 'loading';
  runtimeConfigError = null;
}

// Function to load runtime configuration
export async function loadRuntimeConfig(options: LoadRuntimeConfigOptions = {}): Promise<void> {
  const { signal, timeoutMs } = options;
  configLoading = true;
  runtimeConfigStatus = 'loading';
  runtimeConfigError = null;

  if (signal?.aborted) {
    finishRuntimeConfigLoad('failed', 'aborted');
    return;
  }

  const controller = new AbortController();
  let timedOut = false;
  const onExternalAbort = () => controller.abort();
  signal?.addEventListener('abort', onExternalAbort, { once: true });
  const timer =
    timeoutMs !== undefined && Number.isFinite(timeoutMs) && timeoutMs >= 0
      ? globalThis.setTimeout(() => {
          timedOut = true;
          controller.abort();
        }, timeoutMs)
      : null;

  try {
    // Try to load configuration from a config endpoint
    const response = await raceWithAbort(fetch('/api/config', { signal: controller.signal }), controller.signal);
    if (response.ok) {
      const contentType = response.headers.get('content-type');
      // Only parse as JSON if the response is actually JSON
      if (contentType && contentType.includes('application/json')) {
        const parsed: unknown = await raceWithAbort(response.json(), controller.signal);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          finishRuntimeConfigLoad('failed', 'invalid_response');
          return;
        }
        const record = parsed as Record<string, unknown>;
        const apiBase = typeof record.API_BASE_URL === 'string' ? record.API_BASE_URL : '';
        const aguiEndpoint =
          typeof record.AGUI_ENDPOINT === 'string' ? record.AGUI_ENDPOINT : undefined;
        runtimeConfig = {
          API_BASE_URL: apiBase,
          ...(aguiEndpoint !== undefined ? { AGUI_ENDPOINT: aguiEndpoint } : {}),
        };
        finishRuntimeConfigLoad('loaded', null);
        return;
      }
      finishRuntimeConfigLoad('failed', 'invalid_content_type');
      return;
    }
    finishRuntimeConfigLoad('failed', `http_${response.status}`);
  } catch (error) {
    const failed = timedOut
      ? 'timeout'
      : signal?.aborted || isAbortError(error)
        ? 'aborted'
        : 'network_error';
    if (import.meta.env.DEV) {
      console.warn('Failed to load runtime config, using defaults:', error);
    }
    finishRuntimeConfigLoad('failed', failed);
  } finally {
    if (timer !== null) globalThis.clearTimeout(timer);
    signal?.removeEventListener('abort', onExternalAbort);
  }
}

// Get current configuration
export function getConfig() {
  // If config is still loading, return default config to avoid using stale Vite env vars
  if (configLoading) {
    return defaultConfig;
  }

  // First try runtime config (for Lambda)
  if (runtimeConfig) {
    return runtimeConfig;
  }

  // Then try Vite environment variables (for local development)
  if (import.meta.env.VITE_API_BASE_URL) {
    const viteConfig = {
      API_BASE_URL: import.meta.env.VITE_API_BASE_URL,
    };
    return viteConfig;
  }

  // Finally fall back to default
  return defaultConfig;
}

/** 本地「连接设置」覆盖存储键（值为规范化后的后端地址，例如 `http://127.0.0.1:8080`）。 */
export const CONNECTION_OVERRIDE_KEY = 'atoms.connection.v1';

/** 是否包含控制字符（含 CR/LF）或空白。 */
function hasUnsafeUrlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return /\s/.test(value);
}

/** 解析绝对 http(s) 地址，拒绝 userinfo、控制字符/换行/空白与反斜杠。 */
function parseHttpUrl(raw: string): URL | null {
  if (!raw || hasUnsafeUrlChars(raw) || raw.includes('\\')) return null;
  if (!/^https?:\/\//i.test(raw)) return null;
  try {
    const url = new URL(raw);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    if (!url.hostname) return null;
    // 拒绝 `http://user:pass@host` 形式的 userinfo，避免地址混淆与凭据泄露。
    if (url.username || url.password) return null;
    return url;
  } catch {
    return null;
  }
}

/** 解析后端基址：在绝对 http(s) 基础上额外拒绝查询串 / 片段。 */
function parseBackendBase(raw: string): URL | null {
  const url = parseHttpUrl(raw);
  if (!url) return null;
  if (url.search || url.hash) return null;
  return url;
}

/**
 * 规范化用户填写的后端地址：去空白、去尾部斜杠，并去掉误填的 `/ag-ui`、`/api` 后缀。
 * 仅接受合法的 `http://` / `https://` 地址；空串、非法地址、带 userinfo/换行/空白/查询串等返回空串。
 */
export function normalizeBackendBase(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, '');
  if (!trimmed) return '';
  if (!parseBackendBase(trimmed)) return '';
  return trimmed
    .replace(/\/ag-ui$/i, '')
    .replace(/\/api$/i, '')
    .replace(/\/+$/, '');
}

/** 规范化 AG-UI 端点：允许相对同源路径（单个 `/` 开头），否则必须是合法的 http(s) 地址。 */
function normalizeAgUiEndpoint(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (hasUnsafeUrlChars(trimmed) || trimmed.includes('\\')) return '';
  if (trimmed.startsWith('/')) {
    // `//host` 是协议相对地址，会跳到任意第三方主机，不作同源路径放行。
    if (trimmed.startsWith('//')) return '';
    return trimmed.replace(/\/+$/, '');
  }
  const url = parseHttpUrl(trimmed);
  if (!url) return '';
  if (url.search || url.hash) return '';
  return trimmed.replace(/\/+$/, '');
}

/** 是否为本机回环主机名（localhost、*.localhost、127.0.0.0/8、::1）。 */
export function isLoopbackHostname(hostname: string): boolean {
  const host = hostname
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.$/, '');
  if (!host) return false;
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  if (host === '::1' || host === '0:0:0:0:0:0:0:1' || host === '::ffff:127.0.0.1') return true;
  if (/^127(?:\.\d{1,3}){3}$/.test(host)) {
    return host.split('.').every((part) => Number(part) <= 255);
  }
  return false;
}

/**
 * 后端地址是否为不安全的明文目标：`http://` 且非本机回环、非同源主机。
 * 这类目标不应携带 Bearer 令牌（页面应给出警告并阻止保存令牌）。
 */
export function isInsecureBackendBase(raw: string): boolean {
  const normalized = normalizeBackendBase(raw);
  if (!normalized) return false;
  try {
    const url = new URL(normalized);
    if (url.protocol === 'https:') return false;
    if (isLoopbackHostname(url.hostname)) return false;
    if (
      typeof window !== 'undefined' &&
      window.location?.origin &&
      url.origin === window.location.origin
    ) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * 请求目标是否可以安全携带 Bearer 令牌：同源相对路径、https，或本机回环 / 当前同源 http。
 * 其它明文 http 目标一律视为不安全，不注入 Authorization 头。
 */
export function isSecureAuthTarget(target: string): boolean {
  const trimmed = target.trim();
  if (!trimmed) return false;
  if (hasUnsafeUrlChars(trimmed) || trimmed.includes('\\')) return false;
  if (trimmed.startsWith('/')) return !trimmed.startsWith('//');
  const url = parseHttpUrl(trimmed);
  if (!url) return false;
  if (url.protocol === 'https:') return true;
  if (isLoopbackHostname(url.hostname)) return true;
  if (
    typeof window !== 'undefined' &&
    window.location?.origin &&
    url.origin === window.location.origin
  ) {
    return true;
  }
  return false;
}

/** 模块级缓存：避免每次事件 / 配置读取都同步访问 localStorage；保存或清空时同步更新。 */
let connectionOverrideCache: string | null = null;

function readConnectionOverrideFromStorage(): string {
  try {
    return normalizeBackendBase(window.localStorage.getItem(CONNECTION_OVERRIDE_KEY) ?? '');
  } catch {
    return '';
  }
}

/** 读取「连接设置」保存的后端地址覆盖（无覆盖或非法时返回空串）。 */
export function getConnectionOverride(): string {
  if (connectionOverrideCache === null) {
    connectionOverrideCache = readConnectionOverrideFromStorage();
  }
  return connectionOverrideCache;
}

/** 保存后端地址覆盖（空串或非法地址等价于清空覆盖）；返回规范化后的地址。 */
export function saveConnectionOverride(raw: string): string {
  const normalized = normalizeBackendBase(raw);
  connectionOverrideCache = normalized;
  try {
    if (normalized) window.localStorage.setItem(CONNECTION_OVERRIDE_KEY, normalized);
    else window.localStorage.removeItem(CONNECTION_OVERRIDE_KEY);
  } catch {
    // localStorage 不可用时忽略（本次会话内不生效）
  }
  return normalized;
}

/** 清空「连接设置」覆盖，恢复环境变量 / 运行时配置 / 本地演示。 */
export function clearConnectionOverride(): void {
  connectionOverrideCache = '';
  try {
    window.localStorage.removeItem(CONNECTION_OVERRIDE_KEY);
  } catch {
    // ignore
  }
}

/** 测试辅助：丢弃模块缓存，下次读取重新从 localStorage 初始化。 */
export function resetConnectionOverrideCache(): void {
  connectionOverrideCache = null;
}

// Dynamic API_BASE_URL getter - this will always return the current config
export function getAPIBaseURL(): string {
  // 本地「连接设置」覆盖优先级最高
  const override = getConnectionOverride();
  if (override) return override;
  const baseURL = (getConfig().API_BASE_URL ?? '').trim();
  if (!baseURL) return '';
  // If the base URL is just '/', return empty string to avoid double slashes and incorrect http:// prefix
  if (baseURL === '/') {
    return '';
  }
  // 同源相对路径（单斜杠开头）保持原样，兼容单服务部署。
  if (baseURL.startsWith('/')) {
    if (baseURL.startsWith('//') || hasUnsafeUrlChars(baseURL) || baseURL.includes('\\')) {
      return '';
    }
    return baseURL.replace(/\/+$/, '');
  }
  // 仅接受合法 http(s) 地址，拒绝 userinfo / 换行 / 空白等。
  return normalizeBackendBase(baseURL);
}

/**
 * AG-UI 端点（不含 `/sessions/{id}/stream` 后缀），例如 `http://127.0.0.1:8080/api/ag-ui`。
 *
 * 读取优先级：本地「连接设置」覆盖（`localStorage` 的 `atoms.connection.v1`，值为后端基址）
 * → 运行时配置 `AGUI_ENDPOINT`（`/api/config`）→ Vite 环境变量 `VITE_AGUI_ENDPOINT`。
 * 为空时前端使用「本地 mock AG-UI 事件流」作为默认数据源，保证无后端时 Preview 仍完整可用。
 */
export function getAgUiEndpoint(): string {
  const override = getConnectionOverride();
  if (override) return `${override}/api/ag-ui`;
  const runtime = runtimeConfig;
  const fromEnv = (import.meta.env.VITE_AGUI_ENDPOINT as string | undefined) ?? '';
  const raw = (runtime?.AGUI_ENDPOINT ?? fromEnv).trim();
  return normalizeAgUiEndpoint(raw);
}

// For backward compatibility, but this should be avoided
// Removed static export to prevent using stale config values
// export const API_BASE_URL = getAPIBaseURL();

export const config = {
  get API_BASE_URL() {
    return getAPIBaseURL();
  },
};
