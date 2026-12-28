import { describe, expect, it } from 'vitest';
import { AGUI_CUSTOM, AgUiDecoder, MockAgUiEncoder, type AgUiEvent } from '@/lib/agui';
import type { EngineEvent, Message, ProcessStep, ToolCall } from '@/lib/types';

const ts = '2026-01-01T00:00:00.000Z';

function message(overrides: Partial<Message> = {}): Message {
  return {
    id: 'msg_1',
    session_id: 'ses_1',
    seq: 1,
    role: 'agent',
    agent_id: 'lead',
    content: '',
    status: 'streaming',
    created_at: ts,
    ...overrides,
  };
}

function tool(overrides: Partial<ToolCall> = {}): ToolCall {
  return {
    id: 'tool_1',
    name: 'read_file',
    action: '读取文件',
    target: 'a.md',
    input: '{"path":"a.md"}',
    status: 'running',
    started_at: ts,
    ...overrides,
  };
}

function step(overrides: Partial<ProcessStep> = {}): ProcessStep {
  return {
    id: 'stp_run_1_decompose',
    session_id: 'ses_1',
    seq: 1,
    key: 'decompose',
    title: '主控拆解',
    detail: 'd',
    agent_id: 'lead',
    status: 'in_progress',
    created_at: ts,
    updated_at: ts,
    ...overrides,
  };
}

const decoder = (skipUserEcho = false) =>
  new AgUiDecoder({ sessionId: 'ses_1', nextSeq: 10, skipUserEcho });

describe('AgUiDecoder core events', () => {
  it('maps RUN_STARTED to a single session_status running', () => {
    const d = decoder();
    expect(d.push({ type: 'RUN_STARTED', threadId: 'ses_1', runId: 'r1' })).toEqual([
      { type: 'session_status', session_id: 'ses_1', status: 'running' },
    ]);
    expect(d.push({ type: 'RUN_STARTED', threadId: 'ses_1', runId: 'r1' })).toEqual([]);
  });

  it('does not duplicate session_status when CUSTOM session_status came first', () => {
    const d = decoder();
    const first = d.push({
      type: 'CUSTOM',
      name: AGUI_CUSTOM.sessionStatus,
      value: { sessionId: 'ses_1', status: 'running' },
    });
    expect(first).toEqual([{ type: 'session_status', session_id: 'ses_1', status: 'running' }]);
    expect(d.push({ type: 'RUN_STARTED', threadId: 'ses_1', runId: 'r1' })).toEqual([]);
  });

  it('maps RUN_FINISHED and CUSTOM session_done to a single session_done', () => {
    const d = decoder();
    expect(d.push({ type: 'RUN_FINISHED', threadId: 'ses_1', runId: 'r1' })).toEqual([
      { type: 'session_done', session_id: 'ses_1' },
    ]);
    expect(d.push({ type: 'RUN_FINISHED', threadId: 'ses_1', runId: 'r1' })).toEqual([]);
  });

  it('maps RUN_ERROR to an error event', () => {
    const d = decoder();
    expect(d.push({ type: 'RUN_ERROR', message: 'boom' })).toEqual([
      { type: 'error', message: 'boom', session_id: 'ses_1' },
    ]);
  });

  it('maps replay_complete CUSTOM marker to a replay_complete event', () => {
    const d = decoder();
    expect(
      d.push({ type: 'CUSTOM', name: AGUI_CUSTOM.replayComplete, value: {} }),
    ).toEqual([{ type: 'replay_complete' }]);
  });

  it('ignores unknown events and custom payloads', () => {
    const d = decoder();
    expect(d.push({ type: 'CUSTOM', name: 'nope', value: {} })).toEqual([]);
    expect(d.push({ type: 'TOOL_CALL_END', toolCallId: 'x' })).toEqual([]);
    expect(d.push({ type: 'SOMETHING_NEW' })).toEqual([]);
  });
});

