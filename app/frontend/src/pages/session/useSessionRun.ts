import { useCallback, useEffect, useRef, useState } from 'react';
import type { NavigateFunction } from 'react-router-dom';
import type {
  AttachmentMeta,
  EngineEvent,
  FileArtifact,
  Message,
  ProcessStep,
  QueuedMessage,
  Session,
  Task,
} from '@/lib/types';
import type { DemoResumeState } from '@/lib/demoEngine';
import { aguiSource, runAgUiSession, type AgUiSource } from '@/lib/aguiClient';
import { interruptSessionRemote } from '@/lib/remoteData';
import { remoteRejectionNotice } from '@/lib/remoteErrorPolicy';
import { toast } from '@/components/ui/sonner';

import { effectiveRunSource, persistRunSource, storedRunSource } from '@/lib/runSource';
import { markNewRunStarted, newRunMarkerKey, wasNewRunStarted } from './newRunMarker';
import { useReattachRun, type RunSignal } from './useReattachRun';
import { useRunAnswer } from './useRunAnswer';
import { usePromptQueue, type SendPromptOptions } from './usePromptQueue';

export type { SendPromptOptions };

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
  /** 远端恢复代数：变化时重新拉取会话详情，避免启动降级后数据长期陈旧。 */
  recoveryGeneration?: number;
  /** 远端已有会话「继续追问」的待发送提示：先完成远端水合再写入消息并启动本轮。 */
  continuePrompt?: string;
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
  recoveryGeneration = 0,
  continuePrompt,
}: UseSessionRunOptions) {
  const [activeRunMode, setActiveRunMode] = useState<'remote' | 'mock' | null>(() =>
    storedRunSource(sessionId),
  );
  // 同一页面切换会话时同步该会话已记录的实际数据源。
  useEffect(() => {
    setActiveRunMode(storedRunSource(sessionId));
  }, [sessionId]);
  const signalRef = useRef<RunSignal | null>(null);
  const runIdRef = useRef(0);
  const initialRefreshRef = useRef<Promise<boolean> | null>(null);
  const pendingLocalRunRef = useRef(false);
  const pendingSendTimerRef = useRef<number | null>(null);
  const pendingSendTokenRef = useRef(0);
  /** 首次发送尚未启动前快速连发的后续提示：等首轮运行结束后依次启动，避免首条消息没有对应运行。 */
  const deferredPromptsRef = useRef<
    Array<{ prompt: string; attachments: AttachmentMeta[]; options?: SendPromptOptions }>
  >([]);
  const messagesRef = useRef(messages);
  messagesRef.current = messages;
  // 已调用 addUserMessage 但父级 messages 尚未回传的最新增量用户消息：
  // 连续快速发送时用于可靠计算 existingMessageCount，不依赖 setTimeout 后读取可能过期的闭包。
  const optimisticMessagesRef = useRef<Message[]>([]);
  // 已回传父级 props 的乐观消息无需继续保留；在 effect 中清理，避免渲染期修改 ref。
  useEffect(() => {
    if (optimisticMessagesRef.current.length === 0) return;
    const knownIds = new Set(messages.map((m) => m.id));
    if (optimisticMessagesRef.current.some((m) => knownIds.has(m.id))) {
      optimisticMessagesRef.current = optimisticMessagesRef.current.filter(
        (m) => !knownIds.has(m.id),
      );
    }
  }, [messages]);
  /** 登记已调用 addUserMessage 但父级尚未回传的乐观消息（按 id 替换，避免重复计数）。 */
  const registerOptimisticMessage = useCallback((added: Message | null) => {
    if (!added) return;
    optimisticMessagesRef.current = [
      ...optimisticMessagesRef.current.filter((m) => m.id !== added.id),
      added,
    ];
  }, []);
  const tasksRef = useRef(tasks);
  tasksRef.current = tasks;
  const stepsRef = useRef(steps);
  stepsRef.current = steps;
  const filesRef = useRef(files);
  filesRef.current = files;
  const lastUserMessageRef = useRef(lastUserMessage);
  lastUserMessageRef.current = lastUserMessage;
  const latestRunKeyRef = useRef(latestRunKey);
  latestRunKeyRef.current = latestRunKey;
  /** 当前会话已确认消息 + 尚未回传 props 的乐观消息（按 id 去重）。 */
  const sessionMessagesSnapshot = useCallback(
    (targetSessionId: string): Message[] => {
      const known = messagesRef.current.filter((m) => m.session_id === targetSessionId);
      const knownIds = new Set(known.map((m) => m.id));
      const optimistic = optimisticMessagesRef.current.filter(
        (m) => m.session_id === targetSessionId && !knownIds.has(m.id),
      );
      return optimistic.length === 0 ? known : [...known, ...optimistic];
    },
    [],
  );
  const locationSearchRef = useRef(locationSearch);
  locationSearchRef.current = locationSearch;
  const continuePromptRef = useRef(continuePrompt);
  continuePromptRef.current = continuePrompt;
  const refreshSessionRef = useRef(refreshSession);
  refreshSessionRef.current = refreshSession;
  const initialRefreshGenRef = useRef(0);
  /** 每个会话最近一次实际产生数据的数据源（远端后端或本地 mock 回退），按会话持久化到 localStorage。 */
  const actualSourceFor = useCallback(
    (targetSessionId: string): AgUiSource => effectiveRunSource(targetSessionId),
    [],
  );
  const {
    requestAnswer,
    releaseAnswerForOwner,
    releaseAnswerForStop,
    releaseAnyAnswer,
    handleAnswerQuestion,
  } = useRunAnswer({ sessionId, actualSourceFor });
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
  // 切换会话 / 卸载时通过 generation + cancelled 丢弃过期刷新结果，避免旧会话结果写回或覆盖新会话的等待 Promise。
  useEffect(() => {
    const isNew = new URLSearchParams(locationSearchRef.current).get('new') === '1';
    // 本地新建会话（首页 / 本地继续追问）尚无远端记录，跳过刷新避免覆盖待发送消息；
    // 远端已有会话继续追问必须刷新水合历史后再追加新消息。
    if (isNew && !continuePromptRef.current) return;
    const generation = ++initialRefreshGenRef.current;
    let cancelled = false;
    const pending = Promise.resolve()
      .then(() => refreshSessionRef.current(sessionId))
      .catch(() => false)
      .then((result) => (cancelled || initialRefreshGenRef.current !== generation ? false : result));
    initialRefreshRef.current = pending;
    void pending;
    return () => {
      cancelled = true;
      if (initialRefreshRef.current === pending) initialRefreshRef.current = null;
    };
  }, [sessionId, recoveryGeneration]);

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
        releaseAnswerForOwner(previous);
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
            waitForAnswer: (question) => requestAnswer(question, signal),
            emit: (event) => applyEngineEvent(event, { source: runSource }),
            onFallback: handleBackendFallback,
            onRemoteRejected: (status: number, message: string) => {
              // 401 / 403 / 404 / 409 / 429 / 503 由统一策略归类为 auth / business（业务拒绝），
              // 不是「后端不可用」：只 toast 提示原因，保留服务端返回说明。
              const notice = remoteRejectionNotice(status, message);
              toast(notice.title, { description: notice.description });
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
              // deferred 消息延迟到真正启动运行时才写入用户消息，停止 / 切换会话取消后不会残留孤儿消息。
              const added = addUserMessage(sessionId, nextPrompt.prompt, nextPrompt.attachments);
              registerOptimisticMessage(added);
              nextPrompt.options?.onLaunch?.();
              const existingMessages = sessionMessagesSnapshot(sessionId).length;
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
          releaseAnswerForOwner(signal);
        });
    },
    [
      sessionId,
      addUserMessage,
      applyEngineEvent,
      handleBackendFallback,
      waitForRemoteWrites,
      clearActiveRunSession,
      dismissRemoteFallback,
      rememberSource,
      sessionMessagesSnapshot,
      registerOptimisticMessage,
      requestAnswer,
      releaseAnswerForOwner,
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

  // A session created from the home page (or local "继续追问") arrives with `?new=1`
  // and a pending user message; start the run once, then normalize the URL.
  // 按 `${sessionId}:${locationSearch}` 记录：切换会话或 search 变化后允许再次触发，URL 归一后不重复启动。
  const handledNewKeyRef = useRef<string | null>(null);
  useEffect(() => {
    const isNew = new URLSearchParams(locationSearch).get('new') === '1';
    if (!isNew) {
      handledNewKeyRef.current = null;
      return;
    }
    // 远端已有会话继续追问由下方专用流程在水合后启动，跳过通用 ?new=1 启动。
    if (continuePrompt) return;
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
  }, [locationSearch, session, messages, sessionId, navigate, startRun, continuePrompt]);

  const handledContinueKeyRef = useRef<string | null>(null);
  const [pendingContinue, setPendingContinue] = useState<{
    sessionId: string;
    prompt: string;
  } | null>(null);

  useEffect(() => {
    if (!continuePrompt) {
      handledContinueKeyRef.current = null;
      return;
    }
    const key = `${sessionId}:${continuePrompt}`;
    if (handledContinueKeyRef.current === key) return;
    handledContinueKeyRef.current = key;
    let cancelled = false;
    // 等待首次远端刷新完成（成功或失败）后再写入并启动，确保基于已加载历史计算 seq / firstUserMessage。
    void Promise.resolve(initialRefreshRef.current)
      .catch(() => false)
      .then(() => {
        if (cancelled) return;
        setPendingContinue({ sessionId, prompt: continuePrompt });
      });
    return () => {
      cancelled = true;
    };
  }, [continuePrompt, sessionId]);

  useEffect(() => {
    if (!pendingContinue || pendingContinue.sessionId !== sessionId || !session) return;
    const { prompt } = pendingContinue;
    const firstUserMessage = !sessionMessagesSnapshot(sessionId).some((m) => m.role === 'user');
    const added = addUserMessage(sessionId, prompt);
    registerOptimisticMessage(added);
    const existingMessages = sessionMessagesSnapshot(sessionId).length;
    const existingTasks = tasksRef.current.filter((t) => t.session_id === sessionId).length;
    setPendingContinue(null);
    launchRun(prompt, existingMessages, existingTasks, undefined, firstUserMessage);
    navigate(`/sessions/${sessionId}`, { replace: true, state: null });
  }, [
    pendingContinue,
    sessionId,
    session,
    addUserMessage,
    registerOptimisticMessage,
    sessionMessagesSnapshot,
    launchRun,
    navigate,
  ]);

  // Navigating away only detaches this page's listener; remote runs keep going in the background
  // and can be reattached on return / refresh. Local mock runs still settle their persisted state.
  useEffect(() => {
    return () => {
      releaseAnyAnswer();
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
  }, [
    sessionId,
    interruptSession,
    clearActiveRunSession,
    cancelPendingSend,
    actualSourceFor,
    releaseAnyAnswer,
  ]);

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
  useReattachRun({
    sessionId,
    sessionStatus,
    sessionRecordId,
    locationSearch,
    signalRef,
    runIdRef,
    pendingLocalRunRef,
    messagesRef,
    initialRefreshRef,
    setActiveRunSessionId,
    clearActiveRunSession,
    actualSourceFor,
    rememberSource,
    setActiveRunMode,
    applyEngineEvent,
    refreshSession,
    interruptSession,
    notifyRemoteFallback,
  });

  const sendPrompt = useCallback(
    (raw: string, attachments?: AttachmentMeta[], options?: SendPromptOptions): boolean => {
      const clean = raw.trim();
      if (!clean || !session) return false;
      // 首次发送尚未启动前的快速连发：入队等待首轮运行结束后按序启动，保留首条消息对应的运行。
      // deferred 消息此时不写入用户消息，真正启动运行时再插入，避免停止 / 切换会话后残留孤儿消息。
      if (pendingSendTimerRef.current !== null) {
        deferredPromptsRef.current.push({ prompt: clean, attachments: attachments ?? [], options });
        return true;
      }
      // 首次用户消息判定基于调用前的最新已知消息（含尚未回传 props 的乐观消息）。
      const firstUserMessage = !sessionMessagesSnapshot(sessionId).some((m) => m.role === 'user');
      const token = (pendingSendTokenRef.current += 1);
      pendingLocalRunRef.current = true;
      // 延迟到本轮事件循环末统一测量，避免同一 tick 连发时状态还未落库；
      // 计数来自 ref（已确认消息 + 乐观消息），不再使用闭包里的 messages.length 估算。
      pendingSendTimerRef.current = window.setTimeout(() => {
        if (pendingSendTokenRef.current !== token) return;
        pendingSendTimerRef.current = null;
        const added = addUserMessage(sessionId, clean, attachments);
        registerOptimisticMessage(added);
        // 消息已真正写入并即将启动本轮：通知调用方（如队列出队）确认。
        options?.onLaunch?.();
        const existingMessages = sessionMessagesSnapshot(sessionId).length;
        const existingTasks = tasksRef.current.filter(
          (t) => t.session_id === sessionId,
        ).length;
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
    [sessionId, session, addUserMessage, launchRun, sessionMessagesSnapshot, registerOptimisticMessage],
  );

  // Queued messages are sent one at a time as soon as the active run finishes.
  usePromptQueue({
    sessionId,
    running,
    queued,
    waitingQuestion,
    sendPrompt,
    removeQueued,
  });

  /** Continues the interrupted run from the first unfinished step (mock), or restarts the round (remote). */
  const handleResume = useCallback(() => {
    const latestKey = latestRunKeyRef.current;
    const lastUser = lastUserMessageRef.current;
    if (running || !latestKey || !lastUser) return;
    // 通过 ref 读取当前消息 / 任务 / 步骤 / 文件，保持回调引用稳定（流式 delta 不重建 SessionComposer props）。
    const currentMessages = messagesRef.current;
    const currentTasks = tasksRef.current;
    const currentSteps = stepsRef.current;
    const currentFiles = filesRef.current;
    // 远端 AG-UI 端点没有续跑语义：按「重新发起本轮」处理，直接发起新的一轮。
    if (actualSourceFor(sessionId) === 'remote') {
      launchRun(
        lastUser.content,
        currentMessages.length,
        currentTasks.length,
        undefined,
        false,
        attachmentIdsFor(lastUser.attachments),
      );
      return;
    }
    const runTaskPrefix = `tsk_${latestKey}_`;
    const runTasks = currentTasks.filter((t) => t.id.startsWith(runTaskPrefix));
    const runTaskIds = new Set(runTasks.map((t) => t.id));
    const resume: DemoResumeState = {
      runId: latestKey,
      steps: currentSteps,
      tasks: runTasks,
      files: currentFiles.filter((f) => f.task_id && runTaskIds.has(f.task_id)),
    };
    const existingMessages = currentMessages.length;
    const existingTasks = currentTasks.filter((t) => !t.id.startsWith(runTaskPrefix)).length;
    launchRun(lastUser.content, existingMessages, existingTasks, resume);
  }, [running, actualSourceFor, sessionId, launchRun]);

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
    releaseAnswerForStop(capturedSignal);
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
    releaseAnswerForStop,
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
