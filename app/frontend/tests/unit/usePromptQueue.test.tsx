import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { QueuedMessage } from '@/lib/types';
import {
  PROMPT_QUEUE_DRAIN_INTERVAL_MS,
  usePromptQueue,
  type SendPromptOptions,
} from '@/pages/session/usePromptQueue';

function queued(id: string, content: string): QueuedMessage {
  return {
    id,
    session_id: 'ses_1',
    content,
    created_at: '2026-01-01T00:00:00.000Z',
  };
}

function setup(initialQueued: QueuedMessage[], initialRunning: boolean) {
  const sendPrompt = vi.fn(
    (_content: string, _attachments?: unknown, options?: SendPromptOptions) => {
      options?.onLaunch?.();
      return true;
    },
  );
  const removeQueued = vi.fn();
  const hook = renderHook(
    ({ running, queued: items }: { running: boolean; queued: QueuedMessage[] }) =>
      usePromptQueue({
        sessionId: 'ses_1',
        running,
        queued: items,
        waitingQuestion: null,
        sendPrompt,
        removeQueued,
      }),
    { initialProps: { running: initialRunning, queued: initialQueued } },
  );
  return { ...hook, sendPrompt, removeQueued };
}

describe('usePromptQueue', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('continues draining when the previous run finishes inside the throttle window', async () => {
    vi.useFakeTimers();
    const first = queued('q1', '第一条');
    const second = queued('q2', '第二条');
    const { sendPrompt, rerender, unmount } = setup([first, second], false);

    expect(sendPrompt).toHaveBeenCalledTimes(1);
    expect(sendPrompt.mock.calls[0][0]).toBe('第一条');

    // 运行在 50ms 节流窗口内快速结束：队列中的下一条不应卡住。
    rerender({ running: true, queued: [second] });
    rerender({ running: false, queued: [second] });
    expect(sendPrompt).toHaveBeenCalledTimes(1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(PROMPT_QUEUE_DRAIN_INTERVAL_MS);
    });
    expect(sendPrompt).toHaveBeenCalledTimes(2);
    expect(sendPrompt.mock.calls[1][0]).toBe('第二条');
    unmount();
  });

  it('continues draining the remaining queue after the active run is stopped quickly', async () => {
    vi.useFakeTimers();
    const first = queued('q1', '第一条');
    const second = queued('q2', '第二条');
    const { sendPrompt, rerender, unmount } = setup([first], false);
    expect(sendPrompt).toHaveBeenCalledTimes(1);
    rerender({ running: true, queued: [second] });

    // 用户停止运行：running 在节流窗口内回落，剩余队列仍自动继续。
    rerender({ running: false, queued: [second] });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(PROMPT_QUEUE_DRAIN_INTERVAL_MS * 2);
    });
    expect(sendPrompt).toHaveBeenCalledTimes(2);
    expect(sendPrompt.mock.calls[1][0]).toBe('第二条');
    unmount();
  });

  it('does not relaunch while the previous run is still active', async () => {
    vi.useFakeTimers();
    const first = queued('q1', '第一条');
    const second = queued('q2', '第二条');
    const { sendPrompt, rerender, unmount } = setup([first], false);
    rerender({ running: true, queued: [second] });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(PROMPT_QUEUE_DRAIN_INTERVAL_MS * 3);
    });
    expect(sendPrompt).toHaveBeenCalledTimes(1);
    unmount();
  });
});