describe('AgUiDecoder messages', () => {
  it('ignores TEXT_MESSAGE_* for non-streaming CUSTOM messages', () => {
    const d = decoder();
    const started = d.push({
      type: 'CUSTOM',
      name: AGUI_CUSTOM.message,
      value: { message: message({ status: 'done', content: 'final' }) },
    });
    expect(started).toHaveLength(1);
    expect(started[0].type).toBe('message_start');
    expect(
      d.push({ type: 'TEXT_MESSAGE_START', messageId: 'msg_1', role: 'assistant' }),
    ).toEqual([]);
    expect(
      d.push({ type: 'TEXT_MESSAGE_CONTENT', messageId: 'msg_1', delta: 'final' }),
    ).toEqual([]);
    expect(d.push({ type: 'TEXT_MESSAGE_END', messageId: 'msg_1' })).toEqual([]);
  });

  it('streams deltas into a streaming CUSTOM message and only completes on CUSTOM message_end', () => {
    const d = decoder();
    d.push({
      type: 'CUSTOM',
      name: AGUI_CUSTOM.message,
      value: { message: message({ status: 'streaming' }) },
    });
    expect(
      d.push({ type: 'TEXT_MESSAGE_START', messageId: 'msg_1', role: 'assistant' }),
    ).toEqual([]);
    expect(
      d.push({ type: 'TEXT_MESSAGE_CONTENT', messageId: 'msg_1', delta: 'Hi' }),
    ).toEqual([{ type: 'message_delta', message_id: 'msg_1', delta: 'Hi' }]);
    // 工具调用前协议层会关闭文本分段，但消息本身仍在运行，不能标记完成。
    expect(d.push({ type: 'TEXT_MESSAGE_END', messageId: 'msg_1' })).toEqual([]);
    expect(
      d.push({ type: 'TEXT_MESSAGE_CONTENT', messageId: 'msg_1', delta: 'late' }),
    ).toEqual([]);
    expect(
      d.push({
        type: 'CUSTOM',
        name: AGUI_CUSTOM.messageEnd,
        value: { messageId: 'msg_1', kind: 'normal' },
      }),
    ).toEqual([{ type: 'message_end', message_id: 'msg_1', kind: 'normal' }]);
    // 重复的 message_end 不会再次触发。
    expect(
      d.push({
        type: 'CUSTOM',
        name: AGUI_CUSTOM.messageEnd,
        value: { messageId: 'msg_1', kind: 'normal' },
      }),
    ).toEqual([]);
  });

  it('skips duplicated content when a pre-seeded streaming message is replayed from the start and settles on RUN_FINISHED', () => {
    const d = decoder();
    const seeded = d.push({
      type: 'CUSTOM',
      name: AGUI_CUSTOM.message,
      value: { message: message({ status: 'streaming', content: '部分正文' }) },
    });
    expect(seeded[0].type).toBe('message_start');
    expect(d.push({ type: 'RUN_STARTED', threadId: 'ses_1', runId: 'r1' })).toEqual([
      { type: 'session_status', session_id: 'ses_1', status: 'running' },
    ]);
    expect(d.push({ type: 'TEXT_MESSAGE_START', messageId: 'msg_1', role: 'assistant' })).toEqual([]);
    // 从头重放：先重发已有前缀（分片亦兼容），再输出真正新增的正文。
    expect(d.push({ type: 'TEXT_MESSAGE_CONTENT', messageId: 'msg_1', delta: '部分' })).toEqual([]);
    expect(
      d.push({ type: 'TEXT_MESSAGE_CONTENT', messageId: 'msg_1', delta: '正文继续' }),
    ).toEqual([{ type: 'message_delta', message_id: 'msg_1', delta: '继续' }]);
    // 标准 AG-UI 的 TEXT_MESSAGE_END 只是分段结束，消息仍等待 CUSTOM message_end 或 RUN_FINISHED 收尾。
    expect(d.push({ type: 'TEXT_MESSAGE_END', messageId: 'msg_1' })).toEqual([]);
    expect(d.push({ type: 'RUN_FINISHED', threadId: 'ses_1', runId: 'r1' })).toEqual([
      { type: 'message_end', message_id: 'msg_1', kind: undefined },
      { type: 'session_done', session_id: 'ses_1' },
    ]);
  });

  it('appends only new deltas when continuing from a cursor after a pre-seeded streaming message', () => {
    const d = new AgUiDecoder({
      sessionId: 'ses_1',
      nextSeq: 10,
      skipUserEcho: true,
      replayFromStart: false,
    });
    d.push({
      type: 'CUSTOM',
      name: AGUI_CUSTOM.message,
      value: { message: message({ status: 'streaming', content: '已有正文' }) },
    });
    expect(d.push({ type: 'TEXT_MESSAGE_START', messageId: 'msg_1', role: 'assistant' })).toEqual([]);
    // 游标续传的增量按原样追加，即使开头与已有正文相同也不能当作重放前缀剥掉。
    expect(
      d.push({ type: 'TEXT_MESSAGE_CONTENT', messageId: 'msg_1', delta: '已有续写' }),
    ).toEqual([{ type: 'message_delta', message_id: 'msg_1', delta: '已有续写' }]);
  });

  it('reopens a streaming message segment after TEXT_MESSAGE_END and keeps streaming deltas', () => {
    const d = decoder();
    const started = d.push({
      type: 'CUSTOM',
      name: AGUI_CUSTOM.message,
      value: { message: message({ status: 'streaming' }) },
    });
    expect(started.map((e) => e.type)).toEqual(['message_start']);
    expect(d.push({ type: 'TEXT_MESSAGE_START', messageId: 'msg_1', role: 'assistant' })).toEqual([]);
    expect(
      d.push({ type: 'TEXT_MESSAGE_CONTENT', messageId: 'msg_1', delta: '先读取文件' }),
    ).toEqual([{ type: 'message_delta', message_id: 'msg_1', delta: '先读取文件' }]);
    expect(d.push({ type: 'TEXT_MESSAGE_END', messageId: 'msg_1' })).toEqual([]);

    // 工具调用后重开同一消息的文本分段：不重复 message_start，后续增量继续产出。
    expect(d.push({ type: 'TEXT_MESSAGE_START', messageId: 'msg_1', role: 'assistant' })).toEqual([]);
    expect(
      d.push({ type: 'TEXT_MESSAGE_CONTENT', messageId: 'msg_1', delta: '读取完成' }),
    ).toEqual([{ type: 'message_delta', message_id: 'msg_1', delta: '读取完成' }]);
    expect(d.push({ type: 'TEXT_MESSAGE_END', messageId: 'msg_1' })).toEqual([]);

    // 分段关闭后未重开时仍丢弃裸增量；整条消息仅在 CUSTOM message_end 收尾一次。
    expect(
      d.push({ type: 'TEXT_MESSAGE_CONTENT', messageId: 'msg_1', delta: '不重开' }),
    ).toEqual([]);
    expect(
      d.push({
        type: 'CUSTOM',
        name: AGUI_CUSTOM.messageEnd,
        value: { messageId: 'msg_1', kind: 'normal' },
      }),
    ).toEqual([{ type: 'message_end', message_id: 'msg_1', kind: 'normal' }]);
    // 已完成的消息重连/重放时再次收到 START / CONTENT 不会重复产出。
    expect(d.push({ type: 'TEXT_MESSAGE_START', messageId: 'msg_1', role: 'assistant' })).toEqual([]);
    expect(
      d.push({ type: 'TEXT_MESSAGE_CONTENT', messageId: 'msg_1', delta: '重复' }),
    ).toEqual([]);
  });

  it('does not emit duplicate message_start or message_end when reopening an existing streaming track', () => {
    const d = decoder();
    const all = [
      ...d.push({
        type: 'CUSTOM',
        name: AGUI_CUSTOM.message,
        value: { message: message({ status: 'streaming', content: '' }) },
      }),
      ...d.push({ type: 'TEXT_MESSAGE_START', messageId: 'msg_1', role: 'assistant' }),
      ...d.push({ type: 'TEXT_MESSAGE_CONTENT', messageId: 'msg_1', delta: 'A' }),
      ...d.push({ type: 'TEXT_MESSAGE_END', messageId: 'msg_1' }),
      ...d.push({ type: 'TEXT_MESSAGE_START', messageId: 'msg_1', role: 'assistant' }),
      ...d.push({ type: 'TEXT_MESSAGE_CONTENT', messageId: 'msg_1', delta: 'B' }),
      ...d.push({ type: 'TEXT_MESSAGE_END', messageId: 'msg_1' }),
      ...d.push({
        type: 'CUSTOM',
        name: AGUI_CUSTOM.messageEnd,
        value: { messageId: 'msg_1', kind: 'normal' },
      }),
    ];
    expect(all.filter((e) => e.type === 'message_start')).toHaveLength(1);
    expect(all.filter((e) => e.type === 'message_end')).toHaveLength(1);
    expect(
      all.filter((e) => e.type === 'message_delta').map((e) => (e as { delta: string }).delta),
    ).toEqual(['A', 'B']);
  });

  it('ignores replayed standard TEXT_MESSAGE_* for an already complete synthetic message', () => {
    const d = decoder();
    const first = [
      ...d.push({ type: 'TEXT_MESSAGE_START', messageId: 'remote_1', role: 'assistant' }),
      ...d.push({ type: 'TEXT_MESSAGE_CONTENT', messageId: 'remote_1', delta: 'Hi' }),
      ...d.push({ type: 'TEXT_MESSAGE_END', messageId: 'remote_1' }),
    ];
    expect(first.filter((e) => e.type === 'message_start')).toHaveLength(1);
    expect(first.filter((e) => e.type === 'message_end')).toHaveLength(1);
    expect(d.push({ type: 'TEXT_MESSAGE_START', messageId: 'remote_1', role: 'assistant' })).toEqual([]);
    expect(d.push({ type: 'TEXT_MESSAGE_CONTENT', messageId: 'remote_1', delta: 'Hi' })).toEqual([]);
    expect(d.push({ type: 'TEXT_MESSAGE_END', messageId: 'remote_1' })).toEqual([]);
  });

  it('synthesizes a message from standard TEXT_MESSAGE_* events', () => {
    const d = decoder();
    const started = d.push({
      type: 'TEXT_MESSAGE_START',
      messageId: 'remote_1',
      role: 'assistant',
      name: 'coder',
    });
    expect(started).toHaveLength(1);
    expect(started[0]).toMatchObject({
      type: 'message_start',
      message: {
        id: 'remote_1',
        seq: 11,
        role: 'agent',
        agent_id: 'coder',
        status: 'streaming',
      },
    });
    expect(
      d.push({ type: 'TEXT_MESSAGE_CONTENT', messageId: 'remote_1', delta: 'Hel' }),
    ).toEqual([{ type: 'message_delta', message_id: 'remote_1', delta: 'Hel' }]);
    expect(d.push({ type: 'TEXT_MESSAGE_END', messageId: 'remote_1' })).toEqual([
      { type: 'message_end', message_id: 'remote_1', kind: undefined },
    ]);
  });

  it('skips echoed user messages when skipUserEcho is on', () => {
    const d = decoder(true);
    expect(
      d.push({ type: 'TEXT_MESSAGE_START', messageId: 'u1', role: 'user' }),
    ).toEqual([]);
    expect(
      d.push({
        type: 'CUSTOM',
        name: AGUI_CUSTOM.message,
        value: { message: message({ id: 'u1', role: 'user', status: 'done', content: 'q' }) },
      }),
    ).toEqual([]);
    expect(
      d.push({ type: 'TEXT_MESSAGE_CONTENT', messageId: 'u1', delta: 'q' }),
    ).toEqual([]);
  });
});

