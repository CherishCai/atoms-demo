import { afterEach, describe, expect, it, vi } from 'vitest';
import { aguiSource, attachAgUiSession, parseSse, runAgUiSession } from '@/lib/aguiClient';
import type { AgUiEvent } from '@/lib/agui';
import type { EngineEvent } from '@/lib/types';

function streamOf(chunks: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
}

async function collect(body: ReadableStream<Uint8Array>): Promise<AgUiEvent[]> {
  const out: AgUiEvent[] = [];
  for await (const event of parseSse(body)) out.push(event);
  return out;
}

describe('parseSse', () => {
  it('parses multiple frames and ignores comments, event lines and bad JSON', async () => {
    const body = streamOf([
      'event: message\ndata: {"type":"RUN_STARTED","threadId":"ses_1","runId":"r1"}\n\n',
      ': keep-alive\n\n',
      'data: not-json\n\n',
      'data: {"type":"CUSTOM","name":"message","value":{"message":{"id":"m1"}}}\n\n',
    ]);
    const events = await collect(body);
    expect(events.map((e) => e.type)).toEqual(['RUN_STARTED', 'CUSTOM']);
  });

  it('reassembles frames split across chunks and handles CRLF and multi-line data', async () => {
    const body = streamOf([
      'data: {"type":"RUN_FIN',
      'ISHED","threadId":"ses_1","runId":"r1"}\r\n\r\n',
      'data: {"type":"CUSTOM",\ndata: "name":"session_done","value":{"sessionId":"ses_1"}}\n\n',
    ]);
    const events = await collect(body);
    expect(events.map((e) => e.type)).toEqual(['RUN_FINISHED', 'CUSTOM']);
    expect(events[1]).toMatchObject({ name: 'session_done' });
  });

  it('flushes a trailing frame without a final blank line', async () => {
    const body = streamOf(['data: {"type":"RUN_ERROR","message":"tail"}']);
    const events = await collect(body);
    expect(events).toEqual([{ type: 'RUN_ERROR', message: 'tail' }]);
  });

  it('skips frames without data or without a type field', async () => {
    const body = streamOf(['event: ping\n\n', 'data: {"foo":1}\n\n', 'data: {"type":"RUN_STARTED"}\n\n']);
    const events = await collect(body);
    expect(events).toHaveLength(1);
    expect(events[0].type).toBe('RUN_STARTED');
  });
});

describe('aguiSource', () => {
  it('defaults to the local mock stream when no endpoint is configured', () => {
    expect(aguiSource()).toBe('mock');
  });
});

describe('runAgUiSession (mock path)', () => {
  it('stops promptly when the run signal is already cancelled', async () => {
    const events: EngineEvent[] = [];
    const signal = { cancelled: true };
    await runAgUiSession({
      sessionId: 'ses_1',
      prompt: '帮我设计一个多智能体协作工作台',
      existingMessageCount: 0,
      emit: (e) => events.push(e),
      signal,
    });
    expect(events.some((e) => e.type === 'session_status' && e.status === 'running')).toBe(true);
    expect(events.some((e) => e.type === 'session_done')).toBe(false);
  });

  it('emits a direct session_title for a short first message and summarizes a long one', async () => {
    const shortEvents: EngineEvent[] = [];
    const shortSignal = { cancelled: false };
    await runAgUiSession({
      sessionId: 'ses_1',
      prompt: '做一个工作台',
      existingMessageCount: 0,
      firstUserMessage: true,
      emit: (e) => {
        shortEvents.push(e);
        if (e.type === 'session_title') shortSignal.cancelled = true;
      },
      signal: shortSignal,
    });
    expect(shortEvents.find((e) => e.type === 'session_title')).toEqual({
      type: 'session_title',
      session_id: 'ses_1',
      title: '做一个工作台',
      source: 'message',
    });

    const longEvents: EngineEvent[] = [];
    const longSignal = { cancelled: false };
    await runAgUiSession({
      sessionId: 'ses_1',
      prompt: '帮我做一个 Rust + React 的多智能体协作工作台',
      existingMessageCount: 0,
      firstUserMessage: true,
      emit: (e) => {
        longEvents.push(e);
        if (e.type === 'session_title') longSignal.cancelled = true;
      },
      signal: longSignal,
    });
    const title = longEvents.find((e) => e.type === 'session_title');
    expect(title).toEqual({
      type: 'session_title',
      session_id: 'ses_1',
      title: 'Rust React 多智能体协作工',
      source: 'llm',
    });
    // 标题事件先于本轮状态与消息事件到达。
    expect(longEvents.findIndex((e) => e.type === 'session_title')).toBeLessThan(
      longEvents.findIndex((e) => e.type === 'session_status'),
    );
  });

  it('emits a question card and records the answer before stopping', async () => {
    const events: EngineEvent[] = [];
    const signal = { cancelled: false };
    await runAgUiSession({
      sessionId: 'ses_1',
      prompt: '帮我设计一个多智能体协作工作台',
      existingMessageCount: 0,
      emit: (e) => {
        events.push(e);
        if (e.type === 'question_update') signal.cancelled = true;
      },
      waitForAnswer: async () => ({ optionId: 'opt_runnable' }),
      signal,
    });
    const q = events.find((e) => e.type === 'question_update');
    expect(q).toBeTruthy();
    expect(q && q.type === 'question_update' && q.question.status).toBe('answered');
    expect(q && q.type === 'question_update' && q.question.selected_option_id).toBe('opt_runnable');
  });
});

