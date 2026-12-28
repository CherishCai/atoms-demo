/**
 * 连接设置辅助：拼装后端健康检查地址、解析 `/api/health` 响应并执行一次连接测试。
 * 与 `remoteData.probeBackend` 使用同一个健康检查端点，但这里不读写探测缓存，
 * 用于设置页「测试连接」按钮的即时反馈。
 */
import { normalizeBackendBase } from './config';
import { authHeaders } from './authToken';
import { authFetch } from './auth';

/** 健康检查超时时间（毫秒）。 */
export const HEALTH_TIMEOUT_MS = 8_000;

/** 后端开启访问控制但令牌缺失或错误时的连接测试提示。 */
export const AUTH_TEST_FAILURE_REASON = '后端已启用访问控制：访问令牌缺失或无效';

/** rust-backend `GET /api/health` 的响应字段（只声明界面展示所需的可选项）。 */
export interface BackendHealth {
  status: string;
  service?: string;
  llm_enabled?: boolean;
  llm_mode?: string;
  llm_model?: string | null;
  sandbox_runtime?: string;
  sandbox_image?: string;
  sandbox_enabled?: boolean;
}

export interface ConnectionTestResult {
  ok: boolean;
  /** 规范化后的后端基址（测试失败时也可能为空串）。 */
  base: string;
  /** 成功（或状态异常）时返回的解析结果。 */
  health?: BackendHealth;
  /** 失败原因（中文，可直接展示）。 */
  reason?: string;
}

/** 拼装健康检查地址：`{base}/api/health`；地址非法时返回空串。 */
export function healthUrl(base: string): string {
  const normalized = normalizeBackendBase(base);
  return normalized ? `${normalized}/api/health` : '';
}

/** 解析 `/api/health` 响应体：必须包含字符串 `status`，否则返回 null。 */
export function parseHealthPayload(body: unknown): BackendHealth | null {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const record = body as Record<string, unknown>;
  if (typeof record.status !== 'string') return null;
  return record as unknown as BackendHealth;
}

/**
 * 测试后端连接：先 `GET {base}/api/health`（要求 HTTP 2xx 且 `status === "ok"`），
 * 再用同一超时 / AbortSignal 携带鉴权头请求 `GET {base}/api/projects` 验证访问令牌：
 * 仅 200 视为通过，401 提示需要访问令牌，其它非 2xx 返回对应失败原因。
 */
export async function testBackendConnection(
  rawBase: string,
  timeoutMs = HEALTH_TIMEOUT_MS,
): Promise<ConnectionTestResult> {
  const base = normalizeBackendBase(rawBase);
  if (!base) {
    return { ok: false, base: '', reason: '请先填写有效的后端地址（例如 http://127.0.0.1:8080）' };
  }

  const controller = new AbortController();
  const timer = globalThis.setTimeout(() => controller.abort(), timeoutMs);
  let health: BackendHealth | undefined;
  try {
    const url = `${base}/api/health`;
    const response = await authFetch(url, {
      signal: controller.signal,
      headers: { Accept: 'application/json', ...authHeaders(url) },
    });
    if (!response.ok) {
      return { ok: false, base, reason: `健康检查失败（HTTP ${response.status}）` };
    }
    let body: unknown = null;
    try {
      body = await response.json();
    } catch {
      return { ok: false, base, reason: '健康检查返回了无法解析的响应' };
    }
    const parsedHealth = parseHealthPayload(body);
    if (!parsedHealth) return { ok: false, base, reason: '健康检查返回异常响应' };
    if (parsedHealth.status !== 'ok') {
      return { ok: false, base, health: parsedHealth, reason: '健康检查返回异常状态' };
    }
    health = parsedHealth;

    // 健康检查是公开端点：继续访问受保护接口，实际验证访问令牌是否有效。
    const authUrl = `${base}/api/projects`;
    const authResponse = await authFetch(authUrl, {
      signal: controller.signal,
      headers: { Accept: 'application/json', ...authHeaders(authUrl) },
    });
    if (authResponse.status === 401) {
      return { ok: false, base, health, reason: AUTH_TEST_FAILURE_REASON };
    }
    if (authResponse.status !== 200) {
      return {
        ok: false,
        base,
        health,
        reason: `鉴权检查失败（HTTP ${authResponse.status}）`,
      };
    }
    return { ok: true, base, health };
  } catch (err) {
    const aborted =
      typeof DOMException !== 'undefined' && err instanceof DOMException && err.name === 'AbortError';
    return {
      ok: false,
      base,
      ...(health ? { health } : {}),
      reason: aborted ? '请求超时' : err instanceof Error && err.message ? err.message : '网络请求失败',
    };
  } finally {
    globalThis.clearTimeout(timer);
  }
}
