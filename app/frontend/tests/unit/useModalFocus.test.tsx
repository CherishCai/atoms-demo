import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { useModalFocus } from '@/hooks/useModalFocus';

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
  it('focuses the first focusable element on open and restores focus on unmount', () => {
    const trigger = document.createElement('button');
    trigger.textContent = '打开';
    document.body.appendChild(trigger);
    trigger.focus();

    const { unmount } = render(<Modal onClose={vi.fn()} />);
    expect(screen.getByRole('button', { name: '第一个' })).toHaveFocus();

    unmount();
    expect(trigger).toHaveFocus();
    trigger.remove();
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
});