describe('AgUiDecoder reconnect with existing messages', () => {
  it('keeps new segment content that shares a prefix with hydrated text when continuing from a cursor', () => {
    const existing = message({ id: 'msg_stream', content: '已有正文', status: 'streaming' });
    const d = new AgUiDecoder({
      sessionId: 'ses_1',
      nextSeq: 1,
      existingMessages: [existing],
      replayFromStart: false,
    });
    // 游标续传时 TEXT_MESSAGE_START 可能来自工具调用后的分段重开，不能按从头重放剥离前缀。
    expect(d.push({ type: 'TEXT_MESSAGE_START', messageId: 'msg_stream', role: 'assistant' })).toEqual([]);
    expect(
      d.push({ type: 'TEXT_MESSAGE_CONTENT', messageId: 'msg_stream', delta: '已有续写' }),
    ).toEqual([{ type: 'message_delta', message_id: 'msg_stream', delta: '已有续写' }]);
    expect(d.push({ type: 'RUN_FINISHED', threadId: 'ses_1', runId: 'r2' })).toEqual([
      { type: 'message_end', message_id: 'msg_stream', kind: undefined },
      { type: 'session_done', session_id: 'ses_1' },
    ]);
  });

  it('adopts an existing streaming message for mid-stream TEXT_MESSAGE_CONTENT deltas', () => {
    const existing = message({ id: 'msg_stream', content: '你好世', status: 'streaming' });
    const d = new AgUiDecoder({
      sessionId: 'ses_1',
      nextSeq: 1,
      existingMessages: [existing],
    });
    // 游标位于消息中间：没有 START，直接把剩余增量挂到已有消息，不重复发 message_start。
    expect(
      d.push({ type: 'TEXT_MESSAGE_CONTENT', messageId: 'msg_stream', delta: '界' }),
    ).toEqual([{ type: 'message_delta', message_id: 'msg_stream', delta: '界' }]);
    expect(d.push({ type: 'TEXT_MESSAGE_END', messageId: 'msg_stream' })).toEqual([]);
    expect(
      d.push({
        type: 'CUSTOM',
        name: AGUI_CUSTOM.messageEnd,
        value: { messageId: 'msg_stream', kind: 'normal' },
      }),
    ).toEqual([{ type: 'message_end', message_id: 'msg_stream', kind: 'normal' }]);
    // 预置快照本身不被解码器修改。
    expect(existing.status).toBe('streaming');
  });

  it('reopens a seeded tool-progress streaming message without resetting hydrated content', () => {
    const doneTool = tool({ status: 'done', output: 'ok' });
    const existing = message({
      id: 'msg_tool',
      content: '先读取文件',
      status: 'streaming',
      tools: [doneTool],
      segments: [
        { id: 's1', type: 'message', content: '先读取文件' },
        { id: 's2', type: 'tool', tool: doneTool },
      ],
    });
    const d = new AgUiDecoder({
      sessionId: 'ses_1',
      nextSeq: 1,
      existingMessages: [existing],
    });
    // 游标落在工具调用后的重开分段：START 只重开分段，不能清零已有正文或重复 message_start。
    expect(d.push({ type: 'TEXT_MESSAGE_START', messageId: 'msg_tool', role: 'assistant' })).toEqual(
      [],
    );
    expect(
      d.push({ type: 'TEXT_MESSAGE_CONTENT', messageId: 'msg_tool', delta: '\n\n分析完成' }),
    ).toEqual([{ type: 'message_delta', message_id: 'msg_tool', delta: '\n\n分析完成' }]);
    expect(d.push({ type: 'TEXT_MESSAGE_END', messageId: 'msg_tool' })).toEqual([]);
    expect(
      d.push({
        type: 'CUSTOM',
        name: AGUI_CUSTOM.messageEnd,
        value: { messageId: 'msg_tool', kind: 'normal' },
      }),
    ).toEqual([{ type: 'message_end', message_id: 'msg_tool', kind: 'normal' }]);
    expect(existing.content).toBe('先读取文件');
  });

  it('reopens a seeded streaming message segment without resetting hydrated content', () => {
    const d = new AgUiDecoder({
      sessionId: 'ses_1',
      nextSeq: 1,
      existingMessages: [message({ id: 'msg_stream', content: '你好世', status: 'streaming' })],
    });
    const started = d.push({
      type: 'TEXT_MESSAGE_START',
      messageId: 'msg_stream',
      role: 'assistant',
    });
    // 完整重放的正文重置由 CUSTOM message 负责；分段重开的 START 不能清空已水合正文或重复 message_start。
    expect(started).toEqual([]);
    expect(
      d.push({ type: 'TEXT_MESSAGE_CONTENT', messageId: 'msg_stream', delta: '界' }),
    ).toEqual([{ type: 'message_delta', message_id: 'msg_stream', delta: '界' }]);
    expect(d.push({ type: 'TEXT_MESSAGE_END', messageId: 'msg_stream' })).toEqual([]);
    expect(
      d.push({
        type: 'CUSTOM',
        name: AGUI_CUSTOM.messageEnd,
        value: { messageId: 'msg_stream', kind: 'normal' },
      }),
    ).toEqual([{ type: 'message_end', message_id: 'msg_stream', kind: 'normal' }]);
  });

  it('resets an existing streaming message on CUSTOM message replay and ignores later full-text duplicates', () => {
    const d = new AgUiDecoder({
      sessionId: 'ses_1',
      nextSeq: 1,
      existingMessages: [message({ id: 'msg_custom', content: '历史内容', status: 'streaming' })],
    });
    const started = d.push({
      type: 'CUSTOM',
      name: AGUI_CUSTOM.message,
      value: { message: message({ id: 'msg_custom', content: '', status: 'streaming' }) },
    });
    expect(started).toHaveLength(1);
    expect(started[0]).toMatchObject({
      type: 'message_start',
      message: { id: 'msg_custom', content: '', status: 'streaming' },
    });
    expect(
      d.push({ type: 'TEXT_MESSAGE_START', messageId: 'msg_custom', role: 'assistant' }),
    ).toEqual([]);
    expect(
      d.push({ type: 'TEXT_MESSAGE_CONTENT', messageId: 'msg_custom', delta: '重建内容' }),
    ).toEqual([{ type: 'message_delta', message_id: 'msg_custom', delta: '重建内容' }]);
  });

  it('ignores deltas for unknown ids and completed existing messages safely', () => {
    const d = new AgUiDecoder({
      sessionId: 'ses_1',
      nextSeq: 2,
      existingMessages: [message({ id: 'msg_done', content: 'final', status: 'done' })],
    });
    expect(
      d.push({ type: 'TEXT_MESSAGE_CONTENT', messageId: 'msg_unknown', delta: 'x' }),
    ).toEqual([]);
    expect(d.push({ type: 'TEXT_MESSAGE_END', messageId: 'msg_unknown' })).toEqual([]);
    expect(
      d.push({
        type: 'CUSTOM',
        name: AGUI_CUSTOM.messageEnd,
        value: { messageId: 'msg_unknown' },
      }),
    ).toEqual([]);
    expect(
      d.push({ type: 'TEXT_MESSAGE_CONTENT', messageId: 'msg_done', delta: 'duplicate' }),
    ).toEqual([]);
    expect(d.push({ type: 'TEXT_MESSAGE_END', messageId: 'msg_done' })).toEqual([]);
  });
});

