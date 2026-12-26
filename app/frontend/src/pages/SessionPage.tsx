import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useLocation, useNavigate, useParams } from 'react-router-dom';
import {
  ArrowLeft,
  ChevronDown,
  Download,
  Eye,
  FileJson,
  FileText,
  FolderKanban,
  Loader2,
  MessageSquareText,
  PanelRightClose,
  PanelRightOpen,
  Play,
  SquareTerminal,
} from 'lucide-react';
import { AppShell } from '@/components/layout/AppShell';
import { ChatTimeline } from '@/components/chat/ChatTimeline';
import { Composer } from '@/components/chat/Composer';
import { QueueBar } from '@/components/chat/QueueBar';
import { InfoPanel, type PanelTab } from '@/components/panel/InfoPanel';
import { CodePanel, type CodeTab } from '@/components/panel/CodePanel';
import { SandboxDock, type DockTab } from '@/components/panel/SandboxDock';
import { useComingSoon } from '@/components/common/ComingSoon';
import { useWorkspace } from '@/lib/workspace';
import type {
  Clarification,
  FileArtifact,
  Message,
  ProcessStep,
  QuestionAnswer,
  ToolCall,
} from '@/lib/types';
import { AGENT_MAP, agentDisplayName } from '@/lib/agents';
import { formatTime } from '@/lib/format';
import { runKeyOfStep, type DemoResumeState } from '@/lib/demoEngine';
import { hasUnfinishedSteps } from '@/lib/sessionSteps';
import { RemoteHttpError, aguiSource, attachAgUiSession, runAgUiSession } from '@/lib/aguiClient';
import {
  composeRunCommand,
  defaultRunCommand,
  runArtifact,
  runTerminalCommand,
} from '@/lib/sandboxClient';
import { answerQuestion, interruptSessionRemote } from '@/lib/remoteData';
import { cn } from '@/lib/utils';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { toast } from '@/components/ui/sonner';
import {
  buildSessionExport,
  downloadText,
  sessionExportFilename,
  type SessionExportFormat,
} from '@/lib/sessionExport';

const MAX_ATTACH_ATTEMPTS = 5;

/** A non-file tab in the code panel (tool-call detail or process-step detail); derived live from state. */
type DetailRef =
  | { id: string; kind: 'tool'; messageId: string; toolId: string }
  | { id: string; kind: 'step'; stepId: string };

/** Detail document for a tool call (regenerated from state, so status updates are reflected live). */
function toolDetailText(message: Message, tool: ToolCall): string {
  const lines = [
    `// 工具调用详情 · ${tool.name}`,
    `// 动作：${tool.action} ${tool.target}`,
    `// 发起：${agentDisplayName(message.agent_id ?? 'lead')} · ${formatTime(tool.started_at)}`,
    `// 状态：${tool.status === 'running' ? '执行中' : tool.status === 'error' ? '失败' : '完成'}`,
    tool.note ? `// 说明：${tool.note}` : '',
    '',
    '// 入参',
    tool.input ?? '{}',
    '',
    '// 结果',
    tool.output ?? (tool.status === 'running' ? '等待返回…' : '已完成'),
  ];
  return lines.filter((l) => l !== '').join('\n');
}

/** Detail document for a process step, including the live messages of its run. */
function stepDetailText(step: ProcessStep, runMessages: Message[]): string {
  const statusLabel = step.status === 'done' ? '已完成' : step.status === 'in_progress' ? '进行中' : '待处理';
  const agent = AGENT_MAP[step.agent_id];
  const parts: string[] = [
    `# 步骤详情 · ${step.seq}. ${step.title}`,
    '',
    `- 负责：${agent ? `${agent.name}${agent.personName ? ` ${agent.personName}` : ''}` : step.agent_id}`,
    `- 状态：${statusLabel}`,
    `- 更新时间：${formatTime(step.updated_at)}`,
    `- 说明：${step.detail}`,
  ];
  const live = runMessages.filter((m) => m.content.trim() && m.kind !== 'question' && m.kind !== 'assignment');
  if (live.length > 0) {
    parts.push('', '---', '', '## 相关交互');
    for (const m of live) {
      parts.push('', `**${agentDisplayName(m.agent_id ?? 'lead')}** · ${formatTime(m.created_at)}`, '', m.content.trim());
    }
  }
  return parts.join('\n');
}

