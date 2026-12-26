import { useCallback, useEffect, useRef, useState } from 'react';
import type { NavigateFunction } from 'react-router-dom';
import type {
  Clarification,
  EngineEvent,
  FileArtifact,
  Message,
  ProcessStep,
  QueuedMessage,
  QuestionAnswer,
  Session,
  Task,
} from '@/lib/types';
import type { DemoResumeState } from '@/lib/demoEngine';
import { RemoteHttpError, aguiSource, attachAgUiSession, runAgUiSession } from '@/lib/aguiClient';
import { answerQuestion, interruptSessionRemote } from '@/lib/remoteData';
import { toast } from '@/components/ui/sonner';

const MAX_ATTACH_ATTEMPTS = 5;

export interface UseSessionRunOptions {
  sessionId: string;
  session: Session | undefined;
  locationSearch: string;
  navigate: NavigateFunction;
  messages: Message[];
  tasks: Task[];
  files: FileArtifact[];
  queued: QueuedMessage[];
  steps: ProcessStep[];
  lastUserMessage: Message | undefined;
  latestRunKey: string | null;
  addUserMessage: (sessionId: string, content: string) => Message;
  removeQueued: (id: string) => void;
  applyEngineEvent: (event: EngineEvent, options?: { silent?: boolean }) => void;
  interruptSession: (sessionId: string) => void;
  notifyRemoteFallback: (reason: string) => void;
  dismissRemoteFallback: () => void;
  refreshSession: (sessionId: string) => Promise<boolean>;
  waitForRemoteWrites: () => Promise<void>;
}

/**
 * Owns the collaborative run lifecycle of a session:
 * remote refresh / reconnect (attach with retry backoff), launching runs, queue draining,
 * answering clarifications, resuming and stopping.
 */
