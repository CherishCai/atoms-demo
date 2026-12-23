import { Eye, Maximize2, Minimize2, Play, SquareTerminal, X } from 'lucide-react';
import type { RunRecord, TerminalLine } from '@/lib/types';
import { sandboxLabel } from '@/lib/sandboxClient';
import { cn } from '@/lib/utils';
import { PreviewPanel } from './PreviewPanel';
import { RunPanel, type RunCommandControls } from './RunPanel';
import { TerminalPanel } from './TerminalPanel';

export type DockTab = 'run' | 'terminal' | 'preview';

interface SandboxDockProps {
  tab: DockTab;
  onTabChange: (tab: DockTab) => void;
  onClose: () => void;
  /** Current session id (used by the preview tab). */
  sessionId?: string;
  runs: RunRecord[];
  /** File name of the artifact that was last run (from `file_id`). */
  fileNameForRun: (run: RunRecord | null) => string | undefined;
  runBusy?: boolean;
  onRerun?: () => void;
  /** 运行参数 / 完整命令设置入口。 */
  runControls?: RunCommandControls;
  terminalLines: TerminalLine[];
  terminalBusy?: boolean;
  /** Session file names / paths offered as `cat` / `head` / `wc` completion arguments. */
  terminalFileNames?: string[];
  onTerminalSubmit: (command: string) => void;
  onTerminalClear: () => void;
  /** True while the dock fills the content area (terminal fullscreen mode). */
  fullscreen?: boolean;
  /** Toggles fullscreen; Esc exits fullscreen (handled by the page). */
  onToggleFullscreen?: () => void;
}

/**
 * Dock of the session workspace: switches between the sandbox run output and the
 * interactive terminal attached to the session's container. While open it fills the whole
 * column between the session header and the composer (the timeline yields), and can expand
 * to fullscreen.
 */
export function SandboxDock({
  tab,
  onTabChange,
  onClose,
  sessionId,
  runs,
  fileNameForRun,
  runBusy,
  onRerun,
  runControls,
  terminalLines,
  terminalBusy,
  terminalFileNames,
  onTerminalSubmit,
  onTerminalClear,
  fullscreen = false,
  onToggleFullscreen,
}: SandboxDockProps) {
  const latestRun = runs.length ? runs[runs.length - 1] : null;
  const running = latestRun?.status === 'running';
  const runtimeLabel = latestRun ? sandboxLabel(latestRun) : 'Podman 容器 · 会话隔离';

  return (
    <section
      className={cn(
        'flex flex-col bg-[#1e1e1e] text-[#d4d4d4]',
        fullscreen
          ? 'fixed inset-0 z-[60] h-auto w-auto max-h-none min-h-0 border-t-0'
          : 'w-full min-h-0 flex-1 border-t border-black/60',
      )}
      data-testid="sandbox-dock"
      data-fullscreen={fullscreen ? 'true' : 'false'}
      data-dock-layout={fullscreen ? 'fullscreen' : 'fill'}
      aria-label="运行与终端"
    >
      <div className="flex shrink-0 items-stretch border-b border-black/50 bg-[#1b1b1b]">
        <div className="flex items-stretch" role="tablist" aria-label="运行与终端">
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'run'}
            onClick={() => onTabChange('run')}
            className={cn(
              'relative inline-flex items-center gap-1.5 px-3 text-[12.5px] font-medium transition-colors',
              tab === 'run' ? 'bg-[#1e1e1e] text-[#f3f3f3]' : 'text-[#9d9d9d] hover:text-white',
            )}
          >
            {tab === 'run' && <span aria-hidden className="absolute inset-x-0 top-0 h-[2px] bg-[#3b82f6]" />}
            <Play className="h-3.5 w-3.5" aria-hidden />
            运行输出
            {runs.length > 0 && (
              <span className="rounded-full bg-white/10 px-1.5 text-[10.5px] font-mono-num">{runs.length}</span>
            )}
            {running && <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-[#3b82f6]" aria-hidden />}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'terminal'}
            onClick={() => onTabChange('terminal')}
            className={cn(
              'relative inline-flex items-center gap-1.5 px-3 text-[12.5px] font-medium transition-colors',
              tab === 'terminal' ? 'bg-[#1e1e1e] text-[#f3f3f3]' : 'text-[#9d9d9d] hover:text-white',
            )}
          >
            {tab === 'terminal' && (
              <span aria-hidden className="absolute inset-x-0 top-0 h-[2px] bg-[#3b82f6]" />
            )}
            <SquareTerminal className="h-3.5 w-3.5" aria-hidden />
            终端
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'preview'}
            onClick={() => onTabChange('preview')}
            className={cn(
              'relative inline-flex items-center gap-1.5 px-3 text-[12.5px] font-medium transition-colors',
              tab === 'preview' ? 'bg-[#1e1e1e] text-[#f3f3f3]' : 'text-[#9d9d9d] hover:text-white',
            )}
          >
            {tab === 'preview' && (
              <span aria-hidden className="absolute inset-x-0 top-0 h-[2px] bg-[#3b82f6]" />
            )}
            <Eye className="h-3.5 w-3.5" aria-hidden />
            预览
          </button>
        </div>
        <div className="ml-auto flex items-stretch">
          {onToggleFullscreen && (
            <button
              type="button"
              onClick={onToggleFullscreen}
              className="flex w-9 items-center justify-center text-[#9d9d9d] transition-colors hover:bg-white/10 hover:text-white"
              aria-label={fullscreen ? '退出全屏' : '全屏显示'}
              aria-pressed={fullscreen}
              title={fullscreen ? '退出全屏（Esc）' : '全屏显示'}
            >
              {fullscreen ? (
                <Minimize2 className="h-4 w-4" aria-hidden />
              ) : (
                <Maximize2 className="h-4 w-4" aria-hidden />
              )}
            </button>
          )}
          <button
            type="button"
            onClick={onClose}
            className="flex w-9 items-center justify-center text-[#9d9d9d] transition-colors hover:bg-white/10 hover:text-white"
            aria-label="收起运行与终端面板"
          >
            <X className="h-4 w-4" aria-hidden />
          </button>
        </div>
      </div>

      <div className="min-h-0 flex-1">
        {tab === 'run' ? (
          <RunPanel
            run={latestRun}
            fileName={fileNameForRun(latestRun)}
            busy={runBusy}
            onRerun={onRerun}
            onClose={onClose}
            controls={runControls}
          />
        ) : tab === 'terminal' ? (
          <TerminalPanel
            lines={terminalLines}
            runtimeLabel={runtimeLabel}
            busy={terminalBusy}
            fileNames={terminalFileNames}
            onSubmit={onTerminalSubmit}
            onClear={onTerminalClear}
            onClose={onClose}
            fullscreen={fullscreen}
          />
        ) : (
          <PreviewPanel sessionId={sessionId ?? ''} onClose={onClose} />
        )}
      </div>
    </section>
  );
}
