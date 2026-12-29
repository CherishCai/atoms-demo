import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useLocation, useNavigate, useParams } from 'react-router-dom';
import { AppShell } from '@/components/layout/AppShell';
import { ChatTimeline } from '@/components/chat/ChatTimeline';
import { InfoPanel, type PanelTab } from '@/components/panel/InfoPanel';
import { CodePanel } from '@/components/panel/CodePanel';
import { SandboxDock, type DockTab } from '@/components/panel/SandboxDock';
import { useComingSoon } from '@/components/common/ComingSoon';
import {
  isFileContentPending,
  useWorkspaceActions,
  useWorkspaceRemoteStatus,
  useWorkspaceState,
} from '@/lib/workspace';
import { confirmEditorLeave } from '@/lib/editorLeaveGuard';
import type {
  AttachmentMeta,
  ExecPolicy,
  FileArtifact,
  PendingAttachment,
  RunRecord,
  SessionUsage,
  WriteApprovalPolicy,
} from '@/lib/types';
import { runKeyOfStep } from '@/lib/demoEngine';
import { hasUnfinishedSteps } from '@/lib/sessionSteps';
import { defaultRunCommand } from '@/lib/sandboxClient';
import { cn } from '@/lib/utils';
import { toast } from '@/components/ui/sonner';
import {
  buildSessionExport,
  downloadText,
  sessionExportFilename,
  type SessionExportFormat,
} from '@/lib/sessionExport';
import { SessionHeader } from './session/SessionHeader';
import { SessionEmptyState } from './session/SessionEmptyState';
import { SessionMobileInfoPanel } from './session/SessionMobileInfoPanel';
import { SessionComposer } from './session/SessionComposer';
import { useSessionRun } from './session/useSessionRun';
import { readStoredDraft, sessionDraftKey, writeStoredDraft } from '@/components/chat/draftStorage';
import { useSandboxActions } from './session/useSandboxActions';
import { useCodePanelTabs } from './session/useCodePanelTabs';
import { buildContinuePrompt } from './session/continuePrompt';
import { CheckpointDrawer } from '@/components/panel/CheckpointDrawer';
import { WriteApprovalDialog } from '@/components/chat/WriteApprovalDialog';
import { getSessionUsage, isRemoteDataEnabled } from '@/lib/remoteData';
import {
  attachmentErrorMessage,
  deleteAttachmentRemote,
  localAttachmentMeta,
  pendingFromFile,
  shouldUploadAttachmentsRemote,
  uploadAttachmentRemote,
  validateAttachmentFile,
} from '@/lib/attachments';

