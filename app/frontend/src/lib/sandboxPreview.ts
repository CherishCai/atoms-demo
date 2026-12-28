import { getAgUiEndpoint } from './config';
import { authHeaders } from './authToken';
import { authFetch } from './auth';
import { RemoteHttpError } from './aguiClient';
import { nowIso } from './format';
import { apiBaseFromEndpoint, sleep } from './sandboxShared';

/** 应用静态预览状态（路线 A）：idle | building | ready | failed；kind: react | static | mock。 */
export interface PreviewStatus {
  session_id: string;
  status: 'idle' | 'building' | 'ready' | 'failed';
  kind: string;
  entry?: string | null;
  log: string;
  error?: string | null;
  runtime: string;
  updated_at?: string;
}

function mockPreviewStatus(sessionId: string, status: PreviewStatus['status'] = 'ready'): PreviewStatus {
  return {
    session_id: sessionId,
    status,
    kind: 'mock',
    entry: null,
    log: status === 'ready' ? '演示预览：未配置后端，展示本地占位页面。' : '',
    error: null,
    runtime: 'mock',
    updated_at: nowIso(),
  };
}

/** 预览 iframe 的同源地址（/api/sessions/{id}/preview/）。 */
export function previewFrameUrl(sessionId: string): string {
  const endpoint = getAgUiEndpoint();
  const base = endpoint ? apiBaseFromEndpoint(endpoint) : '/api';
  return `${base}/sessions/${encodeURIComponent(sessionId)}/preview/`;
}

/** 未配置后端（本地演示模式）时的占位预览页。 */
export function mockPreviewHtml(): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<style>
  body { margin: 0; font-family: system-ui, -apple-system, 'Segoe UI', sans-serif; background: #f6f7fb; color: #1f2937; }
  main { max-width: 720px; margin: 0 auto; padding: 32px 24px; }
  h1 { font-size: 24px; margin: 10px 0 8px; }
  p { color: #6b7280; margin: 0 0 24px; line-height: 1.6; }
  .tag { font-size: 11px; color: #2563eb; background: #eff6ff; padding: 3px 9px; border-radius: 999px; }
  .card { background: #fff; border: 1px solid #e5e7eb; border-radius: 14px; padding: 20px; box-shadow: 0 8px 24px rgba(15,23,42,.06); }
  ul { list-style: none; padding: 0; margin: 14px 0 0; display: grid; gap: 8px; }
  li { display: flex; justify-content: space-between; padding: 10px 12px; background: #f9fafb; border-radius: 10px; font-size: 14px; }
</style>
</head>
<body>
<main>
  <span class="tag">演示预览 · 未连接后端时展示</span>
  <h1>React 应用预览</h1>
  <p>这是本地 mock 模式下的占位预览页；连接后端后，这里会展示由会话产物经 Vite 构建的同源静态应用。</p>
  <div class="card">
    <strong>React 待办示例</strong>
    <ul>
      <li><span>拆分任务并分派给子 Agent</span><span>✓</span></li>
      <li><span>生成 React 组件并构建预览</span><span>✓</span></li>
      <li><span>在沙箱内运行与验证</span><span>进行中</span></li>
    </ul>
  </div>
</main>
</body>
</html>`;
}

/** 预览请求超时时间（毫秒），避免网络挂起时永远处于构建中。 */
export const PREVIEW_REQUEST_TIMEOUT_MS = 12_000;

export interface PreviewRequestOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
}

async function previewRemote(
  sessionId: string,
  method: 'GET' | 'POST' | 'DELETE',
  options: PreviewRequestOptions = {},
): Promise<PreviewStatus> {
  const endpoint = getAgUiEndpoint();
  const base = apiBaseFromEndpoint(endpoint);
  const controller = new AbortController();
  const external = options.signal;
  const onExternalAbort = () => controller.abort();
  if (external) {
    if (external.aborted) controller.abort();
    else external.addEventListener('abort', onExternalAbort, { once: true });
  }
  const timeoutMs = options.timeoutMs ?? PREVIEW_REQUEST_TIMEOUT_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error('预览请求超时'));
    }, timeoutMs);
  });
  try {
    const url = `${base}/sessions/${encodeURIComponent(sessionId)}/preview`;
    const request = authFetch(url, {
      method,
      headers: { Accept: 'application/json', ...authHeaders(url) },
      signal: controller.signal,
    });
    // 即使底层 fetch 未及时响应 abort，超时也会结束请求，避免调用方永久挂起。
    const response = await Promise.race([request, timeout]);
    if (response.status === 204) {
      return mockPreviewStatus(sessionId, 'idle');
    }
    if (!response.ok) {
      const body = (await response.json().catch(() => null)) as { error?: { message?: string } } | null;
      throw new RemoteHttpError(
        response.status,
        body?.error?.message ?? `预览接口返回 HTTP ${response.status}`,
      );
    }
    return (await response.json()) as PreviewStatus;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    external?.removeEventListener('abort', onExternalAbort);
  }
}

/** 读取会话当前预览状态；未配置后端时返回本地 mock 就绪状态。 */
export async function fetchPreview(
  sessionId: string,
  options: PreviewRequestOptions = {},
): Promise<PreviewStatus> {
  if (!getAgUiEndpoint()) return mockPreviewStatus(sessionId);
  return previewRemote(sessionId, 'GET', options);
}

/** 构建预览（React 场景会在启网的沙箱内执行 npm install && vite build，耗时较长）。 */
export async function startPreview(
  sessionId: string,
  options: PreviewRequestOptions = {},
): Promise<PreviewStatus> {
  if (!getAgUiEndpoint()) {
    await sleep(450);
    return mockPreviewStatus(sessionId);
  }
  return previewRemote(sessionId, 'POST', options);
}

/** 停止预览并清理构建产物。 */
export async function stopPreview(
  sessionId: string,
  options: PreviewRequestOptions = {},
): Promise<void> {
  if (!getAgUiEndpoint()) return;
  await previewRemote(sessionId, 'DELETE', options);
}
