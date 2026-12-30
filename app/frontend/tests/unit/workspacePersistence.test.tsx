import { sonnerMock } from '../helpers/mocks';
import { deferred } from '../helpers/async';
import { act, renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  toast: vi.fn(),
}));

const persistenceMocks = vi.hoisted(() => ({
  available: false,
  load: vi.fn(async (): Promise<string | null> => null),
  save: vi.fn(async (_serialized: string): Promise<void> => undefined),
  clear: vi.fn(async (): Promise<void> => undefined),
}));

vi.mock('@/components/ui/sonner', () => sonnerMock(mocks.toast));

vi.mock('@/lib/persistence', () => ({
  isIndexedDbAvailable: () => persistenceMocks.available,
  idbLoadSnapshot: () => persistenceMocks.load(),
  idbSaveSnapshot: (serialized: string) => persistenceMocks.save(serialized),
  idbClearSnapshot: () => persistenceMocks.clear(),
}));

import { PERSIST_THROTTLE_MS, WorkspaceProvider, useWorkspace } from '@/lib/workspace';
import { createSeedState } from '@/lib/seed';
import {
  STORAGE_BACKUP_KEY,
  STORAGE_FALLBACK_KEY,
  STORAGE_KEY,
  serializeWorkspaceState,
} from '@/lib/store';

const wrapper = ({ children }: { children: ReactNode }) => (
  <WorkspaceProvider>{children}</WorkspaceProvider>
);

