import { describe, expect, it } from 'vitest';
import {
  LOCAL_SEARCH_SNIPPET_CONTEXT_CHARS,
  buildLocalSearchSnippet,
  searchLocalWorkspace,
} from '@/lib/localSearch';
import type { FileArtifact, Message, Session } from '@/lib/types';

const ts = (minute: number) => `2026-01-01T00:${String(minute).padStart(2, '0')}:00.000Z`;

const sessions: Session[] = [
  {
    id: 'ses_a',
    project_id: 'prj_1',
    title: '前端协作会话',
    status: 'done',
    created_at: ts(0),
    updated_at: ts(30),
  },
  {
    id: 'ses_b',
    project_id: 'prj_1',
    title: '后端接口会话',
    status: 'running',
    created_at: ts(0),
    updated_at: ts(20),
  },
];

function message(overrides: Partial<Message> & Pick<Message, 'id' | 'session_id' | 'seq' | 'content'>): Message {
  return {
    role: 'user',
    status: 'done',
    created_at: ts(10),
    ...overrides,
  };
}

function file(overrides: Partial<FileArtifact> & Pick<FileArtifact, 'id' | 'session_id' | 'path' | 'content'>): FileArtifact {
  return {
    name: overrides.path.split('/').pop() ?? 'file.txt',
    language: 'text',
    size_bytes: overrides.content.length,
    summary: '',
    created_at: ts(10),
    ...overrides,
  };
}

function baseState() {
  return {
    sessions,
    messages: [
      message({
        id: 'msg_1',
        session_id: 'ses_a',
        seq: 1,
        role: 'user',
        content: '请用 React 实现多智能体协作工作台',
        created_at: ts(10),
      }),
      message({
        id: 'msg_2',
        session_id: 'ses_b',
        seq: 2,
        role: 'agent',
        content: '后端使用 Rust 与 axum，提供 REACT 前端无关的接口',
        created_at: ts(12),
      }),
      message({
        id: 'msg_3',
        session_id: 'ses_a',
        seq: 3,
        content: '没有命中关键词的消息',
        created_at: ts(14),
      }),
    ],
    files: [
      file({
        id: 'fil_1',
        session_id: 'ses_a',
        path: 'docs/方案.md',
        content: '# 方案\n\n前端使用 react 组件化实现。',
        created_at: ts(11),
      }),
      file({
        id: 'fil_2',
        session_id: 'ses_b',
        path: 'src/main.rs',
        content: 'fn main() { println!("react"); }',
        created_at: ts(13),
      }),
    ],
  };
}

