import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Clarification, Message, QuestionAnswer, Session } from '@/lib/types';
import type { UseSessionRunOptions } from '@/pages/session/useSessionRun';

const mocks = vi.hoisted(() => ({
  runAgUiSession: vi.fn(),
  attachAgUiSession: vi.fn(),
  aguiSource: vi.fn<() => 'mock' | 'remote'>(() => 'mock'),
  answerQuestion: vi.fn(),
  interruptSessionRemote: vi.fn(),
  toast: vi.fn(),
}));

vi.mock('@/lib/aguiClient', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/aguiClient')>();
  return {
    ...actual,
    runAgUiSession: mocks.runAgUiSession,
    attachAgUiSession: mocks.attachAgUiSession,
    aguiSource: mocks.aguiSource,
  };
});

vi.mock('@/lib/remoteData', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/remoteData')>();
  return {
    ...actual,
    answerQuestion: mocks.answerQuestion,
    interruptSessionRemote: mocks.interruptSessionRemote,
  };
});

vi.mock('@/components/ui/sonner', () => ({
  toast: mocks.toast,
  Toaster: () => null,
}));

import { useSessionRun } from '@/pages/session/useSessionRun';

const ts = '2026-01-01T00:00:00.000Z';
const session: Session = {
  id: 'ses_1',
  project_id: 'prj_1',
  title: '会话',
  status: 'done',
  created_at: ts,
  updated_at: ts,
};

function makeProps(overrides: Partial<UseSessionRunOptions> = {}): UseSessionRunOptions {
  return {
    sessionId: 'ses_1',
    session,
    locationSearch: '',
    navigate: vi.fn() as unknown as UseSessionRunOptions['navigate'],
    messages: [],
    tasks: [],
    files: [],
    queued: [],
    steps: [],
    lastUserMessage: undefined,
    latestRunKey: null,
    addUserMessage: vi.fn((sessionId: string, content: string): Message => ({
      id: `msg_user_${content}`,
      session_id: sessionId,
      seq: 1,
      role: 'user',
      content,
      status: 'done',
      created_at: ts,
    })),
    removeQueued: vi.fn(),
    applyEngineEvent: vi.fn(),
    interruptSession: vi.fn(),
    notifyRemoteFallback: vi.fn(),
    dismissRemoteFallback: vi.fn(),
    refreshSession: vi.fn().mockResolvedValue(false),
    waitForRemoteWrites: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  };
}

const question: Clarification = { prompt: 'q', options: [], status: 'waiting' };