describe('AgUiDecoder tools and custom payloads', () => {
  it('synthesizes tool calls from standard TOOL_CALL_* events', () => {
    const d = decoder();
    const start = d.push({
      type: 'TOOL_CALL_START',
      toolCallId: 'tc1',
      toolCallName: 'search_notes',
      parentMessageId: 'msg_1',
    });
    expect(start).toHaveLength(1);
    expect(start[0]).toMatchObject({
      type: 'tool_update',
      message_id: 'msg_1',
      tool: { id: 'tc1', name: 'search_notes', status: 'running', input: '' },
    });
    expect(d.push({ type: 'TOOL_CALL_ARGS', toolCallId: 'tc1', delta: '{"q":1}' })).toEqual([]);
    const done = d.push({ type: 'TOOL_CALL_RESULT', messageId: 'r', toolCallId: 'tc1', content: 'ok' });
    expect(done).toHaveLength(1);
    expect(done[0]).toMatchObject({
      type: 'tool_update',
      tool: { id: 'tc1', status: 'done', input: '{"q":1}', output: 'ok' },
    });
  });

  it('maps every business CUSTOM event', () => {
    const d = decoder();
    const cases: Array<[string, unknown, EngineEvent['type']]> = [
      [AGUI_CUSTOM.questionUpdate, { messageId: 'm', question: { prompt: 'q', options: [], status: 'answered' } }, 'question_update'],
      [AGUI_CUSTOM.assignmentUpdate, { messageId: 'm', assignment: { from: 'lead', to: 'coder', title: 't', status: 'accepted' } }, 'assignment_update'],
      [AGUI_CUSTOM.toolUpdate, { messageId: 'm', tool: tool() }, 'tool_update'],
      [AGUI_CUSTOM.taskUpdate, { task: { id: 't', session_id: 'ses_1', seq: 1, title: 'T', description: '', assignee_agent_id: 'coder', status: 'pending', created_at: ts, updated_at: ts } }, 'task_update'],
      [AGUI_CUSTOM.fileCreated, { file: { id: 'f', session_id: 'ses_1', name: 'a.md', path: 'docs/a.md', language: 'markdown', size_bytes: 0, summary: '', content: '', status: 'streaming', created_at: ts } }, 'file_created'],
      [AGUI_CUSTOM.fileDelta, { fileId: 'f', delta: 'abc' }, 'file_delta'],
      [AGUI_CUSTOM.fileUpdate, { file: { id: 'f', session_id: 'ses_1', name: 'a.md', path: 'docs/a.md', language: 'markdown', size_bytes: 3, summary: '', content: 'abc', status: 'done', created_at: ts } }, 'file_update'],
      [AGUI_CUSTOM.editorOpen, { sessionId: 'ses_1', fileId: 'f' }, 'editor_open'],
      [AGUI_CUSTOM.runStarted, { run: { id: 'r', session_id: 'ses_1', command: 'ls', status: 'running', output: '', runtime: 'podman', created_at: ts } }, 'run_started'],
      [AGUI_CUSTOM.runOutput, { runId: 'r', stream: 'stdout', delta: 'x' }, 'run_output'],
      [AGUI_CUSTOM.runFinished, { run: { id: 'r', session_id: 'ses_1', command: 'ls', status: 'success', output: 'x', exit_code: 0, runtime: 'podman', created_at: ts } }, 'run_finished'],
      [AGUI_CUSTOM.terminalOutput, { sessionId: 'ses_1', stream: 'stderr', delta: 'e' }, 'terminal_output'],
      [AGUI_CUSTOM.terminalDone, { sessionId: 'ses_1', command: 'ls', exitCode: 1 }, 'terminal_done'],
      [AGUI_CUSTOM.stepUpdate, { step: step() }, 'step_update'],
      [AGUI_CUSTOM.sessionStatus, { sessionId: 'ses_1', status: 'running' }, 'session_status'],
      [AGUI_CUSTOM.sessionTitle, { sessionId: 'ses_1', title: '多智能体协作工作台', source: 'llm' }, 'session_title'],
      [AGUI_CUSTOM.sessionDone, { sessionId: 'ses_1' }, 'session_done'],
      [AGUI_CUSTOM.warning, { message: '阶段已回退演示文案' }, 'warning'],
    ];
    for (const [name, value, type] of cases) {
      const out = d.push({ type: 'CUSTOM', name, value } as AgUiEvent);
      expect(out.map((e) => e.type), name).toContain(type);
    }
  });

  it('maps CUSTOM warning to a non-terminating warning event', () => {
    const d = decoder();
    expect(
      d.push({ type: 'CUSTOM', name: AGUI_CUSTOM.warning, value: { message: '阶段已回退演示文案' } }),
    ).toEqual([{ type: 'warning', message: '阶段已回退演示文案', session_id: 'ses_1' }]);
    // warning 不影响后续事件解码（非终止）。
    expect(d.push({ type: 'RUN_FINISHED', threadId: 'ses_1', runId: 'r1' })).toEqual([
      { type: 'session_done', session_id: 'ses_1' },
    ]);
  });

  it('normalizes terminalDone exitCode and editorOpen session fallback', () => {
    const d = decoder();
    const done = d.push({
      type: 'CUSTOM',
      name: AGUI_CUSTOM.terminalDone,
      value: { sessionId: 'ses_1', command: 'ls', exitCode: 127 },
    });
    expect(done[0]).toEqual({
      type: 'terminal_done',
      session_id: 'ses_1',
      command: 'ls',
      exit_code: 127,
    });
    const open = d.push({
      type: 'CUSTOM',
      name: AGUI_CUSTOM.editorOpen,
      value: { fileId: 'f' },
    });
    expect(open[0]).toEqual({ type: 'editor_open', session_id: 'ses_1', file_id: 'f' });
  });
});

