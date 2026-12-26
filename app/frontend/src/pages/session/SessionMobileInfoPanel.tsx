import type { FileArtifact, ProcessStep, Session, Task } from '@/lib/types';
import { InfoPanel, type PanelTab } from '@/components/panel/InfoPanel';

interface SessionMobileInfoPanelProps {
  session: Session;
  steps: ProcessStep[];
  tasks: Task[];
  files: FileArtifact[];
  tab: PanelTab;
  onTabChange: (tab: PanelTab) => void;
  activeTaskId: string | null;
  onSelectTask: (taskId: string) => void;
  onOpenFile: (fileId: string) => void;
  onOpenStep: (step: ProcessStep) => void;
}

/** Narrow-view info panel: fills the content area between header and composer. */
export function SessionMobileInfoPanel({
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
}: SessionMobileInfoPanelProps) {
  return (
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
        tab={tab}
        onTabChange={onTabChange}
        hideTabs
        activeTaskId={activeTaskId}
        onSelectTask={onSelectTask}
        onOpenFile={onOpenFile}
        onOpenStep={onOpenStep}
      />
    </div>
  );
}
