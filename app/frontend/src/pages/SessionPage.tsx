import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useLocation, useNavigate, useParams } from 'react-router-dom';
import { AppShell } from '@/components/layout/AppShell';
import { ChatTimeline } from '@/components/chat/ChatTimeline';
import { InfoPanel, type PanelTab } from '@/components/panel/InfoPanel';
import { CodePanel } from '@/components/panel/CodePanel';
import { SandboxDock, type DockTab } from '@/components/panel/SandboxDock';
import { useComingSoon } from '@/components/common/ComingSoon';
import {
  useWorkspaceActions,
  useWorkspaceRemoteStatus,
  useWorkspaceState,
} from '@/lib/workspace';
import { confirmEditorLeave } from '@/lib/editorLeaveGuard';
import type { RunRecord } from '@/lib/types';
import { runKeyOfStep } from '@/lib/demoEngine';
import { hasUnfinishedSteps } from '@/lib/sessionSteps';
import { defaultRunCommand } from '@/lib/sandboxClient';
import { cn } from '@/lib/utils';
import { compareIsoAsc, compareSeqAsc } from '@/lib/sort';
import { SessionHeader } from './session/SessionHeader';
import { SessionEmptyState } from './session/SessionEmptyState';
import { SessionMobileInfoPanel } from './session/SessionMobileInfoPanel';
import { SessionComposer } from './session/SessionComposer';
import { useSessionRun } from './session/useSessionRun';
import { useSessionDraft } from './session/useSessionDraft';
import { useSessionApprovals } from './session/useSessionApprovals';
import { useSandboxActions } from './session/useSandboxActions';
import { useCodePanelTabs } from './session/useCodePanelTabs';
import { buildContinuePrompt } from './session/continuePrompt';
import { useSessionAttachments } from './session/useSessionAttachments';
import { useSessionPolicies } from './session/useSessionPolicies';
import { useSessionUsage } from './session/useSessionUsage';
import { useSessionExport } from './session/useSessionExport';
import { useSessionForkActions } from './session/useSessionForkActions';
import { useComposerSubmit } from './session/useComposerSubmit';
import { CheckpointDrawer } from '@/components/panel/CheckpointDrawer';
import { WriteApprovalDialog } from '@/components/chat/WriteApprovalDialog';
import { isRemoteDataEnabled } from '@/lib/remoteData';
import { deleteAttachmentRemote } from '@/lib/attachments';

function isSortedBy<T>(list: T[], compare: (a: T, b: T) => number): boolean {
  for (let i = 1; i < list.length; i += 1) {
    if (compare(list[i - 1]!, list[i]!) > 0) return false;
  }
  return true;
}

