import { useEffect, useRef } from 'react';
import { CheckCircle2, CircleAlert, Loader2, Play, RotateCw, SquareTerminal, X } from 'lucide-react';
import type { RunRecord } from '@/lib/types';
import { sandboxLabel } from '@/lib/sandboxClient';
import { cn } from '@/lib/utils';

interface RunPanelProps {
  /** Latest run for the session, or null before the first run. */
  run: RunRecord | null;
  /** Label of the artifact being run (file name), if known. */
  fileName?: string;
  /** True while a run request is in flight (before `run_started` arrives). */
  busy?: boolean;
  onRerun?: () => void;
  onClose: () => void;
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
export function RunPanel({ run, fileName, busy, onRerun, onClose }: RunPanelProps) {
  const status = run?.status ?? (busy ? 'running' : 'success');
  const meta = STATUS_META[status];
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
