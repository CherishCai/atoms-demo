import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  NEW_RUN_MARKER_TTL_MS,
  markNewRunStarted,
  newRunMarkerKey,
  wasNewRunStarted,
} from '@/pages/session/newRunMarker';
import type { Message } from '@/lib/types';

const SESSION_PREFIX = 'atoms.newRunStarted.v1:';
const LEGACY_AGGREGATE_KEY = 'atoms.newRunStarted.v1';

describe('newRunMarker', () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  it('keeps markers independent per session so concurrent creations do not overwrite each other', () => {
    markNewRunStarted('ses_a', 'marker-a');
    markNewRunStarted('ses_b', 'marker-b');

    expect(wasNewRunStarted('ses_a', 'marker-a')).toBe(true);
    expect(wasNewRunStarted('ses_b', 'marker-b')).toBe(true);
    expect(wasNewRunStarted('ses_a', 'marker-b')).toBe(false);
    expect(wasNewRunStarted('ses_c', 'marker-a')).toBe(false);
    // 按会话独立 key 存储，两个会话互不覆盖。
    expect(window.localStorage.getItem(`${SESSION_PREFIX}ses_a`)).toContain('marker-a');
    expect(window.localStorage.getItem(`${SESSION_PREFIX}ses_b`)).toContain('marker-b');
  });

  it('migrates the legacy aggregate key once without losing other sessions markers', () => {
    window.localStorage.setItem(
      LEGACY_AGGREGATE_KEY,
      JSON.stringify({ ses_legacy: 'legacy-marker', ses_other: 'other-marker' }),
    );
    expect(wasNewRunStarted('ses_legacy', 'legacy-marker')).toBe(true);
    expect(window.localStorage.getItem(LEGACY_AGGREGATE_KEY)).toBeNull();
    expect(window.localStorage.getItem(`${SESSION_PREFIX}ses_legacy`)).toContain('legacy-marker');
    // 其余会话的标记迁移到各自的 per-session key，不随聚合 key 删除而丢失。
    expect(window.localStorage.getItem(`${SESSION_PREFIX}ses_other`)).toContain('other-marker');
    expect(wasNewRunStarted('ses_other', 'other-marker')).toBe(true);

    // mark 也会迁移旧聚合 key 的全部条目，而不是直接丢弃。
    window.localStorage.setItem(LEGACY_AGGREGATE_KEY, JSON.stringify({ ses_kept: 'kept-marker' }));
    markNewRunStarted('ses_new', 'new-marker');
    expect(window.localStorage.getItem(LEGACY_AGGREGATE_KEY)).toBeNull();
    expect(wasNewRunStarted('ses_kept', 'kept-marker')).toBe(true);
  });

  it('reuses the lightweight index instead of enumerating all localStorage keys on every read/write', () => {
    markNewRunStarted('ses_index_a', 'marker-a');
    const keySpy = vi.spyOn(window.localStorage, 'key');
    try {
      markNewRunStarted('ses_index_b', 'marker-b');
      expect(wasNewRunStarted('ses_index_a', 'marker-a')).toBe(true);
      expect(wasNewRunStarted('ses_index_b', 'marker-b')).toBe(true);
      expect(keySpy).not.toHaveBeenCalled();
    } finally {
      keySpy.mockRestore();
    }
  });

  it('reads legacy plain-string per-session markers and prunes expired markers', () => {
    window.localStorage.setItem(`${SESSION_PREFIX}ses_plain`, 'plain-marker');
    expect(wasNewRunStarted('ses_plain', 'plain-marker')).toBe(true);

    const expiredAt = Date.now() - NEW_RUN_MARKER_TTL_MS - 1000;
    window.localStorage.setItem(
      `${SESSION_PREFIX}ses_old`,
      JSON.stringify({ marker: 'old-marker', at: expiredAt }),
    );
    markNewRunStarted('ses_fresh', 'fresh-marker');
    expect(window.localStorage.getItem(`${SESSION_PREFIX}ses_old`)).toBeNull();
    expect(wasNewRunStarted('ses_fresh', 'fresh-marker')).toBe(true);
  });

  it('builds deterministic marker keys from message identity and content', () => {
    const message: Message = {
      id: 'msg_1',
      session_id: 'ses_a',
      seq: 2,
      role: 'user',
      content: 'hello',
      status: 'done',
      created_at: '2026-01-01T00:00:00.000Z',
    };
    expect(newRunMarkerKey('ses_a', message)).toBe('ses_a:msg_1:2:hello');
  });
});
