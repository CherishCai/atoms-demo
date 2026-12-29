import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Clarification, Message, QuestionAnswer, QueuedMessage, Session } from '@/lib/types';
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


  it('keeps a queued message when the session is not ready and drains it after hydration', async () => {
    mocks.runAgUiSession.mockImplementation(async (opts: Parameters<typeof mocks.runAgUiSession>[0]) => {
      opts.onSource?.('mock');
    });
    const queued: QueuedMessage = {
      id: 'que_1',
      session_id: 'ses_1',
      content: '队列内容',
      created_at: ts,
    };
    const removeQueued = vi.fn();
    let props = makeProps({ session: undefined, queued: [queued], removeQueued });
    const { rerender, unmount } = renderHook(() => useSessionRun(props));

    await waitFor(() =>
      expect(mocks.toast).toHaveBeenCalledWith('队列消息发送失败', expect.objectContaining({})),
    );
    expect(removeQueued).not.toHaveBeenCalled();
    expect(mocks.runAgUiSession).not.toHaveBeenCalled();

    // 会话水合后同一条队列消息应被重试启动并在确认后再出队。
    props = makeProps({ session, queued: [queued], removeQueued });
    rerender();
    await waitFor(() => expect(removeQueued).toHaveBeenCalledWith('que_1'));
    await waitFor(() => expect(mocks.runAgUiSession).toHaveBeenCalledTimes(1));
    expect(mocks.runAgUiSession.mock.calls[0][0].prompt).toBe('队列内容');
    unmount();
  });

  it('starts a pending ?new=1 user message only once across remounts', async () => {
    window.localStorage.clear();
    mocks.runAgUiSession.mockImplementation(async (opts: Parameters<typeof mocks.runAgUiSession>[0]) => {
      opts.onSource?.('mock');
    });
    const pendingUser: Message = {
      id: 'msg_user_new',
      session_id: 'ses_1',
      seq: 1,
      role: 'user',
      content: '新建需求',
      status: 'done',
      created_at: ts,
    };
    const navigate = vi.fn();
    const props = makeProps({
      locationSearch: '?new=1',
      session: { ...session, status: 'running' },
      messages: [pendingUser],
      navigate: navigate as unknown as UseSessionRunOptions['navigate'],
    });

    const first = renderHook(() => useSessionRun(props));
    await waitFor(() => expect(mocks.runAgUiSession).toHaveBeenCalledTimes(1));
    expect(navigate).toHaveBeenCalledWith('/sessions/ses_1', { replace: true });
    first.unmount();

    const second = renderHook(() => useSessionRun(props));
    await waitFor(() => expect(navigate).toHaveBeenCalledTimes(2));
    await act(async () => {
      await Promise.resolve();
    });
    expect(mocks.runAgUiSession).toHaveBeenCalledTimes(1);
    expect(mocks.runAgUiSession.mock.calls[0][0].prompt).toBe('新建需求');
    second.unmount();
  });

  it('starts ?new=1 again after switching to another session in the same hook instance', async () => {
    window.localStorage.clear();
    mocks.runAgUiSession.mockImplementation(async (opts: Parameters<typeof mocks.runAgUiSession>[0]) => {
      opts.onSource?.('mock');
    });
    const navigate = vi.fn();
    const firstUser: Message = {
      id: 'msg_user_new_a',
      session_id: 'ses_1',
      seq: 1,
      role: 'user',
      content: '第一个会话需求',
      status: 'done',
      created_at: ts,
    };
    const secondUser: Message = {
      id: 'msg_user_new_b',
      session_id: 'ses_2',
      seq: 1,
      role: 'user',
      content: '第二个会话需求',
      status: 'done',
      created_at: ts,
    };
    const props = makeProps({
      locationSearch: '?new=1',
      session: { ...session, status: 'running' },
      messages: [firstUser],
      navigate: navigate as unknown as UseSessionRunOptions['navigate'],
    });
    const { rerender, unmount } = renderHook(
      (current: UseSessionRunOptions) => useSessionRun(current),
      { initialProps: props },
    );
    await waitFor(() => expect(mocks.runAgUiSession).toHaveBeenCalledTimes(1));
    expect(mocks.runAgUiSession.mock.calls[0][0].prompt).toBe('第一个会话需求');

    rerender({
      ...props,
      sessionId: 'ses_2',
      session: { ...session, id: 'ses_2', title: '会话 2', status: 'running' },
      messages: [secondUser],
    });
    await waitFor(() => expect(mocks.runAgUiSession).toHaveBeenCalledTimes(2));
    expect(mocks.runAgUiSession.mock.calls[1][0].prompt).toBe('第二个会话需求');
    expect(navigate).toHaveBeenCalledWith('/sessions/ses_2', { replace: true });
    unmount();
  });

  it('starts ?new=1 again when the search returns to ?new=1 with a new pending message', async () => {
    window.localStorage.clear();
    mocks.runAgUiSession.mockImplementation(async (opts: Parameters<typeof mocks.runAgUiSession>[0]) => {
      opts.onSource?.('mock');
    });
    const navigate = vi.fn();
    const firstUser: Message = {
      id: 'msg_user_reentry_1',
      session_id: 'ses_1',
      seq: 1,
      role: 'user',
      content: '首次新建需求',
      status: 'done',
      created_at: ts,
    };
    const secondUser: Message = {
      id: 'msg_user_reentry_2',
      session_id: 'ses_1',
      seq: 2,
      role: 'user',
      content: '再次新建需求',
      status: 'done',
      created_at: ts,
    };
    const props = makeProps({
      locationSearch: '?new=1',
      session: { ...session, status: 'running' },
      messages: [firstUser],
      navigate: navigate as unknown as UseSessionRunOptions['navigate'],
    });
    const { rerender, unmount } = renderHook(
      (current: UseSessionRunOptions) => useSessionRun(current),
      { initialProps: props },
    );
    await waitFor(() => expect(mocks.runAgUiSession).toHaveBeenCalledTimes(1));

    // URL 归一后（不再含 new=1）清除本会话的已处理标记。
    rerender({ ...props, locationSearch: '' });
    rerender({
      ...props,
      locationSearch: '?new=1',
      messages: [firstUser, secondUser],
    });
    await waitFor(() => expect(mocks.runAgUiSession).toHaveBeenCalledTimes(2));
    expect(mocks.runAgUiSession.mock.calls[1][0].prompt).toBe('再次新建需求');
    unmount();
  });

  it('does not restart ?new=1 when the pending user message already has a reply', async () => {
    window.localStorage.clear();
    const userMessage: Message = {
      id: 'msg_user_answered',
      session_id: 'ses_1',
      seq: 1,
      role: 'user',
      content: '已有回复的需求',
      status: 'done',
      created_at: ts,
    };
    const agentMessage: Message = {
      id: 'msg_agent_reply',
      session_id: 'ses_1',
      seq: 2,
      role: 'agent',
      content: '已有回复',
      status: 'done',
      created_at: ts,
    };
    const navigate = vi.fn();
    const props = makeProps({
      locationSearch: '?new=1',
      session: { ...session, status: 'running' },
      messages: [userMessage, agentMessage],
      navigate: navigate as unknown as UseSessionRunOptions['navigate'],
    });
    const { unmount } = renderHook(() => useSessionRun(props));
    await waitFor(() => expect(navigate).toHaveBeenCalledWith('/sessions/ses_1', { replace: true }));
    expect(mocks.runAgUiSession).not.toHaveBeenCalled();
    unmount();
  });

  it('passes existing session messages to attachAgUiSession when reattaching a running remote session', async () => {
    window.localStorage.clear();
    mocks.aguiSource.mockReturnValue('remote');
    const streaming: Message = {
      id: 'msg_stream',
      session_id: 'ses_1',
      seq: 1,
      role: 'agent',
      agent_id: 'lead',
      content: '你好世',
      status: 'streaming',
      created_at: ts,
    };
    const otherSession: Message = {
      ...streaming,
      id: 'msg_other',
      session_id: 'ses_other',
    };
    mocks.attachAgUiSession.mockImplementation(
      async (opts: Parameters<typeof mocks.attachAgUiSession>[0]) => {
        opts.emit({ type: 'message_delta', message_id: 'msg_stream', delta: '界' });
        opts.emit({ type: 'session_done', session_id: 'ses_1' });
        return 'finished';
      },
    );
    const props = makeProps({
      session: { ...session, status: 'running' },
      messages: [streaming, otherSession],
      refreshSession: vi.fn().mockResolvedValue(true),
    });
    const { unmount } = renderHook(() => useSessionRun(props));

    await waitFor(() => expect(mocks.attachAgUiSession).toHaveBeenCalledTimes(1));
    const attachOpts = mocks.attachAgUiSession.mock.calls[0][0];
    expect(attachOpts.existingMessageCount).toBe(1);
    expect(attachOpts.existingMessages).toEqual([streaming]);
    expect(attachOpts.after).toBeUndefined();
    await waitFor(() =>
      expect(props.applyEngineEvent).toHaveBeenCalledWith(
        { type: 'message_delta', message_id: 'msg_stream', delta: '界' },
        { silent: true, source: 'remote' },
      ),
    );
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

  it('maps remote rejection statuses to distinct toast titles with the server message', async () => {
    const cases: Array<[number, string]> = [
      [401, '需要访问令牌'],
      [403, '远端请求被拒绝'],
      [404, '远端无此会话'],
      [409, '会话正在运行'],
      [429, '请求过于频繁'],
      [503, '服务暂不可用'],
      [418, '远端请求被拒绝'],
    ];
    mocks.runAgUiSession.mockImplementation(async (opts: Parameters<typeof mocks.runAgUiSession>[0]) => {
      for (const [status] of cases) {
        opts.onRemoteRejected?.(status, `server-${status}`);
      }
    });
    const props = makeProps();
    const { result, unmount } = renderHook(() => useSessionRun(props));

    act(() => {
      result.current.sendPrompt('hello');
    });
    await waitFor(() => expect(mocks.toast).toHaveBeenCalledTimes(cases.length));
    for (const [status, title] of cases) {
      expect(mocks.toast).toHaveBeenCalledWith(title, { description: `server-${status}` });
    }
    unmount();
  });
});
