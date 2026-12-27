import { fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { Composer, MAX_PROMPT_LENGTH } from '@/components/chat/Composer';

function ControlledComposer({
  draftKey,
  onSubmitSpy,
}: {
  draftKey?: string;
  onSubmitSpy?: () => void;
}) {
  const [value, setValue] = useState('');
  return (
    <Composer
      value={value}
      onChange={setValue}
      onSubmit={() => {
        onSubmitSpy?.();
        setValue('');
      }}
      draftKey={draftKey}
    />
  );
}

describe('Composer draft and limits', () => {
  it('caps input at MAX_PROMPT_LENGTH characters', () => {
    render(<ControlledComposer />);
    const input = document.querySelector('#composer-home') as HTMLTextAreaElement;
    expect(input).toHaveAttribute('maxlength', String(MAX_PROMPT_LENGTH));
    expect(MAX_PROMPT_LENGTH).toBe(20000);

    fireEvent.change(input, { target: { value: 'x'.repeat(MAX_PROMPT_LENGTH + 50) } });
    expect(input.value).toHaveLength(MAX_PROMPT_LENGTH);
  });

  it('persists the draft across reloads and clears it after submit', () => {
    const onSubmit = vi.fn();
    const { unmount } = render(<ControlledComposer draftKey="session:ses_demo" onSubmitSpy={onSubmit} />);
    const input = document.querySelector('#composer-home') as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: '未发送的草稿' } });
    expect(window.localStorage.getItem('atoms.composer.draft.v1:session:ses_demo')).toBe(
      '未发送的草稿',
    );

    unmount();
    render(<ControlledComposer draftKey="session:ses_demo" onSubmitSpy={onSubmit} />);
    const restored = document.querySelector('#composer-home') as HTMLTextAreaElement;
    expect(restored.value).toBe('未发送的草稿');

    // Sending clears the parent value, which also removes the persisted draft.
    fireEvent.click(screen.getByRole('button', { name: '发送需求' }));
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(restored.value).toBe('');
    expect(window.localStorage.getItem('atoms.composer.draft.v1:session:ses_demo')).toBeNull();
  });

  it('keeps drafts separate per key', () => {
    const a = render(<ControlledComposer draftKey="session:a" />);
    const inputA = document.querySelector('#composer-home') as HTMLTextAreaElement;
    fireEvent.change(inputA, { target: { value: '会话 A 草稿' } });
    a.unmount();

    const b = render(<ControlledComposer draftKey="session:b" />);
    const inputB = document.querySelector('#composer-home') as HTMLTextAreaElement;
    expect(inputB.value).toBe('');
    fireEvent.change(inputB, { target: { value: '会话 B 草稿' } });
    b.unmount();

    const restoredA = render(<ControlledComposer draftKey="session:a" />);
    expect((document.querySelector('#composer-home') as HTMLTextAreaElement).value).toBe(
      '会话 A 草稿',
    );
    restoredA.unmount();

    render(<ControlledComposer draftKey="session:b" />);
    expect((document.querySelector('#composer-home') as HTMLTextAreaElement).value).toBe(
      '会话 B 草稿',
    );
  });
});
