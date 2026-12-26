import { useEffect, useRef } from 'react';
import { CheckCircle2, CircleAlert, Loader2, Play, RotateCw, SquareTerminal, X } from 'lucide-react';
import type { RunRecord } from '@/lib/types';
import { sandboxLabel } from '@/lib/sandboxClient';
import { cn } from '@/lib/utils';

export type RunCommandMode = 'args' | 'command';

/** 运行参数 / 完整命令设置入口的状态与回调（由会话页持有，切换页签后不丢失）。 */
export interface RunCommandControls {
  /** 目标文件的默认运行命令（用于提示与「完整命令」预填）。 */
  defaultCommand?: string;
  mode: RunCommandMode;
  onModeChange: (mode: RunCommandMode) => void;
  args: string;
  onArgsChange: (value: string) => void;
  command: string;
  onCommandChange: (value: string) => void;
  onRun: () => void;
}

interface RunPanelProps {
  /** Latest run for the session, or null before the first run. */
  run: RunRecord | null;
  /** Label of the artifact being run (file name), if known. */
  fileName?: string;
  /** True while a run request is in flight (before `run_started` arrives). */
  busy?: boolean;
  onRerun?: () => void;
  onClose: () => void;
  /** 运行参数 / 完整命令设置入口。 */
  controls?: RunCommandControls;
}

const STATUS_META: Record<RunRecord['status'], { label: string; className: string; icon: typeof CheckCircle2 }> = {
  running: { label: '运行中', className: 'bg-[#3b82f6]/20 text-[#7fb3ff]', icon: Loader2 },
  success: { label: '运行成功', className: 'bg-[#4ec9b0]/15 text-[#4ec9b0]', icon: CheckCircle2 },
  failed: { label: '运行失败', className: 'bg-[#f14c4c]/15 text-[#f48771]', icon: CircleAlert },
};

/**
 * Sandbox run output: shows the command executed inside the session container, its live stdout /
 * stderr (driven by `run_output` events) and the final exit code.
 */