describe('runAgUiSession (remote backend unavailable)', () => {
  const ENDPOINT = 'http://127.0.0.1:8080/api/ag-ui';

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  function remoteOptions(overrides: Partial<Parameters<typeof runAgUiSession>[0]> = {}) {
    const events: EngineEvent[] = [];
    const signal = { cancelled: false };
    return {
      events,
      signal,
      opts: {
        sessionId: 'ses_1',
        prompt: '做一个工作台',
        existingMessageCount: 0,
        emit: (e: EngineEvent) => {
          events.push(e);
          if (e.type === 'session_status' && e.status === 'running') signal.cancelled = true;
        },
        signal,
        ...overrides,
      },
    };
  }

  it('reports aguiSource() as remote when an endpoint is configured', () => {
    vi.stubEnv('VITE_AGUI_ENDPOINT', ENDPOINT);
    expect(aguiSource()).toBe('remote');
  });

  it('falls back to the mock stream when the endpoint is unreachable', async () => {
    vi.stubEnv('VITE_AGUI_ENDPOINT', ENDPOINT);
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new TypeError('Failed to fetch'));
    const onFallback = vi.fn();
    const { opts, events } = remoteOptions({ onFallback });

    await runAgUiSession(opts);

    expect(onFallback).toHaveBeenCalledTimes(1);
    expect(onFallback.mock.calls[0][0]).toContain('Failed to fetch');
    // The local demo took over: the run started instead of ending in an error.
    expect(events.some((e) => e.type === 'session_status' && e.status === 'running')).toBe(true);
    expect(events.some((e) => e.type === 'error')).toBe(false);
  });

  it('falls back when the backend answers with an HTTP error', async () => {
    vi.stubEnv('VITE_AGUI_ENDPOINT', ENDPOINT);
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('boom', { status: 500 }));
    const onFallback = vi.fn();
    const { opts, events } = remoteOptions({ onFallback });

    await runAgUiSession(opts);

    expect(onFallback).toHaveBeenCalledTimes(1);
    expect(onFallback.mock.calls[0][0]).toContain('HTTP 500');
    expect(events.some((e) => e.type === 'session_status' && e.status === 'running')).toBe(true);
  });

  it('falls back when the backend returns a stream without any usable event', async () => {
    vi.stubEnv('VITE_AGUI_ENDPOINT', ENDPOINT);
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('', { status: 200 }));
    const onFallback = vi.fn();
    const { opts, events } = remoteOptions({ onFallback });

    await runAgUiSession(opts);

    expect(onFallback).toHaveBeenCalledTimes(1);
    expect(events.some((e) => e.type === 'session_status' && e.status === 'running')).toBe(true);
  });

  it('keeps a working remote stream and never calls onFallback', async () => {
    vi.stubEnv('VITE_AGUI_ENDPOINT', ENDPOINT);
    const body = streamOf([
      'data: {"type":"RUN_STARTED","threadId":"ses_1","runId":"r1"}\n\n',
      'data: {"type":"CUSTOM","name":"session_done","value":{"sessionId":"ses_1"}}\n\n',
      'data: {"type":"RUN_FINISHED","threadId":"ses_1","runId":"r1"}\n\n',
    ]);
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(body, { status: 200 }));
    const onFallback = vi.fn();
    const events: EngineEvent[] = [];
    await runAgUiSession({
      sessionId: 'ses_1',
      prompt: '做一个工作台',
      existingMessageCount: 0,
      emit: (e) => events.push(e),
      onFallback,
      signal: { cancelled: false },
    });

    expect(onFallback).not.toHaveBeenCalled();
    expect(events.map((e) => e.type)).toEqual(['session_status', 'session_done']);
  });

  it('settles with an error when the remote stream ends without a terminal event', async () => {
    vi.stubEnv('VITE_AGUI_ENDPOINT', ENDPOINT);
    const body = streamOf(['data: {"type":"RUN_STARTED","threadId":"ses_1","runId":"r1"}\n\n']);
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(body, { status: 200 }));
    const onFallback = vi.fn();
    const events: EngineEvent[] = [];
    await runAgUiSession({
      sessionId: 'ses_1',
      prompt: '做一个工作台',
      existingMessageCount: 0,
      emit: (e) => events.push(e),
      onFallback,
      signal: { cancelled: false },
    });

    expect(onFallback).not.toHaveBeenCalled();
    expect(events.map((e) => e.type)).toEqual(['session_status', 'error']);
    const err = events[1];
    expect(err).toMatchObject({ type: 'error', session_id: 'ses_1' });
    if (err.type === 'error') expect(err.message).toContain('未收到完成信号');
  });

  it('settles with an error event instead of replaying the demo after partial remote output', async () => {
    vi.stubEnv('VITE_AGUI_ENDPOINT', ENDPOINT);
    const encoder = new TextEncoder();
    let sent = false;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (!sent) {
          sent = true;
          controller.enqueue(encoder.encode('data: {"type":"RUN_STARTED","threadId":"ses_1","runId":"r1"}\n\n'));
          return;
        }
        controller.error(new Error('connection reset'));
      },
    });
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(body, { status: 200 }));
    const onFallback = vi.fn();
    const events: EngineEvent[] = [];
    await runAgUiSession({
      sessionId: 'ses_1',
      prompt: '做一个工作台',
      existingMessageCount: 0,
      emit: (e) => events.push(e),
      onFallback,
      signal: { cancelled: false },
    });

    expect(onFallback).not.toHaveBeenCalled();
    expect(events.map((e) => e.type)).toEqual(['session_status', 'error']);
  });

  it('treats HTTP 401 as an auth error: notifies rejection and does not fall back to mock', async () => {
    vi.stubEnv('VITE_AGUI_ENDPOINT', ENDPOINT);
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('unauthorized', { status: 401 }));
    const onFallback = vi.fn();
    const onRemoteRejected = vi.fn();
    const { opts, events } = remoteOptions({ onFallback, onRemoteRejected });

    await runAgUiSession(opts);

    expect(onFallback).not.toHaveBeenCalled();
    expect(onRemoteRejected).toHaveBeenCalledWith(401, '需要访问令牌：请在「连接设置」中保存访问令牌');
    expect(events).toEqual([
      {
        type: 'error',
        message: '需要访问令牌：请在「连接设置」中保存访问令牌',
        session_id: 'ses_1',
      },
    ]);
  });

  it('treats HTTP 409 as a business error: notifies rejection and settles without mock replay', async () => {
    vi.stubEnv('VITE_AGUI_ENDPOINT', ENDPOINT);
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('running', { status: 409 }));
    const onFallback = vi.fn();
    const onRemoteRejected = vi.fn();
    const { opts, events } = remoteOptions({ onFallback, onRemoteRejected });

    await runAgUiSession(opts);

    expect(onFallback).not.toHaveBeenCalled();
    expect(onRemoteRejected).toHaveBeenCalledWith(409, '会话正在运行，请稍候');
    expect(events).toEqual([{ type: 'error', message: '会话正在运行，请稍候', session_id: 'ses_1' }]);
  });

  it('treats HTTP 404 as a business error: notifies rejection and runs the local demo without fallback banner', async () => {
    vi.stubEnv('VITE_AGUI_ENDPOINT', ENDPOINT);
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('missing', { status: 404 }));
    const onFallback = vi.fn();
    const onRemoteRejected = vi.fn();
    const { opts, events } = remoteOptions({ onFallback, onRemoteRejected });

    await runAgUiSession(opts);

    expect(onFallback).not.toHaveBeenCalled();
    expect(onRemoteRejected).toHaveBeenCalledWith(404, '远端无此会话，已按本地演示处理');
    // 本地演示接管：收到 running 状态并继续产出事件。
    expect(events.some((e) => e.type === 'session_status' && e.status === 'running')).toBe(true);
  });

  it.each([
    [429, '请求过于频繁，请稍后重试'],
    [503, '服务暂不可用或正在关闭，请稍后重试'],
  ] as const)(
    'treats HTTP %i as a business rejection: notifies rejection and settles without falling back to mock',
    async (status, message) => {
      vi.stubEnv('VITE_AGUI_ENDPOINT', ENDPOINT);
      vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('rejected', { status }));
      const onFallback = vi.fn();
      const onRemoteRejected = vi.fn();
      const { opts, events } = remoteOptions({ onFallback, onRemoteRejected });

      await runAgUiSession(opts);

      expect(onFallback).not.toHaveBeenCalled();
      expect(onRemoteRejected).toHaveBeenCalledWith(status, message);
      expect(events).toEqual([{ type: 'error', message, session_id: 'ses_1' }]);
    },
  );
});


