// Runtime configuration
let runtimeConfig: {
  API_BASE_URL: string;
} | null = null;

// Configuration loading state
let configLoading = true;

// Default fallback configuration
const defaultConfig = {
  API_BASE_URL: 'http://127.0.0.1:8080', // Only used if runtime config fails to load
};

// Function to load runtime configuration
export async function loadRuntimeConfig(): Promise<void> {
  try {
    // Try to load configuration from a config endpoint
    const response = await fetch('/api/config');
    if (response.ok) {
      const contentType = response.headers.get('content-type');
      // Only parse as JSON if the response is actually JSON
      if (contentType && contentType.includes('application/json')) {
        runtimeConfig = await response.json();
      }
    }
  } catch (error) {
    if (import.meta.env.DEV) {
      console.warn('Failed to load runtime config, using defaults:', error);
    }
  } finally {
    configLoading = false;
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

/**
 * 规范化用户填写的后端地址：去空白、去尾部斜杠，并去掉误填的 `/ag-ui`、`/api` 后缀。
 * 仅接受 `http://` / `https://` 开头的地址，空串或非法地址返回空串。
 */
export function normalizeBackendBase(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, '');
  if (!trimmed) return '';
  if (!/^https?:\/\//i.test(trimmed)) return '';
  return trimmed
    .replace(/\/ag-ui$/i, '')
    .replace(/\/api$/i, '')
    .replace(/\/+$/, '');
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
  const baseURL = getConfig().API_BASE_URL;
  // If the base URL is just '/', return empty string to avoid double slashes and incorrect http:// prefix
  if (baseURL === '/') {
    return '';
  }
  return baseURL;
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
  const runtime = runtimeConfig as { AGUI_ENDPOINT?: string } | null;
  const fromEnv = (import.meta.env.VITE_AGUI_ENDPOINT as string | undefined) ?? '';
  const raw = (runtime?.AGUI_ENDPOINT ?? fromEnv).trim();
  return raw.replace(/\/+$/, '');
}

// For backward compatibility, but this should be avoided
// Removed static export to prevent using stale config values
// export const API_BASE_URL = getAPIBaseURL();

export const config = {
  get API_BASE_URL() {
    return getAPIBaseURL();
  },
};
