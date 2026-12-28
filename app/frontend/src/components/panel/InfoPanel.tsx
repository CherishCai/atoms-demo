import { memo, useEffect, useRef, type KeyboardEvent } from 'react';
import { FolderOpen, GitBranch, ListTodo, Loader2 } from 'lucide-react';
import type { FileArtifact, ProcessStep, Session, Task } from '@/lib/types';
import { cn } from '@/lib/utils';
import { ProcessRail } from '@/components/chat/ProcessRail';
import { TaskList } from './TaskList';
import { FileList } from './FileList';

export type PanelTab = 'process' | 'tasks' | 'files';

interface InfoPanelProps {
  session: Session;
  steps: ProcessStep[];
  tasks: Task[];
  files: FileArtifact[];
  tab: PanelTab;
  onTabChange: (tab: PanelTab) => void;
  activeTaskId: string | null;
  onSelectTask: (taskId: string) => void;
  /** Opens a deliverable file in the code panel. */
  onOpenFile?: (fileId: string) => void;
  /** Hides the built-in tab row when the host already provides its own switcher (narrow-view drawer). */
  hideTabs?: boolean;
  /** Opens a process-step detail tab in the code panel. */
  onOpenStep?: (step: ProcessStep) => void;
}

const TABS: Array<{ key: PanelTab; label: string; icon: typeof GitBranch }> = [
  { key: 'process', label: '过程', icon: GitBranch },
  { key: 'tasks', label: '任务', icon: ListTodo },
  { key: 'files', label: '文件', icon: FolderOpen },
];

/** Right-hand panel of the session workspace: collaboration process, tasks and deliverables. */
export const InfoPanel = memo(function InfoPanel({
  session,
  steps,
  tasks,
  files,
  tab,
  onTabChange,
  activeTaskId,
  onSelectTask,
  onOpenFile,
  onOpenStep,
  hideTabs = false,
}: InfoPanelProps) {
  const running = session.status === 'running';
  const doneSteps = steps.filter((s) => s.status === 'done').length;

  const counts: Record<PanelTab, number> = {
    process: steps.length,
    tasks: tasks.length,
    files: files.length,
  };

  const focusTimerRef = useRef<number | null>(null);
  useEffect(
    () => () => {
      if (focusTimerRef.current !== null) window.clearTimeout(focusTimerRef.current);
    },
    [],
  );

  const handleTabKeyDown = (event: KeyboardEvent<HTMLButtonElement>, key: PanelTab) => {
    const idx = TABS.findIndex((t) => t.key === key);
    if (idx < 0) return;
    let next: number;
    if (event.key === 'ArrowRight') next = (idx + 1) % TABS.length;
    else if (event.key === 'ArrowLeft') next = (idx - 1 + TABS.length) % TABS.length;
    else if (event.key === 'Home') next = 0;
    else if (event.key === 'End') next = TABS.length - 1;
    else return;
    event.preventDefault();
    const nextKey = TABS[next].key;
    onTabChange(nextKey);
    if (focusTimerRef.current !== null) window.clearTimeout(focusTimerRef.current);
    focusTimerRef.current = window.setTimeout(() => {
      focusTimerRef.current = null;
      document.getElementById(`info-tab-${nextKey}`)?.focus();
    }, 0);
  };

  return (
    <div className="flex h-full min-h-0 flex-col">
      {!hideTabs && (
        <div role="tablist" aria-label="会话信息" className="flex items-center gap-1 border-b border-line px-3 pt-3">
          {TABS.map((t) => {
            const Icon = t.icon;
            const active = tab === t.key;
            return (
              <button
                key={t.key}
                id={`info-tab-${t.key}`}
                type="button"
                role="tab"
                aria-selected={active}
                tabIndex={active ? 0 : -1}
                onClick={() => onTabChange(t.key)}
                onKeyDown={(event) => handleTabKeyDown(event, t.key)}
                className={cn(
                  'relative inline-flex h-9 items-center gap-1.5 rounded-t-lg px-3 text-[13px] font-semibold transition-colors',
                  active ? 'text-ink' : 'text-ink-muted hover:text-ink',
                )}
              >
                <Icon className="h-3.5 w-3.5" aria-hidden />
                {t.label}
                <span
                  className={cn(
                    'font-mono-num rounded-full px-1.5 py-0.5 text-[10.5px]',
                    active ? 'bg-ink text-white' : 'bg-secondary text-ink-muted',
                  )}
                >
                  {counts[t.key]}
                </span>
                {active && (
                  <span className="absolute inset-x-2 bottom-0 h-[2px] rounded-full bg-brand" aria-hidden />
                )}
              </button>
            );
          })}
        </div>
      )}

      <div className="scroll-thin min-h-0 flex-1 overflow-y-auto px-3.5 py-3.5">
        {tab === 'process' && (
          <div>
            <div className="mb-3 flex items-center justify-between rounded-xl border border-line bg-surface px-3 py-2.5">
              <div>
                <p className="text-[12.5px] font-semibold text-ink">协作进度</p>
                <p className="mt-0.5 text-[11.5px] text-ink-muted">
                  {running ? '主控 Agent 正在调度子 Agent…' : steps.length ? '本轮协作已完成' : '尚未开始'}
                </p>
              </div>
              <span className="inline-flex items-center gap-1.5">
                {running && <Loader2 className="h-3.5 w-3.5 animate-spin text-run" aria-hidden />}
                <span className="font-mono-num text-[15px] font-bold text-ink">
                  {doneSteps}/{steps.length || 5}
                </span>
              </span>
            </div>
            <ProcessRail steps={steps} onOpenStep={onOpenStep} />
          </div>
        )}

        {tab === 'tasks' && (
          <TaskList tasks={tasks} activeTaskId={activeTaskId} onSelect={onSelectTask} />
        )}

        {tab === 'files' && <FileList files={files} tasks={tasks} onOpenFile={onOpenFile} />}
      </div>
    </div>
  );
})
