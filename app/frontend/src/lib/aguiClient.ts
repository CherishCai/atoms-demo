import type { Clarification, EngineEvent, QuestionAnswer } from './types';
import { runDemoSession, type DemoResumeState } from './demoEngine';
import { AgUiDecoder, MockAgUiEncoder, type AgUiEvent } from './agui';
import { getAgUiEndpoint } from './config';
import { uid } from './format';
import { generateSessionTitle } from './sessionTitle';

/** 与演示引擎相同的运行参数；由 AG-UI 客户端按数据源（mock / 远端）调度。 */
export interface AgUiRunOptions {
  sessionId: string;
  prompt: string;
  existingMessageCount: number;
  existingTaskCount?: number;
  /** True when this run carries the session's first user message (may generate its title). */
  firstUserMessage?: boolean;
  resume?: DemoResumeState;
  /** 仅本地 mock 演示路径使用（提问卡片等待用户作答）；远端模式由后端自动继续或 `question_update` 驱动，不会调用它。 */
  waitForAnswer?: (question: Clarification) => Promise<QuestionAnswer>;
  emit: (event: EngineEvent) => void;
  /** Called when the configured remote backend is unreachable or returns no usable events and the run falls back to the local mock stream. */
  onFallback?: (reason: string) => void;
  /** Called when the remote backend rejects the run as a business error (HTTP 404 / 409) instead of being unreachable. */
  onRemoteRejected?: (status: number, message: string) => void;
  /** Reports which data source actually produces this run (remote backend or local demo fallback). */
  onSource?: (source: AgUiSource) => void;
  signal: { cancelled: boolean };
}

export type AgUiSource = 'mock' | 'remote';

/** 远端 AG-UI 接口返回的非 2xx 错误，携带 HTTP 状态码以便区分业务错误（404 / 409）与后端不可用。 */
export class RemoteHttpError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = 'RemoteHttpError';
    this.status = status;
  }
}

/** 当前数据源：配置了 AG-UI 端点则直连 Rust 后端，否则使用本地 mock AG-UI 事件流。 */
export function aguiSource(): AgUiSource {
  return getAgUiEndpoint() ? 'remote' : 'mock';
}

/**
 * 运行一次协作：统一走 AG-UI 协议事件流。
 * - 远端：POST `RunAgentInput` 到 `{endpoint}/sessions/{sessionId}/stream`，解析 SSE 帧；
 * - 本地 mock：演示脚本的 EngineEvent 先编码为 AG-UI 事件，再经同一个解码器还原到 UI。
 * - 远端不可达、返回错误或没有产出任何事件时，通知 `onFallback` 并回退到本地 mock 事件流，
 *   保证演示继续完成而不是停在加载态；若远端已输出部分事件后才失败，则发送 `error` 事件收尾。
 * - 远端返回 404（本地演示会话在远端不存在）/ 409（远端会话正在运行）属于业务错误：
 *   通过 `onRemoteRejected` 提示原因，不触发「后端不可用」回退；404 直接按本地演示继续，
 *   409 以 `error` 事件收尾（避免重复播放演示产生重复消息）。
 */
export async function runAgUiSession(opts: AgUiRunOptions): Promise<void> {
  const endpoint = getAgUiEndpoint();
  if (endpoint) {
    opts.onSource?.('remote');
    let received = false;
    let terminal = false;
    const emit = (event: EngineEvent) => {
      received = true;
      if (event.type === 'session_done' || event.type === 'error') terminal = true;
      opts.emit(event);
    };
    try {
      await runRemoteAgUi({ ...opts, emit }, endpoint);
      if (opts.signal.cancelled) return;
      if (received) {
        // 远端流提前结束但未收到终止事件（服务端异常 / 连接被截断 / 超时）：补发 error 收尾，
        // 避免会话一直停留在 running、页面一直等待最后结果。
        if (!terminal) {
          opts.emit({
            type: 'error',
            message: '后端流式响应已结束，但未收到完成信号（可能被中断或超时）',
            session_id: opts.sessionId,
          });
        }
        return;
      }
      opts.onFallback?.('后端未返回可用的 AG-UI 事件');
    } catch (err) {
      if (opts.signal.cancelled) return;
      const status = err instanceof RemoteHttpError ? err.status : null;
      if (status === 404) {
        opts.onRemoteRejected?.(404, '远端无此会话，已按本地演示处理');
        opts.onSource?.('mock');
        await runMockAgUi(opts);
        return;
      }
      if (status === 409) {
        const message = '会话正在运行，请稍候';
        opts.onRemoteRejected?.(409, message);
        opts.emit({ type: 'error', message, session_id: opts.sessionId });
        return;
      }
      if (received) {
        // Partial progress already reached the UI: settle the run instead of replaying the demo.
        opts.emit({
          type: 'error',
          message: err instanceof Error ? err.message : 'AG-UI 连接失败',
          session_id: opts.sessionId,
        });
        return;
      }
      opts.onFallback?.(err instanceof Error ? err.message : 'AG-UI 连接失败');
    }
  }
  opts.onSource?.('mock');
  await runMockAgUi(opts);
}

