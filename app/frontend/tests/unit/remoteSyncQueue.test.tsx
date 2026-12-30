import { sonnerMock } from '../helpers/mocks';
import { jsonResponse as json } from '../helpers/http';
import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  toast: vi.fn(),
}));

vi.mock('@/components/ui/sonner', () => sonnerMock(mocks.toast));

import {
  WRITE_QUEUE_STORAGE_KEY,
  WORKSPACE_SYNC_CHANNEL,
  WORKSPACE_SYNC_SIGNAL_KEY,
  WorkspaceQueueCoordinator,
  broadcastWorkspaceSync,
  loadWriteQueue,
  saveWriteQueue,
  subscribeWorkspaceSync,
  type PersistedWriteEntry,
} from '@/lib/queueStore';
import { WRITE_RETRY_BASE_MS, useRemoteSync } from '@/lib/workspace/remoteSync';
import { resetRemoteState } from '@/lib/remoteData';
import { setupRemoteTestEnv, teardownRemoteTestEnv } from '../helpers/remote';
import { FakeBroadcastChannel, installFakeBroadcastChannel } from '../helpers/fakes';

const ENDPOINT = 'http://127.0.0.1:8080/api/ag-ui';

function entry(id = 'wq_1'): PersistedWriteEntry {
  return {
    id,
    createdAt: 1767000000000,
    meta: { entity: 'project', id: 'prj_q_1', operation: 'create' },
  };
}

function staleEntry(): PersistedWriteEntry {
  return {
    id: 'wq_stale',
    createdAt: 1767000000001,
    meta: { entity: 'project', id: 'prj_stale_1', operation: 'create' },
  };
}

describe('queueStore persistence', () => {
  afterEach(() => {
    window.localStorage.clear();
  });

  it('saves versioned queue entries and removes the key when empty', () => {
    saveWriteQueue([entry()]);
    const raw = window.localStorage.getItem(WRITE_QUEUE_STORAGE_KEY);
    expect(raw).toBeTruthy();
    const parsed = JSON.parse(raw!);
    expect(parsed).toEqual({ version: 1, entries: [entry()] });
    expect(loadWriteQueue()).toEqual([entry()]);

    saveWriteQueue([]);
    expect(window.localStorage.getItem(WRITE_QUEUE_STORAGE_KEY)).toBeNull();
    expect(loadWriteQueue()).toEqual([]);
  });

  it('safely ignores and cleans corrupt persisted data', () => {
    window.localStorage.setItem(WRITE_QUEUE_STORAGE_KEY, '{not-json');
    expect(loadWriteQueue()).toEqual([]);
    expect(window.localStorage.getItem(WRITE_QUEUE_STORAGE_KEY)).toBeNull();

    window.localStorage.setItem(
      WRITE_QUEUE_STORAGE_KEY,
      JSON.stringify({ version: 99, entries: [entry()] }),
    );
    expect(loadWriteQueue()).toEqual([]);
    expect(window.localStorage.getItem(WRITE_QUEUE_STORAGE_KEY)).toBeNull();

    window.localStorage.setItem(
      WRITE_QUEUE_STORAGE_KEY,
      JSON.stringify({
        version: 1,
        entries: [
          entry(),
          { id: '', createdAt: 'bad', meta: { entity: 'unknown', id: 'x', operation: 'create' } },
        ],
      }),
    );
    expect(loadWriteQueue()).toEqual([entry()]);
  });
});

