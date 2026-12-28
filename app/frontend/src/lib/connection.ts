/**
 * 连接设置辅助：拼装后端健康检查地址、解析 `/api/health` 响应并执行一次连接测试。
 * 与 `remoteData.probeBackend` 使用同一个健康检查端点，但这里不读写探测缓存，
 * 用于设置页「测试连接」按钮的即时反馈。
 */
import { normalizeBackendBase } from './config';
import { authHeaders } from './authToken';

/** 健康检查超时时间（毫秒）。 */
export const HEALTH_TIMEOUT_MS = 8_000;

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

/** 测试后端连接：`GET {base}/api/health`，成功要求 HTTP 2xx 且 `status === "ok"`。 */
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
  try {
    const url = `${base}/api/health`;
    const response = await fetch(url, {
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
    const health = parseHealthPayload(body);
    if (!health) return { ok: false, base, reason: '健康检查返回异常响应' };
    if (health.status !== 'ok') {
      return { ok: false, base, health, reason: '健康检查返回异常状态' };
    }
    return { ok: true, base, health };
  } catch (err) {
    const aborted =
      typeof DOMException !== 'undefined' && err instanceof DOMException && err.name === 'AbortError';
    return {
      ok: false,
      base,
      reason: aborted ? '请求超时' : err instanceof Error && err.message ? err.message : '网络请求失败',
    };
  } finally {
    globalThis.clearTimeout(timer);
  }
}
