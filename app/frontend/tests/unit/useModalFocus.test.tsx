import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { hasActiveModal, useModalFocus } from '@/hooks/useModalFocus';

function Modal({
  onClose,
  closeOnEsc = true,
}: {
  onClose?: () => void;
  closeOnEsc?: boolean;
}) {
  const ref = useModalFocus<HTMLDivElement>({ open: true, onClose, closeOnEsc });
  return (
    <div ref={ref} tabIndex={-1} data-testid="modal">
      <button type="button">第一个</button>
      <button type="button">第二个</button>
    </div>
  );
}

describe('useModalFocus', () => {
  afterEach(() => {
    for (const trigger of document.querySelectorAll('[data-test-trigger]')) trigger.remove();
  });

  it('focuses the first focusable element on open and restores focus on unmount', () => {
    const trigger = document.createElement('button');
    trigger.dataset.testTrigger = 'true';
    trigger.textContent = '打开';
    document.body.appendChild(trigger);
    try {
      trigger.focus();

      const { unmount } = render(<Modal onClose={vi.fn()} />);
      expect(screen.getByRole('button', { name: '第一个' })).toHaveFocus();

      unmount();
      expect(trigger).toHaveFocus();
    } finally {
      trigger.remove();
    }
  });

  it('traps Tab focus inside the modal', () => {
    render(<Modal onClose={vi.fn()} />);
    const first = screen.getByRole('button', { name: '第一个' });
    const last = screen.getByRole('button', { name: '第二个' });
    expect(first).toHaveFocus();

    last.focus();
    fireEvent.keyDown(window, { key: 'Tab' });
    expect(first).toHaveFocus();

    fireEvent.keyDown(window, { key: 'Tab', shiftKey: true });
    expect(last).toHaveFocus();
  });

  it('closes on Escape only when closeOnEsc and onClose are provided', () => {
    const onClose = vi.fn();
    const { rerender } = render(<Modal onClose={onClose} />);
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);

    rerender(<Modal onClose={onClose} closeOnEsc={false} />);
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);

    rerender(<Modal closeOnEsc />);
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('closes only the topmost modal when multiple modals are stacked', () => {
    const lowerClose = vi.fn();
    const topClose = vi.fn();
    const { rerender, unmount } = render(<Modal onClose={lowerClose} />);
    rerender(
      <>
        <Modal onClose={lowerClose} />
        <Modal onClose={topClose} />
      </>,
    );
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(topClose).toHaveBeenCalledTimes(1);
    expect(lowerClose).not.toHaveBeenCalled();

    // 关闭上层后，Esc 重新交由下层响应。
    rerender(<Modal onClose={lowerClose} />);
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(lowerClose).toHaveBeenCalledTimes(1);
    expect(topClose).toHaveBeenCalledTimes(1);
    unmount();
  });

  it('does not steal focus from the top modal when a lower stacked modal closes', () => {
    const trigger = document.createElement('button');
    trigger.dataset.testTrigger = 'true';
    trigger.textContent = '打开';
    document.body.appendChild(trigger);
    try {
      trigger.focus();

      const lowerClose = vi.fn();
      const topClose = vi.fn();
      const { rerender, unmount } = render(
        <>
          <Modal key="lower" onClose={lowerClose} />
          <Modal key="top" onClose={topClose} />
        </>,
      );
      const firstButtons = screen.getAllByRole('button', { name: '第一个' });
      const topFirst = firstButtons[1];
      expect(topFirst).toHaveFocus();

      // 关闭下层弹层：栈顶仍在，焦点必须留在栈顶弹层而不是回到旧触发器。
      rerender(<Modal key="top" onClose={topClose} />);
      expect(topFirst).toHaveFocus();
      expect(trigger).not.toHaveFocus();

      unmount();
    } finally {
      trigger.remove();
    }
  });

  it('returns focus to the lower stacked modal when the top modal closes', () => {
    const trigger = document.createElement('button');
    trigger.dataset.testTrigger = 'true';
    trigger.textContent = '打开';
    document.body.appendChild(trigger);
    try {
      trigger.focus();
      const lowerClose = vi.fn();
      const topClose = vi.fn();
      const { rerender, unmount } = render(
        <Modal key="lower" onClose={lowerClose} />,
      );
      expect(screen.getByRole('button', { name: '第一个' })).toHaveFocus();

      rerender(
        <>
          <Modal key="lower" onClose={lowerClose} />
          <Modal key="top" onClose={topClose} />
        </>,
      );
      const firstButtons = screen.getAllByRole('button', { name: '第一个' });
      expect(firstButtons[1]).toHaveFocus();

      // 关闭栈顶弹层：下层仍在，焦点回到下层弹层的默认焦点而不是 body / 旧触发器。
      rerender(<Modal key="lower" onClose={lowerClose} />);
      expect(screen.getByRole('button', { name: '第一个' })).toHaveFocus();
      expect(document.body).not.toHaveFocus();
      expect(trigger).not.toHaveFocus();

      // 关闭最后一个弹层后归还最初触发器。
      unmount();
      expect(trigger).toHaveFocus();
    } finally {
      trigger.remove();
    }
  });

  it('keeps the top modal focus when the lower modal is removed first, then restores trigger', () => {
    const trigger = document.createElement('button');
    trigger.dataset.testTrigger = 'true';
    trigger.textContent = '打开';
    document.body.appendChild(trigger);
    try {
      trigger.focus();
      const { rerender, unmount } = render(
        <>
          <Modal key="lower" onClose={vi.fn()} />
          <Modal key="top" onClose={vi.fn()} />
        </>,
      );
      const firstButtons = screen.getAllByRole('button', { name: '第一个' });
      const topFirst = firstButtons[1];
      expect(topFirst).toHaveFocus();

      rerender(<Modal key="top" onClose={vi.fn()} />);
      expect(topFirst).toHaveFocus();

      unmount();
      expect(trigger).toHaveFocus();
    } finally {
      trigger.remove();
    }
  });

  it('wraps Tab and Shift+Tab when focus is on the container itself', () => {
    render(<Modal onClose={vi.fn()} />);
    const modal = screen.getByTestId('modal');
    const first = screen.getByRole('button', { name: '第一个' });
    const last = screen.getByRole('button', { name: '第二个' });

    modal.focus();
    expect(modal).toHaveFocus();
    fireEvent.keyDown(window, { key: 'Tab', shiftKey: true });
    expect(last).toHaveFocus();

    modal.focus();
    fireEvent.keyDown(window, { key: 'Tab' });
    expect(first).toHaveFocus();
  });

  it('consumes Escape on a non-closable top modal so background listeners and lower modals do not react', () => {
    const lowerClose = vi.fn();
    const background = vi.fn();
    const onBackgroundKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.defaultPrevented && !hasActiveModal()) background();
    };
    window.addEventListener('keydown', onBackgroundKey);
    try {
      const { rerender, unmount } = render(
        <>
          <Modal onClose={lowerClose} />
          <Modal closeOnEsc={false} />
        </>,
      );
      expect(hasActiveModal()).toBe(true);
      fireEvent.keyDown(window, { key: 'Escape' });
      expect(lowerClose).not.toHaveBeenCalled();
      expect(background).not.toHaveBeenCalled();
      rerender(<Modal onClose={lowerClose} />);
      fireEvent.keyDown(window, { key: 'Escape' });
      expect(lowerClose).toHaveBeenCalledTimes(1);
      unmount();
      expect(hasActiveModal()).toBe(false);
    } finally {
      window.removeEventListener('keydown', onBackgroundKey);
    }
  });

  it('ignores Escape during IME composition', () => {
    const onClose = vi.fn();
    render(<Modal onClose={onClose} />);
    fireEvent.keyDown(window, { key: 'Escape', isComposing: true });
    fireEvent.keyDown(window, { key: 'Escape', keyCode: 229 });
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