export default function SessionPage() {
  const { sessionId = '' } = useParams();
  const location = useLocation();
  const navigate = useNavigate();
  const state = useWorkspaceState();
  const {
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
    refreshSession,
    waitForRemoteWrites,
    listFileVersions,
    getFileVersion,
    rollbackFileVersion,
    saveFileContent,
    loadFileContent,
    listCheckpoints,
    createCheckpoint,
    getCheckpoint,
    restoreCheckpoint,
    deleteCheckpoint,
    getWritePolicy,
    setWritePolicy,
    getExecPolicy,
    setExecPolicy,
    createFile,
    renameFile,
    deleteFile,
    forkSession,
    respondWriteApproval,
    refreshApprovals,
  } = useWorkspaceActions();
  const { remoteFallback, remoteFallbackTitle, remoteLoading } = useWorkspaceRemoteStatus();
  const { openComingSoon } = useComingSoon();

  const draftKey = sessionId || 'new';
  const draftStorageKey = sessionId ? sessionDraftKey(sessionId) : null;
  const readDraftForKey = (key: string | null) => (key ? readStoredDraft(key) : '');
  const [draftState, setDraftState] = useState(() => ({
    key: draftKey,
    value: readDraftForKey(draftStorageKey),
  }));
  // 同实例切换会话时按 key 在渲染期同步重置草稿，避免旧会话草稿闪现一帧。
  let draft = draftState.value;
  if (draftState.key !== draftKey) {
    draft = readDraftForKey(draftStorageKey);
    setDraftState({ key: draftKey, value: draft });
  }
  const setDraft = useCallback(
    (value: string) => setDraftState({ key: draftKey, value }),
    [draftKey],
  );
  const persistedDraftKeyRef = useRef(draftKey);
  const [tab, setTab] = useState<PanelTab>('process');
  const [activeTaskId, setActiveTaskId] = useState<string | null>(null);
  const [panelOpen, setPanelOpen] = useState(true);
  const [mobilePanel, setMobilePanel] = useState<PanelTab | null>(null);
  /** Bottom sandbox dock: terminal (with run output) / preview; `null` when collapsed. */
  const [dockTab, setDockTab] = useState<DockTab | null>(null);
  /** True while the dock fills the content area (terminal fullscreen mode, Esc exits). */
  const [dockFullscreen, setDockFullscreen] = useState(false);
  const previewButtonRef = useRef<HTMLButtonElement>(null);
  const terminalButtonRef = useRef<HTMLButtonElement>(null);
  const [checkpointOpen, setCheckpointOpen] = useState(false);
  const [writePolicy, setWritePolicyState] = useState<WriteApprovalPolicy>('auto');
  const [writePolicySaving, setWritePolicySaving] = useState(false);
  const policySeqRef = useRef(0);
  const [execPolicy, setExecPolicyState] = useState<ExecPolicy>('auto');
  const [execPolicySaving, setExecPolicySaving] = useState(false);
  const execPolicySeqRef = useRef(0);
  /** 当前会话模型用量（远端模式加载，失败静默）。 */
  const [sessionUsage, setSessionUsage] = useState<SessionUsage | null>(null);
  const [forking, setForking] = useState(false);
  const [selectedApprovalId, setSelectedApprovalId] = useState<string | null>(null);
  const [pendingAttachments, setPendingAttachments] = useState<PendingAttachment[]>([]);
  const pendingControllersRef = useRef<Map<string, AbortController>>(new Map());
  const pendingSeqRef = useRef(0);
  const workspaceToolsEnabled = isRemoteDataEnabled();

  // 切换会话 / 卸载时中止在途上传并清空待发送附件，避免旧会话结果写入新会话。
  useEffect(() => {
    pendingSeqRef.current += 1;
    const controllers = pendingControllersRef.current;
    for (const controller of controllers.values()) controller.abort();
    controllers.clear();
    setPendingAttachments([]);
    return () => {
      pendingSeqRef.current += 1;
      for (const controller of controllers.values()) controller.abort();
      controllers.clear();
    };
  }, [sessionId]);

  const startRemoteAttachmentUpload = useCallback(
    (targetSessionId: string, key: string, file: File) => {
      const seq = pendingSeqRef.current;
      const controller = new AbortController();
      pendingControllersRef.current.set(key, controller);
      void (async () => {
        try {
          const meta = await uploadAttachmentRemote(targetSessionId, file, controller.signal);
          if (seq !== pendingSeqRef.current || controller.signal.aborted) return;
          setPendingAttachments((prev) =>
            prev.map((item) =>
              item.key === key
                ? { ...item, status: 'ready' as const, attachment: meta, error: undefined }
                : item,
            ),
          );
        } catch (err) {
          if (seq !== pendingSeqRef.current || controller.signal.aborted) return;
          const message = attachmentErrorMessage(err);
          setPendingAttachments((prev) =>
            prev.map((item) =>
              item.key === key ? { ...item, status: 'error' as const, error: message } : item,
            ),
          );
          toast('附件上传失败', { description: `${file.name}：${message}` });
        } finally {
          if (pendingControllersRef.current.get(key) === controller) {
            pendingControllersRef.current.delete(key);
          }
        }
      })();
    },
    [],
  );

  const handleFilesSelected = useCallback(
    (files: File[]) => {
      const additions: PendingAttachment[] = [];
      const uploads: Array<{ key: string; file: File }> = [];
      const remote = shouldUploadAttachmentsRemote();
      for (const file of files) {
        const pending = pendingFromFile(file);
        const validationError = validateAttachmentFile(file);
        if (validationError) {
          additions.push({ ...pending, status: 'error', error: validationError });
          continue;
        }
        if (remote) {
          additions.push({ ...pending, status: 'uploading' });
          uploads.push({ key: pending.key, file });
        } else {
          additions.push({
            ...pending,
            status: 'ready',
            attachment: localAttachmentMeta(sessionId, file),
          });
        }
      }
      if (additions.length > 0) {
        setPendingAttachments((prev) => [...prev, ...additions]);
      }
      for (const item of uploads) {
        startRemoteAttachmentUpload(sessionId, item.key, item.file);
      }
    },
    [sessionId, startRemoteAttachmentUpload],
  );

  const handleRemoveAttachment = useCallback(
    (key: string) => {
      const item = pendingAttachments.find((entry) => entry.key === key);
      const controller = pendingControllersRef.current.get(key);
      if (controller) {
        controller.abort();
        pendingControllersRef.current.delete(key);
      }
      setPendingAttachments((prev) => prev.filter((entry) => entry.key !== key));
      const attachment = item?.attachment;
      if (attachment && attachment.origin !== 'local') {
        void deleteAttachmentRemote(sessionId, attachment.id).catch(() => undefined);
      }
    },
    [pendingAttachments, sessionId],
  );

  const handleRetryAttachment = useCallback(
    (key: string) => {
      const item = pendingAttachments.find((entry) => entry.key === key);
      if (!item?.file) return;
      const validationError = validateAttachmentFile(item.file);
      if (validationError) {
        setPendingAttachments((prev) =>
          prev.map((entry) =>
            entry.key === key
              ? { ...entry, status: 'error' as const, error: validationError }
              : entry,
          ),
        );
        return;
      }
      if (!shouldUploadAttachmentsRemote()) {
        setPendingAttachments((prev) =>
          prev.map((entry) =>
            entry.key === key
              ? {
                  ...entry,
                  status: 'ready' as const,
                  error: undefined,
                  attachment: localAttachmentMeta(sessionId, item.file!),
                }
              : entry,
          ),
        );
        return;
      }
      setPendingAttachments((prev) =>
        prev.map((entry) =>
          entry.key === key ? { ...entry, status: 'uploading' as const, error: undefined } : entry,
        ),
      );
      startRemoteAttachmentUpload(sessionId, key, item.file);
    },
    [pendingAttachments, sessionId, startRemoteAttachmentUpload],
  );

  const session = useMemo(
    () => state.sessions.find((s) => s.id === sessionId),
    [state.sessions, sessionId],
  );
  const projectId = session?.project_id;
  const project = useMemo(
    () => state.projects.find((p) => p.id === projectId),
    [state.projects, projectId],
  );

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
  const approvals = useMemo(
    () =>
      (state.write_approvals ?? [])
        .filter((a) => a.session_id === sessionId)
        .slice()
        .sort((a, b) => (a.requested_at < b.requested_at ? 1 : a.requested_at > b.requested_at ? -1 : 0)),
    [state.write_approvals, sessionId],
  );
  const pendingApproval = useMemo(
    () => approvals.find((a) => a.status === 'pending'),
    [approvals],
  );
  const focusedApproval = useMemo(
    () =>
      selectedApprovalId
        ? approvals.find((a) => a.id === selectedApprovalId) ?? pendingApproval ?? null
        : pendingApproval ?? null,
    [approvals, pendingApproval, selectedApprovalId],
  );
  const { steps, sessionSteps } = useMemo(() => {
    const list = state.steps.filter((s) => s.session_id === sessionId);
    if (list.length === 0) return { steps: [], sessionSteps: list };
    // Each run owns a set of five steps whose ids share the `stp_<runId>` prefix.
    // Pick the most recently updated run and show it in sequence order.
    const groups = new Map<string, typeof list>();
    for (const s of list) {
      const runKey = runKeyOfStep(s);
      const group = groups.get(runKey);
      if (group) group.push(s);
      else groups.set(runKey, [s]);
    }
    let latest: typeof list = [];
    let latestTs = '';
    for (const group of groups.values()) {
      const ts = group.reduce((max, s) => (s.updated_at > max ? s.updated_at : max), '');
      if (ts >= latestTs) {
        latestTs = ts;
        latest = group;
      }
    }
    return { steps: [...latest].sort((a, b) => a.seq - b.seq), sessionSteps: list };
  }, [state.steps, sessionId]);

  const { latestRunKey, doneCount, currentStep } = useMemo(
    () => ({
      latestRunKey: steps.length ? runKeyOfStep(steps[0]) : null,
      doneCount: steps.filter((s) => s.status === 'done').length,
      currentStep: steps.find((s) => s.status === 'in_progress'),
    }),
    [steps],
  );
  const lastUserMessage = useMemo(
    () => [...messages].reverse().find((m) => m.role === 'user'),
    [messages],
  );

  const sessionProjectId = session?.project_id;

  useEffect(() => {
    setActiveSession(sessionId);
  }, [sessionId, setActiveSession]);

  useEffect(() => {
    if (sessionProjectId) setActiveProject(sessionProjectId);
  }, [sessionProjectId, setActiveProject]);

  // 远端模式：读取会话写文件审批策略并恢复审批记录（刷新 / 重连后未决审批可继续处理）。
  useEffect(() => {
    setCheckpointOpen(false);
    setSelectedApprovalId(null);
    if (!workspaceToolsEnabled) {
      setWritePolicyState('auto');
      setExecPolicyState('auto');
      return;
    }
    let cancelled = false;
    const seq = ++policySeqRef.current;
    const execSeq = ++execPolicySeqRef.current;
    setWritePolicySaving(false);
    setExecPolicySaving(false);
    void (async () => {
      // 新会话从首页创建时会排队「创建会话 + 初始写策略」，等待队列落库后再读取避免读到默认 auto。
      await waitForRemoteWrites();
      if (cancelled || policySeqRef.current !== seq) return;
      try {
        const policy = await getWritePolicy(sessionId);
        if (!cancelled && policySeqRef.current === seq) setWritePolicyState(policy);
      } catch {
        if (!cancelled && policySeqRef.current === seq) setWritePolicyState('auto');
      }
    })();
    void (async () => {
      await waitForRemoteWrites();
      if (cancelled || execPolicySeqRef.current !== execSeq) return;
      try {
        const policy = await getExecPolicy(sessionId);
        if (!cancelled && execPolicySeqRef.current === execSeq) setExecPolicyState(policy);
      } catch {
        if (!cancelled && execPolicySeqRef.current === execSeq) setExecPolicyState('auto');
      }
    })();
    void refreshApprovals(sessionId);
    return () => {
      cancelled = true;
      policySeqRef.current += 1;
      execPolicySeqRef.current += 1;
    };
  }, [
    sessionId,
    workspaceToolsEnabled,
    getWritePolicy,
    getExecPolicy,
    refreshApprovals,
    waitForRemoteWrites,
  ]);

  // 远端模式：加载当前会话的模型用量（失败静默，不影响会话其它内容）。
  useEffect(() => {
    setSessionUsage(null);
    if (!isRemoteDataEnabled()) return;
    let cancelled = false;
    void (async () => {
      // 与写策略 / 命令策略一致：新建远端会话时等待排队写入落库后再读取，避免首屏 404 静默。
      await waitForRemoteWrites();
      if (cancelled) return;
      try {
        const usage = await getSessionUsage(sessionId);
        if (!cancelled) setSessionUsage(usage);
      } catch {
        // 失败静默：不展示用量 chip。
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [sessionId, session?.status, waitForRemoteWrites]);

  // 有新待审批时自动聚焦该审批；保留用户正在查看的非 pending 审批记录。
  useEffect(() => {
    if (!pendingApproval) return;
    if (selectedApprovalId === pendingApproval.id) return;
    const current = selectedApprovalId
      ? approvals.find((a) => a.id === selectedApprovalId)
      : undefined;
    if (!current || current.status === 'pending') {
      setSelectedApprovalId(pendingApproval.id);
    }
  }, [approvals, pendingApproval, selectedApprovalId]);

  // Persist each session's composer draft locally; clearing after submit removes the entry.
  useEffect(() => {
    if (!draftStorageKey) return;
    if (persistedDraftKeyRef.current !== draftKey) {
      // 切换会话后的首次渲染已按新 key 载入草稿，不把上一会话的草稿回写到新键。
      persistedDraftKeyRef.current = draftKey;
      return;
    }
    writeStoredDraft(draftStorageKey, draft);
  }, [draftKey, draftStorageKey, draft]);

  const {
    running,
    waitingQuestion,
    activeRunMode,
    sendPrompt,
    handleAnswerQuestion,
    handleResume,
    handleStop,
    handleBackendFallback,
  } = useSessionRun({
    sessionId,
    session,
    locationSearch: location.search,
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
  });

  /** 上一轮被停止仍有未完成步骤；若之后已有完成的主控回复（后续追问轮），旧步骤不再算作当前中断。 */
  const unfinishedSteps = useMemo(
    () => hasUnfinishedSteps(steps, messages, running),
    [steps, messages, running],
  );

  /** 未完成任务（pending / in_progress）：用于「继续协作」入口与提示词。 */
  const unfinishedTasks = useMemo(
    () => tasks.filter((t) => t.status !== 'done'),
    [tasks],
  );

  const handleContinue = useCallback(() => {
    if (running || waitingQuestion) return;
    sendPrompt(buildContinuePrompt(unfinishedTasks));
  }, [running, waitingQuestion, unfinishedTasks, sendPrompt]);

  const {
    runs,
    terminalLines,
    terminalFileNames,
    runTargetFile,
    runBusy,
    runArgs,
    setRunArgs,
    runCommandMode,
    runCustomCommand,
    setRunCustomCommand,
    terminalBusy,
    handleRunTab,
    handleRerun,
    handleRunModeChange,
    handleRunWithOptions,
    handleTerminalSubmit,
  } = useSandboxActions({
    sessionId,
    files,
    runsSource: state.runs,
    terminalSource: state.terminal,
    applyEngineEvent,
    handleBackendFallback,
    setMobilePanel,
    setDockTab,
  });

  const {
    codeTabs,
    activeCodeTabId,
    codePanelOpen,
    openFileInPanel,
    openToolDetail,
    openStepDetail,
    selectCodeTab,
    closeCodeTab,
    closeCodePanel,
  } = useCodePanelTabs({
    sessionId,
    editorSource: state.editor,
    messages,
    steps,
    files,
    openFile,
    closeFileTab,
    closeEditor,
    setActiveFile,
  });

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

  const readyAttachmentMetas = useCallback(
    (items: PendingAttachment[]): AttachmentMeta[] =>
      items
        .filter((item) => item.status === 'ready' && item.attachment)
        .map((item) => item.attachment as AttachmentMeta),
    [],
  );

  const handleSubmit = useCallback(() => {
    const clean = draft.trim();
    if (!clean) return;
    if (pendingAttachments.some((item) => item.status !== 'ready')) return;
    const attachments = readyAttachmentMetas(pendingAttachments);
    setDraft('');
    if (draftStorageKey) writeStoredDraft(draftStorageKey, '');
    if (running) {
      enqueueMessage(sessionId, clean, attachments);
      setPendingAttachments([]);
      return;
    }
    const accepted = sendPrompt(clean, attachments);
    if (accepted) setPendingAttachments([]);
  }, [
    draft,
    draftStorageKey,
    enqueueMessage,
    running,
    sendPrompt,
    sessionId,
    pendingAttachments,
    readyAttachmentMetas,
    setDraft,
  ]);

  const handleQueue = useCallback(() => {
    const clean = draft.trim();
    if (!clean) return;
    if (pendingAttachments.some((item) => item.status !== 'ready')) return;
    const attachments = readyAttachmentMetas(pendingAttachments);
    setDraft('');
    if (draftStorageKey) writeStoredDraft(draftStorageKey, '');
    enqueueMessage(sessionId, clean, attachments);
    setPendingAttachments([]);
  }, [
    draft,
    draftStorageKey,
    enqueueMessage,
    sessionId,
    pendingAttachments,
    readyAttachmentMetas,
    setDraft,
  ]);

  const handleRemoveQueued = useCallback(
    (id: string) => {
      const item = queued.find((entry) => entry.id === id);
      removeQueued(id);
      for (const attachment of item?.attachments ?? []) {
        if (attachment.origin !== 'local') {
          void deleteAttachmentRemote(sessionId, attachment.id).catch(() => undefined);
        }
      }
    },
    [queued, removeQueued, sessionId],
  );

  const handleResend = useCallback(
    (content: string) => {
      if (running) {
        enqueueMessage(sessionId, content);
        return;
      }
      sendPrompt(content);
    },
    [enqueueMessage, running, sendPrompt, sessionId],
  );

  const exportSnapshotRef = useRef({ session, project, messages, tasks, files, steps, runs });
  useEffect(() => {
    exportSnapshotRef.current = { session, project, messages, tasks, files, steps, runs };
  }, [session, project, messages, tasks, files, steps, runs]);

  /** Exports the current session (timeline, tasks, files, steps and runs) as a Markdown or JSON download. */
  const handleExport = useCallback(
    async (format: SessionExportFormat) => {
      const initialSnap = exportSnapshotRef.current;
      if (!initialSnap.session) return;
      let loadedFiles: FileArtifact[] = [];
      const pendingFiles = initialSnap.files.filter(isFileContentPending);
      if (pendingFiles.length > 0) {
        // 先按需加载当前会话所有待加载的文件正文，避免导出空正文；失败仍继续导出。
        const results = await Promise.allSettled(
          pendingFiles.map((file) => loadFileContent(file.id)),
        );
        const failures = results.filter((result) => result.status === 'rejected');
        loadedFiles = results
          .filter((result): result is PromiseFulfilledResult<FileArtifact | void> => result.status === 'fulfilled')
          .flatMap((result) => (result.value ? [result.value] : []));
        if (failures.length > 0) {
          toast.error('部分文件正文加载失败', {
            description: '已继续导出，未加载正文的文件内容可能为空',
          });
        }
      }
      const snap = exportSnapshotRef.current;
      if (!snap.session) return;
      const loadedFilesById = new Map(loadedFiles.map((file) => [file.id, file]));
      const content = buildSessionExport(
        {
          session: snap.session,
          project: snap.project,
          messages: snap.messages,
          tasks: snap.tasks,
          files: snap.files.map((file) =>
            isFileContentPending(file) ? (loadedFilesById.get(file.id) ?? file) : file,
          ),
          steps: snap.steps,
          runs: snap.runs,
          exportedAt: new Date().toISOString(),
        },
        format,
      );
      const filename = sessionExportFilename(snap.session.title, format);
      const mime =
        format === 'json' ? 'application/json;charset=utf-8' : 'text/markdown;charset=utf-8';
      const ok = downloadText(filename, content, mime);
      if (ok) {
        toast.success(`已导出 ${filename}`, {
          description:
            format === 'json' ? '包含完整结构化会话数据' : '包含任务清单、产出文件与完整会话记录',
        });
      } else {
        toast.error('导出失败', { description: '当前环境不支持文件下载' });
      }
    },
    [loadFileContent],
  );

  const openTask = useCallback((taskId: string) => {
    setActiveTaskId(taskId);
    setTab('tasks');
    setPanelOpen(true);
    // The message buttons live in the timeline, so the narrow-view dock is closed in practice;
    // keep the content area single-occupancy when the task panel takes over.
    setDockTab(null);
    setDockFullscreen(false);
    setMobilePanel('tasks');
  }, []);

  /** Toggles the narrow-view info panel; it shares the content area with the timeline and dock. */
  const toggleMobilePanel = useCallback(
    (key: PanelTab) => {
      const next = mobilePanel === key ? null : key;
      if (next) {
        setDockTab(null);
        setDockFullscreen(false);
      }
      setMobilePanel(next);
    },
    [mobilePanel],
  );

  const onBack = useCallback(() => {
    if (!confirmEditorLeave()) return;
    navigate('/');
  }, [navigate]);
  const onTogglePreview = useCallback(() => {
    if (dockTab === 'preview') {
      setDockTab(null);
      setDockFullscreen(false);
    } else {
      setMobilePanel(null);
      setDockTab('preview');
    }
  }, [dockTab]);
  const onToggleTerminal = useCallback(() => {
    if (dockTab === 'terminal') {
      setDockTab(null);
      setDockFullscreen(false);
    } else {
      setMobilePanel(null);
      setDockTab('terminal');
    }
  }, [dockTab]);
  const onTogglePanel = useCallback(() => setPanelOpen((v) => !v), []);
  const onSelectTask = useCallback((id: string) => setActiveTaskId(id), []);
  const onCloseDock = useCallback(() => {
    const closingTab = dockTab;
    setDockFullscreen(false);
    setDockTab(null);
    // 关闭抽屉（含全屏态关闭）后把焦点交还页头对应的预览 / 终端切换按钮，避免焦点落到 body。
    if (closingTab === 'preview') previewButtonRef.current?.focus();
    else if (closingTab === 'terminal') terminalButtonRef.current?.focus();
  }, [dockTab]);
  const onToggleDockFullscreen = useCallback(() => setDockFullscreen((v) => !v), []);
  const onTerminalClear = useCallback(() => clearTerminal(sessionId), [clearTerminal, sessionId]);
  const fileNameForRun = useCallback(
    (run: RunRecord | null) => files.find((f) => f.id === run?.file_id)?.name,
    [files],
  );
  const onVoice = useCallback(() => openComingSoon('tools'), [openComingSoon]);
  const onSingleAgent = useCallback(() => openComingSoon('single-agent'), [openComingSoon]);
  const openCheckpoints = useCallback(() => setCheckpointOpen(true), []);
  const openApproval = useCallback((approvalId: string) => setSelectedApprovalId(approvalId), []);
  const handleChangePolicy = useCallback(
    (next: WriteApprovalPolicy) => {
      if (next === writePolicy || writePolicySaving) return;
      const seq = ++policySeqRef.current;
      const previous = writePolicy;
      setWritePolicySaving(true);
      setWritePolicyState(next);
      void setWritePolicy(sessionId, next)
        .then((saved) => {
          if (policySeqRef.current !== seq) return;
          setWritePolicySaving(false);
          setWritePolicyState(saved);
          toast(`写文件审批策略已切换为${saved === 'ask' ? '写前审批' : '自动应用'}`, {
            description:
              saved === 'ask'
                ? 'Agent 通过 write_file / edit_file 写文件前会请求你的批准。'
                : 'Agent 写入工作区文件将自动应用。',
          });
        })
        .catch((err) => {
          if (policySeqRef.current !== seq) return;
          setWritePolicySaving(false);
          setWritePolicyState(previous);
          toast('切换写文件审批策略失败', {
            description: err instanceof Error ? err.message : String(err),
          });
        });
    },
    [sessionId, writePolicy, writePolicySaving, setWritePolicy],
  );
  const handleChangeExecPolicy = useCallback(
    (next: ExecPolicy) => {
      if (next === execPolicy || execPolicySaving) return;
      const seq = ++execPolicySeqRef.current;
      const previous = execPolicy;
      setExecPolicySaving(true);
      setExecPolicyState(next);
      void setExecPolicy(sessionId, next)
        .then((saved) => {
          if (execPolicySeqRef.current !== seq) return;
          setExecPolicySaving(false);
          setExecPolicyState(saved);
          toast(`命令执行审批策略已切换为${saved === 'ask' ? '执行前审批' : '自动执行'}`, {
            description:
              saved === 'ask'
                ? 'Agent 通过 run_command 执行命令前会请求你的批准。'
                : 'Agent 在沙箱中执行命令将自动放行。',
          });
        })
        .catch((err) => {
          if (execPolicySeqRef.current !== seq) return;
          setExecPolicySaving(false);
          setExecPolicyState(previous);
          toast('切换命令执行审批策略失败', {
            description: err instanceof Error ? err.message : String(err),
          });
        });
    },
    [sessionId, execPolicy, execPolicySaving, setExecPolicy],
  );

  const handleFork = useCallback(async () => {
    if (forking) return;
    if (!confirmEditorLeave()) return;
    setForking(true);
    try {
      const forked = await forkSession(sessionId);
      toast('会话已分叉', { description: forked.title });
      navigate(`/sessions/${forked.id}`);
    } catch (err) {
      toast('分叉会话失败', {
        description: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setForking(false);
    }
  }, [forking, forkSession, sessionId, navigate]);

  const onFork = useCallback(() => {
    void handleFork();
  }, [handleFork]);

  const handleForkFromCheckpoint = useCallback(
    async (srcSessionId: string, checkpointId: string) => {
      // 草稿保护已在 CheckpointDrawer 触发分叉前确认。
      const forked = await forkSession(srcSessionId, { from_checkpoint_id: checkpointId });
      setCheckpointOpen(false);
      toast('已从快照分叉会话', { description: forked.title });
      navigate(`/sessions/${forked.id}`);
    },
    [forkSession, navigate],
  );

  const codePanelFiles = useMemo(
    () =>
      files.map((f) => ({
        id: f.id,
        name: f.name,
        path: f.path,
        language: f.language,
        streaming: f.status === 'streaming',
      })),
    [files],
  );

  // 传递文件大小：代码面板据此识别 meta 水合后的待加载正文（空文件不触发按需加载）。
  const codePanelTabs = useMemo(() => {
    const byId = new Map(files.map((f) => [f.id, f]));
    return codeTabs.map((tab) => {
      const file = byId.get(tab.id);
      return file ? { ...tab, size_bytes: file.size_bytes } : tab;
    });
  }, [codeTabs, files]);

  const runControls = useMemo(
    () => ({
      defaultCommand: runTargetFile ? defaultRunCommand(runTargetFile) : undefined,
      mode: runCommandMode,
      onModeChange: handleRunModeChange,
      args: runArgs,
      onArgsChange: setRunArgs,
      command: runCustomCommand,
      onCommandChange: setRunCustomCommand,
      onRun: handleRunWithOptions,
    }),
    [
      runTargetFile,
      runCommandMode,
      handleRunModeChange,
      runArgs,
      setRunArgs,
      runCustomCommand,
      setRunCustomCommand,
      handleRunWithOptions,
    ],
  );

  if (!session) {
    return <SessionEmptyState loading={remoteLoading} onBack={onBack} />;
  }

  return (
    <AppShell>
      <div className="flex h-full min-h-0 flex-col">
        <div className="flex h-full min-h-0 flex-col lg:flex-row">
          {/* Main column: header + timeline + composer */}
          <section className="flex min-h-0 min-w-0 flex-1 flex-col border-line lg:border-r">
            <SessionHeader
              session={session}
              project={project}
              running={running}
              unfinishedSteps={unfinishedSteps}
              dockTab={dockTab}
              onBack={onBack}
              onTogglePreview={onTogglePreview}
              onToggleTerminal={onToggleTerminal}
              previewButtonRef={previewButtonRef}
              terminalButtonRef={terminalButtonRef}
              onExport={handleExport}
              panelOpen={panelOpen}
              onTogglePanel={onTogglePanel}
              mobilePanel={mobilePanel}
              onToggleMobilePanel={toggleMobilePanel}
              currentStep={currentStep}
              doneCount={doneCount}
              stepCount={steps.length}
              taskCount={tasks.length}
              fileCount={files.length}
              workspaceToolsEnabled={workspaceToolsEnabled}
              onOpenCheckpoints={openCheckpoints}
              usage={sessionUsage}
              onFork={onFork}
              forking={forking}
              canContinue={!running && !waitingQuestion && (unfinishedTasks.length > 0 || unfinishedSteps)}
              onContinue={handleContinue}
            />

            <div className={cn('min-h-0 flex-1', dockTab && 'hidden', mobilePanel && 'max-xl:hidden')}>
              <ChatTimeline
                key={sessionId}
                messages={messages}
                steps={sessionSteps}
                activeRunKey={latestRunKey}
                running={running}
                onOpenTask={openTask}
                onResend={handleResend}
                onOpenTool={openToolDetail}
                onOpenApproval={openApproval}
                onAnswerQuestion={handleAnswerQuestion}
              />
            </div>

            {mobilePanel && (
              <SessionMobileInfoPanel
                session={session}
                steps={steps}
                tasks={tasks}
                files={files}
                tab={mobilePanel}
                onTabChange={toggleMobilePanel}
                activeTaskId={activeTaskId}
                onSelectTask={onSelectTask}
                onOpenFile={openFileInPanel}
                onOpenStep={openStepDetail}
              />
            )}

            {dockTab && (
              <SandboxDock
                tab={dockTab}
                onTabChange={setDockTab}
                onClose={onCloseDock}
                sessionId={sessionId}
                runs={runs}
                fileNameForRun={fileNameForRun}
                runBusy={runBusy}
                onRerun={handleRerun}
                runControls={runControls}
                terminalLines={terminalLines}
                terminalBusy={terminalBusy}
                terminalFileNames={terminalFileNames}
                onTerminalSubmit={handleTerminalSubmit}
                onTerminalClear={onTerminalClear}
                fullscreen={dockFullscreen}
                onToggleFullscreen={onToggleDockFullscreen}
              />
            )}

            <SessionComposer
              queued={queued}
              onRemoveQueued={handleRemoveQueued}
              unfinishedSteps={unfinishedSteps}
              hasWaitingQuestion={Boolean(waitingQuestion)}
              stepCount={steps.length}
              doneCount={doneCount}
              onResume={handleResume}
              draft={draft}
              onDraftChange={setDraft}
              onSubmit={handleSubmit}
              onStop={handleStop}
              running={running}
              onQueue={handleQueue}
              attachments={pendingAttachments}
              onFilesSelected={handleFilesSelected}
              onRemoveAttachment={handleRemoveAttachment}
              onRetryAttachment={handleRetryAttachment}
              onVoice={onVoice}
              onSingleAgent={onSingleAgent}
              remoteFallback={remoteFallback}
              remoteFallbackTitle={remoteFallbackTitle}
              activeRunMode={activeRunMode}
              workspaceToolsEnabled={workspaceToolsEnabled}
              writePolicy={writePolicy}
              writePolicySaving={writePolicySaving}
              onChangeWritePolicy={handleChangePolicy}
              execPolicy={execPolicy}
              execPolicySaving={execPolicySaving}
              onChangeExecPolicy={handleChangeExecPolicy}
            />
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
                onSelectTask={onSelectTask}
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
                tabs={codePanelTabs}
                activeId={activeCodeTabId}
                onSelect={selectCodeTab}
                onCloseTab={closeCodeTab}
                onClose={closeCodePanel}
                onRun={handleRunTab}
                runBusy={runBusy}
                files={codePanelFiles}
                onOpenFile={openFileInPanel}
                onListVersions={listFileVersions}
                onGetVersion={getFileVersion}
                onRollbackVersion={rollbackFileVersion}
                onSaveContent={saveFileContent}
                onLoadContent={loadFileContent}
                onCreateFile={async (input) => createFile(sessionId, input)}
                onRenameFile={(fileId, input) => renameFile(fileId, input)}
                onDeleteFile={(fileId) => deleteFile(fileId)}
              />
            </aside>
          )}
        </div>
      </div>
      {checkpointOpen && (
        <CheckpointDrawer
          sessionId={sessionId}
          onClose={() => setCheckpointOpen(false)}
          onList={listCheckpoints}
          onCreate={createCheckpoint}
          onGet={getCheckpoint}
          onRestore={restoreCheckpoint}
          onDelete={deleteCheckpoint}
          onFork={handleForkFromCheckpoint}
        />
      )}
      {focusedApproval && (
        <WriteApprovalDialog
          key={focusedApproval.id}
          approval={focusedApproval}
          onApprove={async () => {
            await respondWriteApproval(focusedApproval.id, 'approve');
          }}
          onReject={async (reason) => {
            await respondWriteApproval(focusedApproval.id, 'reject', reason);
          }}
          onClose={
            focusedApproval.status === 'pending'
              ? undefined
              : () => setSelectedApprovalId(null)
          }
        />
      )}
    </AppShell>
  );
}