async function runMockAgUi(opts: AgUiRunOptions): Promise<void> {
  const runId = opts.resume?.runId ?? uid('run');
  const encoder = new MockAgUiEncoder(opts.sessionId, runId);
  const decoder = new AgUiDecoder({
    sessionId: opts.sessionId,
    nextSeq: opts.existingMessageCount,
    skipUserEcho: true,
  });
  const forward = (event: EngineEvent) => {
    for (const aguiEvent of encoder.push(event)) {
      for (const mapped of decoder.push(aguiEvent)) opts.emit(mapped);
    }
  };
  // First user message: derive the session title (≤10 words direct, otherwise summarize with a
  // small simulated model latency) and sync it through the same AG-UI event path as the backend.
  if (opts.firstUserMessage) {
    const { title, source } = await generateSessionTitle(opts.prompt);
    if (opts.signal.cancelled) return;
    forward({ type: 'session_title', session_id: opts.sessionId, title, source });
  }
  await runDemoSession({
    sessionId: opts.sessionId,
    prompt: opts.prompt,
    existingMessageCount: opts.existingMessageCount,
    existingTaskCount: opts.existingTaskCount,
    resume: opts.resume,
    waitForAnswer: opts.waitForAnswer,
    signal: opts.signal,
    emit: forward,
  });
}

export interface AgUiAttachOptions {
  sessionId: string;
  existingMessageCount: number;
  /** 上次已收到的绝对事件游标；传入后后端只重放该游标之后的事件，避免重复增量。 */
  after?: number;
  /** 游标所属的运行 id；与当前活动运行不一致时后端会忽略 after 从头重放。 */
  afterRunId?: string;
  emit: (event: EngineEvent) => void;
  signal: { cancelled: boolean };
}

export type AgUiAttachResult = 'finished' | 'ended' | 'inactive';

/**
 * 重新连接进行中的远端运行（页面刷新 / 断线恢复）：
 * GET `{endpoint}/sessions/{sessionId}/stream` 会重放当前运行历史并继续推送后续事件。
 * - `finished`：收到 session_done / error 后正常结束；
 * - `ended`：流提前结束（例如被中断）且未收到终止事件；
 * - `inactive`：后端当前没有活动运行（HTTP 204）。
 */
export async function attachAgUiSession(opts: AgUiAttachOptions): Promise<AgUiAttachResult> {
  const endpoint = getAgUiEndpoint();
  if (!endpoint) return 'inactive';
  const controller = new AbortController();
  const watcher = window.setInterval(() => {
    if (opts.signal.cancelled) controller.abort();
  }, 60);
  const decoder = new AgUiDecoder({
    sessionId: opts.sessionId,
    nextSeq: opts.existingMessageCount,
    skipUserEcho: true,
  });
  const query = new URLSearchParams();
  if (opts.after !== undefined) query.set('after', String(opts.after));
  if (opts.afterRunId) query.set('run', opts.afterRunId);
  const suffix = query.toString();
  const url = `${endpoint}/sessions/${encodeURIComponent(opts.sessionId)}/stream${suffix ? `?${suffix}` : ''}`;
  let terminal = false;
  try {
    const response = await fetch(url, {
      method: 'GET',
      headers: { Accept: 'text/event-stream' },
      signal: controller.signal,
    });
    if (response.status === 204) return 'inactive';
    if (!response.ok) {
      throw new RemoteHttpError(response.status, `AG-UI 重连失败（HTTP ${response.status}）`);
    }
    if (!response.body) {
      throw new Error('当前浏览器不支持流式响应');
    }
    for await (const event of parseSse(response.body)) {
      if (opts.signal.cancelled) break;
      for (const mapped of decoder.push(event)) {
        if (mapped.type === 'session_done' || mapped.type === 'error') terminal = true;
        opts.emit(mapped);
      }
    }
    return terminal ? 'finished' : 'ended';
  } finally {
    window.clearInterval(watcher);
  }
}

async function runRemoteAgUi(opts: AgUiRunOptions, endpoint: string): Promise<void> {
  const controller = new AbortController();
  const watcher = window.setInterval(() => {
    if (opts.signal.cancelled) controller.abort();
  }, 60);
  const decoder = new AgUiDecoder({
    sessionId: opts.sessionId,
    nextSeq: opts.existingMessageCount,
    skipUserEcho: true,
  });
  const url = `${endpoint}/sessions/${encodeURIComponent(opts.sessionId)}/stream`;
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
      body: JSON.stringify({
        threadId: opts.sessionId,
        runId: uid('run'),
        messages: [{ id: uid('msg'), role: 'user', content: opts.prompt }],
      }),
      signal: controller.signal,
    });
    if (!response.ok) {
      throw new RemoteHttpError(response.status, `AG-UI 请求失败（HTTP ${response.status}）`);
    }
    if (!response.body) {
      throw new Error('当前浏览器不支持流式响应');
    }
    for await (const event of parseSse(response.body)) {
      if (opts.signal.cancelled) break;
      for (const mapped of decoder.push(event)) opts.emit(mapped);
    }
  } finally {
    window.clearInterval(watcher);
  }
}

/** 解析 `text/event-stream`：`data:` 行为 JSON 载荷，`:` 注释与未知字段忽略。 */
export async function* parseSse(body: ReadableStream<Uint8Array>): AsyncGenerator<AgUiEvent> {
  const reader = body.getReader();
  const text = new TextDecoder();
  let buffer = '';
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += text.decode(value, { stream: true });
    while (true) {
      const match = /\r?\n\r?\n/.exec(buffer);
      if (!match) break;
      const raw = buffer.slice(0, match.index);
      buffer = buffer.slice(match.index + match[0].length);
      const event = parseFrame(raw);
      if (event) yield event;
    }
  }
  const tail = parseFrame(buffer);
  if (tail) yield tail;
}

function parseFrame(raw: string): AgUiEvent | null {
  const data: string[] = [];
  for (const line of raw.split(/\r?\n/)) {
    if (!line.startsWith('data:')) continue;
    data.push(line.slice(5).replace(/^ /, ''));
  }
  if (data.length === 0) return null;
  try {
    const parsed = JSON.parse(data.join('\n')) as AgUiEvent;
    return parsed && typeof parsed.type === 'string' ? parsed : null;
  } catch {
    return null;
  }
}