describe('attachAgUiSession (reconnect)', () => {
  const ENDPOINT = 'http://127.0.0.1:8080/api/ag-ui';

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('replays and continues the active run over GET', async () => {
    vi.stubEnv('VITE_AGUI_ENDPOINT', ENDPOINT);
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        [
          'data: {"type":"RUN_STARTED","threadId":"ses_1","runId":"r1"}\n\n',
          'data: {"type":"CUSTOM","name":"thinking_delta","value":{"messageId":"m1","delta":"思考"}}\n\n',
          'data: {"type":"CUSTOM","name":"session_done","value":{"sessionId":"ses_1"}}\n\n',
          'data: {"type":"RUN_FINISHED","threadId":"ses_1","runId":"r1"}\n\n',
        ].join(''),
        { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
      ),
    );
    const events: EngineEvent[] = [];
    const result = await attachAgUiSession({
      sessionId: 'ses_1',
      existingMessageCount: 3,
      emit: (e) => events.push(e),
      signal: { cancelled: false },
    });
    expect(result).toBe('finished');
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [url, init] = fetchSpy.mock.calls[0];
    expect(url).toBe(`${ENDPOINT}/sessions/ses_1/stream`);
    expect(init?.method).toBe('GET');
    expect(events.map((e) => e.type)).toEqual(['session_status', 'thinking_delta', 'session_done']);
  });

  it('resumes mid-message from a cursor and appends only the remaining delta to an existing message', async () => {
    vi.stubEnv('VITE_AGUI_ENDPOINT', ENDPOINT);
    const existing = {
      id: 'msg_stream',
      session_id: 'ses_1',
      seq: 1,
      role: 'agent' as const,
      agent_id: 'lead' as const,
      content: '你好世',
      status: 'streaming' as const,
      created_at: '2026-01-01T00:00:00.000Z',
    };
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        [
          'data: {"type":"TEXT_MESSAGE_CONTENT","messageId":"msg_stream","delta":"界"}\n\n',
          'data: {"type":"TEXT_MESSAGE_END","messageId":"msg_stream"}\n\n',
          'data: {"type":"CUSTOM","name":"message_end","value":{"messageId":"msg_stream","kind":"normal"}}\n\n',
          'data: {"type":"CUSTOM","name":"session_done","value":{"sessionId":"ses_1"}}\n\n',
          'data: {"type":"RUN_FINISHED","threadId":"ses_1","runId":"r1"}\n\n',
        ].join(''),
        { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
      ),
    );
    const events: EngineEvent[] = [];
    const result = await attachAgUiSession({
      sessionId: 'ses_1',
      existingMessageCount: 1,
      existingMessages: [existing],
      after: 5,
      afterRunId: 'r1',
      emit: (e) => events.push(e),
      signal: { cancelled: false },
    });
    expect(result).toBe('finished');
    expect(fetchSpy.mock.calls[0][0]).toBe(`${ENDPOINT}/sessions/ses_1/stream?after=5&run=r1`);
    expect(events.map((e) => e.type)).toEqual([
      'message_delta',
      'message_end',
      'session_done',
    ]);
    expect(events[0]).toEqual({ type: 'message_delta', message_id: 'msg_stream', delta: '界' });
    // 在已有内容上只追加剩余增量，不丢字也不重复。
    const content =
      existing.content +
      events
        .filter((e) => e.type === 'message_delta')
        .map((e) => (e as { delta: string }).delta)
        .join('');
    expect(content).toBe('你好世界');
  });

  it('does not double-append hydrated message content when replaying a run from the start', async () => {
    vi.stubEnv('VITE_AGUI_ENDPOINT', ENDPOINT);
    const existingStreaming = {
      id: 'msg_stream',
      session_id: 'ses_1',
      seq: 2,
      role: 'agent' as const,
      agent_id: 'lead' as const,
      content: '你好世',
      status: 'streaming' as const,
      created_at: '2026-01-01T00:00:00.000Z',
    };
    const existingDone = {
      id: 'msg_done',
      session_id: 'ses_1',
      seq: 1,
      role: 'agent' as const,
      agent_id: 'lead' as const,
      content: '旧回复',
      status: 'done' as const,
      created_at: '2026-01-01T00:00:00.000Z',
    };
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        [
          'data: {"type":"CUSTOM","name":"message","value":{"message":{"id":"msg_done","session_id":"ses_1","seq":1,"role":"agent","agent_id":"lead","content":"旧回复","status":"done","created_at":"2026-01-01T00:00:00.000Z"}}}\n\n',
          'data: {"type":"TEXT_MESSAGE_START","messageId":"msg_done","role":"assistant"}\n\n',
          'data: {"type":"TEXT_MESSAGE_CONTENT","messageId":"msg_done","delta":"旧回复"}\n\n',
          'data: {"type":"TEXT_MESSAGE_END","messageId":"msg_done"}\n\n',
          'data: {"type":"CUSTOM","name":"message","value":{"message":{"id":"msg_stream","session_id":"ses_1","seq":2,"role":"agent","agent_id":"lead","content":"","status":"streaming","created_at":"2026-01-01T00:00:00.000Z"}}}\n\n',
          'data: {"type":"TEXT_MESSAGE_START","messageId":"msg_stream","role":"assistant"}\n\n',
          'data: {"type":"TEXT_MESSAGE_CONTENT","messageId":"msg_stream","delta":"你"}\n\n',
          'data: {"type":"TEXT_MESSAGE_CONTENT","messageId":"msg_stream","delta":"好"}\n\n',
          'data: {"type":"TEXT_MESSAGE_CONTENT","messageId":"msg_stream","delta":"世"}\n\n',
          'data: {"type":"TEXT_MESSAGE_CONTENT","messageId":"msg_stream","delta":"界"}\n\n',
          'data: {"type":"TEXT_MESSAGE_END","messageId":"msg_stream"}\n\n',
          'data: {"type":"CUSTOM","name":"message_end","value":{"messageId":"msg_stream","kind":"normal"}}\n\n',
          'data: {"type":"CUSTOM","name":"session_done","value":{"sessionId":"ses_1"}}\n\n',
          'data: {"type":"RUN_FINISHED","threadId":"ses_1","runId":"r1"}\n\n',
        ].join(''),
        { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
      ),
    );
    const contents = new Map<string, string>([
      [existingDone.id, existingDone.content],
      [existingStreaming.id, existingStreaming.content],
    ]);
    const result = await attachAgUiSession({
      sessionId: 'ses_1',
      existingMessageCount: 2,
      existingMessages: [existingDone, existingStreaming],
      emit: (event) => {
        if (event.type === 'message_start') contents.set(event.message.id, event.message.content);
        if (event.type === 'message_delta') {
          contents.set(event.message_id, (contents.get(event.message_id) ?? '') + event.delta);
        }
      },
      signal: { cancelled: false },
    });
    expect(result).toBe('finished');
    expect(contents.get('msg_done')).toBe('旧回复');
    expect(contents.get('msg_stream')).toBe('你好世界');
  });

  it('reports replayed when the stream ends after replay_complete without a terminal event', async () => {
    vi.stubEnv('VITE_AGUI_ENDPOINT', ENDPOINT);
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        [
          'data: {"type":"RUN_STARTED","threadId":"ses_1","runId":"r1"}\n\n',
          'data: {"type":"CUSTOM","name":"message","value":{"message":{"id":"msg_replay","session_id":"ses_1","seq":2,"role":"agent","agent_id":"lead","content":"重放消息","status":"done","created_at":"2026-01-01T00:00:00.000Z"}}}\n\n',
          'data: {"type":"CUSTOM","name":"replay_complete","value":{}}\n\n',
        ].join(''),
        { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
      ),
    );
    const events: EngineEvent[] = [];
    const result = await attachAgUiSession({
      sessionId: 'ses_1',
      existingMessageCount: 1,
      after: 4,
      afterRunId: 'r1',
      emit: (event) => events.push(event),
      signal: { cancelled: false },
    });
    expect(result).toBe('replayed');
    expect(events.map((e) => e.type)).toEqual([
      'session_status',
      'message_start',
      'replay_complete',
    ]);
  });

  it('still emits an error when a POST stream ends after replay_complete without completion', async () => {
    vi.stubEnv('VITE_AGUI_ENDPOINT', ENDPOINT);
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        [
          'data: {"type":"RUN_STARTED","threadId":"ses_1","runId":"r1"}\n\n',
          'data: {"type":"CUSTOM","name":"replay_complete","value":{}}\n\n',
        ].join(''),
        { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
      ),
    );
    const events: EngineEvent[] = [];
    await runAgUiSession({
      sessionId: 'ses_1',
      prompt: '继续',
      existingMessageCount: 0,
      emit: (event) => events.push(event),
      signal: { cancelled: false },
    });
    expect(events.map((e) => e.type)).toEqual(['session_status', 'replay_complete', 'error']);
  });

  it('reports inactive on 204 and ended when the stream closes without a terminal event', async () => {
    vi.stubEnv('VITE_AGUI_ENDPOINT', ENDPOINT);
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(null, { status: 204 }));
    const inactive = await attachAgUiSession({
      sessionId: 'ses_1',
      existingMessageCount: 0,
      emit: () => {},
      signal: { cancelled: false },
    });
    expect(inactive).toBe('inactive');

    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response('data: {"type":"RUN_STARTED","threadId":"ses_1","runId":"r1"}\n\n', {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      }),
    );
    const ended = await attachAgUiSession({
      sessionId: 'ses_1',
      existingMessageCount: 0,
      emit: () => {},
      signal: { cancelled: false },
    });
    expect(ended).toBe('ended');
  });
});

