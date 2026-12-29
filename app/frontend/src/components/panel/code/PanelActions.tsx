import { useEffect, useRef, useState } from 'react';
import { Check, Copy, Download, Loader2, Maximize2, Minimize2, PanelRightClose, Play } from 'lucide-react';
import { copyText } from '@/lib/format';
import type { CodeTab } from './types';

interface PanelActionsProps {
  active: CodeTab | undefined;
  displayContent: string;
  onRun?: (tab: CodeTab) => void;
  runBusy?: boolean;
  /** 正文尚未可用（加载中或加载失败）时禁用依赖正文的复制 / 下载按钮。 */
  contentUnavailable?: boolean;
  fullscreen: boolean;
  onToggleFullscreen: () => void;
  onClose: () => void;
}

/** Top-right action buttons: run, copy, download, fullscreen toggle and close panel. */
export function PanelActions({
  active,
  displayContent,
  onRun,
  runBusy,
  contentUnavailable = false,
  fullscreen,
  onToggleFullscreen,
  onClose,
}: PanelActionsProps) {
  const [copied, setCopied] = useState(false);
  const copyTimer = useRef<number | null>(null);

  useEffect(
    () => () => {
      if (copyTimer.current) window.clearTimeout(copyTimer.current);
    },
    [],
  );

  const handleCopy = async () => {
    if (!active || contentUnavailable) return;
    const ok = await copyText(displayContent);
    if (!ok) return;
    setCopied(true);
    if (copyTimer.current) window.clearTimeout(copyTimer.current);
    copyTimer.current = window.setTimeout(() => setCopied(false), 1600);
  };

  const handleDownload = () => {
    if (!active || contentUnavailable) return;
    const blob = new Blob([displayContent], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = active.name;
    a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <div className="flex shrink-0 items-center gap-0.5 border-l border-black/50 px-1.5">
      {onRun && active && (
        <button
          type="button"
          onClick={() => onRun(active)}
          disabled={runBusy || active.streaming}
          className="flex h-7 items-center gap-1 rounded bg-[#3b82f6] px-2 text-[12px] font-semibold text-white transition-colors hover:bg-[#2f6fd8] disabled:opacity-40"
          aria-label="运行当前文件"
          title="在沙箱容器内运行当前产物"
        >
          {runBusy ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden />
          ) : (
            <Play className="h-3.5 w-3.5" aria-hidden />
          )}
          <span className="hidden sm:inline">运行</span>
        </button>
      )}
      <button
        type="button"
        disabled={contentUnavailable}
        aria-disabled={contentUnavailable || undefined}
        onClick={() => void handleCopy()}
        className="flex h-7 items-center gap-1 rounded px-1.5 text-[12px] text-[#c5c5c5] transition-colors hover:bg-white/10 hover:text-white disabled:opacity-40"
        aria-label="复制文件内容"
      >
        {copied ? (
          <Check className="h-3.5 w-3.5 text-[#4ec9b0]" aria-hidden />
        ) : (
          <Copy className="h-3.5 w-3.5" aria-hidden />
        )}
        <span className="hidden sm:inline">{copied ? '已复制' : '复制'}</span>
      </button>
      <button
        type="button"
        disabled={contentUnavailable}
        aria-disabled={contentUnavailable || undefined}
        onClick={handleDownload}
        className="flex h-7 items-center gap-1 rounded px-1.5 text-[12px] text-[#c5c5c5] transition-colors hover:bg-white/10 hover:text-white disabled:opacity-40"
        aria-label="下载当前文件"
      >
        <Download className="h-3.5 w-3.5" aria-hidden />
        <span className="hidden sm:inline">下载</span>
      </button>
      <button
        type="button"
        onClick={onToggleFullscreen}
        className="flex h-7 items-center gap-1 rounded px-1.5 text-[12px] text-[#c5c5c5] transition-colors hover:bg-white/10 hover:text-white"
        aria-label={fullscreen ? '退出代码面板全屏' : '代码面板全屏'}
        aria-pressed={fullscreen}
        title={fullscreen ? '退出全屏（Esc）' : '全屏显示代码面板'}
      >
        {fullscreen ? (
          <Minimize2 className="h-3.5 w-3.5" aria-hidden />
        ) : (
          <Maximize2 className="h-3.5 w-3.5" aria-hidden />
        )}
        <span className="hidden sm:inline">{fullscreen ? '退出全屏' : '全屏'}</span>
      </button>
      <button
        type="button"
        onClick={onClose}
        className="flex h-7 w-7 items-center justify-center rounded text-[#c5c5c5] transition-colors hover:bg-white/10 hover:text-white"
        aria-label="关闭代码面板"
      >
        <PanelRightClose className="h-4 w-4" aria-hidden />
      </button>
    </div>
  );
}