/** 已按同序维护的会话切片：单次过滤即可，仅在异常乱序时才排序（避免每个流式 delta 全量 sort）。 */
function sessionSlice<T extends { session_id: string }>(list: T[], sessionId: string): T[] {
  const out: T[] = [];
  for (const item of list) {
    if (item.session_id === sessionId) out.push(item);
  }
  return out;
}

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
  const { remoteFallback, remoteFallbackTitle, remoteLoading, recoveryGeneration } =
    useWorkspaceRemoteStatus();
  const { openComingSoon } = useComingSoon();

  const { draft, setDraft, draftStorageKey } = useSessionDraft(sessionId);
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
  const workspaceToolsEnabled = isRemoteDataEnabled();
  const { focusedApproval, openApproval, closeApproval } = useSessionApprovals({
    sessionId,
    source: state.write_approvals,
    resetKey: workspaceToolsEnabled,
  });
  const {
    pendingAttachments,
    clearAttachments,
    handleFilesSelected,
    handleRemoveAttachment,
    handleRetryAttachment,
  } = useSessionAttachments(sessionId);

  const session = useMemo(
    () => state.sessions.find((s) => s.id === sessionId),
    [state.sessions, sessionId],
  );
  const projectId = session?.project_id;
  const project = useMemo(
    () => state.projects.find((p) => p.id === projectId),
    [state.projects, projectId],
  );

  const messages = useMemo(() => {
    const list = sessionSlice(state.messages, sessionId);
    return isSortedBy(list, compareSeqAsc) ? list : list.sort(compareSeqAsc);
  }, [state.messages, sessionId]);
  const tasks = useMemo(() => {
    const list = sessionSlice(state.tasks, sessionId);
    return isSortedBy(list, compareSeqAsc) ? list : list.sort(compareSeqAsc);
  }, [state.tasks, sessionId]);
  const files = useMemo(() => {
    const list = sessionSlice(state.files, sessionId);
    const byCreated = (a: (typeof list)[number], b: (typeof list)[number]) =>
      compareIsoAsc(a.created_at, b.created_at);
    return isSortedBy(list, byCreated) ? list : list.sort(byCreated);
  }, [state.files, sessionId]);
  const queued = useMemo(() => {
    const list = [];
    for (const item of state.queued) {
      if (item.session_id === sessionId) list.push(item);
    }
    return list;
  }, [state.queued, sessionId]);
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
    return { steps: [...latest].sort(compareSeqAsc), sessionSteps: list };
  }, [state.steps, sessionId]);

  const { latestRunKey, doneCount, currentStep } = useMemo(
    () => ({
      latestRunKey: steps.length ? runKeyOfStep(steps[0]) : null,
      doneCount: steps.filter((s) => s.status === 'done').length,
      currentStep: steps.find((s) => s.status === 'in_progress'),
    }),
    [steps],
  );
  const lastUserMessage = useMemo(() => {
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const message = messages[i]!;
      if (message.role === 'user') return message;
    }
    return undefined;
  }, [messages]);

  const sessionProjectId = session?.project_id;

  useEffect(() => {
    setActiveSession(sessionId);
  }, [sessionId, setActiveSession]);

  useEffect(() => {
    if (sessionProjectId) setActiveProject(sessionProjectId);
  }, [sessionProjectId, setActiveProject]);

  const closeCheckpoint = useCallback(() => setCheckpointOpen(false), []);
  useEffect(() => {
    setCheckpointOpen(false);
  }, [sessionId, workspaceToolsEnabled]);

  // 远端模式：读取会话写文件 / 命令执行审批策略并恢复审批记录（刷新 / 重连后未决审批可继续处理）。
  const {
    writePolicy,
    writePolicySaving,
    execPolicy,
    execPolicySaving,
    handleChangePolicy,
    handleChangeExecPolicy,
  } = useSessionPolicies({
    sessionId,
    enabled: workspaceToolsEnabled,
    getWritePolicy,
    setWritePolicy,
    getExecPolicy,
    setExecPolicy,
    refreshApprovals,
    waitForRemoteWrites,
    recoveryGeneration,
  });

  // 远端模式：加载当前会话的模型用量（失败静默，不影响会话其它内容）。
  const sessionUsage = useSessionUsage({
    sessionId,
    sessionStatus: session?.status,
    waitForRemoteWrites,
    recoveryGeneration,
  });

  const locationState = location.state as { continuePrompt?: unknown } | null;
  const continuePrompt =
    typeof locationState?.continuePrompt === 'string' ? locationState.continuePrompt : undefined;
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
    recoveryGeneration,
    continuePrompt,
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

  const { handleSubmit, handleQueue } = useComposerSubmit({
    sessionId,
    draft,
    setDraft,
    draftStorageKey,
    pendingAttachments,
    clearAttachments,
    running,
    enqueueMessage,
    sendPrompt,
  });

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

  const { handleExport } = useSessionExport({
    session,
    project,
    messages,
    tasks,
    files,
    steps,
    runs,
    loadFileContent,
  });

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
  const { forking, handleFork, handleForkFromCheckpoint } = useSessionForkActions({
    sessionId,
    navigate,
    forkSession,
    closeCheckpoint,
  });

  const handleCodeCreateFile = useCallback(
    (input: { path: string; content?: string }) => createFile(sessionId, input),
    [createFile, sessionId],
  );
  const handleCodeRenameFile = useCallback(
    (fileId: string, input: { name?: string; path?: string }) => renameFile(fileId, input),
    [renameFile],
  );
  const handleCodeDeleteFile = useCallback(
    (fileId: string) => deleteFile(fileId),
    [deleteFile],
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
              onFork={handleFork}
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
                onCreateFile={handleCodeCreateFile}
                onRenameFile={handleCodeRenameFile}
                onDeleteFile={handleCodeDeleteFile}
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
          onClose={focusedApproval.status === 'pending' ? undefined : closeApproval}
        />
      )}
    </AppShell>
  );
}