describe('searchLocalWorkspace', () => {
  it('matches message and file content case-insensitively with remote-compatible shape', () => {
    const result = searchLocalWorkspace(baseState(), 'REACT', 10);

    expect(result.query).toBe('REACT');
    expect(result.messages.map((hit) => hit.message_id)).toEqual(['msg_2', 'msg_1']);
    expect(result.messages[1]).toMatchObject({
      session_id: 'ses_a',
      session_title: '前端协作会话',
      message_id: 'msg_1',
      role: 'user',
      created_at: ts(10),
    });
    expect(result.messages[1].snippet).toContain('React');
    expect(result.messages[0]).toMatchObject({
      session_id: 'ses_b',
      session_title: '后端接口会话',
      role: 'agent',
    });

    expect(result.files.map((hit) => hit.file_id)).toEqual(['fil_2', 'fil_1']);
    expect(result.files[1]).toMatchObject({
      session_id: 'ses_a',
      session_title: '前端协作会话',
      file_id: 'fil_1',
      path: 'docs/方案.md',
    });
    expect(result.files[1].snippet).toContain('react');
  });

  it('returns empty results for blank queries and handles missing session titles', () => {
    const state = baseState();
    expect(searchLocalWorkspace(state, '   ')).toEqual({ query: '', messages: [], files: [] });

    const orphan = searchLocalWorkspace(
      {
        sessions: [],
        messages: [message({ id: 'msg_orphan', session_id: 'ses_missing', seq: 1, content: 'needle' })],
        files: [],
      },
      'needle',
    );
    expect(orphan.messages).toHaveLength(1);
    expect(orphan.messages[0].session_title).toBe('');
  });

  it('applies the per-category limit (clamped to 1..50)', () => {
    const state = baseState();
    const limited = searchLocalWorkspace(state, 'react', 1);
    expect(limited.messages).toHaveLength(1);
    expect(limited.files).toHaveLength(1);

    const clampedLow = searchLocalWorkspace(state, 'react', 0);
    expect(clampedLow.messages).toHaveLength(1);

    const many = Array.from({ length: 60 }, (_, index) =>
      message({
        id: `msg_many_${index}`,
        session_id: 'ses_a',
        seq: index + 1,
        content: `needle ${index}`,
        created_at: ts(index),
      }),
    );
    expect(searchLocalWorkspace({ sessions, messages: many, files: [] }, 'needle', 999).messages).toHaveLength(50);
  });

  it('matches ASCII case-insensitively like the backend and keeps non-ASCII case distinct', () => {
    const state = {
      sessions,
      messages: [
        message({ id: 'msg_ascii', session_id: 'ses_a', seq: 1, content: 'CAFE' }),
        message({ id: 'msg_accent', session_id: 'ses_a', seq: 2, content: 'CAFÉ' }),
      ],
      files: [
        file({ id: 'fil_b', session_id: 'ses_a', path: 'b.ts', content: 'abc', created_at: ts(1) }),
        file({ id: 'fil_a', session_id: 'ses_a', path: 'a.ts', content: 'ABC', created_at: ts(1) }),
      ],
    };
    expect(searchLocalWorkspace(state, 'cafe').messages.map((hit) => hit.message_id)).toEqual([
      'msg_ascii',
    ]);
    expect(searchLocalWorkspace(state, 'café').messages.map((hit) => hit.message_id)).toEqual([]);
    // 同时间文件按 path 升序作为确定性兜底。
    expect(searchLocalWorkspace(state, 'abc').files.map((hit) => hit.path)).toEqual([
      'a.ts',
      'b.ts',
    ]);
  });

  it('keeps snippet offsets aligned for surrogate pairs and ASCII-folded queries', () => {
    const state = {
      sessions,
      messages: [
        message({
          id: 'msg_emoji',
          session_id: 'ses_a',
          seq: 1,
          content: '😀Needle😀',
        }),
      ],
      files: [],
    };
    const result = searchLocalWorkspace(state, 'NEEDLE');
    expect(result.messages.map((hit) => hit.message_id)).toEqual(['msg_emoji']);
    expect(result.messages[0].snippet).toBe('😀Needle😀');
    expect(buildLocalSearchSnippet('😀Needle😀', 'neEdLe')).toBe('😀Needle😀');
  });

  it('sorts same-timestamp messages by seq descending', () => {
    const sameTime = [
      message({ id: 'msg_low', session_id: 'ses_a', seq: 2, content: 'alpha', created_at: ts(1) }),
      message({ id: 'msg_high', session_id: 'ses_a', seq: 9, content: 'alpha', created_at: ts(1) }),
    ];
    const result = searchLocalWorkspace({ sessions, messages: sameTime, files: [] }, 'ALPHA');
    expect(result.messages.map((hit) => hit.message_id)).toEqual(['msg_high', 'msg_low']);
  });

  it('handles boundary inputs and keeps snippet context around matches without splitting surrogate pairs', () => {
    // 查询长于内容 / 内容为空的文件不会误报。
    const state = {
      sessions,
      messages: [
        message({ id: 'msg_short', session_id: 'ses_a', seq: 1, content: 'ab' }),
        message({ id: 'msg_match_end', session_id: 'ses_a', seq: 2, content: 'xxxxNEEDLE' }),
      ],
      files: [file({ id: 'fil_empty', session_id: 'ses_a', path: 'empty.ts', content: '' })],
    };
    const result = searchLocalWorkspace(state, 'needle-longer');
    expect(result.messages).toEqual([]);
    expect(result.files).toEqual([]);
    const endMatch = searchLocalWorkspace(state, 'NEEDLE');
    expect(endMatch.messages.map((hit) => hit.message_id)).toEqual(['msg_match_end']);
    expect(endMatch.messages[0].snippet).toBe('xxxxNEEDLE');

    const emoji = '😀';
    const content = `${emoji.repeat(70)}needle${emoji.repeat(70)}`;
    const snippet = buildLocalSearchSnippet(content, 'NEEDLE');
    expect(snippet).toContain('needle');
    expect(snippet.startsWith('…')).toBe(true);
    expect(snippet.endsWith('…')).toBe(true);
    // 省略号之间的码点数不超过 60 + 6 + 60，且代理对保持完整。
    const inner = snippet.replace(/^…|…$/g, '');
    expect(Array.from(inner).length).toBeLessThanOrEqual(
      LOCAL_SEARCH_SNIPPET_CONTEXT_CHARS * 2 + 'needle'.length,
    );
    expect(inner).toBe(`${emoji.repeat(60)}needle${emoji.repeat(60)}`);
  });

  it('keeps empty-query snippet behavior and filters a large dataset without mutating input', () => {
    const content = `${'a'.repeat(100)}`;
    expect(buildLocalSearchSnippet(content, '')).toBe(`${'a'.repeat(60)}…`);

    const messages = Array.from({ length: 2000 }, (_, index) =>
      message({
        id: `msg_perf_${index}`,
        session_id: 'ses_a',
        seq: index + 1,
        content: index % 500 === 0 ? `hit ${index}` : `miss ${'x'.repeat(200)}`,
        created_at: ts(index % 60),
      }),
    );
    const originalOrder = messages.map((item) => item.id);
    const started = performance.now();
    const result = searchLocalWorkspace(
      { sessions, messages, files: [] },
      'HIT',
      5,
    );
    expect(performance.now() - started).toBeLessThan(1000);
    expect(result.messages).toHaveLength(4);
    expect(result.messages.every((hit) => hit.snippet.toLowerCase().includes('hit'))).toBe(true);
    // 输入数组顺序保持不变。
    expect(messages.map((item) => item.id)).toEqual(originalOrder);
  });
});