describe('WorkspaceQueueCoordinator', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    window.localStorage.clear();
  });

  it('merges local and remote entries, persists snapshots and skips unchanged syncs', () => {
    const changes: PersistedWriteEntry[][] = [];
    const coordinator = new WorkspaceQueueCoordinator({
      senderId: 'tab_self',
      onEntriesChanged: (entries) => changes.push(entries),
    });

    coordinator.syncLocal([entry('wq_1')]);
    expect(loadWriteQueue().map((item) => item.id)).toEqual(['wq_1']);
    expect(changes).toHaveLength(1);
    // 相同快照不重复持久化 / 通知。
    coordinator.syncLocal([entry('wq_1')]);
    expect(changes).toHaveLength(1);

    // 其它标签页非空广播：合并去重、按时间排序并持久化，但不触发 resync。
    const shouldResync = coordinator.applyRemoteQueue(
      { senderId: 'tab_other', entries: [staleEntry()] },
      [entry('wq_1')],
      { inFallback: false },
    );
    expect(shouldResync).toBe(false);
    expect(loadWriteQueue().map((item) => item.id)).toEqual(['wq_1', 'wq_stale']);
    expect(changes.at(-1)?.map((item) => item.id)).toEqual(['wq_1', 'wq_stale']);

    // 未持有该 sender 条目的空广播不触发 resync。
    expect(
      coordinator.applyRemoteQueue({ senderId: 'tab_unknown', entries: [] }, [entry('wq_1')], {
        inFallback: false,
      }),
    ).toBe(false);
    // 持有该 sender 条目的清空广播触发 resync，同时清理持久化快照。
    expect(
      coordinator.applyRemoteQueue({ senderId: 'tab_other', entries: [] }, [entry('wq_1')], {
        inFallback: false,
      }),
    ).toBe(true);
    expect(loadWriteQueue().map((item) => item.id)).toEqual(['wq_1']);
  });

  it('defers persistence when applying remote queue broadcasts during resync', () => {
    const changes: PersistedWriteEntry[][] = [];
    const coordinator = new WorkspaceQueueCoordinator({
      senderId: 'tab_self',
      onEntriesChanged: (entries) => changes.push(entries),
    });
    coordinator.hydrate([entry('wq_1')]);

    coordinator.beginResync();
    // resync 期间收到其它标签页广播：只刷新视图，不直接持久化快照。
    const shouldResync = coordinator.applyRemoteQueue(
      { senderId: 'tab_other', entries: [staleEntry()] },
      [entry('wq_1')],
      { inFallback: false },
    );
    expect(shouldResync).toBe(false);
    expect(changes.at(-1)?.map((item) => item.id)).toEqual(['wq_1', 'wq_stale']);
    expect(window.localStorage.getItem(WRITE_QUEUE_STORAGE_KEY)).toBeNull();

    // endResync 补做持久化并包含 resync 期间收到的远端条目。
    coordinator.endResync([entry('wq_1')]);
    expect(loadWriteQueue().map((item) => item.id)).toEqual(['wq_1', 'wq_stale']);
  });

  it('resyncs on empty broadcast while in fallback and suppresses persistence during resync', () => {
    const changes: PersistedWriteEntry[][] = [];
    const coordinator = new WorkspaceQueueCoordinator({
      senderId: 'tab_self',
      onEntriesChanged: (entries) => changes.push(entries),
    });

    // hydrate 只建立基线快照，不写 storage。
    coordinator.hydrate([entry('wq_1')]);
    expect(changes.at(-1)?.map((item) => item.id)).toEqual(['wq_1']);
    expect(window.localStorage.getItem(WRITE_QUEUE_STORAGE_KEY)).toBeNull();

    coordinator.beginResync();
    coordinator.syncLocal([entry('wq_2')]);
    // resync 期间只刷新视图，不持久化。
    expect(changes.at(-1)?.map((item) => item.id)).toEqual(['wq_2']);
    expect(window.localStorage.getItem(WRITE_QUEUE_STORAGE_KEY)).toBeNull();
    coordinator.endResync([entry('wq_2')]);
    expect(loadWriteQueue().map((item) => item.id)).toEqual(['wq_2']);

    // 处于回退态时，即使不持有 sender 条目，空广播也会触发 resync。
    expect(
      coordinator.applyRemoteQueue({ senderId: 'tab_ghost', entries: [] }, [entry('wq_2')], {
        inFallback: true,
      }),
    ).toBe(true);
  });
});

