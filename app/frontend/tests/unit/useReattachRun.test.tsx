import { deferred } from '../helpers/async';
import { sonnerMock } from '../helpers/mocks';
import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Message, Session } from '@/lib/types';

const mocks = vi.hoisted(() => ({
  attachAgUiSession: vi.fn(),
  toast: vi.fn(),
}));

vi.mock('@/lib/aguiClient', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/aguiClient')>();
  return {
    ...actual,
    attachAgUiSession: mocks.attachAgUiSession,
  };
});

vi.mock('@/components/ui/sonner', () => sonnerMock(mocks.toast));

import { RemoteHttpError } from '@/lib/aguiClient';
import { remoteRejectedMessage, remoteRejectedTitle } from '@/lib/remoteData';
import { useReattachRun, type RunSignal } from '@/pages/session/useReattachRun';

const ts = '2026-01-01T00:00:00.000Z';
const session: Session = {
  id: 'ses_1',
  project_id: 'prj_1',
  title: '会话',
  status: 'running',
  created_at: ts,
  updated_at: ts,
};

function setup(
  overrides: Partial<Parameters<typeof useReattachRun>[0]> = {},
  initial: {
    initialRefreshPromise?: Promise<boolean>;
    initialSignal?: RunSignal | null;
  } = {},
) {
  const signalRef: { current: RunSignal | null } = {
    current: initial.initialSignal ?? null,
  };
  const runIdRef = { current: 0 };
  const pendingLocalRunRef = { current: false };
  const streaming: Message = {
    id: 'msg_stream',
    session_id: 'ses_1',
    seq: 1,
    role: 'agent',
    content: '你好',
    status: 'streaming',
    created_at: ts,
  };
  const otherSession: Message = { ...streaming, id: 'msg_other', session_id: 'ses_other' };
  const messagesRef = { current: [streaming, otherSession] };
  const initialRefreshRef: { current: Promise<boolean> | null } = {
    current: initial.initialRefreshPromise ?? null,
  };
  const clearActiveRunSession = vi.fn();
  const setActiveRunSessionId = vi.fn();
  const rememberSource = vi.fn();
  const setActiveRunMode = vi.fn();
  const applyEngineEvent = vi.fn();
  const refreshSession = vi.fn().mockResolvedValue(false);
  const interruptSession = vi.fn();
  const notifyRemoteFallback = vi.fn();
  const options: Parameters<typeof useReattachRun>[0] = {
    sessionId: 'ses_1',
    sessionStatus: session.status,
    sessionRecordId: session.id,
    locationSearch: '',
    signalRef,
    runIdRef,
    pendingLocalRunRef,
    messagesRef,
    initialRefreshRef,
    setActiveRunSessionId,
    clearActiveRunSession,
    actualSourceFor: vi.fn(() => 'remote' as const),
    rememberSource,
    setActiveRunMode,
    applyEngineEvent,
    refreshSession,
    interruptSession,
    notifyRemoteFallback,
    ...overrides,
  };
  const hook = renderHook((current: Parameters<typeof useReattachRun>[0]) => {
    useReattachRun(current);
  }, { initialProps: options });
  return {
    ...hook,
    options,
    signalRef,
    runIdRef,
    streaming,
    clearActiveRunSession,
    setActiveRunSessionId,
    rememberSource,
    setActiveRunMode,
    applyEngineEvent,
    refreshSession,
    interruptSession,
    notifyRemoteFallback,
  };
}