describe('parseSse timeouts, cancellation and buffer limit', () => {
  it('times out waiting for the first byte, cancels the reader and releases the lock', async () => {
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      start() {
        // Never enqueue or close: simulates a half-open SSE connection.
      },
      cancel() {
        cancelled = true;
      },
    });
    const gen = parseSse(body, { firstByteTimeoutMs: 20, idleTimeoutMs: 100 });
    await expect(gen.next()).rejects.toThrow(/等待首字节超时/);
    expect(cancelled).toBe(true);
    expect(body.locked).toBe(false);
  });

  it('times out on idle after receiving partial frames', async () => {
    let cancelled = false;
    const encoder = new TextEncoder();
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          encoder.encode('data: {"type":"RUN_STARTED","threadId":"ses_1","runId":"r1"}\n\n'),
        );
      },
      cancel() {
        cancelled = true;
      },
    });
    const gen = parseSse(body, { firstByteTimeoutMs: 100, idleTimeoutMs: 20 });
    const first = await gen.next();
    expect(first.done).toBe(false);
    expect(first.value).toMatchObject({ type: 'RUN_STARTED' });
    await expect(gen.next()).rejects.toThrow(/空闲超时/);
    expect(cancelled).toBe(true);
    expect(body.locked).toBe(false);
  });

  it('rejects oversized buffers without frame separators to bound memory', async () => {
    const body = streamOf([`data: ${'x'.repeat(200)}`]);
    const gen = parseSse(body, { maxBufferChars: 50 });
    await expect(gen.next()).rejects.toThrow(/上限/);
  });

  it('cancels the underlying stream and releases the lock when the consumer stops early', async () => {
    let cancelled = false;
    const encoder = new TextEncoder();
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode('data: {"type":"RUN_STARTED"}\n\n'));
        controller.enqueue(encoder.encode('data: {"type":"RUN_FINISHED"}\n\n'));
      },
      cancel() {
        cancelled = true;
      },
    });
    const gen = parseSse(body);
    const first = await gen.next();
    expect(first.done).toBe(false);
    await gen.return(undefined);
    expect(cancelled).toBe(true);
    expect(body.locked).toBe(false);
  });
});

