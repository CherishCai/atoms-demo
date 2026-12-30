import { memo, type Ref } from 'react';
import {
  Activity,
  ArrowLeft,
  Camera,
  ChevronDown,
  Download,
  Eye,
  FileJson,
  FileText,
  FolderKanban,
  GitBranch,
  Globe,
  Loader2,
  PanelRightClose,
  PanelRightOpen,
  Play,
  SquareTerminal,
} from 'lucide-react';
import type { ProcessStep, Project, Session, SessionUsage } from '@/lib/types';
import { formatCost, formatTokens } from '@/lib/format';
import type { SessionExportFormat } from '@/lib/sessionExport';
import type { DockTab } from '@/components/panel/SandboxDock';
import type { PanelTab } from '@/components/panel/InfoPanel';
import { cn } from '@/lib/utils';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';

interface SessionHeaderProps {
  session: Session;
  project: Project | undefined;
  running: boolean;
  unfinishedSteps: boolean;
  dockTab: DockTab | null;
  onBack: () => void;
  onTogglePreview: () => void;
  onToggleTerminal: () => void;
  previewButtonRef?: Ref<HTMLButtonElement>;
  terminalButtonRef?: Ref<HTMLButtonElement>;
  onExport: (format: SessionExportFormat) => void;
  panelOpen: boolean;
  onTogglePanel: () => void;
  mobilePanel: PanelTab | null;
  onToggleMobilePanel: (key: PanelTab) => void;
  currentStep: ProcessStep | undefined;
  doneCount: number;
  stepCount: number;
  taskCount: number;
  fileCount: number;
  /** 远端模式：显示工作区快照入口。 */
  workspaceToolsEnabled?: boolean;
  onOpenCheckpoints: () => void;
  /** 当前会话的模型用量（远端模式加载，失败静默）。 */
  usage?: SessionUsage | null;
  /** 分叉会话入口。 */
  onFork?: () => void;
  forking?: boolean;
  /** 存在未完成任务 / 未完成步骤且非运行中时提供「继续协作」入口。 */
  canContinue?: boolean;
  onContinue?: () => void;
}

