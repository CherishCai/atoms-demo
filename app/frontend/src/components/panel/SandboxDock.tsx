import { useEffect, useRef } from 'react';
import { Eye, Maximize2, Minimize2, SquareTerminal, X } from 'lucide-react';
import type { RunRecord, TerminalLine } from '@/lib/types';
import { sandboxLabel } from '@/lib/sandboxClient';
import { cn } from '@/lib/utils';
import { PreviewPanel } from './PreviewPanel';
import { TerminalPanel, type RunCommandControls } from './TerminalPanel';

export type DockTab = 'terminal' | 'preview';

const FOCUSABLE_SELECTOR =
  'a[href], button:not([disabled]), input:not([disabled]), textarea:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])';

function focusableIn(root: HTMLElement | null): HTMLElement[] {
  if (!root) return [];
  return Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter((el) => {
    if (el.tabIndex < 0) return false;
    if (el.closest('[hidden]') || el.closest('[aria-hidden="true"]')) return false;
    const style = window.getComputedStyle(el);
    return style.display !== 'none' && style.visibility !== 'hidden';
  });
}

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
 * Dock of the session workspace: switches between the interactive terminal (which also hosts
 * artifact run output) attached to the session's container and the application preview. While
 * open it fills the whole column between the session header and the composer (the timeline
 * yields), and can expand to fullscreen.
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
  const dockRef = useRef<HTMLElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const fullscreenTriggerRef = useRef<HTMLElement | null>(null);

  // Fullscreen behaves as a modal dialog: move focus into the dock, keep Tab inside it,
  // and restore focus to the trigger when fullscreen ends (Esc, toggle or close).
  useEffect(() => {
    if (!fullscreen) return;
    const el = dockRef.current;
    if (!el) return;
    const active = document.activeElement;
    if (!fullscreenTriggerRef.current) {
      fullscreenTriggerRef.current =
        active instanceof HTMLElement && !el.contains(active) ? active : null;
    }
    // The terminal prompt focuses itself when entering fullscreen; only move focus if
    // nothing inside the dock has claimed it yet.
    if (!el.contains(document.activeElement)) {
      const initial = focusableIn(el)[0] ?? el;
      initial?.focus();
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Tab') return;
      const items = focusableIn(el);
      if (items.length === 0) {
        e.preventDefault();
        el.focus();
        return;
      }
      const first = items[0];
      const last = items[items.length - 1];
      const focused = document.activeElement;
      const outside = !(focused instanceof Node) || !el.contains(focused);
      if (e.shiftKey && (outside || focused === first)) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && (outside || focused === last)) {
        e.preventDefault();
        first.focus();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => {
      window.removeEventListener('keydown', onKey, true);
      const trigger = fullscreenTriggerRef.current;
      fullscreenTriggerRef.current = null;
      if (trigger && trigger.isConnected) trigger.focus();
    };
  }, [fullscreen]);

  // 全屏切换页签时，旧面板（例如终端输入框）卸载会使焦点悬空；重新聚焦到当前页签面板的首个可聚焦元素。
  useEffect(() => {
    if (!fullscreen) return;
    const el = dockRef.current;
    const panel = panelRef.current;
    if (!el) return;
    if (panel?.contains(document.activeElement)) return;
    const initial =
      (panel ? focusableIn(panel)[0] : undefined) ?? focusableIn(el)[0] ?? el;
    initial?.focus();
  }, [tab, fullscreen]);

  const handleToggleFullscreen = (event: React.MouseEvent<HTMLButtonElement>) => {
    if (!fullscreen) fullscreenTriggerRef.current = event.currentTarget;
    onToggleFullscreen?.();
  };

  return (
    <section
      ref={dockRef}
      className={cn(
        'flex flex-col bg-[#1e1e1e] text-[#d4d4d4]',
        fullscreen
          ? 'fixed inset-0 z-[60] h-auto w-auto max-h-none min-h-0 border-t-0'
          : 'w-full min-h-0 flex-1 border-t border-black/60',
      )}
      data-testid="sandbox-dock"
      data-fullscreen={fullscreen ? 'true' : 'false'}
      data-dock-layout={fullscreen ? 'fullscreen' : 'fill'}
      role={fullscreen ? 'dialog' : undefined}
      aria-modal={fullscreen ? true : undefined}
      aria-label={fullscreen ? (tab === 'terminal' ? '全屏终端' : '全屏预览') : '运行与终端'}
      tabIndex={fullscreen ? -1 : undefined}
    >
      <div className="flex shrink-0 items-stretch border-b border-black/50 bg-[#1b1b1b]">
        <div className="flex items-stretch" role="tablist" aria-label="运行与终端">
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
            {running && (
              <span
                className="h-1.5 w-1.5 animate-pulse rounded-full bg-[#3b82f6]"
                aria-hidden
              />
            )}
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
              onClick={handleToggleFullscreen}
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

      <div ref={panelRef} className="min-h-0 flex-1">
        {tab === 'terminal' ? (
          <TerminalPanel
            sessionId={sessionId}
            lines={terminalLines}
            runtimeLabel={runtimeLabel}
            busy={terminalBusy}
            fileNames={terminalFileNames}
            onSubmit={onTerminalSubmit}
            onClear={onTerminalClear}
            onClose={onClose}
            fullscreen={fullscreen}
            run={latestRun}
            runFileName={fileNameForRun(latestRun)}
            runBusy={runBusy}
            onRerun={onRerun}
            runControls={runControls}
          />
        ) : (
          <PreviewPanel sessionId={sessionId ?? ''} onClose={onClose} />
        )}
      </div>
    </section>
  );
}