describe('queueStore cross-tab sync', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    window.localStorage.clear();
  });

  it('delivers BroadcastChannel messages and ignores invalid payloads', () => {
    installFakeBroadcastChannel();

    const listener = vi.fn();
    const unsubscribe = subscribeWorkspaceSync(listener);
    const other = new FakeBroadcastChannel(WORKSPACE_SYNC_CHANNEL);
    const otherReceived: unknown[] = [];
    other.onmessage = (event) => otherReceived.push(event.data);

    other.postMessage({ type: 'queue_changed', senderId: 'tab_other', entries: [entry()] });
    expect(listener).toHaveBeenCalledWith({
      type: 'queue_changed',
      senderId: 'tab_other',
      entries: [entry()],
    });

    // 无效消息被忽略。
    other.postMessage({ type: 'queue_changed', senderId: 'tab_other', entries: [{ bad: true }] });
    other.postMessage({ nonsense: true });
    expect(listener).toHaveBeenCalledTimes(1);

    const recovered = { type: 'remote_recovered' as const, senderId: 'tab_self', at: 123 };
    broadcastWorkspaceSync(recovered);
    expect(otherReceived).toEqual([recovered]);

    unsubscribe();
    expect(other.closed).toBe(false);
    expect(FakeBroadcastChannel.instances[0].closed).toBe(true);
  });

  it('falls back to storage events when BroadcastChannel is unavailable', () => {
    vi.stubGlobal('BroadcastChannel', undefined);
    const listener = vi.fn();
    const unsubscribe = subscribeWorkspaceSync(listener);

    const queueEvent = new Event('storage') as StorageEvent;
    Object.defineProperty(queueEvent, 'key', { value: WRITE_QUEUE_STORAGE_KEY });
    Object.defineProperty(queueEvent, 'newValue', {
      value: JSON.stringify({ version: 1, entries: [entry()] }),
    });
    window.dispatchEvent(queueEvent);
    expect(listener).toHaveBeenCalledWith({
      type: 'queue_changed',
      senderId: 'storage',
      entries: [entry()],
    });

    const signalEvent = new Event('storage') as StorageEvent;
    Object.defineProperty(signalEvent, 'key', { value: WORKSPACE_SYNC_SIGNAL_KEY });
    Object.defineProperty(signalEvent, 'newValue', {
      value: JSON.stringify({
        type: 'remote_recovered',
        senderId: 'tab_other',
        at: 456,
        nonce: 'x',
      }),
    });
    window.dispatchEvent(signalEvent);
    expect(listener).toHaveBeenLastCalledWith({
      type: 'remote_recovered',
      senderId: 'tab_other',
      at: 456,
    });

    broadcastWorkspaceSync({ type: 'remote_recovered', senderId: 'tab_self', at: 789 });
    expect(window.localStorage.getItem(WORKSPACE_SYNC_SIGNAL_KEY)).toContain('remote_recovered');

    unsubscribe();
  });
});