export default function SessionPage() {
  const { sessionId = '' } = useParams();
  const location = useLocation();
  const navigate = useNavigate();
  const {
    state,
    addUserMessage,
    enqueueMessage,
    removeQueued,
    applyEngineEvent,
    interruptSession,
    setActiveSession,
    setActiveProject,
    openFile,
    closeEditor,
    closeFileTab,
    setActiveFile,
    clearTerminal,
    notifyRemoteFallback,
    dismissRemoteFallback,
    remoteFallback,
    refreshSession,
    waitForRemoteWrites,
    remoteLoading,
    listFileVersions,
    getFileVersion,
    rollbackFileVersion,
  } = useWorkspace();
  const { openComingSoon } = useComingSoon();

  const [draft, setDraft] = useState('');
  const [activeRunMode, setActiveRunMode] = useState<'remote' | 'mock' | null>(null);
  const [tab, setTab] = useState<PanelTab>('process');
  const [activeTaskId, setActiveTaskId] = useState<string | null>(null);
  const [panelOpen, setPanelOpen] = useState(true);
  const [mobilePanel, setMobilePanel] = useState<PanelTab | null>(null);
  const [detailRefs, setDetailRefs] = useState<DetailRef[]>([]);
  const [activeDetailId, setActiveDetailId] = useState<string | null>(null);
  /** Bottom sandbox dock: run output / terminal; `null` when collapsed. */
  const [dockTab, setDockTab] = useState<DockTab | null>(null);
  /** True while the dock fills the content area (terminal fullscreen mode, Esc exits). */
  const [dockFullscreen, setDockFullscreen] = useState(false);
  const [runBusy, setRunBusy] = useState(false);
  const [runArgs, setRunArgs] = useState('');
  const [runCommandMode, setRunCommandMode] = useState<'args' | 'command'>('args');
  const [runCustomCommand, setRunCustomCommand] = useState('');
  const [terminalBusy, setTerminalBusy] = useState(false);
  const runSignalRef = useRef<{ cancelled: boolean } | null>(null);
  const terminalSignalRef = useRef<{ cancelled: boolean } | null>(null);

  const signalRef = useRef<{ cancelled: boolean } | null>(null);
  const initialRefreshRef = useRef<Promise<boolean> | null>(null);
  const reattachTokenRef = useRef(0);
  const reattachNextTokenRef = useRef(0);
  const pendingLocalRunRef = useRef(false);
  const pendingSendTimerRef = useRef<number | null>(null);
  const messagesRef = useRef(state.messages);
  messagesRef.current = state.messages;
  const answerRef = useRef<{ question: Clarification; resolve: (a: QuestionAnswer) => void } | null>(
    null,
  );
  /** Session that currently owns this page's active local run or reattach listener. */
  const [activeRunSessionId, setActiveRunSessionId] = useState<string | null>(null);
  const clearActiveRunSession = useCallback((targetSessionId: string) => {
    setActiveRunSessionId((cur) => (cur === targetSessionId ? null : cur));
  }, []);

  const session = state.sessions.find((s) => s.id === sessionId);
  const project = state.projects.find((p) => p.id === session?.project_id);

  const messages = useMemo(
    () =>
      state.messages
        .filter((m) => m.session_id === sessionId)
        .sort((a, b) => a.seq - b.seq),
    [state.messages, sessionId],
  );
  const tasks = useMemo(
    () =>
      state.tasks
        .filter((t) => t.session_id === sessionId)
        .sort((a, b) => a.seq - b.seq),
    [state.tasks, sessionId],
  );
  const files = useMemo(
    () =>
      state.files
        .filter((f) => f.session_id === sessionId)
        .sort((a, b) => (a.created_at > b.created_at ? 1 : -1)),
    [state.files, sessionId],
  );
  const queued = useMemo(
    () => state.queued.filter((q) => q.session_id === sessionId),
    [state.queued, sessionId],
  );
  const steps = useMemo(() => {
    const list = state.steps.filter((s) => s.session_id === sessionId);
    if (list.length === 0) return [];
    // Each run owns a set of five steps whose ids share the `stp_<runId>` prefix.
    // Pick the most recently updated run and show it in sequence order.
    const groups = new Map<string, ProcessStep[]>();
    for (const s of list) {
      const runKey = s.id.slice(0, s.id.lastIndexOf('_'));
      const group = groups.get(runKey);
      if (group) group.push(s);
      else groups.set(runKey, [s]);
    }
    let latest: ProcessStep[] = [];
    let latestTs = '';
    for (const group of groups.values()) {
      const ts = group.reduce((max, s) => (s.updated_at > max ? s.updated_at : max), '');
      if (ts >= latestTs) {
        latestTs = ts;
        latest = group;
      }
    }
    return latest.sort((a, b) => a.seq - b.seq);
  }, [state.steps, sessionId]);

  const latestRunKey = steps.length ? runKeyOfStep(steps[0]) : null;
  const running = session?.status === 'running' || activeRunSessionId === sessionId;
  /** 上一轮被停止仍有未完成步骤；若之后已有完成的主控回复（后续追问轮），旧步骤不再算作当前中断。 */
  const unfinishedSteps = hasUnfinishedSteps(steps, messages, running);
  const waitingQuestion = messages.find(
    (m) => m.kind === 'question' && m.question?.status === 'waiting',
  );
  const lastUserMessage = useMemo(
    () => [...messages].reverse().find((m) => m.role === 'user'),
    [messages],
  );

  useEffect(() => {
    setActiveSession(sessionId);
    if (session) setActiveProject(session.project_id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId]);

  // 远端模式：进入会话（或刷新页面）时，从后端拉取该会话的消息 / 任务 / 文件 / 步骤 / 运行记录。
  // `?new=1` 表示刚创建、等待发起首轮协作，此时后端尚无记录，跳过以免覆盖待发送的用户消息。
  useEffect(() => {
    const isNew = new URLSearchParams(location.search).get('new') === '1';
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
      const existingMessages = state.messages.filter((m) => m.session_id === sessionId).length;
      const existingTasks = state.tasks.filter((t) => t.session_id === sessionId).length;
      const firstUserMessage =
        state.messages.filter((m) => m.session_id === sessionId && m.role === 'user').length <= 1;
      launchRun(prompt, existingMessages, existingTasks, undefined, firstUserMessage);
    },
    [sessionId, state.messages, state.tasks, launchRun],
  );

  // A session created from the home page (or "继续追问") arrives with `?new=1`
  // and a pending user message; start the run once, then normalize the URL.
  const handledNewRef = useRef(false);
  useEffect(() => {
    if (handledNewRef.current) return;
    const isNew = new URLSearchParams(location.search).get('new') === '1';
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
  }, [location.search, session, messages, sessionId, navigate, startRun]);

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
      if (runSignalRef.current) {
        runSignalRef.current.cancelled = true;
        runSignalRef.current = null;
      }
      if (terminalSignalRef.current) {
        terminalSignalRef.current.cancelled = true;
        terminalSignalRef.current = null;
      }
      clearActiveRunSession(sessionId);
    };
  }, [sessionId, interruptSession, clearActiveRunSession]);

  // Esc leaves terminal fullscreen without closing the dock.
  useEffect(() => {
    if (!dockFullscreen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        setDockFullscreen(false);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [dockFullscreen]);

  const sessionStatus = session?.status;
  const sessionRecordId = session?.id;

  // Settle a local mock session that got stuck in "running" without an active loop (e.g. restored data).
  useEffect(() => {
    if (aguiSource() === 'remote') return;
    if (sessionStatus !== 'running' || signalRef.current) return;
    const isNew = new URLSearchParams(location.search).get('new') === '1';
    if (isNew) return;
    const t = window.setTimeout(() => {
      if (!signalRef.current) interruptSession(sessionId);
    }, 400);
    return () => window.clearTimeout(t);
  }, [sessionStatus, sessionId, location.search, interruptSession]);

  // Remote refresh / revisit: reattach to the still-running backend loop instead of interrupting it.
  useEffect(() => {
    if (sessionStatus !== 'running' || sessionRecordId !== sessionId) return;
    if (signalRef.current || reattachTokenRef.current !== 0 || pendingLocalRunRef.current) return;
    if (aguiSource() !== 'remote') return;
    const isNew = new URLSearchParams(location.search).get('new') === '1';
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
      while (active()) {
        let replaying = true;
        const existingMessages = messagesRef.current.filter((m) => m.session_id === sessionId).length;
        try {
          const result = await attachAgUiSession({
            sessionId,
            existingMessageCount: existingMessages,
            emit: (event) => {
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
    location.search,
    applyEngineEvent,
    refreshSession,
    interruptSession,
    clearActiveRunSession,
  ]);

  const sendPrompt = useCallback(
    (raw: string) => {
      const clean = raw.trim();
      if (!clean || !session) return;
      const firstUserMessage = !state.messages.some(
        (m) => m.session_id === sessionId && m.role === 'user',
      );
      pendingLocalRunRef.current = true;
      addUserMessage(sessionId, clean);
      if (pendingSendTimerRef.current !== null) {
        window.clearTimeout(pendingSendTimerRef.current);
      }
      // Wait for the user message to land in the store before measuring offsets.
      pendingSendTimerRef.current = window.setTimeout(() => {
        pendingSendTimerRef.current = null;
        const existingMessages =
          state.messages.filter((m) => m.session_id === sessionId).length + 1;
        const existingTasks = state.tasks.filter((t) => t.session_id === sessionId).length;
        try {
          launchRun(clean, existingMessages, existingTasks, undefined, firstUserMessage);
        } finally {
          pendingLocalRunRef.current = false;
        }
      }, 0);
    },
    [sessionId, session, state.messages, state.tasks, addUserMessage, launchRun],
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

  const handleSubmit = () => {
    const clean = draft.trim();
    if (!clean) return;
    setDraft('');
    if (running) {
      enqueueMessage(sessionId, clean);
      return;
    }
    sendPrompt(clean);
  };

  const handleQueue = () => {
    const clean = draft.trim();
    if (!clean) return;
    setDraft('');
    enqueueMessage(sessionId, clean);
  };

  const handleResend = (content: string) => {
    if (running) {
      enqueueMessage(sessionId, content);
      return;
    }
    sendPrompt(content);
  };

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

  const runs = useMemo(
    () => (state.runs ?? []).filter((r) => r.session_id === sessionId),
    [state.runs, sessionId],
  );
  const terminalLines = useMemo(
    () =>
      (state.terminal ?? []).filter((l) => !l.session_id || l.session_id === sessionId),
    [state.terminal, sessionId],
  );
  const terminalFileNames = useMemo(
    () => Array.from(new Set(files.flatMap((f) => [f.name, f.path]))),
    [files],
  );
  const latestRun = runs.length ? runs[runs.length - 1] : null;
  /** 运行参数 / 完整命令设置入口作用的目标文件：优先上次运行的文件，否则回退 Rust 产物或最后一个文件。 */
  const runTargetFile = useMemo(() => {
    if (latestRun?.file_id) {
      const hit = files.find((f) => f.id === latestRun.file_id);
      if (hit) return hit;
    }
    return files.find((f) => f.language === 'rust') ?? files[files.length - 1] ?? null;
  }, [latestRun, files]);

  /** Exports the current session (timeline, tasks, files, steps and runs) as a Markdown or JSON download. */
  const handleExport = (format: SessionExportFormat) => {
    if (!session) return;
    const content = buildSessionExport(
      {
        session,
        project,
        messages,
        tasks,
        files,
        steps,
        runs,
        exportedAt: new Date().toISOString(),
      },
      format,
    );
    const filename = sessionExportFilename(session.title, format);
    const mime = format === 'json' ? 'application/json;charset=utf-8' : 'text/markdown;charset=utf-8';
    const ok = downloadText(filename, content, mime);
    if (ok) {
      toast.success(`已导出 ${filename}`, {
        description:
          format === 'json' ? '包含完整结构化会话数据' : '包含任务清单、产出文件与完整会话记录',
      });
    } else {
      toast.error('导出失败', { description: '当前环境不支持文件下载' });
    }
  };

  /** Runs a file artifact inside the session's sandbox container (mock stream when no backend). */
  const runFile = useCallback(
    (file: FileArtifact, command?: string) => {
      const signal = { cancelled: false };
      runSignalRef.current = signal;
      setRunBusy(true);
      setMobilePanel(null);
      setDockTab('run');
      void runArtifact({
        sessionId,
        file,
        command,
        emit: applyEngineEvent,
        onFallback: handleBackendFallback,
        onRemoteRejected: (status: number, message: string) => {
          toast(status === 409 ? '会话正在运行' : '远端无此会话', { description: message });
        },
        signal,
      }).finally(() => {
        if (runSignalRef.current === signal) {
          runSignalRef.current = null;
          setRunBusy(false);
        }
      });
    },
    [sessionId, applyEngineEvent, handleBackendFallback],
  );

  /** 「运行」 button in the code panel: only deliverable files are executable. */
  const handleRunTab = useCallback(
    (tab: CodeTab) => {
      if (tab.kind && tab.kind !== 'file') return;
      const file = files.find((f) => f.id === tab.id);
      if (!file) return;
      if (file.id !== runTargetFile?.id) {
        setRunArgs('');
        setRunCustomCommand('');
      }
      runFile(file);
    },
    [files, runTargetFile, runFile],
  );

  const handleRerun = useCallback(() => {
    if (!latestRun || latestRun.status === 'running') return;
    const file = files.find((f) => f.id === latestRun.file_id) ?? runTargetFile;
    if (!file) return;
    runFile(file, latestRun.command || undefined);
  }, [latestRun, files, runTargetFile, runFile]);

  const handleRunModeChange = useCallback(
    (mode: 'args' | 'command') => {
      setRunCommandMode(mode);
      if (mode === 'command' && !runCustomCommand.trim() && runTargetFile) {
        setRunCustomCommand(defaultRunCommand(runTargetFile));
      }
    },
    [runCustomCommand, runTargetFile],
  );

  /** 按运行面板的参数 / 完整命令设置重新运行当前目标文件。 */
  const handleRunWithOptions = useCallback(() => {
    if (!runTargetFile || runBusy) return;
    if (runCommandMode === 'command' && !runCustomCommand.trim()) {
      toast('请输入完整运行命令', { description: '例如：python3 scripts/main.py data.csv' });
      return;
    }
    const command = composeRunCommand(runTargetFile, {
      args: runCommandMode === 'args' ? runArgs : undefined,
      command: runCommandMode === 'command' ? runCustomCommand : undefined,
    });
    if (Array.from(command).length > 400) {
      toast('命令过长', { description: '运行命令最多 400 个字符' });
      return;
    }
    runFile(runTargetFile, command);
  }, [runTargetFile, runBusy, runCommandMode, runArgs, runCustomCommand, runFile]);

  const handleTerminalSubmit = useCallback(
    (command: string) => {
      const signal = { cancelled: false };
      terminalSignalRef.current = signal;
      setTerminalBusy(true);
      applyEngineEvent({
        type: 'terminal_output',
        session_id: sessionId,
        stream: 'input',
        delta: `$ ${command}\n`,
      });
      void runTerminalCommand({
        sessionId,
        command,
        files,
        emit: applyEngineEvent,
        onFallback: handleBackendFallback,
        onRemoteRejected: (status: number, message: string) => {
          toast(status === 409 ? '会话正在运行' : '远端无此会话', { description: message });
        },
        signal,
      }).finally(() => {
        if (terminalSignalRef.current === signal) {
          terminalSignalRef.current = null;
          setTerminalBusy(false);
        }
      });
    },
    [sessionId, files, applyEngineEvent, handleBackendFallback],
  );

  const openTask = (taskId: string) => {
    setActiveTaskId(taskId);
    setTab('tasks');
    setPanelOpen(true);
    // The message buttons live in the timeline, so the narrow-view dock is closed in practice;
    // keep the content area single-occupancy when the task panel takes over.
    setDockTab(null);
    setDockFullscreen(false);
    setMobilePanel('tasks');
  };

  /** Toggles the narrow-view info panel; it shares the content area with the timeline and dock. */
  const toggleMobilePanel = (key: PanelTab) => {
    const next = mobilePanel === key ? null : key;
    if (next) {
      setDockTab(null);
      setDockFullscreen(false);
    }
    setMobilePanel(next);
  };

  /** Opens a file deliverable in the code panel (persisted editor state, driven by `editor_open`). */
  const openFileInPanel = useCallback(
    (fileId: string) => {
      openFile(sessionId, fileId);
      setActiveDetailId(null);
    },
    [sessionId, openFile],
  );

  /** Opens a tool-call detail tab in the code panel; content is re-derived from live state. */
  const openToolDetail = useCallback((messageId: string, tool: ToolCall) => {
    const id = `tool:${tool.id}`;
    setDetailRefs((refs) =>
      refs.some((r) => r.id === id) ? refs : [...refs, { id, kind: 'tool', messageId, toolId: tool.id }],
    );
    setActiveDetailId(id);
  }, []);

  /** Opens a process-step detail tab in the code panel (live interactions of its run). */
  const openStepDetail = useCallback((step: ProcessStep) => {
    const id = `step:${step.id}`;
    setDetailRefs((refs) => (refs.some((r) => r.id === id) ? refs : [...refs, { id, kind: 'step', stepId: step.id }]));
    setActiveDetailId(id);
  }, []);

  const editor = state.editor && state.editor.session_id === sessionId ? state.editor : null;
  /** Code panel tabs: detail tabs (tool / step) first, then the open file tabs from editor state. */
  const codeTabs = useMemo<CodeTab[]>(() => {
    const details: CodeTab[] = [];
    for (const ref of detailRefs) {
      if (ref.kind === 'tool') {
        const msg = messages.find((m) => m.id === ref.messageId);
        const tool = msg?.tools?.find((t) => t.id === ref.toolId);
        if (!msg || !tool) continue;
        details.push({
          id: ref.id,
          name: `${tool.action} · ${tool.target || tool.name}`,
          path: `tools/${tool.name}`,
          language: 'typescript',
          content: toolDetailText(msg, tool),
          kind: 'tool',
          streaming: tool.status === 'running',
        });
      } else {
        const step = steps.find((s) => s.id === ref.stepId);
        if (!step) continue;
        const runKey = runKeyOfStep(step);
        const runMessages = messages.filter((m) => m.run_ref === runKey);
        details.push({
          id: ref.id,
          name: `${step.seq}. ${step.title}`,
          path: `steps/${step.key}`,
          language: 'markdown',
          content: stepDetailText(step, runMessages),
          kind: 'step',
          streaming: step.status === 'in_progress',
        });
      }
    }
    const opened: CodeTab[] = [];
    for (const fileId of editor?.tabs ?? []) {
      const f = files.find((x) => x.id === fileId);
      if (!f) continue;
      opened.push({
        id: f.id,
        name: f.name,
        path: f.path,
        language: f.language,
        content: f.content,
        kind: 'file',
        streaming: f.status === 'streaming',
      });
    }
    return [...opened, ...details];
  }, [detailRefs, messages, steps, files, editor]);

  const activeCodeTabId =
    (activeDetailId && codeTabs.some((t) => t.id === activeDetailId) ? activeDetailId : null) ??
    editor?.active_file_id ??
    codeTabs[0]?.id ??
    null;
  const codePanelOpen = codeTabs.length > 0;

  const selectCodeTab = (id: string) => {
    if (id.startsWith('tool:') || id.startsWith('step:')) {
      setActiveDetailId(id);
    } else {
      setActiveDetailId(null);
      setActiveFile(id);
    }
  };

  const closeCodeTab = (id: string) => {
    if (id.startsWith('tool:') || id.startsWith('step:')) {
      setDetailRefs((refs) => refs.filter((r) => r.id !== id));
      setActiveDetailId((cur) => (cur === id ? null : cur));
    } else {
      closeFileTab(id);
    }
  };

  const closeCodePanel = () => {
    setDetailRefs([]);
    setActiveDetailId(null);
    closeEditor();
  };

  if (!session) {
    if (remoteLoading) {
      return (
        <AppShell hidePlanCluster={false}>
          <div className="flex h-full min-h-[420px] flex-col items-center justify-center px-6 text-center">
            <Loader2 className="h-5 w-5 animate-spin text-ink-muted" aria-hidden />
            <p className="mt-3 text-[13.5px] text-ink-muted" role="status" aria-live="polite">
              正在从后端加载会话…
            </p>
          </div>
        </AppShell>
      );
    }
    return (
      <AppShell hidePlanCluster={false}>
        <div className="flex h-full min-h-[420px] flex-col items-center justify-center px-6 text-center">
          <div className="flex h-12 w-12 items-center justify-center rounded-2xl border border-line bg-surface">
            <MessageSquareText className="h-5 w-5 text-ink-muted" aria-hidden />
          </div>
          <h1 className="mt-4 text-[18px] font-bold text-ink">会话不存在或已被删除</h1>
          <p className="mt-1.5 max-w-[320px] text-[13px] leading-relaxed text-ink-muted">
            这条会话可能已随项目一起删除。你可以返回首页重新发起一次协作。
          </p>
          <Button
            type="button"
            onClick={() => navigate('/')}
            className="mt-5 rounded-full bg-ink px-5 text-white hover:bg-brand"
          >
            返回首页
          </Button>
        </div>
      </AppShell>
    );
  }

  const doneCount = steps.filter((s) => s.status === 'done').length;
  const currentStep = steps.find((s) => s.status === 'in_progress');

  return (
    <AppShell hidePlanCluster>
      <div className="flex h-full min-h-0 flex-col">
        <div className="flex h-full min-h-0 flex-col lg:flex-row">
          {/* Main column: header + timeline + composer */}
          <section className="flex min-h-0 min-w-0 flex-1 flex-col border-line lg:border-r">
            <header className="flex flex-wrap items-center gap-x-3 gap-y-1.5 border-b border-line px-4 py-3 sm:px-6">
              <button
                type="button"
                onClick={() => navigate('/')}
                className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-ink-muted transition-colors hover:bg-secondary hover:text-ink"
                aria-label="返回首页"
              >
                <ArrowLeft className="h-4 w-4" aria-hidden />
              </button>
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2">
                  <h1 className="truncate text-[15.5px] font-bold text-ink">{session.title}</h1>
                  {running ? (
                    <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-run/10 px-2 py-0.5 text-[11px] font-semibold text-run">
                      <Loader2 className="h-3 w-3 animate-spin" aria-hidden />
                      协作中
                    </span>
                  ) : unfinishedSteps ? (
                    <span className="inline-flex shrink-0 items-center rounded-full bg-run/10 px-2 py-0.5 text-[11px] font-semibold text-run">
                      已中断
                    </span>
                  ) : (
                    <span className="inline-flex shrink-0 items-center rounded-full bg-ok/10 px-2 py-0.5 text-[11px] font-semibold text-ok">
                      已完成
                    </span>
                  )}
                </div>
                <div className="mt-0.5 flex items-center gap-1.5 text-[12px] text-ink-muted">
                  <FolderKanban className="h-3.5 w-3.5" aria-hidden />
                  <span className="truncate">{project?.name ?? '未归属项目'}</span>
                </div>
              </div>

              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => {
                    if (dockTab === 'preview') {
                      setDockTab(null);
                      setDockFullscreen(false);
                    } else {
                      setMobilePanel(null);
                      setDockTab('preview');
                    }
                  }}
                  className={cn(
                    'inline-flex h-8 items-center gap-1.5 rounded-lg border px-2.5 text-[12.5px] font-medium transition-colors',
                    dockTab === 'preview'
                      ? 'border-ink bg-ink text-white'
                      : 'border-line bg-surface text-ink-muted hover:text-ink',
                  )}
                  aria-label="打开预览"
                  aria-pressed={dockTab === 'preview'}
                >
                  <Eye className="h-3.5 w-3.5" aria-hidden />
                  <span className="hidden sm:inline">预览</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    if (dockTab === 'terminal') {
                      setDockTab(null);
                    } else {
                      setMobilePanel(null);
                      setDockTab('terminal');
                    }
                  }}
                  className={cn(
                    'inline-flex h-8 items-center gap-1.5 rounded-lg border px-2.5 text-[12.5px] font-medium transition-colors',
                    dockTab === 'terminal'
                      ? 'border-ink bg-ink text-white'
                      : 'border-line bg-surface text-ink-muted hover:text-ink',
                  )}
                  aria-label="打开终端"
                  aria-pressed={dockTab === 'terminal'}
                >
                  <SquareTerminal className="h-3.5 w-3.5" aria-hidden />
                  <span className="hidden sm:inline">终端</span>
                </button>
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <button
                      type="button"
                      aria-label="导出会话"
                      className="hidden h-8 items-center gap-1.5 rounded-lg border border-line bg-surface px-2.5 text-[12.5px] font-medium text-ink-muted transition-colors hover:text-ink sm:inline-flex"
                    >
                      <Download className="h-3.5 w-3.5" aria-hidden />
                      导出
                      <ChevronDown className="h-3 w-3 text-ink-muted" aria-hidden />
                    </button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end" className="w-60 rounded-xl border-line bg-surface">
                    <DropdownMenuLabel className="text-[11.5px] font-medium text-ink-muted">
                      导出协作记录
                    </DropdownMenuLabel>
                    <DropdownMenuItem
                      className="gap-2 text-[13px] focus:bg-secondary"
                      onSelect={() => handleExport('markdown')}
                    >
                      <FileText className="h-3.5 w-3.5 text-brand" aria-hidden />
                      <div className="flex flex-col">
                        <span className="font-semibold text-ink">导出为 Markdown</span>
                        <span className="text-[11.5px] text-ink-muted">含任务、文件与会话记录，便于阅读归档</span>
                      </div>
                    </DropdownMenuItem>
                    <DropdownMenuItem
                      className="gap-2 text-[13px] focus:bg-secondary"
                      onSelect={() => handleExport('json')}
                    >
                      <FileJson className="h-3.5 w-3.5 text-brand" aria-hidden />
                      <div className="flex flex-col">
                        <span className="font-semibold text-ink">导出为 JSON</span>
                        <span className="text-[11.5px] text-ink-muted">完整结构化数据，便于迁移或其他工具消费</span>
                      </div>
                    </DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>
                <button
                  type="button"
                  onClick={() => setPanelOpen((v) => !v)}
                  className="hidden h-8 w-8 items-center justify-center rounded-lg border border-line bg-surface text-ink-muted transition-colors hover:text-ink xl:flex"
                  aria-label={panelOpen ? '收起信息面板' : '展开信息面板'}
                >
                  {panelOpen ? (
                    <PanelRightClose className="h-4 w-4" aria-hidden />
                  ) : (
                    <PanelRightOpen className="h-4 w-4" aria-hidden />
                  )}
                </button>
              </div>

              {/* Narrow-view panel switch: the single switcher for the info panel below xl */}
              <div
                className="flex w-full items-center gap-1.5 overflow-x-auto pb-0.5 xl:hidden"
                role="group"
                aria-label="信息面板切换"
              >
                <span className="inline-flex shrink-0 items-center gap-1.5 rounded-full bg-secondary px-2.5 py-1 text-[11.5px] font-semibold text-ink">
                  {currentStep ? (
                    <>
                      <Loader2 className="h-3 w-3 animate-spin text-run" aria-hidden />
                      {currentStep.title}
                    </>
                  ) : (
                    <>进度 {doneCount}/{steps.length || 5}</>
                  )}
                </span>
                {(['process', 'tasks', 'files'] as PanelTab[]).map((k) => (
                  <button
                    key={k}
                    type="button"
                    onClick={() => toggleMobilePanel(k)}
                    className={cn(
                      'inline-flex h-7 shrink-0 items-center rounded-full border px-3 text-[12px] font-semibold transition-colors',
                      mobilePanel === k
                        ? 'border-ink bg-ink text-white'
                        : 'border-line bg-surface text-ink-muted',
                    )}
                    aria-expanded={mobilePanel === k}
                    aria-controls="session-mobile-info"
                  >
                    {k === 'process'
                      ? `过程 ${steps.length}`
                      : k === 'tasks'
                        ? `任务 ${tasks.length}`
                        : `文件 ${files.length}`}
                  </button>
                ))}
              </div>
            </header>

            <div className={cn('min-h-0 flex-1', dockTab && 'hidden', mobilePanel && 'max-xl:hidden')}>
              <ChatTimeline
                messages={messages}
                steps={state.steps.filter((s) => s.session_id === sessionId)}
                activeRunKey={latestRunKey}
                running={running}
                onOpenTask={openTask}
                onResend={handleResend}
                onOpenTool={openToolDetail}
                onAnswerQuestion={handleAnswerQuestion}
              />
            </div>

            {/* Narrow-view info panel: fills the content area between header and composer */}
            {mobilePanel && (
              <div
                id="session-mobile-info"
                data-testid="mobile-info-panel"
                className="flex min-h-0 flex-1 flex-col overflow-hidden border-b border-line bg-canvas xl:hidden"
              >
                <InfoPanel
                  session={session}
                  steps={steps}
                  tasks={tasks}
                  files={files}
                  tab={mobilePanel}
                  onTabChange={toggleMobilePanel}
                  hideTabs
                  activeTaskId={activeTaskId}
                  onSelectTask={setActiveTaskId}
                  onOpenFile={openFileInPanel}
                  onOpenStep={openStepDetail}
                />
              </div>
            )}

            {dockTab && (
              <SandboxDock
                tab={dockTab}
                onTabChange={setDockTab}
                onClose={() => {
                  setDockFullscreen(false);
                  setDockTab(null);
                }}
                sessionId={sessionId}
                runs={runs}
                fileNameForRun={(run) => files.find((f) => f.id === run?.file_id)?.name}
                runBusy={runBusy}
                onRerun={handleRerun}
                runControls={{
                  defaultCommand: runTargetFile ? defaultRunCommand(runTargetFile) : undefined,
                  mode: runCommandMode,
                  onModeChange: handleRunModeChange,
                  args: runArgs,
                  onArgsChange: setRunArgs,
                  command: runCustomCommand,
                  onCommandChange: setRunCustomCommand,
                  onRun: handleRunWithOptions,
                }}
                terminalLines={terminalLines}
                terminalBusy={terminalBusy}
                terminalFileNames={terminalFileNames}
                onTerminalSubmit={handleTerminalSubmit}
                onTerminalClear={() => clearTerminal(sessionId)}
                fullscreen={dockFullscreen}
                onToggleFullscreen={() => setDockFullscreen((v) => !v)}
              />
            )}

            <div className="shrink-0 border-t border-line bg-canvas px-4 pb-4 pt-3 sm:px-6">
              <div className="mx-auto w-full max-w-[760px]">
                <QueueBar items={queued} onRemove={removeQueued} />
                {unfinishedSteps && !waitingQuestion && (
                  <div className="mb-2.5 flex flex-wrap items-center gap-2 rounded-xl border border-run/25 bg-run/[0.05] px-3 py-2">
                    <span className="min-w-0 flex-1 text-[12.5px] leading-relaxed text-ink">
                      {aguiSource() === 'remote'
                        ? `本轮协作已中断，还有 ${steps.length - doneCount} 个步骤未完成。`
                        : `上次协作已中断，还有 ${steps.length - doneCount} 个步骤未完成。`}
                    </span>
                    <button
                      type="button"
                      onClick={handleResume}
                      className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-full bg-ink px-3.5 text-[12.5px] font-semibold text-white transition-colors hover:bg-brand"
                    >
                      <Play className="h-3.5 w-3.5 fill-current" aria-hidden />
                      {aguiSource() === 'remote' ? '重新发起本轮' : '继续任务'}
                    </button>
                  </div>
                )}
                <Composer
                  compact
                  value={draft}
                  onChange={setDraft}
                  onSubmit={handleSubmit}
                  onStop={handleStop}
                  running={running}
                  queueMode={running}
                  onQueue={handleQueue}
                  onAttach={() => openComingSoon('attach')}
                  onVoice={() => openComingSoon('tools')}
                  onSingleAgent={() => openComingSoon('single-agent')}
                />
                <p className="mt-2 text-center text-[11.5px] text-ink-muted">
                  {running
                    ? '按 Return 将消息加入队列 · 本轮协作结束后自动发送'
                    : `Enter 发送 · Shift + Enter 换行 · ${
                        remoteFallback
                          ? '后端不可用，回复由本地演示脚本生成（演示结果）'
                          : activeRunMode === 'mock'
                            ? '回复由内置演示脚本生成（演示结果）'
                            : aguiSource() === 'remote'
                              ? '回复由已连接后端生成'
                              : '回复由内置演示脚本生成'
                      }`}
                </p>
              </div>
            </div>
          </section>

          {/* Right panel: process / tasks / files (yields to the code panel below 2xl) */}
          {panelOpen && (
            <aside
              className={cn(
                'hidden w-[352px] shrink-0 flex-col bg-canvas',
                codePanelOpen ? '2xl:flex' : 'xl:flex',
              )}
              aria-label="协作信息面板"
            >
              <InfoPanel
                session={session}
                steps={steps}
                tasks={tasks}
                files={files}
                tab={tab}
                onTabChange={setTab}
                activeTaskId={activeTaskId}
                onSelectTask={(id) => setActiveTaskId(id)}
                onOpenFile={openFileInPanel}
                onOpenStep={openStepDetail}
              />
            </aside>
          )}

          {/* Code panel: opened by tool calls, process steps or file deliverables */}
          {codePanelOpen && (
            <aside
              className="fixed inset-0 z-50 flex flex-col bg-[#1e1e1e] lg:static lg:inset-auto lg:z-auto lg:w-[46%] lg:min-w-[400px] lg:max-w-[720px] lg:shrink-0 lg:border-l lg:border-black/60"
              aria-label="代码面板"
            >
              <CodePanel
                tabs={codeTabs}
                activeId={activeCodeTabId}
                onSelect={selectCodeTab}
                onCloseTab={closeCodeTab}
                onClose={closeCodePanel}
                onRun={handleRunTab}
                runBusy={runBusy}
                files={files.map((f) => ({
                  id: f.id,
                  name: f.name,
                  path: f.path,
                  language: f.language,
                  streaming: f.status === 'streaming',
                }))}
                onOpenFile={openFileInPanel}
                onListVersions={listFileVersions}
                onGetVersion={getFileVersion}
                onRollbackVersion={rollbackFileVersion}
              />
            </aside>
          )}
        </div>
      </div>
    </AppShell>
  );
}
