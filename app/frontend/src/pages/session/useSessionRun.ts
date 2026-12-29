import { useCallback, useEffect, useRef, useState } from 'react';
import type { NavigateFunction } from 'react-router-dom';
import type {
  AttachmentMeta,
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
import {
  RemoteHttpError,
  aguiSource,
  attachAgUiSession,
  runAgUiSession,
  type AgUiSource,
} from '@/lib/aguiClient';
import {
  answerQuestion,
  interruptSessionRemote,
  remoteRejectedMessage,
  remoteRejectedTitle,
} from '@/lib/remoteData';
import { toast } from '@/components/ui/sonner';

import { effectiveRunSource, persistRunSource, storedRunSource } from '@/lib/runSource';

const MAX_ATTACH_ATTEMPTS = 5;
const NEW_RUN_STARTED_STORAGE_KEY = 'atoms.newRunStarted.v1';
const LEGACY_NEW_RUN_STARTED_KEY = 'atoms.newRunStarted.v1:';

function newRunMarkerKey(sessionId: string, message: Message): string {
  return `${sessionId}:${message.id}:${message.seq}:${message.content}`;
}

function readStartedNewRunMarkers(): Record<string, unknown> {
  try {
    const raw = window.localStorage.getItem(NEW_RUN_STARTED_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function wasNewRunStarted(sessionId: string, marker: string): boolean {
  try {
    if (window.localStorage.getItem(`${LEGACY_NEW_RUN_STARTED_KEY}${sessionId}`) === marker) {
      return true;
    }
    return readStartedNewRunMarkers()[sessionId] === marker;
  } catch {
    return false;
  }
}

function markNewRunStarted(sessionId: string, marker: string): void {
  try {
    const markers = readStartedNewRunMarkers();
    markers[sessionId] = marker;
    window.localStorage.setItem(NEW_RUN_STARTED_STORAGE_KEY, JSON.stringify(markers));
  } catch {
    // 存储不可用时仅依赖本次内存 ref。
  }
}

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
  addUserMessage: (sessionId: string, content: string, attachments?: AttachmentMeta[]) => Message;
  removeQueued: (id: string) => void;
  applyEngineEvent: (
    event: EngineEvent,
    options?: { silent?: boolean; source?: AgUiSource },
  ) => void;
  interruptSession: (sessionId: string) => void;
  notifyRemoteFallback: (reason: string, options?: { title?: string; skipDegrade?: boolean }) => void;
  dismissRemoteFallback: () => void;
  refreshSession: (sessionId: string) => Promise<boolean>;
  waitForRemoteWrites: () => Promise<void>;
}

/** 远端上传的附件（非本地元数据）id 列表，作为 AG-UI `forwardedProps.attachmentIds` 提交。 */
function attachmentIdsFor(attachments?: AttachmentMeta[]): string[] {
  if (!attachments || attachments.length === 0) return [];
  return attachments
    .filter((attachment) => attachment.origin !== 'local' && Boolean(attachment.id))
    .map((attachment) => attachment.id);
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
  const [activeRunMode, setActiveRunMode] = useState<'remote' | 'mock' | null>(() =>
    storedRunSource(sessionId),
  );
  // 同一页面切换会话时同步该会话已记录的实际数据源。
  useEffect(() => {
    setActiveRunMode(storedRunSource(sessionId));
  }, [sessionId]);
  const signalRef = useRef<{ cancelled: boolean; id: number } | null>(null);
  const runIdRef = useRef(0);
  const initialRefreshRef = useRef<Promise<boolean> | null>(null);
  const reattachTokenRef = useRef(0);
  const reattachNextTokenRef = useRef(0);
  const pendingLocalRunRef = useRef(false);
  const pendingSendTimerRef = useRef<number | null>(null);
  const pendingSendTokenRef = useRef(0);
  /** 首次发送尚未启动前快速连发的后续提示：等首轮运行结束后依次启动，避免首条消息没有对应运行。 */
  const deferredPromptsRef = useRef<Array<{ prompt: string; attachments: AttachmentMeta[] }>>([]);
  const messagesRef = useRef(messages);
  messagesRef.current = messages;
  const tasksRef = useRef(tasks);
  useEffect(() => {
    tasksRef.current = tasks;
  }, [tasks]);
  const answerRef = useRef<{
    question: Clarification;
    resolve: (a: QuestionAnswer) => void;
    owner?: { cancelled: boolean; id: number };
  } | null>(null);
  /** 每个会话最近一次实际产生数据的数据源（远端后端或本地 mock 回退），按会话持久化到 localStorage。 */
  const actualSourceFor = useCallback(
    (targetSessionId: string): AgUiSource => effectiveRunSource(targetSessionId),
    [],
  );
  const rememberSource = useCallback((targetSessionId: string, source: AgUiSource) => {
    persistRunSource(targetSessionId, source);
  }, []);
  const cancelPendingSend = useCallback(() => {
    pendingSendTokenRef.current += 1;
    if (pendingSendTimerRef.current !== null) {
      window.clearTimeout(pendingSendTimerRef.current);
      pendingSendTimerRef.current = null;
    }
    deferredPromptsRef.current = [];
    pendingLocalRunRef.current = false;
  }, []);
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
    // oxlint-disable-next-line react/exhaustive-deps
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
      attachmentIds: string[] = [],
    ) => {
      runIdRef.current += 1;
      const signal = { cancelled: false, id: runIdRef.current };
      // 取消上一轮仍在进行的运行，并只释放它自己的提问等待，避免旧轮污染新一轮。
      const previous = signalRef.current;
      if (previous) {
        previous.cancelled = true;
        if (answerRef.current && answerRef.current.owner === previous) {
          const pending = answerRef.current;
          answerRef.current = null;
          pending.resolve({ skip: true });
        }
      }
      signalRef.current = signal;
      setActiveRunSessionId(sessionId);
      let runSource: AgUiSource = aguiSource();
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
            attachmentIds,
            waitForAnswer: (question) =>
              new Promise<QuestionAnswer>((resolve) => {
                answerRef.current = { question, resolve, owner: signal };
              }),
            emit: (event) => applyEngineEvent(event, { source: runSource }),
            onFallback: handleBackendFallback,
            onRemoteRejected: (status: number, message: string) => {
              // 401 / 403 / 404 / 409 / 429 / 503 是业务拒绝（鉴权 / 权限 / 无会话 / 运行中 / 限流 / 服务关闭），
              // 不是「后端不可用」：只 toast 提示原因。
              toast(remoteRejectedTitle(status), { description: message });
            },
            onSource: (source) => {
              runSource = source;
              rememberSource(sessionId, source);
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
            // 启动首次发送尚未生效前被排队的连发提示（按顺序串行运行）。
            const nextPrompt = deferredPromptsRef.current.shift();
            if (nextPrompt && launchRunRef.current) {
              const existingMessages = messagesRef.current.filter(
                (m) => m.session_id === sessionId,
              ).length;
              const existingTasks = tasksRef.current.filter(
                (t) => t.session_id === sessionId,
              ).length;
              launchRunRef.current(
                nextPrompt.prompt,
                existingMessages,
                existingTasks,
                undefined,
                false,
                attachmentIdsFor(nextPrompt.attachments),
              );
            }
          }
          // 只清理本轮自己挂起的提问；旧轮结束不得清空新轮仍在等待的 answerRef。
          if (answerRef.current && answerRef.current.owner === signal) {
            const pending = answerRef.current;
            answerRef.current = null;
            pending.resolve({ skip: true });
          }
        });
    },
    [
      sessionId,
      applyEngineEvent,
      handleBackendFallback,
      waitForRemoteWrites,
      clearActiveRunSession,
      dismissRemoteFallback,
      rememberSource,
    ],
  );
  const launchRunRef = useRef<typeof launchRun | null>(null);
  useEffect(() => {
    launchRunRef.current = launchRun;
  }, [launchRun]);

  const startRun = useCallback(
    (prompt: string, attachments?: AttachmentMeta[]) => {
      const existingMessages = messages.length;
      const existingTasks = tasks.length;
      const firstUserMessage = messages.filter((m) => m.role === 'user').length <= 1;
      launchRun(
        prompt,
        existingMessages,
        existingTasks,
        undefined,
        firstUserMessage,
        attachmentIdsFor(attachments),
      );
    },
    [messages, tasks, launchRun],
  );

  // A session created from the home page (or "继续追问") arrives with `?new=1`
  // and a pending user message; start the run once, then normalize the URL.
  // 按 `${sessionId}:${locationSearch}` 记录：切换会话或 search 变化后允许再次触发，URL 归一后不重复启动。
  const handledNewKeyRef = useRef<string | null>(null);
  useEffect(() => {
    const isNew = new URLSearchParams(locationSearch).get('new') === '1';
    if (!isNew) {
      handledNewKeyRef.current = null;
      return;
    }
    const newKey = `${sessionId}:${locationSearch}`;
    if (handledNewKeyRef.current === newKey) return;
    if (!session || session.status !== 'running') return;
    let lastIndex = -1;
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      if (messages[i].role === 'user') {
        lastIndex = i;
        break;
      }
    }
    if (lastIndex === -1) return;
    const last = messages[lastIndex];
    handledNewKeyRef.current = newKey;
    const marker = newRunMarkerKey(sessionId, last);
    const hasFollowingOutput = messages
      .slice(lastIndex + 1)
      .some((m) => m.role !== 'user' || Boolean(m.run_ref) || (m.tools?.length ?? 0) > 0);
    if (!hasFollowingOutput && !wasNewRunStarted(sessionId, marker)) {
      markNewRunStarted(sessionId, marker);
      startRun(last.content, last.attachments);
    }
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
      cancelPendingSend();
      if (signalRef.current) {
        signalRef.current.cancelled = true;
        signalRef.current = null;
        // 按本轮实际数据源判断：mock 回退的本地运行在离开时需要本地收尾，真正远端运行则继续在后台跑。
        if (actualSourceFor(sessionId) === 'mock') {
          interruptSession(sessionId);
        }
      }
      clearActiveRunSession(sessionId);
    };
  }, [sessionId, interruptSession, clearActiveRunSession, cancelPendingSend, actualSourceFor]);

  const sessionStatus = session?.status;
  const sessionRecordId = session?.id;

  // Settle a local mock session that got stuck in "running" without an active loop (e.g. restored data).
  useEffect(() => {
    if (actualSourceFor(sessionId) === 'remote') return;
    if (sessionStatus !== 'running' || signalRef.current) return;
    const isNew = new URLSearchParams(locationSearch).get('new') === '1';
    if (isNew) return;
    const t = window.setTimeout(() => {
      if (!signalRef.current) interruptSession(sessionId);
    }, 400);
    return () => window.clearTimeout(t);
  }, [sessionStatus, sessionId, locationSearch, interruptSession, actualSourceFor]);

  // Remote refresh / revisit: reattach to the still-running backend loop instead of interrupting it.
  useEffect(() => {
    if (sessionStatus !== 'running' || sessionRecordId !== sessionId) return;
    if (signalRef.current || reattachTokenRef.current !== 0 || pendingLocalRunRef.current) return;
    if (actualSourceFor(sessionId) !== 'remote') return;
    const isNew = new URLSearchParams(locationSearch).get('new') === '1';
    if (isNew) return;

    const token = (reattachNextTokenRef.current += 1);
    reattachTokenRef.current = token;
    runIdRef.current += 1;
    const signal = { cancelled: false, id: runIdRef.current };
    signalRef.current = signal;
    setActiveRunSessionId(sessionId);
    // 重连走远端流式接口，本轮实际数据源固定为 remote。
    rememberSource(sessionId, 'remote');
    setActiveRunMode('remote');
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
        const sessionMessages = messagesRef.current.filter((m) => m.session_id === sessionId);
        try {
          const result = await attachAgUiSession({
            sessionId,
            existingMessageCount: sessionMessages.length,
            existingMessages: sessionMessages,
            after: cursor?.index,
            afterRunId: cursor?.runId,
            emit: (event) => {
              if (event.type === 'stream_cursor') {
                // 只有游标真正前进或切换到新 run 才算连接取得进展，避免每次重放从头游标导致无限重连。
                const advanced =
                  !cursor || event.index > cursor.index || event.run_id !== cursor.runId;
                cursor = { index: event.index, runId: event.run_id };
                if (advanced) {
                  attempt = 0;
                  warned = false;
                }
                return;
              }
              if (event.type === 'replay_complete') {
                replaying = false;
                return;
              }
              // 仅实时事件代表连接持续恢复；重放阶段的重复事件不重置退避计数。
              if (!replaying) {
                attempt = 0;
                warned = false;
              }
              applyEngineEvent(event, { silent: replaying, source: 'remote' });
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
          } else if (
            err instanceof RemoteHttpError &&
            (err.status === 401 || err.status === 429 || err.status === 503)
          ) {
            const message = remoteRejectedMessage(err.status);
            if (err.status === 401) {
              notifyRemoteFallback(message, {
                title: remoteRejectedTitle(401),
                skipDegrade: true,
              });
            } else {
              toast(remoteRejectedTitle(err.status), { description: message });
            }
            applyEngineEvent({ type: 'error', message, session_id: sessionId });
            return;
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
    notifyRemoteFallback,
    clearActiveRunSession,
    actualSourceFor,
    rememberSource,
  ]);

  const sendPrompt = useCallback(
    (raw: string, attachments?: AttachmentMeta[]): boolean => {
      const clean = raw.trim();
      if (!clean || !session) return false;
      addUserMessage(sessionId, clean, attachments);
      // 首次发送尚未启动前的快速连发：入队等待首轮运行结束后按序启动，保留首条消息对应的运行。
      if (pendingSendTimerRef.current !== null) {
        deferredPromptsRef.current.push({ prompt: clean, attachments: attachments ?? [] });
        return true;
      }
      const firstUserMessage = !messages.some((m) => m.role === 'user');
      const token = (pendingSendTokenRef.current += 1);
      pendingLocalRunRef.current = true;
      // Wait for the user message to land in the store before measuring offsets.
      pendingSendTimerRef.current = window.setTimeout(() => {
        if (pendingSendTokenRef.current !== token) return;
        pendingSendTimerRef.current = null;
        // 连续发送时 store 里可能已有不止一条新消息：以最新消息数为准，避免 seq 偏移。
        const refCount = messagesRef.current.filter((m) => m.session_id === sessionId).length;
        const existingMessages = Math.max(refCount, messages.length + 1);
        const existingTasks = tasks.length;
        try {
          launchRun(
            clean,
            existingMessages,
            existingTasks,
            undefined,
            firstUserMessage,
            attachmentIdsFor(attachments),
          );
        } finally {
          // 只有仍属于本次发送时才重置 pending 标记，避免旧 timer 清理掉新一次发送的状态。
          if (pendingSendTokenRef.current === token) {
            pendingLocalRunRef.current = false;
          }
        }
      }, 0);
      return true;
    },
    [sessionId, session, messages, tasks, addUserMessage, launchRun],
  );

  // Queued messages are sent one at a time as soon as the active run finishes.
  const drainingRef = useRef(false);
  const drainingTimerRef = useRef<number | null>(null);
  useEffect(() => {
    if (running || drainingRef.current) return;
    const next = queued[0];
    if (!next || waitingQuestion) return;
    drainingRef.current = true;
    const started = sendPrompt(next.content, next.attachments);
    if (started) {
      // 确认消息已被接受并开始启动后再出队，避免会话未水合/已删除时静默丢失。
      removeQueued(next.id);
      drainingTimerRef.current = window.setTimeout(() => {
        drainingTimerRef.current = null;
        drainingRef.current = false;
      }, 50);
    } else {
      // 启动失败时保留队列（不调用 removeQueued），等待会话恢复后重试并提示用户。
      drainingRef.current = false;
      toast('队列消息发送失败', {
        description: '会话尚未就绪或已被删除，消息已保留在队列中。',
      });
    }
  }, [running, queued, waitingQuestion, removeQueued, sendPrompt]);
  useEffect(
    () => () => {
      if (drainingTimerRef.current !== null) {
        window.clearTimeout(drainingTimerRef.current);
        drainingTimerRef.current = null;
      }
    },
    [],
  );

  const handleAnswerQuestion = useCallback(
    (messageId: string, answer: QuestionAnswer) => {
      // 按本轮实际数据源判断：远端端点配置存在但本轮已回退 mock 时，提问由本地 answerRef 持有。
      if (actualSourceFor(sessionId) === 'remote') {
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
    },
    [actualSourceFor, sessionId],
  );

  /** Continues the interrupted run from the first unfinished step (mock), or restarts the round (remote). */
  const handleResume = useCallback(() => {
    if (running || !latestRunKey || !lastUserMessage) return;
    // 远端 AG-UI 端点没有续跑语义：按「重新发起本轮」处理，直接发起新的一轮。
    if (actualSourceFor(sessionId) === 'remote') {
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
  }, [
    running,
    latestRunKey,
    lastUserMessage,
    actualSourceFor,
    sessionId,
    messages,
    tasks,
    steps,
    files,
    launchRun,
  ]);

  const handleStop = useCallback(async () => {
    // 捕获停止前的运行；等待远端中断期间若已启动新运行，不得误清新运行的 signal / answer。
    const capturedSignal = signalRef.current;
    // 仅真实远端运行需要通知后端中断；mock 回退的运行没有远端任务，直接本地收尾。
    if (actualSourceFor(sessionId) === 'remote') {
      try {
        // 等待后端中断结果：失败时保留本地监听与运行态（后端可能仍在继续），仅提示失败。
        await interruptSessionRemote(sessionId);
      } catch (err) {
        toast('停止会话失败', {
          description: err instanceof Error ? err.message : String(err),
        });
        return;
      }
    }
    // 等待期间新运行已接管：保持新运行不受影响。
    if (signalRef.current !== capturedSignal) return;
    const pending = answerRef.current;
    if (pending && (pending.owner === undefined || pending.owner === capturedSignal)) {
      answerRef.current = null;
      pending.resolve({ skip: true });
    }
    cancelPendingSend();
    if (capturedSignal) {
      capturedSignal.cancelled = true;
      if (signalRef.current === capturedSignal) signalRef.current = null;
    }
    clearActiveRunSession(sessionId);
    interruptSession(sessionId);
  }, [
    actualSourceFor,
    sessionId,
    cancelPendingSend,
    clearActiveRunSession,
    interruptSession,
  ]);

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
