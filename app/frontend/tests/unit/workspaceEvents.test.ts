import { describe, expect, it } from 'vitest';
import { applyEngineEvent } from '@/lib/workspace/events';
import { baseState } from '../helpers/workspace';
import type { FileArtifact, Message } from '@/lib/types';

const ts = '2026-01-01T00:00:00.000Z';

function message(id: string, content: string): Message {
  return {
    id,
    session_id: 'ses_1',
    seq: 1,
    role: 'agent',
    content,
    status: 'streaming',
    created_at: ts,
  };
}

function file(id: string, content: string): FileArtifact {
  return {
    id,
    session_id: 'ses_1',
    name: `${id}.md`,
    path: `${id}.md`,
    language: 'markdown',
    size_bytes: content.length,
    summary: '',
    content,
    status: 'streaming',
    created_at: ts,
  };
}

describe('streaming delta incremental updates', () => {
  it('message_delta only replaces the target message and keeps other references stable', () => {
    const first = message('msg_1', 'a');
    const second = message('msg_2', 'b');
    const state = baseState({ messages: [first, second] });
    const next = applyEngineEvent(
      state,
      { type: 'message_delta', message_id: 'msg_2', delta: 'c' },
      false,
    );

    expect(next.messages).not.toBe(state.messages);
    expect(next.messages[0]).toBe(first);
    expect(next.messages[1]).not.toBe(second);
    expect(next.messages[1].content).toBe('bc');
  });

  it('message_delta with an unknown message id leaves state untouched', () => {
    const state = baseState({ messages: [message('msg_1', 'a')] });
    const next = applyEngineEvent(
      state,
      { type: 'message_delta', message_id: 'missing', delta: 'x' },
      false,
    );
    expect(next).toBe(state);
  });

  it('thinking_delta appends a thinking segment without touching sibling messages', () => {
    const first = message('msg_1', 'a');
    const second = message('msg_2', 'b');
    const state = baseState({ messages: [first, second] });
    const next = applyEngineEvent(
      state,
      { type: 'thinking_delta', message_id: 'msg_2', delta: 'think' },
      false,
    );
    expect(next.messages[0]).toBe(first);
    expect(next.messages[1].segments?.some((s) => s.type === 'thinking' && s.content === 'think')).toBe(
      true,
    );
  });

  it('file_delta only updates the target file and keeps sibling references stable', () => {
    const first = file('fil_1', 'x');
    const second = file('fil_2', 'y');
    const state = baseState({ files: [first, second] });
    const next = applyEngineEvent(state, { type: 'file_delta', file_id: 'fil_2', delta: 'z' }, false);

    expect(next.files).not.toBe(state.files);
    expect(next.files[0]).toBe(first);
    expect(next.files[1]).not.toBe(second);
    expect(next.files[1].content).toBe('yz');
    expect(next.files[1].size_bytes).toBe(2);
  });

  it('file_delta with an unknown file id leaves state untouched', () => {
    const state = baseState({ files: [file('fil_1', 'x')] });
    const next = applyEngineEvent(state, { type: 'file_delta', file_id: 'missing', delta: 'z' }, false);
    expect(next).toBe(state);
  });
});
