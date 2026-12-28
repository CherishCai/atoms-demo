import { describe, expect, it, vi } from 'vitest';
import { confirmEditorLeave, setEditorLeaveGuard } from '@/lib/editorLeaveGuard';

describe('editorLeaveGuard', () => {
  it('allows navigation when no guard is registered', () => {
    expect(confirmEditorLeave()).toBe(true);
  });

  it('delegates to the active guard and clears it on cleanup', () => {
    const allow = vi.fn(() => true);
    const clearAllow = setEditorLeaveGuard(allow);
    expect(confirmEditorLeave()).toBe(true);
    expect(allow).toHaveBeenCalledTimes(1);
    clearAllow();
    expect(confirmEditorLeave()).toBe(true);
    expect(allow).toHaveBeenCalledTimes(1);

    const block = vi.fn(() => false);
    const clearBlock = setEditorLeaveGuard(block);
    expect(confirmEditorLeave()).toBe(false);
    expect(block).toHaveBeenCalledTimes(1);
    clearBlock();
  });

  it('does not let an older cleanup clear a newer guard', () => {
    const first = vi.fn(() => false);
    const second = vi.fn(() => true);
    const clearFirst = setEditorLeaveGuard(first);
    const clearSecond = setEditorLeaveGuard(second);
    clearFirst();
    expect(confirmEditorLeave()).toBe(true);
    expect(second).toHaveBeenCalledTimes(1);
    clearSecond();
  });
});