export function useSessionRun({
  sessionId,
  session,
  locationSearch,
  navigate,
  messages,
  tasks,
  files,
  queued,
  steps,
  lastUserMessage,
  latestRunKey,
  addUserMessage,
  removeQueued,
  applyEngineEvent,
  interruptSession,
  notifyRemoteFallback,
  dismissRemoteFallback,
  refreshSession,
  waitForRemoteWrites,
}: UseSessionRunOptions) {
  const [activeRunMode, setActiveRunMode] = useState<'remote' | 'mock' | null>(null);
  const signalRef = useRef<{ cancelled: boolean } | null>(null);
  const initialRefreshRef = useRef<Promise<boolean> | null>(null);
  const reattachTokenRef = useRef(0);
  const reattachNextTokenRef = useRef(0);
  const pendingLocalRunRef = useRef(false);
  const pendingSendTimerRef = useRef<number | null>(null);
  const messagesRef = useRef(messages);
  messagesRef.current = messages;
  const answerRef = useRef<{ question: Clarification; resolve: (a: QuestionAnswer) => void } | null>(
    null,
  );
  /** Session that currently owns this page's active local run or reattach listener. */
  const [activeRunSessionId, setActiveRunSessionId] = useState<string | null>(null);
  const clearActiveRunSession = useCallback((targetSessionId: string) => {
    setActiveRunSessionId((cur) => (cur === targetSessionId ? null : cur));
  }, []);

  const running = session?.status === 'running' || activeRunSessionId === sessionId;
  const waitingQuestion = messages.find(
    (m) => m.kind === 'question' && m.question?.status === 'waiting',
  );

  // 远端模式：进入会话（或刷新页面）时，从后端拉取该会话的消息 / 任务 / 文件 / 步骤 / 运行记录。
  // `?new=1` 表示刚创建、等待发起首轮协作，此时后端尚无记录，跳过以免覆盖待发送的用户消息。
  useEffect(() => {
    const isNew = new URLSearchParams(locationSearch).get('new') === '1';
    if (isNew) return;
    const pending = refreshSession(sessionId);
    initialRefreshRef.current = pending;
    void pending;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId]);

  /** Remote backend unreachable: show a persistent notice and a toast, then keep the demo running. */
  const handleBackendFallback = useCallback(
    (reason: string) => {
      notifyRemoteFallback(reason);
    },
    [notifyRemoteFallback],
  );

  const launchRun = useCallback(
    (
      prompt: string,
      existingMessages: number,
      existingTasks: number,
      resume?: DemoResumeState,
      firstUserMessage = false,
    ) => {
      const signal = { cancelled: false };
      signalRef.current = signal;
      setActiveRunSessionId(sessionId);
      void waitForRemoteWrites()
        .then(() => {
          if (signal.cancelled) return;
          return runAgUiSession({
            sessionId,
            prompt,
            existingMessageCount: existingMessages,
            existingTaskCount: existingTasks,
            firstUserMessage,
            resume,
            waitForAnswer: (question) =>
              new Promise<QuestionAnswer>((resolve) => {
                answerRef.current = { question, resolve };
              }),
            emit: applyEngineEvent,
            onFallback: handleBackendFallback,
            onRemoteRejected: (status: number, message: string) => {
              // 404 / 409 是业务错误（会话不存在 / 正在运行），不是「后端不可用」：只 toast 提示原因。
              toast(status === 409 ? '会话正在运行' : '远端无此会话', { description: message });
            },
            onSource: (source) => {
              setActiveRunMode(source);
              if (source === 'remote') dismissRemoteFallback();
            },
            signal,
          });
        })
        .finally(() => {
          if (signalRef.current === signal) {
            signalRef.current = null;
            clearActiveRunSession(sessionId);
          }
          if (answerRef.current) {
            // 兜底：运行结束时若仍有未回答的提问，先以跳过释放等待方，避免 Promise 永不 settle。
            answerRef.current.resolve({ skip: true });
            answerRef.current = null;
          }
        });
    },
    [sessionId, applyEngineEvent, handleBackendFallback, waitForRemoteWrites, clearActiveRunSession, dismissRemoteFallback],
  );

  const startRun = useCallback(
    (prompt: string) => {
      const existingMessages = messages.length;
      const existingTasks = tasks.length;
      const firstUserMessage = messages.filter((m) => m.role === 'user').length <= 1;
      launchRun(prompt, existingMessages, existingTasks, undefined, firstUserMessage);
    },
    [messages, tasks, launchRun],
  );

  // A session created from the home page (or "继续追问") arrives with `?new=1`
  // and a pending user message; start the run once, then normalize the URL.
  const handledNewRef = useRef(false);
  useEffect(() => {
    if (handledNewRef.current) return;
    const isNew = new URLSearchParams(locationSearch).get('new') === '1';
    if (!isNew) {
      handledNewRef.current = false;
      return;
    }
    if (!session || session.status !== 'running') return;
    const last = [...messages].reverse().find((m) => m.role === 'user');
    if (!last) return;
    handledNewRef.current = true;
    startRun(last.content);
    navigate(`/sessions/${sessionId}`, { replace: true });
  }, [locationSearch, session, messages, sessionId, navigate, startRun]);

  // Navigating away only detaches this page's listener; remote runs keep going in the background
  // and can be reattached on return / refresh. Local mock runs still settle their persisted state.
  useEffect(() => {
    return () => {
      if (answerRef.current) {
        answerRef.current.resolve({ skip: true });
        answerRef.current = null;
      }
      if (pendingSendTimerRef.current !== null) {
        window.clearTimeout(pendingSendTimerRef.current);
        pendingSendTimerRef.current = null;
        pendingLocalRunRef.current = false;
      }
      if (signalRef.current) {
        signalRef.current.cancelled = true;
        signalRef.current = null;
        if (aguiSource() === 'mock') {
          interruptSession(sessionId);
        }
      }
      clearActiveRunSession(sessionId);
    };
  }, [sessionId, interruptSession, clearActiveRunSession]);

  const sessionStatus = session?.status;
  const sessionRecordId = session?.id;

  // Settle a local mock session that got stuck in "running" without an active loop (e.g. restored data).
  useEffect(() => {
    if (aguiSource() === 'remote') return;
    if (sessionStatus !== 'running' || signalRef.current) return;
    const isNew = new URLSearchParams(locationSearch).get('new') === '1';
    if (isNew) return;
    const t = window.setTimeout(() => {
      if (!signalRef.current) interruptSession(sessionId);
    }, 400);
    return () => window.clearTimeout(t);
  }, [sessionStatus, sessionId, locationSearch, interruptSession]);

  // Remote refresh / revisit: reattach to the still-running backend loop instead of interrupting it.
  useEffect(() => {
    if (sessionStatus !== 'running' || sessionRecordId !== sessionId) return;
    if (signalRef.current || reattachTokenRef.current !== 0 || pendingLocalRunRef.current) return;
    if (aguiSource() !== 'remote') return;
    const isNew = new URLSearchParams(locationSearch).get('new') === '1';
    if (isNew) return;

    const token = (reattachNextTokenRef.current += 1);
    reattachTokenRef.current = token;
    const signal = { cancelled: false };
    signalRef.current = signal;
    setActiveRunSessionId(sessionId);
    let disposed = false;
    let retryCancel: (() => void) | null = null;
    const owns = () => reattachTokenRef.current === token;
    const active = () => !disposed && !signal.cancelled && owns();
    const waitRetry = (ms: number) =>
      new Promise<void>((resolve) => {
        const timer = window.setTimeout(() => {
          retryCancel = null;
          resolve();
        }, ms);
        retryCancel = () => {
          window.clearTimeout(timer);
          retryCancel = null;
          resolve();
        };
      });

    void (async () => {
      await (initialRefreshRef.current ?? Promise.resolve()).catch(() => undefined);
      let attempt = 0;
      let warned = false;
      let cursor: { index: number; runId: string } | undefined;
      while (active()) {
        let replaying = true;
        const existingMessages = messagesRef.current.filter((m) => m.session_id === sessionId).length;
        try {
          const result = await attachAgUiSession({
            sessionId,
            existingMessageCount: existingMessages,
            after: cursor?.index,
            afterRunId: cursor?.runId,
            emit: (event) => {
              if (event.type === 'stream_cursor') {
                cursor = { index: event.index, runId: event.run_id };
                return;
              }
              if (event.type === 'replay_complete') {
                replaying = false;
                return;
              }
              applyEngineEvent(event, { silent: replaying });
            },
            signal,
          });
          if (!active()) return;
          if (result === 'finished') return;
          if (result === 'inactive') {
            const refreshed = await refreshSession(sessionId);
            if (!active()) return;
            if (refreshed) {
              interruptSession(sessionId);
              return;
            }
          } else if (!warned) {
            warned = true;
            toast('输出连接中断，正在重连…');
          }
        } catch (err) {
          if (!active()) return;
          if (err instanceof RemoteHttpError && err.status === 404) {
            const refreshed = await refreshSession(sessionId);
            if (!active()) return;
            if (refreshed) {
              interruptSession(sessionId);
              return;
            }
          } else if (!warned) {
            warned = true;
            toast('输出连接中断，正在重连…', {
              description: err instanceof Error ? err.message : String(err),
            });
          }
        }
        attempt += 1;
        if (attempt >= MAX_ATTACH_ATTEMPTS) {
          toast('输出连接中断，已停止自动重连', {
            description: '请刷新页面或重新发送消息以恢复。',
          });
          applyEngineEvent({
            type: 'error',
            message: '输出连接中断，已停止自动重连',
            session_id: sessionId,
          });
          return;
        }
        const delay = Math.min(400 * 2 ** Math.min(attempt - 1, 4), 4000);
        await waitRetry(delay);
      }
    })().finally(() => {
      if (signalRef.current === signal) {
        signalRef.current = null;
        clearActiveRunSession(sessionId);
      }
      if (owns()) reattachTokenRef.current = 0;
    });

    return () => {
      disposed = true;
      signal.cancelled = true;
      retryCancel?.();
      if (signalRef.current === signal) {
        signalRef.current = null;
        clearActiveRunSession(sessionId);
      }
      if (owns()) reattachTokenRef.current = 0;
    };
  }, [
    sessionRecordId,
    sessionStatus,
    sessionId,
    locationSearch,
    applyEngineEvent,
    refreshSession,
    interruptSession,
    clearActiveRunSession,
  ]);

  const sendPrompt = useCallback(
    (raw: string) => {
      const clean = raw.trim();
      if (!clean || !session) return;
      const firstUserMessage = !messages.some((m) => m.role === 'user');
      pendingLocalRunRef.current = true;
      addUserMessage(sessionId, clean);
      if (pendingSendTimerRef.current !== null) {
        window.clearTimeout(pendingSendTimerRef.current);
      }
      // Wait for the user message to land in the store before measuring offsets.
      pendingSendTimerRef.current = window.setTimeout(() => {
        pendingSendTimerRef.current = null;
        const existingMessages = messages.length + 1;
        const existingTasks = tasks.length;
        try {
          launchRun(clean, existingMessages, existingTasks, undefined, firstUserMessage);
        } finally {
          pendingLocalRunRef.current = false;
        }
      }, 0);
    },
    [sessionId, session, messages, tasks, addUserMessage, launchRun],
  );

  // Queued messages are sent one at a time as soon as the active run finishes.
  const drainingRef = useRef(false);
  useEffect(() => {
    if (running || drainingRef.current) return;
    const next = queued[0];
    if (!next || waitingQuestion) return;
    drainingRef.current = true;
    removeQueued(next.id);
    sendPrompt(next.content);
    window.setTimeout(() => {
      drainingRef.current = false;
    }, 50);
  }, [running, queued, waitingQuestion, removeQueued, sendPrompt]);

  const handleAnswerQuestion = (messageId: string, answer: QuestionAnswer) => {
    if (aguiSource() === 'remote') {
      // 远端模式由后端持有等待中的提问：提交回答后等待 question_update 事件同步状态；
      // 倒计时到点由后端定时器自动按默认选项继续，这里不重复提交 expired。
      if (answer.expired) return;
      void answerQuestion(messageId, answer).catch((err) => {
        toast('提交回答失败', {
          description: err instanceof Error ? err.message : String(err),
        });
      });
      return;
    }
    const pending = answerRef.current;
    if (!pending) return;
    answerRef.current = null;
    pending.resolve(answer);
  };

  /** Continues the interrupted run from the first unfinished step (mock), or restarts the round (remote). */
  const handleResume = () => {
    if (running || !latestRunKey || !lastUserMessage) return;
    // 远端 AG-UI 端点没有续跑语义：按「重新发起本轮」处理，直接发起新的一轮。
    if (aguiSource() === 'remote') {
      const existingMessages = messages.length;
      const existingTasks = tasks.length;
      launchRun(lastUserMessage.content, existingMessages, existingTasks);
      return;
    }
    const runTaskPrefix = `tsk_${latestRunKey}_`;
    const runTasks = tasks.filter((t) => t.id.startsWith(runTaskPrefix));
    const runTaskIds = new Set(runTasks.map((t) => t.id));
    const resume: DemoResumeState = {
      runId: latestRunKey,
      steps,
      tasks: runTasks,
      files: files.filter((f) => f.task_id && runTaskIds.has(f.task_id)),
    };
    const existingMessages = messages.length;
    const existingTasks = tasks.filter((t) => !t.id.startsWith(runTaskPrefix)).length;
    launchRun(lastUserMessage.content, existingMessages, existingTasks, resume);
  };

  const handleStop = () => {
    if (answerRef.current) {
      answerRef.current.resolve({ skip: true });
      answerRef.current = null;
    }
    if (signalRef.current) {
      signalRef.current.cancelled = true;
      signalRef.current = null;
    }
    if (aguiSource() === 'remote') {
      // 远端模式同时通知后端取消运行并立即重置会话状态，用户可马上发送新消息。
      void interruptSessionRemote(sessionId).catch(() => {});
    }
    clearActiveRunSession(sessionId);
    interruptSession(sessionId);
  };

  return {
    running,
    waitingQuestion,
    activeRunMode,
    sendPrompt,
    handleAnswerQuestion,
    handleResume,
    handleStop,
    handleBackendFallback,
  };
}
