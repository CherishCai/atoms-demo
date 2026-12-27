import { useEffect, useMemo, useState } from 'react';
import { useLocation, useNavigate, useParams } from 'react-router-dom';
import { AppShell } from '@/components/layout/AppShell';
import { ChatTimeline } from '@/components/chat/ChatTimeline';
import { InfoPanel, type PanelTab } from '@/components/panel/InfoPanel';
import { CodePanel } from '@/components/panel/CodePanel';
import { SandboxDock, type DockTab } from '@/components/panel/SandboxDock';
import { useComingSoon } from '@/components/common/ComingSoon';
import { useWorkspace } from '@/lib/workspace';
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
import { useSandboxActions } from './session/useSandboxActions';
import { useCodePanelTabs } from './session/useCodePanelTabs';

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
  const [tab, setTab] = useState<PanelTab>('process');
  const [activeTaskId, setActiveTaskId] = useState<string | null>(null);
  const [panelOpen, setPanelOpen] = useState(true);
  const [mobilePanel, setMobilePanel] = useState<PanelTab | null>(null);
  /** Bottom sandbox dock: terminal (with run output) / preview; `null` when collapsed. */
  const [dockTab, setDockTab] = useState<DockTab | null>(null);
  /** True while the dock fills the content area (terminal fullscreen mode, Esc exits). */
  const [dockFullscreen, setDockFullscreen] = useState(false);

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
    const groups = new Map<string, typeof list>();
    for (const s of list) {
      const runKey = s.id.slice(0, s.id.lastIndexOf('_'));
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
    return latest.sort((a, b) => a.seq - b.seq);
  }, [state.steps, sessionId]);

  const latestRunKey = steps.length ? runKeyOfStep(steps[0]) : null;
  const sessionSteps = useMemo(
    () => state.steps.filter((step) => step.session_id === sessionId),
    [state.steps, sessionId],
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
  const unfinishedSteps = hasUnfinishedSteps(steps, messages, running);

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

  if (!session) {
    return <SessionEmptyState loading={remoteLoading} onBack={() => navigate('/')} />;
  }

  const doneCount = steps.filter((s) => s.status === 'done').length;
  const currentStep = steps.find((s) => s.status === 'in_progress');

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
              onBack={() => navigate('/')}
              onTogglePreview={() => {
                if (dockTab === 'preview') {
                  setDockTab(null);
                  setDockFullscreen(false);
                } else {
                  setMobilePanel(null);
                  setDockTab('preview');
                }
              }}
              onToggleTerminal={() => {
                if (dockTab === 'terminal') {
                  setDockTab(null);
                } else {
                  setMobilePanel(null);
                  setDockTab('terminal');
                }
              }}
              onExport={handleExport}
              panelOpen={panelOpen}
              onTogglePanel={() => setPanelOpen((v) => !v)}
              mobilePanel={mobilePanel}
              onToggleMobilePanel={toggleMobilePanel}
              currentStep={currentStep}
              doneCount={doneCount}
              stepCount={steps.length}
              taskCount={tasks.length}
              fileCount={files.length}
            />

            <div className={cn('min-h-0 flex-1', dockTab && 'hidden', mobilePanel && 'max-xl:hidden')}>
              <ChatTimeline
                messages={messages}
                steps={sessionSteps}
                activeRunKey={latestRunKey}
                running={running}
                onOpenTask={openTask}
                onResend={handleResend}
                onOpenTool={openToolDetail}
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
                onSelectTask={setActiveTaskId}
                onOpenFile={openFileInPanel}
                onOpenStep={openStepDetail}
              />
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

            <SessionComposer
              queued={queued}
              onRemoveQueued={removeQueued}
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
              onAttach={() => openComingSoon('attach')}
              onVoice={() => openComingSoon('tools')}
              onSingleAgent={() => openComingSoon('single-agent')}
              remoteFallback={remoteFallback}
              activeRunMode={activeRunMode}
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