describe('workspace persistence warning recovery', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    mocks.toast.mockReset();
    persistenceMocks.available = false;
    persistenceMocks.load.mockReset();
    persistenceMocks.load.mockResolvedValue(null);
    persistenceMocks.save.mockReset();
    persistenceMocks.save.mockResolvedValue(undefined);
  });

  it('resets storageWarned after a successful write so a later failure warns again', () => {
    vi.useFakeTimers();
    window.localStorage.clear();
    mocks.toast.mockReset();
    let failWrite = true;
    const originalSetItem = Storage.prototype.setItem;
    const setItemSpy = vi
      .spyOn(Storage.prototype, 'setItem')
      .mockImplementation(function (this: Storage, key: string, value: string) {
        if (failWrite) throw new DOMException('quota exceeded', 'QuotaExceededError');
        return originalSetItem.call(this, key, value);
      });

    try {
      const { result, unmount } = renderHook(() => useWorkspace(), { wrapper });

      act(() => {
        result.current.createProject('第一次失败', '');
      });
      act(() => {
        vi.advanceTimersByTime(PERSIST_THROTTLE_MS);
      });
      expect(mocks.toast).toHaveBeenCalledTimes(1);
      expect(mocks.toast.mock.calls[0][0]).toBe('本地存储空间不足');

      // 存储恢复后一次成功写入会重置告警标记。
      failWrite = false;
      act(() => {
        result.current.createProject('写入成功', '');
      });
      act(() => {
        vi.advanceTimersByTime(PERSIST_THROTTLE_MS);
      });
      expect(window.localStorage.getItem('atoms.multiagent.v1')).toContain('写入成功');

      // 再次失败时应重新提示。
      failWrite = true;
      act(() => {
        result.current.createProject('再次失败', '');
      });
      act(() => {
        vi.advanceTimersByTime(PERSIST_THROTTLE_MS);
      });
      expect(mocks.toast).toHaveBeenCalledTimes(2);
      expect(mocks.toast.mock.calls[1][0]).toBe('本地存储空间不足');

      failWrite = false;
      unmount();
    } finally {
      setItemSpy.mockRestore();
    }
  });

  it('toasts a recoverable warning when a corrupted snapshot is backed up on load', () => {
    window.localStorage.clear();
    window.localStorage.setItem(STORAGE_KEY, '{broken json');

    const { unmount } = renderHook(() => useWorkspace(), { wrapper });
    expect(mocks.toast).toHaveBeenCalledWith(
      '本地快照已损坏',
      expect.objectContaining({
        description: expect.stringContaining('备份'),
      }),
    );
    expect(window.localStorage.getItem(STORAGE_BACKUP_KEY)).toBe('{broken json');
    unmount();
  });

  it('warns when persistence degrades to a trimmed snapshot but still writes latest data', () => {
    vi.useFakeTimers();
    window.localStorage.clear();
    mocks.toast.mockReset();
    const originalSetItem = Storage.prototype.setItem;
    const setItemSpy = vi
      .spyOn(Storage.prototype, 'setItem')
      .mockImplementation(function (this: Storage, key: string, value: string) {
        if (key === STORAGE_KEY && value.includes('"file_versions":[{"')) {
          throw new DOMException('quota exceeded', 'QuotaExceededError');
        }
        return originalSetItem.call(this, key, value);
      });

    try {
      const { result, unmount } = renderHook(() => useWorkspace(), { wrapper });
      act(() => {
        result.current.createProject('降级保存', '');
      });
      act(() => {
        vi.advanceTimersByTime(PERSIST_THROTTLE_MS);
      });

      expect(mocks.toast).toHaveBeenCalledTimes(1);
      expect(mocks.toast.mock.calls[0][0]).toBe('本地存储空间不足');
      expect(mocks.toast.mock.calls[0][1].description).toContain('裁剪');
      const saved = window.localStorage.getItem(STORAGE_KEY);
      expect(saved).toContain('降级保存');
      expect(saved).not.toContain('"file_versions":[{"');

      unmount();
    } finally {
      setItemSpy.mockRestore();
    }
  });

  it('throttles streaming updates into one write and skips rewriting an unchanged snapshot', () => {
    vi.useFakeTimers();
    window.localStorage.clear();
    const originalSetItem = Storage.prototype.setItem;
    let storageWrites = 0;
    const setItemSpy = vi
      .spyOn(Storage.prototype, 'setItem')
      .mockImplementation(function (this: Storage, key: string, value: string) {
        if (key === STORAGE_KEY) storageWrites += 1;
        return originalSetItem.call(this, key, value);
      });

    try {
      const { result, unmount } = renderHook(() => useWorkspace(), { wrapper });
      act(() => {
        result.current.createProject('节流一', '');
        result.current.createProject('节流二', '');
      });
      act(() => {
        vi.advanceTimersByTime(PERSIST_THROTTLE_MS - 1);
      });
      expect(storageWrites).toBe(0);
      act(() => {
        vi.advanceTimersByTime(1);
      });
      expect(storageWrites).toBe(1);
      expect(window.localStorage.getItem(STORAGE_KEY)).toContain('节流二');

      // 保存成功后状态未再变化：后续隐藏 / pagehide 不得重复整包序列化写入。
      act(() => {
        window.dispatchEvent(new Event('pagehide'));
      });
      expect(storageWrites).toBe(1);

      // 新变更才触发下一次节流写入。
      act(() => {
        result.current.createProject('节流三', '');
      });
      act(() => {
        vi.advanceTimersByTime(PERSIST_THROTTLE_MS);
      });
      expect(storageWrites).toBe(2);
      expect(window.localStorage.getItem(STORAGE_KEY)).toContain('节流三');
      unmount();
    } finally {
      setItemSpy.mockRestore();
    }
  });

  it('keeps dirty state when pagehide flushes an old snapshot before passive effects update stateRef', () => {
    vi.useFakeTimers();
    window.localStorage.clear();
    const { result, unmount } = renderHook(() => useWorkspace(), { wrapper });
    act(() => {
      result.current.createProject('竞态项目', '');
      // 模拟提交后 passive effect 前触发 pagehide：此时 stateRef 仍是旧状态，但 revision 已自增。
      window.dispatchEvent(new Event('pagehide'));
    });
    act(() => {
      vi.advanceTimersByTime(PERSIST_THROTTLE_MS);
    });
    expect(window.localStorage.getItem(STORAGE_KEY)).toContain('竞态项目');
    unmount();
  });

  it('flushes pending persistence on visibilitychange only when the page becomes hidden', () => {
    vi.useFakeTimers();
    window.localStorage.clear();
    let visibility: DocumentVisibilityState = 'visible';
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => visibility,
    });
    try {
      const { result, unmount } = renderHook(() => useWorkspace(), { wrapper });
      act(() => {
        result.current.createProject('隐藏时落盘', '');
      });
      expect(window.localStorage.getItem(STORAGE_KEY)).toBeNull();

      // 页面仍可见时不触发整包写入。
      act(() => {
        document.dispatchEvent(new Event('visibilitychange'));
      });
      expect(window.localStorage.getItem(STORAGE_KEY)).toBeNull();

      visibility = 'hidden';
      act(() => {
        document.dispatchEvent(new Event('visibilitychange'));
      });
      expect(window.localStorage.getItem(STORAGE_KEY)).toContain('隐藏时落盘');
      unmount();
    } finally {
      Reflect.deleteProperty(document, 'visibilityState');
    }
  });
});