describe('useSessionRun actual source and run cleanup', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.aguiSource.mockReturnValue('mock');
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('waits for a remote stop request and reports failure without settling locally', async () => {
    mocks.aguiSource.mockReturnValue('remote');
    let releaseRun: (() => void) | undefined;
    mocks.runAgUiSession.mockImplementation(async (opts: Parameters<typeof mocks.runAgUiSession>[0]) => {
      opts.onSource?.('remote');
      opts.emit?.({ type: 'session_status', session_id: 'ses_1', status: 'running' });
      await new Promise<void>((resolve) => {
        releaseRun = resolve;
      });
    });
    mocks.interruptSessionRemote.mockRejectedValueOnce(new Error('network down'));
    const props = makeProps();
    const { result, unmount } = renderHook(() => useSessionRun(props));

    act(() => {
      result.current.sendPrompt('hello');
    });
    await waitFor(() => expect(mocks.runAgUiSession).toHaveBeenCalledTimes(1));
    expect(result.current.activeRunMode).toBe('remote');
    expect(props.applyEngineEvent).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'session_status' }),
      { source: 'remote' },
    );

    await act(async () => {
      await result.current.handleStop();
    });

    expect(mocks.interruptSessionRemote).toHaveBeenCalledWith('ses_1');
    expect(mocks.toast).toHaveBeenCalledWith('停止会话失败', expect.objectContaining({}));
    expect(props.interruptSession).not.toHaveBeenCalled();
    expect(result.current.running).toBe(true);

    await act(async () => {
      releaseRun?.();
      await Promise.resolve();
    });
    unmount();
  });

  it('settles locally only after a successful remote interrupt', async () => {
    mocks.aguiSource.mockReturnValue('remote');
    let releaseRun: (() => void) | undefined;
    let resolveInterrupt: (() => void) | undefined;
    mocks.runAgUiSession.mockImplementation(async (opts: Parameters<typeof mocks.runAgUiSession>[0]) => {
      opts.onSource?.('remote');
      await new Promise<void>((resolve) => {
        releaseRun = resolve;
      });
    });
    mocks.interruptSessionRemote.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          resolveInterrupt = resolve;
        }),
    );
    const props = makeProps();
    const { result, unmount } = renderHook(() => useSessionRun(props));

    act(() => {
      result.current.sendPrompt('hello');
    });
    await waitFor(() => expect(mocks.runAgUiSession).toHaveBeenCalledTimes(1));

    let stopPromise: Promise<void> | undefined;
    act(() => {
      stopPromise = result.current.handleStop();
    });
    expect(props.interruptSession).not.toHaveBeenCalled();

    await act(async () => {
      resolveInterrupt?.();
      await stopPromise;
    });
    expect(props.interruptSession).toHaveBeenCalledWith('ses_1');
    expect(result.current.running).toBe(false);

    await act(async () => {
      releaseRun?.();
      await Promise.resolve();
    });
    unmount();
  });

  it('resolves a mock-fallback question locally instead of posting to the backend', async () => {
    mocks.aguiSource.mockReturnValue('remote');
    let answerPromise: Promise<QuestionAnswer> | undefined;
    let releaseRun: (() => void) | undefined;
    mocks.runAgUiSession.mockImplementation(async (opts: Parameters<typeof mocks.runAgUiSession>[0]) => {
      opts.onSource?.('mock');
      opts.emit?.({ type: 'session_status', session_id: 'ses_1', status: 'running' });
      answerPromise = opts.waitForAnswer?.(question);
      await new Promise<void>((resolve) => {
        releaseRun = resolve;
      });
    });
    const props = makeProps();
    const { result, unmount } = renderHook(() => useSessionRun(props));

    act(() => {
      result.current.sendPrompt('hello');
    });
    await waitFor(() => expect(mocks.runAgUiSession).toHaveBeenCalledTimes(1));
    expect(answerPromise).toBeDefined();
    expect(props.applyEngineEvent).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'session_status' }),
      { source: 'mock' },
    );

    act(() => {
      result.current.handleAnswerQuestion('msg_q', { optionId: 'opt_1' });
    });
    await expect(answerPromise).resolves.toEqual({ optionId: 'opt_1' });
    expect(mocks.answerQuestion).not.toHaveBeenCalled();

    // Stop for a mock-fallback run settles locally without calling the remote interrupt endpoint.
    await act(async () => {
      await result.current.handleStop();
    });
    expect(mocks.interruptSessionRemote).not.toHaveBeenCalled();
    expect(props.interruptSession).toHaveBeenCalledWith('ses_1');

    await act(async () => {
      releaseRun?.();
      await Promise.resolve();
    });
    unmount();
  });

  it('keeps the newer run answerRef intact when an older run finishes', async () => {
    mocks.aguiSource.mockReturnValue('mock');
    let releaseRun1: (() => void) | undefined;
    let releaseRun2: (() => void) | undefined;
    let run2Question: Promise<QuestionAnswer> | undefined;
    let call = 0;
    mocks.runAgUiSession.mockImplementation(async (opts: Parameters<typeof mocks.runAgUiSession>[0]) => {
      call += 1;
      opts.onSource?.('mock');
      if (call === 1) {
        await new Promise<void>((resolve) => {
          releaseRun1 = resolve;
        });
        return;
      }
      run2Question = opts.waitForAnswer?.(question);
      await new Promise<void>((resolve) => {
        releaseRun2 = resolve;
      });
    });
    const props = makeProps();
    const { result, unmount } = renderHook(() => useSessionRun(props));

    act(() => {
      result.current.sendPrompt('first');
    });
    await waitFor(() => expect(call).toBe(1));

    act(() => {
      result.current.sendPrompt('second');
    });
    await waitFor(() => expect(call).toBe(2));
    expect(run2Question).toBeDefined();

    // 旧 run 结束时的 finally 不能清空/释放新 run 挂起的 answerRef。
    await act(async () => {
      releaseRun1?.();
      await Promise.resolve();
      await Promise.resolve();
    });
    act(() => {
      result.current.handleAnswerQuestion('msg_q2', { optionId: 'opt_2' });
    });
    await expect(run2Question).resolves.toEqual({ optionId: 'opt_2' });

    await act(async () => {
      releaseRun2?.();
      await Promise.resolve();
    });
    unmount();
  });

  it('queues rapid sendPrompt calls and launches each prompt sequentially instead of dropping the first run', async () => {
    mocks.runAgUiSession.mockImplementation(async (opts: Parameters<typeof mocks.runAgUiSession>[0]) => {
      opts.onSource?.('mock');
    });
    const props = makeProps();
    const { result, unmount } = renderHook(() => useSessionRun(props));

    act(() => {
      result.current.sendPrompt('first');
      result.current.sendPrompt('second');
    });
    await waitFor(() => expect(mocks.runAgUiSession).toHaveBeenCalledTimes(2));
    expect(mocks.runAgUiSession.mock.calls.map((call) => call[0].prompt)).toEqual([
      'first',
      'second',
    ]);
    unmount();
  });

  it('resumes a mock-fallback run with DemoResumeState even when a remote endpoint is configured', async () => {
    mocks.aguiSource.mockReturnValue('remote');
    mocks.runAgUiSession.mockImplementation(async (opts: Parameters<typeof mocks.runAgUiSession>[0]) => {
      opts.onSource?.('mock');
      opts.emit?.({ type: 'session_status', session_id: 'ses_1', status: 'done' });
    });
    const lastUserMessage: Message = {
      id: 'msg_user_resume',
      session_id: 'ses_1',
      seq: 1,
      role: 'user',
      content: '继续任务',
      status: 'done',
      created_at: ts,
    };
    const props = makeProps({
      messages: [lastUserMessage],
      lastUserMessage,
      latestRunKey: 'run_resume_1',
      steps: [
        {
          id: 'stp_run_resume_1_decompose',
          session_id: 'ses_1',
          seq: 1,
          key: 'decompose',
          title: '拆解',
          detail: '',
          agent_id: 'lead',
          status: 'in_progress',
          created_at: ts,
          updated_at: ts,
        },
      ],
      tasks: [
        {
          id: 'tsk_run_resume_1_1',
          session_id: 'ses_1',
          seq: 1,
          title: '任务',
          description: '',
          assignee_agent_id: 'coder',
          status: 'pending',
          created_at: ts,
          updated_at: ts,
        },
      ],
    });
    const { result, unmount } = renderHook(() => useSessionRun(props));

    act(() => {
      result.current.sendPrompt('继续');
    });
    await waitFor(() => expect(mocks.runAgUiSession).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(result.current.running).toBe(false));

    await act(async () => {
      result.current.handleResume();
    });
    await waitFor(() => expect(mocks.runAgUiSession).toHaveBeenCalledTimes(2));
    const secondOpts = mocks.runAgUiSession.mock.calls[1][0];
    expect(secondOpts.resume).toMatchObject({ runId: 'run_resume_1' });
    unmount();
  });
});