describe('buildLocalSearchSnippet', () => {
  it('folds whitespace and keeps up to 60 chars of context around the match', () => {
    const long = `${'a'.repeat(80)}\nNEEDLE\t${'b'.repeat(80)}`;
    const snippet = buildLocalSearchSnippet(long, 'needle');
    expect(snippet).toContain('NEEDLE');
    expect(snippet.startsWith('…')).toBe(true);
    expect(snippet.endsWith('…')).toBe(true);
    expect(snippet).not.toContain('\n');
    expect(snippet).not.toContain('\t');
    expect(snippet.length).toBeLessThanOrEqual(
      LOCAL_SEARCH_SNIPPET_CONTEXT_CHARS * 2 + 'needle'.length + 2,
    );

    expect(buildLocalSearchSnippet('hello\nworld needle end', 'NEEDLE')).toBe(
      'hello world needle end',
    );
    expect(buildLocalSearchSnippet('没有命中词的内容', 'needle').length).toBeGreaterThan(0);
  });

  it('keeps match offsets aligned when lowercasing changes UTF-16 length', () => {
    // İ (U+0130) 小写后变为两个 UTF-16 单元 i + combining dot，旧实现会切错位置。
    expect(buildLocalSearchSnippet('İİİNeedle', 'needle')).toBe('İİİNeedle');
    const result = searchLocalWorkspace(
      {
        sessions: [],
        messages: [
          message({ id: 'msg_turkish', session_id: 'ses_a', seq: 1, content: 'İstanbul NEEDLE end' }),
        ],
        files: [],
      },
      'needle',
    );
    expect(result.messages[0].snippet).toBe('İstanbul NEEDLE end');
  });
});