describe('workspace IndexedDB persistence', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    mocks.toast.mockReset();
    persistenceMocks.available = false;
    persistenceMocks.load.mockReset();
    persistenceMocks.load.mockResolvedValue(null);
    persistenceMocks.save.mockReset();
    persistenceMocks.save.mockResolvedValue(undefined);
  });

  it('hydrates startup state from an IndexedDB snapshot when it resolves after mount', async () => {
    persistenceMocks.available = true;
    window.localStorage.clear();
    const pending = deferred<string | null>();
    persistenceMocks.load.mockReturnValue(pending.promise);
    const idbState = { ...createSeedState(), active_project_id: 'prj_from_idb' };

    const { result, unmount } = renderHook(() => useWorkspace(), { wrapper });
    expect(result.current.state.active_project_id).toBe('prj_demo');

    await act(async () => {
      pending.resolve(serializeWorkspaceState(idbState));
      await pending.promise;
    });
    await waitFor(() => expect(result.current.state.active_project_id).toBe('prj_from_idb'));
    expect(persistenceMocks.load).toHaveBeenCalledTimes(1);
    expect(window.localStorage.getItem(STORAGE_KEY)).toBeNull();
    await act(async () => {
      unmount();
    });
  });

  it('keeps startup state and warns when the IndexedDB snapshot is corrupted', async () => {
    persistenceMocks.available = true;
    window.localStorage.clear();
    persistenceMocks.load.mockResolvedValue('{broken json');

    const { result, unmount } = renderHook(() => useWorkspace(), { wrapper });
    await waitFor(() =>
      expect(mocks.toast).toHaveBeenCalledWith(
        '本地快照已损坏',
        expect.objectContaining({ description: expect.stringContaining('异常') }),
      ),
    );
    expect(result.current.state.sessions[0].id).toBe('ses_demo');
    expect(window.localStorage.getItem(STORAGE_KEY)).toBeNull();
    await act(async () => {
      unmount();
    });
  });

  it('does not let a late IndexedDB snapshot overwrite state changed before hydration', async () => {
    persistenceMocks.available = true;
    window.localStorage.clear();
    const pending = deferred<string | null>();
    persistenceMocks.load.mockReturnValue(pending.promise);

    const { result, unmount } = renderHook(() => useWorkspace(), { wrapper });
    act(() => {
      result.current.createProject('更新中的项目', '');
    });
    const newProjectId = result.current.state.active_project_id;
    expect(newProjectId).not.toBe('prj_demo');

    await act(async () => {
      pending.resolve(
        serializeWorkspaceState({ ...createSeedState(), active_project_id: 'prj_stale_idb' }),
      );
      await pending.promise;
    });
    expect(result.current.state.active_project_id).toBe(newProjectId);
    expect(result.current.state.projects.some((p) => p.name === '更新中的项目')).toBe(true);
    await act(async () => {
      unmount();
    });
  });

  it('migrates a legacy localStorage snapshot into IndexedDB once when IndexedDB is empty', async () => {
    persistenceMocks.available = true;
    window.localStorage.clear();
    const legacy = { ...createSeedState(), active_project_id: 'prj_legacy' };
    window.localStorage.setItem(STORAGE_KEY, serializeWorkspaceState(legacy));
    persistenceMocks.load.mockResolvedValue(null);

    const { result, unmount } = renderHook(() => useWorkspace(), { wrapper });
    await waitFor(() => expect(persistenceMocks.save).toHaveBeenCalledTimes(1));
    expect(persistenceMocks.save.mock.calls[0][0]).toContain('prj_legacy');
    expect(result.current.state.active_project_id).toBe('prj_legacy');
    await waitFor(() => expect(window.localStorage.getItem(STORAGE_KEY)).toBeNull());
    await act(async () => {
      unmount();
    });
  });

  it('does not persist before IndexedDB startup hydration completes', async () => {
    vi.useFakeTimers();
    try {
      persistenceMocks.available = true;
      window.localStorage.clear();
      const pending = deferred<string | null>();
      persistenceMocks.load.mockReturnValue(pending.promise);
      const idbState = { ...createSeedState(), active_project_id: 'prj_loaded_late' };

      const { result, unmount } = renderHook(() => useWorkspace(), { wrapper });
      act(() => {
        vi.advanceTimersByTime(PERSIST_THROTTLE_MS * 2);
      });
      expect(persistenceMocks.save).not.toHaveBeenCalled();

      await act(async () => {
        pending.resolve(serializeWorkspaceState(idbState));
        await pending.promise;
      });
      expect(result.current.state.active_project_id).toBe('prj_loaded_late');
      expect(persistenceMocks.save).not.toHaveBeenCalled();

      await act(async () => {
        unmount();
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('falls back to localStorage when IndexedDB fails with a non-quota error', async () => {
    persistenceMocks.available = true;
    window.localStorage.clear();
    persistenceMocks.load.mockResolvedValue(null);
    persistenceMocks.save.mockRejectedValue(new DOMException('disk failure', 'InvalidStateError'));

    const { result, unmount } = renderHook(() => useWorkspace(), { wrapper });
    await act(async () => {
      await Promise.resolve();
    });
    act(() => {
      result.current.createProject('IDB 失败回退', '');
    });
    await waitFor(
      () => expect(window.localStorage.getItem(STORAGE_KEY)).toContain('IDB 失败回退'),
      { timeout: 2000 },
    );
    expect(persistenceMocks.save).toHaveBeenCalledTimes(1);
    expect(window.localStorage.getItem(STORAGE_FALLBACK_KEY)).not.toBeNull();
    expect(mocks.toast).not.toHaveBeenCalledWith('本地存储不可用', expect.anything());
    await act(async () => {
      unmount();
    });
  });

  it('prefers a newer localStorage fallback snapshot over a stale IndexedDB snapshot on reload', async () => {
    persistenceMocks.available = true;
    window.localStorage.clear();
    const newer = { ...createSeedState(), active_project_id: 'prj_local_fallback' };
    window.localStorage.setItem(STORAGE_KEY, serializeWorkspaceState(newer));
    window.localStorage.setItem(STORAGE_FALLBACK_KEY, '1');
    persistenceMocks.load.mockResolvedValue(
      serializeWorkspaceState({ ...createSeedState(), active_project_id: 'prj_stale_idb' }),
    );

    const { result, unmount } = renderHook(() => useWorkspace(), { wrapper });
    await waitFor(() => expect(persistenceMocks.save).toHaveBeenCalled());
    expect(result.current.state.active_project_id).toBe('prj_local_fallback');
    expect(persistenceMocks.save.mock.calls.at(-1)?.[0]).toContain('prj_local_fallback');
    await waitFor(() => expect(window.localStorage.getItem(STORAGE_KEY)).toBeNull());
    expect(window.localStorage.getItem(STORAGE_FALLBACK_KEY)).toBeNull();
    await act(async () => {
      unmount();
    });
  });

  it('flushes early startup changes to localStorage when unmounted before IndexedDB hydration', async () => {
    persistenceMocks.available = true;
    window.localStorage.clear();
    const pending = deferred<string | null>();
    persistenceMocks.load.mockReturnValue(pending.promise);

    const { result, unmount } = renderHook(() => useWorkspace(), { wrapper });
    act(() => {
      result.current.createProject('启动早退', '');
    });
    act(() => {
      unmount();
    });
    expect(window.localStorage.getItem(STORAGE_KEY)).toContain('启动早退');
    expect(window.localStorage.getItem(STORAGE_FALLBACK_KEY)).not.toBeNull();
  });

  it('warns that local storage is unavailable when IndexedDB and localStorage both fail', async () => {
    persistenceMocks.available = true;
    window.localStorage.clear();
    persistenceMocks.load.mockResolvedValue(null);
    persistenceMocks.save.mockRejectedValue(new DOMException('disk failure', 'InvalidStateError'));
    const setItemSpy = vi
      .spyOn(Storage.prototype, 'setItem')
      .mockImplementation(() => {
        throw new DOMException('denied', 'SecurityError');
      });

    try {
      const { result, unmount } = renderHook(() => useWorkspace(), { wrapper });
      await act(async () => {
        await Promise.resolve();
      });
      act(() => {
        result.current.createProject('双失败', '');
      });
      await waitFor(
        () =>
          expect(mocks.toast).toHaveBeenCalledWith(
            '本地存储不可用',
            expect.objectContaining({ description: expect.stringContaining('写入失败') }),
          ),
        { timeout: 2000 },
      );
      await act(async () => {
        unmount();
      });
    } finally {
      setItemSpy.mockRestore();
    }
  });

  it('persists changes to IndexedDB instead of localStorage when IndexedDB is available', async () => {
    persistenceMocks.available = true;
    window.localStorage.clear();
    persistenceMocks.load.mockResolvedValue(null);

    const { result, unmount } = renderHook(() => useWorkspace(), { wrapper });
    await act(async () => {
      await Promise.resolve();
    });
    act(() => {
      result.current.createProject('IDB 项目', '');
    });
    await waitFor(() => expect(persistenceMocks.save).toHaveBeenCalled(), { timeout: 2000 });
    const lastSaved = persistenceMocks.save.mock.calls.at(-1)![0];
    expect(lastSaved).toContain('IDB 项目');
    expect(window.localStorage.getItem(STORAGE_KEY)).toBeNull();
    await act(async () => {
      unmount();
    });
  });

  it('coalesces writes to at most one in-flight IndexedDB save and flushes the latest state', async () => {
    vi.useFakeTimers();
    try {
      persistenceMocks.available = true;
      window.localStorage.clear();
      persistenceMocks.load.mockResolvedValue(null);
      let releaseFirst!: () => void;
      const firstGate = new Promise<void>((resolve) => {
        releaseFirst = resolve;
      });
      let saveCount = 0;
      persistenceMocks.save.mockImplementation(async () => {
        saveCount += 1;
        if (saveCount === 1) await firstGate;
      });

      const { result, unmount } = renderHook(() => useWorkspace(), { wrapper });
      await act(async () => {
        await Promise.resolve();
      });
      act(() => {
        result.current.createProject('第一次写入', '');
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(PERSIST_THROTTLE_MS);
      });
      expect(persistenceMocks.save).toHaveBeenCalledTimes(1);

      act(() => {
        result.current.createProject('第二次写入', '');
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(PERSIST_THROTTLE_MS);
      });
      // 第二次写入触发节流期间仍只有一个 in-flight 写入，完成后补写最新状态。
      expect(persistenceMocks.save).toHaveBeenCalledTimes(1);

      await act(async () => {
        releaseFirst();
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(persistenceMocks.save).toHaveBeenCalledTimes(2);
      const saved = persistenceMocks.save.mock.calls.at(-1)?.[0] ?? '';
      expect(saved).toContain('第二次写入');
      expect(persistenceMocks.save.mock.calls.every((call) => typeof call[0] === 'string')).toBe(true);
      await act(async () => {
        unmount();
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not clear dirty state when pagehide persists a stale snapshot to IndexedDB before effects flush', async () => {
    persistenceMocks.available = true;
    window.localStorage.clear();
    persistenceMocks.load.mockResolvedValue(null);

    const { result, unmount } = renderHook(() => useWorkspace(), { wrapper });
    await act(async () => {
      await Promise.resolve();
    });
    act(() => {
      result.current.createProject('IDB 竞态项目', '');
      window.dispatchEvent(new Event('pagehide'));
    });
    await waitFor(
      () => expect(persistenceMocks.save.mock.calls.at(-1)?.[0] ?? '').toContain('IDB 竞态项目'),
      { timeout: 2000 },
    );
    await act(async () => {
      unmount();
    });
  });

  it('degrades on IndexedDB quota errors with a single warning and trimmed snapshot', async () => {
    persistenceMocks.available = true;
    window.localStorage.clear();
    persistenceMocks.load.mockResolvedValue(null);
    const savedPayloads: string[] = [];
    persistenceMocks.save.mockImplementation(async (serialized: string) => {
      savedPayloads.push(serialized);
      if (serialized.includes('"file_versions":[{"')) {
        throw new DOMException('quota exceeded', 'QuotaExceededError');
      }
    });

    const { result, unmount } = renderHook(() => useWorkspace(), { wrapper });
    await act(async () => {
      await Promise.resolve();
    });
    act(() => {
      result.current.createProject('降级 IDB', '');
    });
    await waitFor(() => expect(mocks.toast).toHaveBeenCalled(), { timeout: 2000 });
    expect(mocks.toast.mock.calls[0][0]).toBe('本地存储空间不足');
    expect(mocks.toast.mock.calls[0][1].description).toContain('裁剪');
    const degraded = savedPayloads.at(-1) ?? '';
    expect(degraded).toContain('降级 IDB');
    expect(degraded).not.toContain('"file_versions":[{"');
    await act(async () => {
      unmount();
    });
  });
});