describe('remote stream timeouts abort and settle', () => {
  const ENDPOINT = 'http://127.0.0.1:8080/api/ag-ui';

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('aborts and emits an error when a remote run stalls after partial output', async () => {
    vi.stubEnv('VITE_AGUI_ENDPOINT', ENDPOINT);
    const encoder = new TextEncoder();
    let capturedSignal: AbortSignal | undefined;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          encoder.encode('data: {"type":"RUN_STARTED","threadId":"ses_1","runId":"r1"}\n\n'),
        );
      },
    });
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      capturedSignal = init?.signal as AbortSignal | undefined;
      return new Response(body, { status: 200 });
    });
    const events: EngineEvent[] = [];
    const onFallback = vi.fn();
    await runAgUiSession({
      sessionId: 'ses_1',
      prompt: '做一个工作台',
      existingMessageCount: 0,
      emit: (event) => events.push(event),
      onFallback,
      signal: { cancelled: false },
      timeouts: { firstByteTimeoutMs: 100, idleTimeoutMs: 20 },
    });

    expect(onFallback).not.toHaveBeenCalled();
    expect(capturedSignal?.aborted).toBe(true);
    expect(events.some((e) => e.type === 'error')).toBe(true);
    expect(events[events.length - 1]).toMatchObject({ type: 'error', session_id: 'ses_1' });
  });

  it('aborts and throws when attach stalls waiting for the first byte', async () => {
    vi.stubEnv('VITE_AGUI_ENDPOINT', ENDPOINT);
    let capturedSignal: AbortSignal | undefined;
    const body = new ReadableStream<Uint8Array>({
      start() {
        // Half-open stream: no bytes.
      },
    });
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      capturedSignal = init?.signal as AbortSignal | undefined;
      return new Response(body, { status: 200 });
    });

    await expect(
      attachAgUiSession({
        sessionId: 'ses_1',
        existingMessageCount: 0,
        emit: () => {},
        signal: { cancelled: false },
        timeouts: { firstByteTimeoutMs: 20, idleTimeoutMs: 100 },
      }),
    ).rejects.toThrow(/等待首字节超时/);
    expect(capturedSignal?.aborted).toBe(true);
    expect(body.locked).toBe(false);
  });
});