/** Session header: title / status, sandbox / export / panel controls and the narrow-view switcher. */
export const SessionHeader = memo(function SessionHeader({
  session,
  project,
  running,
  unfinishedSteps,
  dockTab,
  onBack,
  onTogglePreview,
  onToggleTerminal,
  previewButtonRef,
  terminalButtonRef,
  onExport,
  panelOpen,
  onTogglePanel,
  mobilePanel,
  onToggleMobilePanel,
  currentStep,
  doneCount,
  stepCount,
  taskCount,
  fileCount,
  workspaceToolsEnabled = false,
  onOpenCheckpoints,
  usage = null,
  onFork,
  forking = false,
  canContinue = false,
  onContinue,
}: SessionHeaderProps) {
  return (
    <header className="flex flex-wrap items-center gap-x-3 gap-y-1.5 border-b border-line px-4 py-3 sm:px-6">
      <button
        type="button"
        onClick={onBack}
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
        <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-[12px] text-ink-muted">
          <FolderKanban className="h-3.5 w-3.5" aria-hidden />
          <span className="truncate">{project?.name ?? '未归属项目'}</span>
          {usage && usage.calls > 0 && (
            <span
              data-testid="session-usage-chip"
              title={`${usage.total_tokens} tokens · ${usage.calls} 次模型调用 · ${formatCost(usage.cost)}`}
              className="inline-flex shrink-0 items-center gap-1 rounded-full bg-secondary px-2 py-0.5 text-[11px] font-medium text-ink-muted"
            >
              <Activity className="h-3 w-3" aria-hidden />
              用量 {formatTokens(usage.total_tokens)} tokens · {formatCost(usage.cost)}
            </span>
          )}
        </div>
      </div>

      <div className="flex items-center gap-1.5">
        {canContinue && onContinue && (
          <button
            type="button"
            onClick={onContinue}
            aria-label="继续协作"
            className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-ink px-2.5 text-[12.5px] font-semibold text-white transition-colors hover:bg-brand"
          >
            <Play className="h-3.5 w-3.5 fill-current" aria-hidden />
            <span className="hidden sm:inline">继续协作</span>
          </button>
        )}
        {onFork && (
          <button
            type="button"
            onClick={onFork}
            disabled={forking}
            aria-label="分叉会话"
            title="从当前会话分叉出一个新副本"
            className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-line bg-surface px-2.5 text-[12.5px] font-medium text-ink-muted transition-colors hover:text-ink disabled:opacity-50"
          >
            <GitBranch className="h-3.5 w-3.5" aria-hidden />
            <span className="hidden sm:inline">{forking ? '分叉中…' : '分叉'}</span>
          </button>
        )}
        {workspaceToolsEnabled && (
          <>
            <button
              type="button"
              onClick={onOpenCheckpoints}
              aria-label="工作区快照"
              className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-line bg-surface px-2.5 text-[12.5px] font-medium text-ink-muted transition-colors hover:text-ink"
            >
              <Camera className="h-3.5 w-3.5" aria-hidden />
              <span className="hidden sm:inline">快照</span>
            </button>
          </>
        )}
        <button
          ref={previewButtonRef}
          type="button"
          onClick={onTogglePreview}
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
          ref={terminalButtonRef}
          type="button"
          onClick={onToggleTerminal}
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
              className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-line bg-surface px-2.5 text-[12.5px] font-medium text-ink-muted transition-colors hover:text-ink"
            >
              <Download className="h-3.5 w-3.5" aria-hidden />
              <span className="hidden sm:inline">导出</span>
              <ChevronDown className="hidden h-3 w-3 text-ink-muted sm:block" aria-hidden />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-60 rounded-xl border-line bg-surface">
            <DropdownMenuLabel className="text-[11.5px] font-medium text-ink-muted">
              导出协作记录
            </DropdownMenuLabel>
            <DropdownMenuItem
              className="gap-2 text-[13px] focus:bg-secondary"
              onSelect={() => onExport('markdown')}
            >
              <FileText className="h-3.5 w-3.5 text-brand" aria-hidden />
              <div className="flex flex-col">
                <span className="font-semibold text-ink">导出为 Markdown</span>
                <span className="text-[11.5px] text-ink-muted">含任务、文件与会话记录，便于阅读归档</span>
              </div>
            </DropdownMenuItem>
            <DropdownMenuItem
              className="gap-2 text-[13px] focus:bg-secondary"
              onSelect={() => onExport('json')}
            >
              <FileJson className="h-3.5 w-3.5 text-brand" aria-hidden />
              <div className="flex flex-col">
                <span className="font-semibold text-ink">导出为 JSON</span>
                <span className="text-[11.5px] text-ink-muted">完整结构化数据，便于迁移或其他工具消费</span>
              </div>
            </DropdownMenuItem>
            <DropdownMenuItem
              className="gap-2 text-[13px] focus:bg-secondary"
              onSelect={() => onExport('html')}
            >
              <Globe className="h-3.5 w-3.5 text-brand" aria-hidden />
              <div className="flex flex-col">
                <span className="font-semibold text-ink">导出为 HTML</span>
                <span className="text-[11.5px] text-ink-muted">自包含离线页面，可直接在浏览器打开或分享</span>
              </div>
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
        <button
          type="button"
          onClick={onTogglePanel}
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
            <>进度 {doneCount}/{stepCount || 5}</>
          )}
        </span>
        {(['process', 'tasks', 'files'] as PanelTab[]).map((k) => (
          <button
            key={k}
            type="button"
            onClick={() => onToggleMobilePanel(k)}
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
              ? `过程 ${stepCount}`
              : k === 'tasks'
                ? `任务 ${taskCount}`
                : `文件 ${fileCount}`}
          </button>
        ))}
      </div>
    </header>
  );
})
