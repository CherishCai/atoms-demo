import { act, renderHook } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  toast: vi.fn(),
}));

vi.mock('@/components/ui/sonner', () => ({
  toast: mocks.toast,
  Toaster: () => null,
}));

import { WorkspaceProvider, useWorkspace } from '@/lib/workspace';

const wrapper = ({ children }: { children: ReactNode }) => (
  <WorkspaceProvider>{children}</WorkspaceProvider>
);

describe('workspace persistence warning recovery', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    mocks.toast.mockReset();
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
});
