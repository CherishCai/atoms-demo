import { describe, expect, it } from 'vitest';
import {
  appendTextSegment,
  resolveMessageSegments,
  upsertToolSegment,
} from '@/lib/messageSegments';
import type { Message, MessageSegment, ToolCall } from '@/lib/types';

const ts = '2026-01-01T00:00:00.000Z';

function tool(overrides: Partial<ToolCall> = {}): ToolCall {
  return {
    id: 'tool_1',
    name: 'read_file',
    action: '读取文件',
    target: 'src/App.tsx',
    status: 'done',
    started_at: ts,
    ...overrides,
  };
}

function message(overrides: Partial<Message> = {}): Message {
  return {
    id: 'msg_1',
    session_id: 'ses_demo',
    seq: 1,
    role: 'agent',
    content: '',
    status: 'done',
    created_at: ts,
    ...overrides,
  };
}

describe('appendTextSegment', () => {
  it('returns the same array for empty deltas', () => {
    const segments: MessageSegment[] = [];
    expect(appendTextSegment(segments, 'message', '', 'msg_1')).toBe(segments);
    expect(appendTextSegment(segments, 'thinking', '', 'msg_1')).toBe(segments);
  });

  it('starts a new segment with a deterministic id', () => {
    const next = appendTextSegment([], 'message', 'hello', 'msg_1');
    expect(next).toEqual([
      { id: 'msg_1:message:0', type: 'message', content: 'hello' },
    ]);
  });

  it('appends to the trailing segment of the same type without mutating input', () => {
    const initial: MessageSegment[] = [
      { id: 'msg_1:thinking:0', type: 'thinking', content: 'plan' },
    ];
    const first = appendTextSegment(initial, 'thinking', ' more', 'msg_1');
    expect(first).toEqual([
      { id: 'msg_1:thinking:0', type: 'thinking', content: 'plan more' },
    ]);
    expect(initial[0].content).toBe('plan');

    const second = appendTextSegment(first, 'thinking', ' now', 'msg_1');
    expect(second).toHaveLength(1);
    expect(second[0].content).toBe('plan more now');
  });

  it('starts a new segment when the trailing type differs', () => {
    const segments: MessageSegment[] = [
      { id: 'msg_1:thinking:0', type: 'thinking', content: 'plan' },
      { id: 'msg_1:message:1', type: 'message', content: 'answer' },
    ];
    const next = appendTextSegment(segments, 'thinking', 'again', 'msg_1');
    expect(next).toHaveLength(3);
    expect(next[2]).toEqual({
      id: 'msg_1:thinking:2',
      type: 'thinking',
      content: 'again',
    });
    expect(segments).toHaveLength(2);
  });
});

describe('upsertToolSegment', () => {
  it('appends a new tool segment keyed by message and tool id', () => {
    const next = upsertToolSegment([], tool(), 'msg_1');
    expect(next).toEqual([
      {
        id: 'msg_1:tool:tool_1',
        type: 'tool',
        tool: tool(),
      },
    ]);
  });

  it('updates an existing tool segment in place and preserves order', () => {
    const initial: MessageSegment[] = [
      { id: 'msg_1:message:0', type: 'message', content: 'before' },
      { id: 'msg_1:tool:tool_1', type: 'tool', tool: tool({ status: 'running' }) },
      { id: 'msg_1:message:1', type: 'message', content: 'after' },
    ];
    const updated = tool({ status: 'done', output: 'ok' });
    const next = upsertToolSegment(initial, updated, 'msg_1');
    expect(next).toHaveLength(3);
    expect(next[1]).toEqual({ id: 'msg_1:tool:tool_1', type: 'tool', tool: updated });
    expect(next[0]).toBe(initial[0]);
    expect(next[2]).toBe(initial[2]);
    expect(initial[1].tool?.status).toBe('running');
  });

  it('matches tools by id rather than name or target', () => {
    const initial = upsertToolSegment([], tool({ id: 'tool_a' }), 'msg_1');
    const next = upsertToolSegment(
      initial,
      tool({ id: 'tool_b', name: 'write_file', target: 'src/other.tsx' }),
      'msg_1',
    );
    expect(next).toHaveLength(2);
    expect(next[1].id).toBe('msg_1:tool:tool_b');
  });
});

describe('resolveMessageSegments', () => {
  it('prefers explicit segments when present', () => {
    const segments: MessageSegment[] = [
      { id: 'seg_1', type: 'message', content: 'explicit' },
    ];
    expect(
      resolveMessageSegments(
        message({ segments, content: 'fallback', tools: [tool()] }),
      ),
    ).toBe(segments);
  });

  it('falls back to tools first then content when segments are empty', () => {
    const t = tool();
    expect(
      resolveMessageSegments(
        message({ content: 'result', tools: [t], segments: [] }),
      ),
    ).toEqual([
      {
        id: 'msg_1:tool:tool_1',
        type: 'tool',
        tool: t,
        created_at: t.started_at,
      },
      {
        id: 'msg_1:message:0',
        type: 'message',
        content: 'result',
        created_at: ts,
      },
    ]);
  });

  it('omits the message segment when content is empty', () => {
    expect(resolveMessageSegments(message({ content: '', tools: [tool()] }))).toEqual([
      {
        id: 'msg_1:tool:tool_1',
        type: 'tool',
        tool: tool(),
        created_at: ts,
      },
    ]);
    expect(resolveMessageSegments(message())).toEqual([]);
  });
});