describe('MockAgUiEncoder', () => {
  it('opens the run on session_status running and closes it on session_done', () => {
    const enc = new MockAgUiEncoder('ses_1', 'run_1');
    const start = enc.push({ type: 'session_status', session_id: 'ses_1', status: 'running' });
    expect(start[0]).toMatchObject({ type: 'RUN_STARTED', threadId: 'ses_1', runId: 'run_1' });
    expect(start[1]).toMatchObject({ type: 'CUSTOM', name: AGUI_CUSTOM.sessionStatus });

    const end = enc.push({ type: 'session_done', session_id: 'ses_1' });
    expect(end.map((e) => e.type)).toEqual(['CUSTOM', 'RUN_FINISHED']);
  });

  it('streams text messages with START/CONTENT/END ordering', () => {
    const enc = new MockAgUiEncoder('ses_1', 'run_1');
    enc.push({ type: 'session_status', session_id: 'ses_1', status: 'running' });
    const start = enc.push({
      type: 'message_start',
      message: message({ id: 'm1', status: 'streaming' }),
    });
    expect(start.map((e) => e.type)).toEqual(['CUSTOM']);
    const delta = enc.push({ type: 'message_delta', message_id: 'm1', delta: 'Hello' });
    expect(delta.map((e) => e.type)).toEqual(['TEXT_MESSAGE_START', 'TEXT_MESSAGE_CONTENT']);
    expect(delta[0]).toMatchObject({ messageId: 'm1', role: 'assistant' });
    const end = enc.push({ type: 'message_end', message_id: 'm1' });
    expect(end.map((e) => e.type)).toEqual(['TEXT_MESSAGE_END', 'CUSTOM']);
    expect(end[1]).toMatchObject({ name: AGUI_CUSTOM.messageEnd, value: { messageId: 'm1' } });
  });

  it('emits full text sequence for non-streaming messages and skips cards', () => {
    const enc = new MockAgUiEncoder('ses_1', 'run_1');
    const full = enc.push({
      type: 'message_start',
      message: message({ id: 'm2', status: 'done', content: 'done text' }),
    });
    expect(full.map((e) => e.type)).toEqual([
      'CUSTOM',
      'TEXT_MESSAGE_START',
      'TEXT_MESSAGE_CONTENT',
      'TEXT_MESSAGE_END',
    ]);
    const card = enc.push({
      type: 'message_start',
      message: message({ id: 'm3', status: 'done', kind: 'assignment', assignment: undefined }),
    });
    expect(card.map((e) => e.type)).toEqual(['CUSTOM']);
  });

  it('closes open text before a tool call and emits TOOL_CALL_* lifecycle', () => {
    const enc = new MockAgUiEncoder('ses_1', 'run_1');
    enc.push({ type: 'session_status', session_id: 'ses_1', status: 'running' });
    enc.push({ type: 'message_start', message: message({ id: 'm1', status: 'streaming' }) });
    enc.push({ type: 'message_delta', message_id: 'm1', delta: 'thinking' });

    const started = enc.push({ type: 'tool_update', message_id: 'm1', tool: tool() });
    expect(started.map((e) => e.type)).toEqual([
      'CUSTOM',
      'TEXT_MESSAGE_END',
      'TOOL_CALL_START',
      'TOOL_CALL_ARGS',
    ]);
    expect(started[2]).toMatchObject({ toolCallId: 'tool_1', parentMessageId: 'm1' });
    expect(started[3]).toEqual({ type: 'TOOL_CALL_ARGS', toolCallId: 'tool_1', delta: '{"path":"a.md"}' });

    const done = enc.push({
      type: 'tool_update',
      message_id: 'm1',
      tool: tool({ status: 'done', output: 'ok' }),
    });
    expect(done.map((e) => e.type)).toEqual(['CUSTOM', 'TOOL_CALL_END', 'TOOL_CALL_RESULT']);
    expect(done[2]).toMatchObject({ toolCallId: 'tool_1', content: 'ok' });
  });

  it('keeps streaming text after a tool call and reopens the text segment legally', () => {
    const enc = new MockAgUiEncoder('ses_1', 'run_1');
    enc.push({ type: 'session_status', session_id: 'ses_1', status: 'running' });
    enc.push({ type: 'message_start', message: message({ id: 'm1', status: 'streaming' }) });
    enc.push({ type: 'message_delta', message_id: 'm1', delta: '先读取文件' });
    const toolEvents = enc.push({ type: 'tool_update', message_id: 'm1', tool: tool() });
    expect(toolEvents.map((e) => e.type)).toEqual([
      'CUSTOM',
      'TEXT_MESSAGE_END',
      'TOOL_CALL_START',
      'TOOL_CALL_ARGS',
    ]);
    enc.push({
      type: 'tool_update',
      message_id: 'm1',
      tool: tool({ status: 'done', output: 'ok' }),
    });
    const after = enc.push({ type: 'message_delta', message_id: 'm1', delta: '读取完成' });
    expect(after.map((e) => e.type)).toEqual(['TEXT_MESSAGE_START', 'TEXT_MESSAGE_CONTENT']);
    const end = enc.push({ type: 'message_end', message_id: 'm1', kind: 'normal' });
    expect(end.map((e) => e.type)).toEqual(['TEXT_MESSAGE_END', 'CUSTOM']);
    expect(end[1]).toMatchObject({ name: AGUI_CUSTOM.messageEnd, value: { messageId: 'm1' } });

    const dec = decoder();
    const decoded: EngineEvent[] = [];
    const send = (event: EngineEvent) => {
      for (const ev of enc.push(event)) decoded.push(...dec.push(ev));
    };
    send({ type: 'message_start', message: message({ id: 'm2', status: 'streaming' }) });
    send({ type: 'message_delta', message_id: 'm2', delta: '先说一句' });
    send({ type: 'tool_update', message_id: 'm2', tool: tool() });
    send({ type: 'tool_update', message_id: 'm2', tool: tool({ status: 'done', output: 'ok' }) });
    send({ type: 'message_delta', message_id: 'm2', delta: '工具后正文' });
    send({ type: 'message_end', message_id: 'm2', kind: 'normal' });
    expect(decoded.filter((e) => e.type === 'message_start')).toHaveLength(1);
    expect(decoded.filter((e) => e.type === 'message_end')).toHaveLength(1);
    expect(
      decoded.filter((e) => e.type === 'message_delta').map((e) => (e as { delta: string }).delta),
    ).toEqual(['先说一句', '工具后正文']);
  });

  it('round-trips thinking deltas as CUSTOM events between message and tool events', () => {
    const enc = new MockAgUiEncoder('ses_1', 'run_1');
    enc.push({ type: 'session_status', session_id: 'ses_1', status: 'running' });
    enc.push({ type: 'message_start', message: message({ id: 'm1', status: 'streaming' }) });
    enc.push({ type: 'thinking_delta', message_id: 'm1', delta: '先思考' });
    enc.push({ type: 'tool_update', message_id: 'm1', tool: tool() });
    enc.push({ type: 'message_delta', message_id: 'm1', delta: '正文' });
    const aguiEvents = enc.push({ type: 'thinking_delta', message_id: 'm1', delta: '再思考' });
    expect(aguiEvents).toEqual([
      {
        type: 'CUSTOM',
        name: AGUI_CUSTOM.thinkingDelta,
        value: { messageId: 'm1', delta: '再思考' },
      },
    ]);
    const d = decoder(true);
    expect(
      d.push({ type: 'CUSTOM', name: AGUI_CUSTOM.thinkingDelta, value: { messageId: 'm1', delta: '先思考' } }),
    ).toEqual([{ type: 'thinking_delta', message_id: 'm1', delta: '先思考' }]);
    expect(d.push({ type: 'CUSTOM', name: AGUI_CUSTOM.thinkingDelta, value: { delta: 'x' } })).toEqual([]);
  });

  it('maps step updates to STEP_STARTED / STEP_FINISHED and error to RUN_ERROR', () => {
    const enc = new MockAgUiEncoder('ses_1', 'run_1');
    enc.push({ type: 'session_status', session_id: 'ses_1', status: 'running' });
    const started = enc.push({ type: 'step_update', step: step({ status: 'in_progress' }) });
    expect(started.map((e) => e.type)).toEqual(['STEP_STARTED', 'CUSTOM']);
    expect(started[0]).toEqual({ type: 'STEP_STARTED', stepName: 'decompose:主控拆解' });

    const done = enc.push({ type: 'step_update', step: step({ status: 'done' }) });
    expect(done.map((e) => e.type)).toEqual(['STEP_FINISHED', 'CUSTOM']);

    const err = enc.push({ type: 'error', message: 'kaput' });
    expect(err).toEqual([{ type: 'RUN_ERROR', message: 'kaput' }]);

    const warn = enc.push({ type: 'warning', message: '阶段已回退演示文案' });
    expect(warn).toEqual([
      {
        type: 'CUSTOM',
        name: AGUI_CUSTOM.warning,
        value: { message: '阶段已回退演示文案' },
      },
    ]);
  });

  it('round-trips a session title through encoder and decoder', () => {
    const enc = new MockAgUiEncoder('ses_1', 'run_1');
    const encEvents = enc.push({
      type: 'session_title',
      session_id: 'ses_1',
      title: '多智能体协作工作台',
      source: 'llm',
    });
    expect(encEvents).toEqual([
      {
        type: 'CUSTOM',
        name: AGUI_CUSTOM.sessionTitle,
        value: { sessionId: 'ses_1', title: '多智能体协作工作台', source: 'llm' },
      },
    ]);
    const d = new AgUiDecoder({ sessionId: 'ses_1', nextSeq: 0 });
    expect(d.push(encEvents[0])).toEqual([
      { type: 'session_title', session_id: 'ses_1', title: '多智能体协作工作台', source: 'llm' },
    ]);
    // 未知来源归一为 fallback，缺失字段兜底为会话 id 与空标题。
    expect(
      d.push({ type: 'CUSTOM', name: AGUI_CUSTOM.sessionTitle, value: { source: 'weird' } }),
    ).toEqual([{ type: 'session_title', session_id: 'ses_1', title: '', source: 'fallback' }]);
  });

  it('round-trips a streaming message through encoder and decoder', () => {
    const enc = new MockAgUiEncoder('ses_1', 'run_1');
    const dec = decoder();
    const out: EngineEvent[] = [];
    const send = (event: EngineEvent) => {
      for (const ev of enc.push(event)) out.push(...dec.push(ev));
    };
    send({ type: 'session_status', session_id: 'ses_1', status: 'running' });
    send({ type: 'message_start', message: message({ id: 'm1', status: 'streaming' }) });
    send({ type: 'message_delta', message_id: 'm1', delta: 'Hel' });
    send({ type: 'message_delta', message_id: 'm1', delta: 'lo' });
    send({ type: 'message_end', message_id: 'm1' });
    send({ type: 'session_done', session_id: 'ses_1' });

    expect(out.filter((e) => e.type === 'message_delta').map((e) => (e as { delta: string }).delta)).toEqual(['Hel', 'lo']);
    expect(out.some((e) => e.type === 'message_end')).toBe(true);
    expect(out.some((e) => e.type === 'session_done')).toBe(true);
  });

  it('keeps a streaming message unfinished across tool calls until message_end', () => {
    const enc = new MockAgUiEncoder('ses_1', 'run_1');
    const dec = decoder();
    const out: EngineEvent[] = [];
    const send = (event: EngineEvent) => {
      for (const ev of enc.push(event)) out.push(...dec.push(ev));
    };
    send({ type: 'session_status', session_id: 'ses_1', status: 'running' });
    send({ type: 'message_start', message: message({ id: 'm1', status: 'streaming' }) });
    send({ type: 'message_delta', message_id: 'm1', delta: '我先读取文件' });
    send({ type: 'tool_update', message_id: 'm1', tool: tool() });
    send({
      type: 'tool_update',
      message_id: 'm1',
      tool: tool({ status: 'done', output: 'ok' }),
    });
    expect(out.some((e) => e.type === 'message_end')).toBe(false);

    send({ type: 'message_end', message_id: 'm1', kind: 'normal' });
    expect(out.filter((e) => e.type === 'message_end')).toEqual([
      { type: 'message_end', message_id: 'm1', kind: 'normal' },
    ]);
  });
  it('keeps other streaming messages open when a parallel message starts a tool call', () => {
    const enc = new MockAgUiEncoder('ses_1', 'run_1');
    enc.push({ type: 'session_status', session_id: 'ses_1', status: 'running' });
    enc.push({ type: 'message_start', message: message({ id: 'm1', status: 'streaming' }) });
    enc.push({ type: 'message_delta', message_id: 'm1', delta: '调研先输出' });
    enc.push({ type: 'message_start', message: message({ id: 'm2', status: 'streaming' }) });
    enc.push({ type: 'message_delta', message_id: 'm2', delta: '编码读取文件' });

    const toolEvents = enc.push({ type: 'tool_update', message_id: 'm2', tool: tool() });
    // 仅关闭 m2 的文本分段，m1 仍保持打开且不重复 START。
    expect(toolEvents.map((e) => e.type)).toEqual([
      'CUSTOM',
      'TEXT_MESSAGE_END',
      'TOOL_CALL_START',
      'TOOL_CALL_ARGS',
    ]);
    expect(toolEvents[1]).toEqual({ type: 'TEXT_MESSAGE_END', messageId: 'm2' });

    const m1After = enc.push({ type: 'message_delta', message_id: 'm1', delta: '继续调研' });
    expect(m1After).toEqual([
      { type: 'TEXT_MESSAGE_CONTENT', messageId: 'm1', delta: '继续调研' },
    ]);
    const m2After = enc.push({ type: 'message_delta', message_id: 'm2', delta: '继续编码' });
    expect(m2After).toEqual([
      { type: 'TEXT_MESSAGE_START', messageId: 'm2', role: 'assistant', name: undefined },
      { type: 'TEXT_MESSAGE_CONTENT', messageId: 'm2', delta: '继续编码' },
    ]);

    // 解码器按 messageId 分别归并，两个流式消息不串消息、不丢尾。
    const dec = new AgUiDecoder({ sessionId: 'ses_1', nextSeq: 0, skipUserEcho: true });
    const allEvents: AgUiEvent[] = [
      { type: 'CUSTOM', name: AGUI_CUSTOM.message, value: { message: message({ id: 'm1', status: 'streaming' }) } },
      { type: 'CUSTOM', name: AGUI_CUSTOM.message, value: { message: message({ id: 'm2', status: 'streaming' }) } },
      { type: 'TEXT_MESSAGE_START', messageId: 'm1', role: 'assistant' },
      { type: 'TEXT_MESSAGE_START', messageId: 'm2', role: 'assistant' },
      { type: 'TEXT_MESSAGE_CONTENT', messageId: 'm1', delta: 'A1' },
      { type: 'TEXT_MESSAGE_CONTENT', messageId: 'm2', delta: 'B1' },
      { type: 'TEXT_MESSAGE_CONTENT', messageId: 'm1', delta: 'A2' },
      { type: 'TEXT_MESSAGE_CONTENT', messageId: 'm2', delta: 'B2' },
      { type: 'CUSTOM', name: AGUI_CUSTOM.messageEnd, value: { messageId: 'm2', kind: 'normal' } },
      { type: 'CUSTOM', name: AGUI_CUSTOM.messageEnd, value: { messageId: 'm1', kind: 'normal' } },
    ];
    const out = allEvents.flatMap((event) => dec.push(event));
    const deltasFor = (id: string) =>
      out
        .filter((e) => e.type === 'message_delta' && (e as { message_id: string }).message_id === id)
        .map((e) => (e as { delta: string }).delta)
        .join('');
    expect(deltasFor('m1')).toBe('A1A2');
    expect(deltasFor('m2')).toBe('B1B2');
    expect(out.filter((e) => e.type === 'message_end')).toEqual([
      { type: 'message_end', message_id: 'm2', kind: 'normal' },
      { type: 'message_end', message_id: 'm1', kind: 'normal' },
    ]);
  });

});