describe('useRemoteSync write queue persistence', () => {
  beforeEach(() => {
    setupRemoteTestEnv(ENDPOINT);
    vi.clearAllMocks();
    window.localStorage.clear();
  });

  afterEach(() => {
    vi.useRealTimers();
    teardownRemoteTestEnv();
    vi.unstubAllGlobals();
    window.localStorage.clear();
  });

  it('persists degraded writes, restores them after remount and clears the key after remote recovery', async () => {
    let healthy = false;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      const method = (init?.method ?? 'GET').toUpperCase();
      if (url.pathname === '/api/health') {
        return healthy ? json({ status: 'ok' }) : json({ error: { message: 'down' } }, 500);
      }
      if (method === 'GET') return json([]);
      return json({}, 404);
    });

    const dispatch = vi.fn();
    const first = renderHook(() => useRemoteSync(dispatch));
    await waitFor(() => expect(first.result.current.remoteLoading).toBe(false));
    expect(first.result.current.remoteFallback).toBeTruthy();

    const task = vi.fn(async () => {});
    act(() => {
      first.result.current.runRemoteWrite(task, {
        entity: 'project',
        id: 'prj_q_1',
        operation: 'create',
      });
    });
    expect(task).not.toHaveBeenCalled();
    expect(first.result.current.pendingWriteCount).toBe(1);
    expect(first.result.current.pendingWrites).toHaveLength(1);
    expect(first.result.current.pendingWrites[0].meta).toEqual({
      entity: 'project',
      id: 'prj_q_1',
      operation: 'create',
    });
    const raw = window.localStorage.getItem(WRITE_QUEUE_STORAGE_KEY);
    expect(raw).toBeTruthy();
    expect(JSON.parse(raw!)).toMatchObject({
      version: 1,
      entries: [
        {
          meta: { entity: 'project', id: 'prj_q_1', operation: 'create' },
        },
      ],
    });
    first.unmount();

    // 重新挂载（模拟刷新）：队列从 localStorage 恢复，闭包任务不会重放。
    const second = renderHook(() => useRemoteSync(dispatch));
    await waitFor(() => expect(second.result.current.remoteLoading).toBe(false));
    expect(second.result.current.pendingWriteCount).toBe(1);
    expect(second.result.current.pendingWrites[0].meta.id).toBe('prj_q_1');
    expect(task).not.toHaveBeenCalled();

    // 后端恢复后以远端为准清理恢复条目与持久化 key。
    healthy = true;
    await act(async () => {
      await second.result.current.refreshRemoteWorkspace();
    });
    expect(second.result.current.pendingWriteCount).toBe(0);
    expect(second.result.current.pendingWrites).toEqual([]);
    expect(window.localStorage.getItem(WRITE_QUEUE_STORAGE_KEY)).toBeNull();
    expect(task).not.toHaveBeenCalled();
    second.unmount();
  });

  it('clears the persisted key once queued live writes are replayed successfully', async () => {
    let healthy = false;
    const calls: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      const method = (init?.method ?? 'GET').toUpperCase();
      calls.push(`${method} ${url.pathname}`);
      if (url.pathname === '/api/health') {
        return healthy ? json({ status: 'ok' }) : json({ error: { message: 'down' } }, 500);
      }
      if (url.pathname === '/api/projects' && method === 'POST') {
        return json({ id: 'prj_q_2', name: 'q', description: '', created_at: '', updated_at: '' }, 201);
      }
      if (method === 'GET') return json([]);
      return json({}, 404);
    });

    const dispatch = vi.fn();
    const { result, unmount } = renderHook(() => useRemoteSync(dispatch));
    await waitFor(() => expect(result.current.remoteLoading).toBe(false));

    const task = vi.fn(async () => {
      await fetch('http://127.0.0.1:8080/api/projects', { method: 'POST' });
    });
    act(() => {
      result.current.runRemoteWrite(task, {
        entity: 'project',
        id: 'prj_q_2',
        operation: 'create',
      });
    });
    expect(window.localStorage.getItem(WRITE_QUEUE_STORAGE_KEY)).toBeTruthy();

    healthy = true;
    await act(async () => {
      await result.current.refreshRemoteWorkspace();
    });
    expect(task).toHaveBeenCalledTimes(1);
    expect(result.current.pendingWriteCount).toBe(0);
    expect(window.localStorage.getItem(WRITE_QUEUE_STORAGE_KEY)).toBeNull();

    // 队列清空后再刷新不会重复补发。
    await act(async () => {
      await result.current.refreshRemoteWorkspace();
    });
    expect(task).toHaveBeenCalledTimes(1);
    expect(calls.filter((c) => c === 'POST /api/projects')).toHaveLength(1);
    unmount();
  });

  it('persists the replayed queue only once after the whole replay loop completes', async () => {
    let healthy = false;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/health') {
        return healthy ? json({ status: 'ok' }) : json({ error: { message: 'down' } }, 500);
      }
      if (url.pathname === '/api/projects' || url.pathname === '/api/sessions') return json([]);
      return json({}, 404);
    });

    const dispatch = vi.fn();
    const { result, unmount } = renderHook(() => useRemoteSync(dispatch));
    await waitFor(() => expect(result.current.remoteLoading).toBe(false));
    act(() => {
      result.current.runRemoteWrite(async () => {}, {
        entity: 'project',
        id: 'prj_replay_1',
        operation: 'create',
      });
      result.current.runRemoteWrite(async () => {}, {
        entity: 'session',
        id: 'ses_replay_2',
        operation: 'create',
      });
    });
    expect(loadWriteQueue()).toHaveLength(2);
    const setItemSpy = vi.spyOn(window.localStorage, 'setItem');

    healthy = true;
    await act(async () => {
      await result.current.refreshRemoteWorkspace();
    });
    expect(result.current.pendingWriteCount).toBe(0);
    expect(window.localStorage.getItem(WRITE_QUEUE_STORAGE_KEY)).toBeNull();
    // 补发循环中不再逐条持久化中间快照，只在循环结束后统一同步一次。
    expect(setItemSpy).not.toHaveBeenCalledWith(WRITE_QUEUE_STORAGE_KEY, expect.any(String));
    unmount();
  });

  it('safely ignores corrupt persisted queue on mount', async () => {
    window.localStorage.setItem(WRITE_QUEUE_STORAGE_KEY, '{broken');
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/health') {
        return json({ error: { message: 'down' } }, 500);
      }
      return json([], 404);
    });

    const dispatch = vi.fn();
    const { result, unmount } = renderHook(() => useRemoteSync(dispatch));
    await waitFor(() => expect(result.current.remoteLoading).toBe(false));
    expect(result.current.pendingWriteCount).toBe(0);
    expect(result.current.pendingWrites).toEqual([]);
    expect(window.localStorage.getItem(WRITE_QUEUE_STORAGE_KEY)).toBeNull();
    unmount();
  });

  it('refreshes the queue view from another tab broadcast without rebroadcasting', async () => {
    installFakeBroadcastChannel();
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/health') return json({ error: { message: 'down' } }, 500);
      return json([], 404);
    });

    const dispatch = vi.fn();
    const { result, unmount } = renderHook(() => useRemoteSync(dispatch));
    await waitFor(() => expect(result.current.remoteLoading).toBe(false));
    const shared = FakeBroadcastChannel.instances.find((item) => item.name === WORKSPACE_SYNC_CHANNEL);
    expect(shared).toBeTruthy();
    const before = shared!.posted.length;

    const remoteTab = new FakeBroadcastChannel(WORKSPACE_SYNC_CHANNEL);
    remoteTab.postMessage({
      type: 'queue_changed',
      senderId: 'tab_remote',
      entries: [staleEntry()],
    });
    await waitFor(() => expect(result.current.pendingWriteCount).toBe(1));
    expect(result.current.pendingWrites[0].meta.id).toBe('prj_stale_1');
    // 收到广播只刷新视图，不应回广播造成循环。
    expect(shared!.posted.length).toBe(before);
    unmount();
  });

  it('clears restored queue entries before hydrating so stale optimistic entities are not protected', async () => {
    saveWriteQueue([staleEntry()]);
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/health') return json({ status: 'ok' });
      if (url.pathname === '/api/projects') return json([]);
      if (url.pathname === '/api/sessions') return json([]);
      return json({}, 404);
    });

    const dispatch = vi.fn();
    const { result, unmount } = renderHook(() => useRemoteSync(dispatch));
    await waitFor(() => expect(result.current.remoteLoading).toBe(false));

    const hydrateActions = dispatch.mock.calls
      .map(([action]) => action as Record<string, unknown>)
      .filter((action) => action.type === 'hydrate_remote');
    expect(hydrateActions.length).toBeGreaterThan(0);
    // 恢复条目在水合前被清理：hydrate 不带恢复条目的乐观实体保护字段。
    expect(hydrateActions.at(-1)).toEqual({ type: 'hydrate_remote', projects: [], sessions: [] });
    expect(result.current.pendingWriteCount).toBe(0);
    expect(window.localStorage.getItem(WRITE_QUEUE_STORAGE_KEY)).toBeNull();
    unmount();
  });

  it('schedules backoff retries when mount probing fails with a restored queue and cleans it after recovery', async () => {
    let healthy = false;
    let healthCalls = 0;
    saveWriteQueue([staleEntry()]);
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/health') {
        healthCalls += 1;
        return healthy ? json({ status: 'ok' }) : json({ error: { message: 'down' } }, 500);
      }
      if (url.pathname === '/api/projects') return json([]);
      if (url.pathname === '/api/sessions') return json([]);
      return json({}, 404);
    });

    vi.useFakeTimers();
    const dispatch = vi.fn();
    const { result, unmount } = renderHook(() => useRemoteSync(dispatch));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(result.current.remoteLoading).toBe(false);
    expect(result.current.remoteFallback).toBeTruthy();
    expect(healthCalls).toBe(1);
    expect(result.current.pendingWriteCount).toBe(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(WRITE_RETRY_BASE_MS);
    });
    expect(healthCalls).toBe(2);
    // 退避翻倍到 2s 后再探测一次。
    await act(async () => {
      await vi.advanceTimersByTimeAsync(WRITE_RETRY_BASE_MS * 2);
    });
    expect(healthCalls).toBe(3);

    // 后端恢复：下一次退避（4s）探测成功，无法重放的恢复条目被清理且水合不再保护陈旧实体。
    healthy = true;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(WRITE_RETRY_BASE_MS * 4);
    });
    expect(healthCalls).toBe(4);
    expect(result.current.pendingWriteCount).toBe(0);
    expect(window.localStorage.getItem(WRITE_QUEUE_STORAGE_KEY)).toBeNull();
    const lastHydrate = dispatch.mock.calls
      .map(([action]) => action as Record<string, unknown>)
      .filter((action) => action.type === 'hydrate_remote')
      .at(-1);
    expect(lastHydrate).toEqual({ type: 'hydrate_remote', projects: [], sessions: [] });
    unmount();
  });

  it('preserves other tabs queue entries when persisting local writes', async () => {
    installFakeBroadcastChannel();
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/health') return json({ error: { message: 'down' } }, 500);
      return json([], 404);
    });

    const dispatch = vi.fn();
    const { result, unmount } = renderHook(() => useRemoteSync(dispatch));
    await waitFor(() => expect(result.current.remoteLoading).toBe(false));

    const remoteTab = new FakeBroadcastChannel(WORKSPACE_SYNC_CHANNEL);
    remoteTab.postMessage({
      type: 'queue_changed',
      senderId: 'tab_remote',
      entries: [staleEntry()],
    });
    await waitFor(() => expect(result.current.pendingWriteCount).toBe(1));

    act(() => {
      result.current.runRemoteWrite(async () => {}, {
        entity: 'project',
        id: 'prj_local',
        operation: 'create',
      });
    });
    expect(result.current.pendingWriteCount).toBe(2);
    expect(loadWriteQueue().some((item) => item.meta.id === 'prj_stale_1')).toBe(true);
    expect(loadWriteQueue().some((item) => item.meta.id === 'prj_local')).toBe(true);

    // 本标签页再次入队也不能覆盖其它标签页的待补发条目。
    act(() => {
      result.current.runRemoteWrite(async () => {}, {
        entity: 'session',
        id: 'ses_local_2',
        operation: 'create',
      });
    });
    const stored = loadWriteQueue();
    expect(stored.some((item) => item.meta.id === 'prj_stale_1')).toBe(true);
    expect(stored.some((item) => item.meta.id === 'prj_local')).toBe(true);
    expect(stored.some((item) => item.meta.id === 'ses_local_2')).toBe(true);
    unmount();
  });

  it('merges another tabs broadcast with local entries into persistence without dropping either', async () => {
    installFakeBroadcastChannel();
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/health') return json({ error: { message: 'down' } }, 500);
      return json([], 404);
    });

    const dispatch = vi.fn();
    const { result, unmount } = renderHook(() => useRemoteSync(dispatch));
    await waitFor(() => expect(result.current.remoteLoading).toBe(false));
    act(() => {
      result.current.runRemoteWrite(async () => {}, {
        entity: 'project',
        id: 'prj_local_first',
        operation: 'create',
      });
    });
    expect(loadWriteQueue().some((item) => item.meta.id === 'prj_local_first')).toBe(true);

    const remoteTab = new FakeBroadcastChannel(WORKSPACE_SYNC_CHANNEL);
    remoteTab.postMessage({
      type: 'queue_changed',
      senderId: 'tab_remote',
      entries: [staleEntry()],
    });
    await waitFor(() => expect(result.current.pendingWriteCount).toBe(2));
    expect(result.current.pendingWrites.map((item) => item.meta.id)).toEqual(
      expect.arrayContaining(['prj_local_first', 'prj_stale_1']),
    );
    const stored = loadWriteQueue();
    expect(stored.some((item) => item.meta.id === 'prj_local_first')).toBe(true);
    expect(stored.some((item) => item.meta.id === 'prj_stale_1')).toBe(true);
    unmount();
  });

  it('does not resync on unrelated empty broadcasts when healthy, but resyncs when holding sender entries or degraded', async () => {
    installFakeBroadcastChannel();

    let healthy = true;
    let healthCalls = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/health') {
        healthCalls += 1;
        return healthy ? json({ status: 'ok' }) : json({ error: { message: 'down' } }, 500);
      }
      if (url.pathname === '/api/projects') return json([]);
      if (url.pathname === '/api/sessions') return json([]);
      return json({}, 404);
    });

    const dispatch = vi.fn();
    const { result, unmount } = renderHook(() => useRemoteSync(dispatch));
    await waitFor(() => expect(result.current.remoteLoading).toBe(false));
    expect(healthCalls).toBe(1);

    const remoteTab = new FakeBroadcastChannel(WORKSPACE_SYNC_CHANNEL);
    // 本页健康且不持有该 sender 条目：空广播不应触发探测 / 全量拉取。
    remoteTab.postMessage({ type: 'queue_changed', senderId: 'tab_ghost', entries: [] });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(healthCalls).toBe(1);

    // 先接收该 sender 的非空条目，再接收其清空广播：本页持有 sender 条目，应触发 resync。
    remoteTab.postMessage({
      type: 'queue_changed',
      senderId: 'tab_remote',
      entries: [staleEntry()],
    });
    await waitFor(() => expect(result.current.pendingWriteCount).toBe(1));
    remoteTab.postMessage({ type: 'queue_changed', senderId: 'tab_remote', entries: [] });
    await waitFor(() => {
      expect(healthCalls).toBe(2);
      expect(result.current.pendingWriteCount).toBe(0);
    });

    // 处于回退态时，即使不持有 sender 条目，空广播也触发 resync。
    unmount();
    resetRemoteState();
    healthy = false;
    const degraded = renderHook(() => useRemoteSync(dispatch));
    await waitFor(() => expect(degraded.result.current.remoteLoading).toBe(false));
    expect(degraded.result.current.remoteFallback).toBeTruthy();
    const callsBefore = healthCalls;
    remoteTab.postMessage({ type: 'queue_changed', senderId: 'tab_ghost_2', entries: [] });
    await waitFor(() => expect(healthCalls).toBe(callsBefore + 1));
    degraded.unmount();
  });
});