export function RunPanel({ run, fileName, busy, onRerun, onClose, controls }: RunPanelProps) {
  const status = run?.status ?? (busy ? 'running' : 'success');
  const meta = STATUS_META[status];
  const controlsBusy = status === 'running' || Boolean(busy);
  const StatusIcon = meta.icon;
  const scrolling = run?.status === 'running';
  const bodyRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!scrolling) return;
    const el = bodyRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [scrolling, run?.output]);

  const runtimeLabel = run ? sandboxLabel(run) : 'Podman 容器 · 等待创建';

  return (
    <div className="flex h-full min-h-0 flex-col bg-[#1e1e1e] text-[#d4d4d4]" data-testid="run-panel">
      <div className="flex shrink-0 flex-wrap items-center gap-x-2 gap-y-1 border-b border-black/50 bg-[#252526] px-3 py-1.5 text-[12px]">
        <span className="inline-flex items-center gap-1.5 font-semibold text-[#f3f3f3]">
          <Play className="h-3.5 w-3.5 text-[#4ec9b0]" aria-hidden />
          运行输出
        </span>
        {fileName && <span className="truncate text-[11.5px] text-[#9d9d9d]">{fileName}</span>}
        <span
          className={cn('inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium', meta.className)}
          data-testid="run-status"
        >
          <StatusIcon className={cn('h-3 w-3', status === 'running' && 'animate-spin')} aria-hidden />
          {status === 'running'
            ? '运行中…'
            : `${meta.label}${run?.exit_code !== null && run?.exit_code !== undefined ? ` · 退出码 ${run.exit_code}` : ''}`}
        </span>
        <span
          className="inline-flex items-center gap-1 rounded-full border border-white/10 px-2 py-0.5 font-mono-num text-[11px] text-[#c5c5c5]"
          data-testid="run-sandbox"
          title={run?.command}
        >
          <SquareTerminal className="h-3 w-3" aria-hidden />
          {runtimeLabel}
        </span>
        <span className="ml-auto flex items-center gap-1">
          {onRerun && (
            <button
              type="button"
              onClick={onRerun}
              disabled={status === 'running' || busy}
              className="flex h-7 items-center gap-1 rounded px-2 text-[11.5px] text-[#c5c5c5] transition-colors hover:bg-white/10 hover:text-white disabled:opacity-40"
              aria-label="重新运行"
            >
              <RotateCw className="h-3 w-3" aria-hidden />
              重新运行
            </button>
          )}
          <button
            type="button"
            onClick={onClose}
            className="flex h-7 w-7 items-center justify-center rounded text-[#c5c5c5] transition-colors hover:bg-white/10 hover:text-white"
            aria-label="关闭运行面板"
          >
            <X className="h-4 w-4" aria-hidden />
          </button>
        </span>
      </div>

      {controls && (
        <form
          className="flex shrink-0 flex-wrap items-center gap-2 border-b border-black/40 bg-[#222222] px-3 py-1.5"
          data-testid="run-command-bar"
          onSubmit={(e) => {
            e.preventDefault();
            if (!controlsBusy) controls.onRun();
          }}
        >
          <div
            role="group"
            aria-label="运行方式"
            className="flex shrink-0 overflow-hidden rounded border border-white/10 text-[11px]"
          >
            <button
              type="button"
              aria-pressed={controls.mode === 'args'}
              onClick={() => controls.onModeChange('args')}
              disabled={controlsBusy}
              className={cn(
                'px-2 py-1 transition-colors disabled:opacity-50',
                controls.mode === 'args'
                  ? 'bg-[#3b82f6]/25 text-[#dbeafe]'
                  : 'text-[#9d9d9d] hover:bg-white/10 hover:text-white',
              )}
            >
              参数
            </button>
            <button
              type="button"
              aria-pressed={controls.mode === 'command'}
              onClick={() => controls.onModeChange('command')}
              disabled={controlsBusy}
              className={cn(
                'px-2 py-1 transition-colors disabled:opacity-50',
                controls.mode === 'command'
                  ? 'bg-[#3b82f6]/25 text-[#dbeafe]'
                  : 'text-[#9d9d9d] hover:bg-white/10 hover:text-white',
              )}
            >
              完整命令
            </button>
          </div>
          {controls.mode === 'args' ? (
            <input
              value={controls.args}
              onChange={(e) => controls.onArgsChange(e.target.value)}
              disabled={controlsBusy}
              placeholder="追加运行参数，例如：data/sales.csv --top 10"
              aria-label="运行参数"
              data-testid="run-args-input"
              title={controls.defaultCommand ? `默认命令：${controls.defaultCommand}` : undefined}
              className="min-w-[180px] flex-1 rounded border border-white/10 bg-[#1e1e1e] px-2 py-1 font-mono-num text-[11.5px] text-[#d4d4d4] placeholder:text-[#7a7a7a] focus:border-[#3b82f6] focus:outline-hidden disabled:opacity-50"
            />
          ) : (
            <input
              value={controls.command}
              onChange={(e) => controls.onCommandChange(e.target.value)}
              disabled={controlsBusy}
              placeholder="完整运行命令，例如：python3 app/main.py --help"
              aria-label="完整运行命令"
              data-testid="run-command-input"
              title={controls.defaultCommand ? `默认命令：${controls.defaultCommand}` : undefined}
              className="min-w-[180px] flex-1 rounded border border-white/10 bg-[#1e1e1e] px-2 py-1 font-mono-num text-[11.5px] text-[#d4d4d4] placeholder:text-[#7a7a7a] focus:border-[#3b82f6] focus:outline-hidden disabled:opacity-50"
            />
          )}
          <button
            type="submit"
            disabled={
              controlsBusy ||
              (controls.mode === 'command' && !controls.command.trim())
            }
            aria-label="按当前设置运行"
            data-testid="run-with-options"
            className="inline-flex h-7 shrink-0 items-center gap-1 rounded bg-[#0e639c] px-2.5 text-[11.5px] font-medium text-white transition-colors hover:bg-[#1177bb] disabled:cursor-not-allowed disabled:opacity-40"
          >
            <Play className="h-3 w-3" aria-hidden />
            运行
          </button>
        </form>
      )}

      {run?.command && (
        <div className="shrink-0 border-b border-black/40 px-3 py-1 font-mono-num text-[11.5px] text-[#9d9d9d]">
          <span className="text-[#4ec9b0]">$</span> {run.command}
        </div>
      )}

      <div
        ref={bodyRef}
        className="scroll-dark min-h-0 flex-1 overflow-auto px-3 py-2 font-mono-num text-[12px] leading-[1.65]"
        data-testid="run-output"
      >
        {run?.output ? (
          <pre className="whitespace-pre-wrap break-words">{run.output}</pre>
        ) : busy ? (
          <p className="text-[#9d9d9d]">正在准备沙箱容器并启动运行…</p>
        ) : (
          <p className="text-[#9d9d9d]">尚未运行。点击代码面板或文件面板中的「运行」在沙箱容器内执行产物。</p>
        )}
      </div>
    </div>
  );
}
