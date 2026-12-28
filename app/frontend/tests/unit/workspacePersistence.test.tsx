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

vi.mock('@/components/ui/sonner', () => ({
  toast: mocks.toast,
  Toaster: () => null,
}));

vi.mock('@/lib/persistence', () => ({
  isIndexedDbAvailable: () => persistenceMocks.available,
  idbLoadSnapshot: () => persistenceMocks.load(),
  idbSaveSnapshot: (serialized: string) => persistenceMocks.save(serialized),
  idbClearSnapshot: () => persistenceMocks.clear(),
}));

import { WorkspaceProvider, useWorkspace } from '@/lib/workspace';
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
        vi.advanceTimersByTime(500);
      });
      expect(mocks.toast).toHaveBeenCalledTimes(1);
      expect(mocks.toast.mock.calls[0][0]).toBe('本地存储空间不足');

      // 存储恢复后一次成功写入会重置告警标记。
      failWrite = false;
      act(() => {
        result.current.createProject('写入成功', '');
      });
      act(() => {
        vi.advanceTimersByTime(500);
      });
      expect(window.localStorage.getItem('atoms.multiagent.v1')).toContain('写入成功');

      // 再次失败时应重新提示。
      failWrite = true;
      act(() => {
        result.current.createProject('再次失败', '');
      });
      act(() => {
        vi.advanceTimersByTime(500);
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
        vi.advanceTimersByTime(500);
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

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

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
    persistenceMocks.available = true;
    window.localStorage.clear();
    const pending = deferred<string | null>();
    persistenceMocks.load.mockReturnValue(pending.promise);
    const idbState = { ...createSeedState(), active_project_id: 'prj_loaded_late' };

    const { result, unmount } = renderHook(() => useWorkspace(), { wrapper });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 600));
    });
    expect(persistenceMocks.save).not.toHaveBeenCalled();

    await act(async () => {
      pending.resolve(serializeWorkspaceState(idbState));
      await pending.promise;
    });
    await waitFor(() => expect(result.current.state.active_project_id).toBe('prj_loaded_late'));
    expect(persistenceMocks.save).not.toHaveBeenCalled();

    await act(async () => {
      unmount();
    });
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
    await waitFor(() => expect(persistenceMocks.save).toHaveBeenCalledTimes(1), { timeout: 2000 });
    act(() => {
      result.current.createProject('第二次写入', '');
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 600));
    });
    // 第二次写入触发节流期间仍只有一个 in-flight 写入，完成后补写最新状态。
    expect(persistenceMocks.save).toHaveBeenCalledTimes(1);
    await act(async () => {
      releaseFirst();
      await Promise.resolve();
    });
    await waitFor(() => {
      const saved = persistenceMocks.save.mock.calls.at(-1)?.[0] ?? '';
      expect(saved).toContain('第二次写入');
    });
    expect(persistenceMocks.save.mock.calls.every((call) => typeof call[0] === 'string')).toBe(true);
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