describe('useReattachRun', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('skips reattach when the session is not running, not remote, new, or already active', async () => {
    const notRunning = setup({ sessionStatus: 'done' });
    const localSource = setup({ actualSourceFor: vi.fn(() => 'mock' as const) });
    const isNew = setup({ locationSearch: '?new=1' });
    const existingSignal = setup({}, { initialSignal: { cancelled: false, id: 99 } });

    await act(async () => {
      await Promise.resolve();
    });
    expect(mocks.attachAgUiSession).not.toHaveBeenCalled();
    notRunning.unmount();
    localSource.unmount();
    isNew.unmount();
    existingSignal.unmount();
  });

  it('waits for the initial refresh, replays with cursor and reconnects with after/afterRunId', async () => {
    const refresh = deferred<boolean>();
    const attachSetup = setup({}, { initialRefreshPromise: refresh.promise });

    // 初始刷新完成前不发起重连。
    await act(async () => {
      await Promise.resolve();
    });
    expect(mocks.attachAgUiSession).not.toHaveBeenCalled();

    let attempt = 0;
    mocks.attachAgUiSession.mockImplementation(
      async (opts: Parameters<typeof mocks.attachAgUiSession>[0]) => {
        attempt += 1;
        if (attempt === 1) {
          opts.emit({ type: 'stream_cursor', session_id: 'ses_1', index: 5, run_id: 'run_1' });
          opts.emit({ type: 'message_delta', message_id: 'msg_stream', delta: '世' });
          opts.emit({ type: 'replay_complete', session_id: 'ses_1' });
          opts.emit({ type: 'message_delta', message_id: 'msg_stream', delta: '界' });
          return 'ended';
        }
        return 'finished';
      },
    );

    await act(async () => {
      refresh.resolve(true);
      await refresh.promise;
    });

    await waitFor(() => expect(mocks.attachAgUiSession).toHaveBeenCalledTimes(2));
    const firstOpts = mocks.attachAgUiSession.mock.calls[0][0];
    expect(firstOpts.existingMessageCount).toBe(1);
    expect(firstOpts.existingMessages).toEqual([attachSetup.streaming]);
    expect(firstOpts.after).toBeUndefined();
    expect(firstOpts.afterRunId).toBeUndefined();
    expect(attachSetup.rememberSource).toHaveBeenCalledWith('ses_1', 'remote');
    expect(attachSetup.setActiveRunMode).toHaveBeenCalledWith('remote');
    expect(attachSetup.setActiveRunSessionId).toHaveBeenCalledWith('ses_1');
    expect(attachSetup.runIdRef.current).toBe(1);
    expect(attachSetup.applyEngineEvent).toHaveBeenCalledTimes(2);
    expect(attachSetup.applyEngineEvent).toHaveBeenNthCalledWith(
      1,
      { type: 'message_delta', message_id: 'msg_stream', delta: '世' },
      { silent: true, source: 'remote' },
    );
    expect(attachSetup.applyEngineEvent).toHaveBeenNthCalledWith(
      2,
      { type: 'message_delta', message_id: 'msg_stream', delta: '界' },
      { silent: false, source: 'remote' },
    );
    const secondOpts = mocks.attachAgUiSession.mock.calls[1][0];
    expect(secondOpts.after).toBe(5);
    expect(secondOpts.afterRunId).toBe('run_1');

    await waitFor(() => expect(attachSetup.signalRef.current).toBeNull());
    expect(attachSetup.clearActiveRunSession).toHaveBeenCalledWith('ses_1');
    attachSetup.unmount();
  });

  it('reconnects after a replay_complete-only stream and settles once the backend is inactive', async () => {
    const refreshSession = vi.fn().mockResolvedValue(true);
    let attempt = 0;
    mocks.attachAgUiSession.mockImplementation(
      async (opts: Parameters<typeof mocks.attachAgUiSession>[0]) => {
        attempt += 1;
        if (attempt === 1) {
          opts.emit({ type: 'stream_cursor', session_id: 'ses_1', index: 3, run_id: 'run_1' });
          opts.emit({ type: 'message_delta', message_id: 'msg_stream', delta: '界' });
          opts.emit({ type: 'replay_complete', session_id: 'ses_1' });
          return 'replayed';
        }
        return 'inactive';
      },
    );
    const attachSetup = setup({ refreshSession });

    await waitFor(() => expect(attachSetup.signalRef.current).toBeNull());
    expect(mocks.attachAgUiSession).toHaveBeenCalledTimes(2);
    expect(mocks.attachAgUiSession.mock.calls[1][0].after).toBe(3);
    expect(mocks.attachAgUiSession.mock.calls[1][0].afterRunId).toBe('run_1');
    expect(attachSetup.applyEngineEvent).toHaveBeenCalledTimes(1);
    expect(attachSetup.applyEngineEvent).toHaveBeenCalledWith(
      { type: 'message_delta', message_id: 'msg_stream', delta: '界' },
      { silent: true, source: 'remote' },
    );
    expect(refreshSession).toHaveBeenCalledWith('ses_1');
    expect(attachSetup.interruptSession).toHaveBeenCalledWith('ses_1');
    expect(attachSetup.notifyRemoteFallback).not.toHaveBeenCalled();
    expect(mocks.toast).not.toHaveBeenCalled();
    attachSetup.unmount();
  });

  it('treats a 204 inactive response as a normal finish after refreshing without retrying', async () => {
    mocks.attachAgUiSession.mockResolvedValue('inactive');
    const refreshSession = vi.fn().mockResolvedValue(true);
    const attachSetup = setup({ refreshSession });

    await waitFor(() => expect(attachSetup.signalRef.current).toBeNull());
    expect(mocks.attachAgUiSession).toHaveBeenCalledTimes(1);
    expect(refreshSession).toHaveBeenCalledWith('ses_1');
    expect(attachSetup.interruptSession).toHaveBeenCalledWith('ses_1');
    expect(attachSetup.applyEngineEvent).not.toHaveBeenCalled();
    expect(mocks.toast).not.toHaveBeenCalled();
    attachSetup.unmount();
  });

  it('stops retrying after the maximum attach attempts and reports an error event', async () => {
    vi.useFakeTimers();
    mocks.attachAgUiSession.mockRejectedValue(new Error('boom'));
    const attachSetup = setup();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(10000);
    });

    expect(mocks.attachAgUiSession).toHaveBeenCalledTimes(5);
    expect(mocks.toast).toHaveBeenCalledWith('输出连接中断，正在重连…', {
      description: 'boom',
    });
    expect(mocks.toast).toHaveBeenCalledWith('输出连接中断，已停止自动重连', {
      description: '请刷新页面或重新发送消息以恢复。',
    });
    expect(attachSetup.applyEngineEvent).toHaveBeenCalledWith({
      type: 'error',
      message: '输出连接中断，已停止自动重连',
      session_id: 'ses_1',
    });
    attachSetup.unmount();
  });

  it('notifies remote fallback when reattach is rejected with 401', async () => {
    mocks.attachAgUiSession.mockRejectedValue(new RemoteHttpError(401, 'unauthorized'));
    const attachSetup = setup();

    await waitFor(() => expect(mocks.attachAgUiSession).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(attachSetup.notifyRemoteFallback).toHaveBeenCalled());
    expect(attachSetup.notifyRemoteFallback).toHaveBeenCalledWith(expect.any(String), {
      title: '需要访问令牌',
      skipDegrade: true,
    });
    expect(attachSetup.applyEngineEvent).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'error', session_id: 'ses_1' }),
    );
    expect(mocks.attachAgUiSession).toHaveBeenCalledTimes(1);
    attachSetup.unmount();
  });

  it('interrupts after refreshing when the backend reports the run is inactive', async () => {
    mocks.attachAgUiSession.mockResolvedValue('inactive');
    const refreshSession = vi.fn().mockResolvedValue(true);
    const attachSetup = setup({ refreshSession });

    await waitFor(() => expect(attachSetup.interruptSession).toHaveBeenCalledWith('ses_1'));
    expect(refreshSession).toHaveBeenCalledWith('ses_1');
    expect(mocks.attachAgUiSession).toHaveBeenCalledTimes(1);
    attachSetup.unmount();
  });

  it('refreshes and interrupts when reattach returns 404 and the run is no longer active', async () => {
    mocks.attachAgUiSession.mockRejectedValue(new RemoteHttpError(404, 'not found'));
    const refreshSession = vi.fn().mockResolvedValue(true);
    const attachSetup = setup({ refreshSession });

    await waitFor(() => expect(attachSetup.interruptSession).toHaveBeenCalledWith('ses_1'));
    expect(refreshSession).toHaveBeenCalledWith('ses_1');
    expect(mocks.attachAgUiSession).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(attachSetup.signalRef.current).toBeNull());
    expect(attachSetup.clearActiveRunSession).toHaveBeenCalledWith('ses_1');
    attachSetup.unmount();
  });

  it('reports an error and stops when reattach is rate limited with 429', async () => {
    mocks.attachAgUiSession.mockRejectedValue(new RemoteHttpError(429, 'too many requests'));
    const attachSetup = setup();

    await waitFor(() => expect(attachSetup.applyEngineEvent).toHaveBeenCalled());
    expect(mocks.attachAgUiSession).toHaveBeenCalledTimes(1);
    expect(mocks.toast).toHaveBeenCalledWith(remoteRejectedTitle(429), {
      description: remoteRejectedMessage(429),
    });
    expect(attachSetup.applyEngineEvent).toHaveBeenCalledWith({
      type: 'error',
      message: remoteRejectedMessage(429),
      session_id: 'ses_1',
    });
    await waitFor(() => expect(attachSetup.signalRef.current).toBeNull());
    attachSetup.unmount();
  });

  it('cancels a pending retry wait when unmounted', async () => {
    vi.useFakeTimers();
    mocks.attachAgUiSession.mockRejectedValueOnce(new Error('boom'));
    const attachSetup = setup();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(mocks.attachAgUiSession).toHaveBeenCalledTimes(1);
    expect(attachSetup.signalRef.current).not.toBeNull();

    // 等待重试期间卸载：取消定时器，不再发起后续重连。
    attachSetup.unmount();
    expect(attachSetup.signalRef.current).toBeNull();
    expect(attachSetup.clearActiveRunSession).toHaveBeenCalledWith('ses_1');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10000);
    });
    expect(mocks.attachAgUiSession).toHaveBeenCalledTimes(1);
  });

  it('cancels the active reattach and clears session when the session state changes', async () => {
    let capturedSignal: RunSignal | undefined;
    let release!: () => void;
    mocks.attachAgUiSession.mockImplementation(
      (opts: Parameters<typeof mocks.attachAgUiSession>[0]) => {
        capturedSignal = opts.signal;
        return new Promise((resolve) => {
          release = () => resolve('finished');
        });
      },
    );
    const attachSetup = setup();
    await waitFor(() => expect(mocks.attachAgUiSession).toHaveBeenCalledTimes(1));
    expect(capturedSignal?.cancelled).toBe(false);

    attachSetup.rerender({ ...attachSetup.options, sessionStatus: 'done' });
    expect(capturedSignal?.cancelled).toBe(true);
    expect(attachSetup.signalRef.current).toBeNull();
    expect(attachSetup.clearActiveRunSession).toHaveBeenCalledWith('ses_1');
    release();
  });

  it('cancels the signal and clears active session on unmount', async () => {
    let capturedSignal: RunSignal | undefined;
    let release!: () => void;
    mocks.attachAgUiSession.mockImplementation(
      (opts: Parameters<typeof mocks.attachAgUiSession>[0]) => {
        capturedSignal = opts.signal;
        return new Promise((resolve) => {
          release = () => resolve('finished');
        });
      },
    );
    const attachSetup = setup();
    await waitFor(() => expect(mocks.attachAgUiSession).toHaveBeenCalledTimes(1));
    expect(capturedSignal?.cancelled).toBe(false);

    attachSetup.unmount();
    expect(capturedSignal?.cancelled).toBe(true);
    expect(attachSetup.signalRef.current).toBeNull();
    expect(attachSetup.clearActiveRunSession).toHaveBeenCalledWith('ses_1');
    release();
  });
});
