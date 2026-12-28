import { useEffect, useMemo, useRef, useState } from 'react';
import { useParams } from 'react-router-dom';
import { CheckCircle2, CircleAlert, Eraser, Loader2, Play, RotateCw, SquareTerminal, X } from 'lucide-react';
import type { RunRecord, TerminalLine } from '@/lib/types';
import { completeCommand, historyFromLines, stepHistory, suggestCommands } from '@/lib/terminalHistory';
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

interface TerminalPanelProps {
  /** Current session id; resets local prompt input / history when switching sessions. */
  sessionId?: string;
  lines: TerminalLine[];
  runtimeLabel: string;
  busy?: boolean;
  /** File names available in the session, used for `cat` / `head` / `wc` completion. */
  fileNames?: string[];
  onSubmit: (command: string) => void;
  onClear: () => void;
  onClose: () => void;
  /** True while the dock fills the content area (fullscreen mode; Esc exits). */
  fullscreen?: boolean;
  /** Latest sandbox run, merged into the terminal as status badge and transcript lines. */
  run?: RunRecord | null;
  /** Label of the artifact being run (file name), if known. */
  runFileName?: string;
  /** True while a run request is in flight (before `run_started` arrives). */
  runBusy?: boolean;
  onRerun?: () => void;
  /** 运行参数 / 完整命令设置入口。 */
  runControls?: RunCommandControls;
}

const STREAM_CLASS: Record<TerminalLine['stream'], string> = {
  stdout: 'text-[#d4d4d4]',
  stderr: 'text-[#f48771]',
  input: 'text-[#7fb3ff] font-semibold',
  system: 'text-[#9d9d9d] italic',
};

const RUN_STATUS_META: Record<
  RunRecord['status'],
  { label: string; className: string; icon: typeof CheckCircle2 }
> = {
  running: { label: '运行中', className: 'bg-[#3b82f6]/20 text-[#7fb3ff]', icon: Loader2 },
  success: { label: '运行成功', className: 'bg-[#4ec9b0]/15 text-[#4ec9b0]', icon: CheckCircle2 },
  failed: { label: '运行失败', className: 'bg-[#f14c4c]/15 text-[#f48771]', icon: CircleAlert },
};

/**
 * Interactive terminal attached to the session's sandbox container, also hosting artifact run
 * output and run options. Commands are validated by a shared whitelist on the backend; without a
 * container runtime the mock stream answers with demo output. The prompt keeps command history
 * (↑ / ↓, derived from the persisted transcript) and offers command / file suggestions.
 */
export function TerminalPanel({
  sessionId,
  lines,
  runtimeLabel,
  busy,
  fileNames = [],
  onSubmit,
  onClear,
  onClose,
  fullscreen = false,
  run = null,
  runFileName,
  runBusy = false,
  onRerun,
  runControls,
}: TerminalPanelProps) {
  const [input, setInput] = useState('');
  const [historyCursor, setHistoryCursor] = useState<number | null>(null);
  const draftRef = useRef('');
  const bodyRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const lastLen = lines.reduce((n, l) => n + l.text.length, 0);
  // 会话隔离：优先使用显式 sessionId，其次读取当前路由的会话参数；
  // 组件脱离路由渲染时再从运行记录 / 终端行推导当前会话。
  const routeParams = useParams();
  const routeSessionId = typeof routeParams.sessionId === 'string' ? routeParams.sessionId : undefined;
  const sessionKey =
    sessionId ??
    routeSessionId ??
    run?.session_id ??
    lines.find((line) => line.session_id)?.session_id ??
    '';
  const history = useMemo(() => historyFromLines(lines), [lines]);
  const runInProgress = Boolean(runBusy) || run?.status === 'running';
  const controlsBusy = runInProgress || Boolean(busy);
  const commandBusy = controlsBusy;
  const suggestions = useMemo(
    () => (commandBusy ? [] : suggestCommands(input, fileNames)),
    [commandBusy, input, fileNames],
  );
  const runStatusKey: RunRecord['status'] | null = run?.status ?? (runBusy ? 'running' : null);
  const runMeta = runStatusKey ? RUN_STATUS_META[runStatusKey] : null;
  const RunStatusIcon = runMeta?.icon;
  const exitSuffix =
    run?.status !== 'running' && run?.exit_code !== null && run?.exit_code !== undefined
      ? ` · 退出码 ${run.exit_code}`
      : '';

  useEffect(() => {
    const el = bodyRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [lastLen]);

  // 切换会话时清空未提交输入、历史游标与草稿，避免把会话 A 的终端输入带到会话 B。
  useEffect(() => {
    setInput('');
    setHistoryCursor(null);
    draftRef.current = '';
  }, [sessionKey]);

  // Entering fullscreen focuses the prompt so the user can type right away.
  useEffect(() => {
    if (fullscreen) inputRef.current?.focus();
  }, [fullscreen]);

  const submit = () => {
    const cmd = input.trim();
    if (!cmd || commandBusy) return;
    setInput('');
    setHistoryCursor(null);
    draftRef.current = '';
    onSubmit(cmd);
  };

  const applySuggestion = (value: string) => {
    setInput(value);
    setHistoryCursor(null);
    inputRef.current?.focus();
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
      if (history.length === 0) return;
      e.preventDefault();
      if (historyCursor === null && e.key === 'ArrowUp') draftRef.current = input;
      const next = stepHistory(history, historyCursor, draftRef.current, e.key === 'ArrowUp' ? 'up' : 'down');
      if (!next) return;
      setHistoryCursor(next.cursor);
      setInput(next.value);
      return;
    }
    if (e.key === 'Tab') {
      const completed = completeCommand(input, fileNames);
      if (!completed) return;
      e.preventDefault();
      setInput(completed);
      setHistoryCursor(null);
    }
  };

  return (
    <div
      className={cn(
        'flex h-full min-h-0 flex-col bg-[#1e1e1e] text-[#d4d4d4]',
        fullscreen && 'text-[13px]',
      )}
      data-testid="terminal-panel"
      data-fullscreen={fullscreen ? 'true' : 'false'}
    >
      <div className="flex shrink-0 items-center gap-2 border-b border-black/50 bg-[#252526] px-3 py-1.5 text-[12px]">
        <span className="inline-flex items-center gap-1.5 font-semibold text-[#f3f3f3]">
          <SquareTerminal className="h-3.5 w-3.5 text-[#4ec9b0]" aria-hidden />
          终端
        </span>
        <span
          className="inline-flex items-center gap-1 rounded-full border border-white/10 px-2 py-0.5 font-mono-num text-[11px] text-[#c5c5c5]"
          data-testid="terminal-runtime"
        >
          {runtimeLabel}
        </span>
        <span className="ml-auto flex items-center gap-1">
          {fullscreen && (
            <span className="mr-1 hidden text-[11px] text-[#9d9d9d] sm:inline">全屏模式 · 按 Esc 退出</span>
          )}
          <button
            type="button"
            onClick={onClear}
            className="flex h-7 items-center gap-1 rounded px-2 text-[11.5px] text-[#c5c5c5] transition-colors hover:bg-white/10 hover:text-white"
            aria-label="清屏"
          >
            <Eraser className="h-3 w-3" aria-hidden />
            清屏
          </button>
          <button
            type="button"
            onClick={onClose}
            className="flex h-7 w-7 items-center justify-center rounded text-[#c5c5c5] transition-colors hover:bg-white/10 hover:text-white"
            aria-label="关闭终端"
          >
            <X className="h-4 w-4" aria-hidden />
          </button>
        </span>
      </div>

      {(run || runBusy || runControls) && (
        <div
          className="flex shrink-0 flex-wrap items-center gap-x-2 gap-y-1.5 border-b border-black/50 bg-[#222222] px-3 py-1.5 text-[11.5px]"
          data-testid="run-bar"
        >
          {(run || runBusy) && runMeta && RunStatusIcon && (
            <span className="inline-flex shrink-0 items-center gap-1.5">
              {runFileName && (
                <span className="max-w-[140px] truncate text-[#9d9d9d]" title={run?.command}>
                  {runFileName}
                </span>
              )}
              <span
                className={cn(
                  'inline-flex items-center gap-1 rounded-full px-2 py-0.5 font-medium',
                  runMeta.className,
                )}
                data-testid="run-status"
              >
                <RunStatusIcon className={cn('h-3 w-3', runStatusKey === 'running' && 'animate-spin')} aria-hidden />
                {runStatusKey === 'running' ? '运行中…' : `${runMeta.label}${exitSuffix}`}
              </span>
              {run && onRerun && (
                <button
                  type="button"
                  onClick={onRerun}
                  disabled={runInProgress || busy}
                  className="flex h-6 items-center gap-1 rounded px-1.5 text-[11px] text-[#c5c5c5] transition-colors hover:bg-white/10 hover:text-white disabled:opacity-40"
                  aria-label="重新运行"
                >
                  <RotateCw className="h-3 w-3" aria-hidden />
                  重新运行
                </button>
              )}
            </span>
          )}
          {runControls && (
            <form
              className="flex min-w-[220px] flex-1 flex-wrap items-center gap-2"
              data-testid="run-command-bar"
              onSubmit={(e) => {
                e.preventDefault();
                if (!controlsBusy) runControls.onRun();
              }}
            >
              <div
                role="group"
                aria-label="运行方式"
                className="flex shrink-0 overflow-hidden rounded border border-white/10 text-[11px]"
              >
                <button
                  type="button"
                  aria-pressed={runControls.mode === 'args'}
                  onClick={() => runControls.onModeChange('args')}
                  disabled={controlsBusy}
                  className={cn(
                    'px-2 py-1 transition-colors disabled:opacity-50',
                    runControls.mode === 'args'
                      ? 'bg-[#3b82f6]/25 text-[#dbeafe]'
                      : 'text-[#9d9d9d] hover:bg-white/10 hover:text-white',
                  )}
                >
                  参数
                </button>
                <button
                  type="button"
                  aria-pressed={runControls.mode === 'command'}
                  onClick={() => runControls.onModeChange('command')}
                  disabled={controlsBusy}
                  className={cn(
                    'px-2 py-1 transition-colors disabled:opacity-50',
                    runControls.mode === 'command'
                      ? 'bg-[#3b82f6]/25 text-[#dbeafe]'
                      : 'text-[#9d9d9d] hover:bg-white/10 hover:text-white',
                  )}
                >
                  完整命令
                </button>
              </div>
              {runControls.mode === 'args' ? (
                <input
                  value={runControls.args}
                  onChange={(e) => runControls.onArgsChange(e.target.value)}
                  disabled={controlsBusy}
                  placeholder="追加运行参数，例如：data/sales.csv --top 10"
                  aria-label="运行参数"
                  data-testid="run-args-input"
                  title={runControls.defaultCommand ? `默认命令：${runControls.defaultCommand}` : undefined}
                  className="min-w-[160px] flex-1 rounded border border-white/10 bg-[#1e1e1e] px-2 py-1 font-mono-num text-[11px] text-[#d4d4d4] placeholder:text-[#7a7a7a] focus:border-[#3b82f6] focus:outline-hidden disabled:opacity-50"
                />
              ) : (
                <input
                  value={runControls.command}
                  onChange={(e) => runControls.onCommandChange(e.target.value)}
                  disabled={controlsBusy}
                  placeholder="完整运行命令，例如：python3 app/main.py --help"
                  aria-label="完整运行命令"
                  data-testid="run-command-input"
                  title={runControls.defaultCommand ? `默认命令：${runControls.defaultCommand}` : undefined}
                  className="min-w-[160px] flex-1 rounded border border-white/10 bg-[#1e1e1e] px-2 py-1 font-mono-num text-[11px] text-[#d4d4d4] placeholder:text-[#7a7a7a] focus:border-[#3b82f6] focus:outline-hidden disabled:opacity-50"
                />
              )}
              <button
                type="submit"
                disabled={controlsBusy || (runControls.mode === 'command' && !runControls.command.trim())}
                aria-label="按当前设置运行"
                data-testid="run-with-options"
                className="inline-flex h-6 shrink-0 items-center gap-1 rounded bg-[#0e639c] px-2 text-[11px] font-medium text-white transition-colors hover:bg-[#1177bb] disabled:cursor-not-allowed disabled:opacity-40"
              >
                <Play className="h-3 w-3" aria-hidden />
                运行
              </button>
            </form>
          )}
        </div>
      )}

      <div
        ref={bodyRef}
        className="scroll-dark min-h-0 flex-1 overflow-auto px-3 py-2 font-mono-num text-[12px] leading-[1.65]"
        data-testid="terminal-output"
      >
        {lines.length === 0 ? (
          <p className="text-[#9d9d9d]">
            已连接到会话沙箱容器。输入命令后回车执行（例如 ls、cat 调研报告.md、wc -l models.rs、rustc models.rs），运行产物时输出也会追加到这里。
          </p>
        ) : (
          lines.map((line) => (
            <pre key={line.id} className={cn('whitespace-pre-wrap break-words', STREAM_CLASS[line.stream])}>
              {line.text}
              {line.open && line.stream !== 'input' ? <span className="stream-caret-dark" aria-hidden /> : null}
            </pre>
          ))
        )}
      </div>

      {suggestions.length > 0 && (
        <div
          className="flex shrink-0 flex-wrap items-center gap-1 border-t border-black/50 bg-[#1b1b1b] px-3 py-1.5"
          role="listbox"
          aria-label="命令建议"
          data-testid="terminal-suggestions"
        >
          {suggestions.map((suggestion) => (
            <button
              key={suggestion}
              type="button"
              role="option"
              aria-selected={false}
              onClick={() => applySuggestion(suggestion)}
              className="rounded border border-white/10 bg-white/5 px-2 py-0.5 font-mono-num text-[11px] text-[#c5c5c5] transition-colors hover:border-[#3b82f6]/60 hover:bg-[#3b82f6]/15 hover:text-white"
            >
              {suggestion}
            </button>
          ))}
        </div>
      )}

      <form
        className="flex shrink-0 items-center gap-2 border-t border-black/50 bg-[#252526] px-3 py-1.5"
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        <span className="font-mono-num text-[12px] text-[#4ec9b0]" aria-hidden>
          $
        </span>
        <input
          ref={inputRef}
          value={input}
          onChange={(e) => {
            setInput(e.target.value);
            setHistoryCursor(null);
          }}
          onKeyDown={handleKeyDown}
          disabled={commandBusy}
          placeholder={
            runInProgress
              ? '运行中…'
              : commandBusy
                ? '命令执行中…'
                : '输入命令，例如 ls 或 cat 调研报告.md'
          }
          aria-label="终端命令输入"
          className={cn(
            'min-w-0 flex-1 bg-transparent font-mono-num placeholder:text-[#6e7681] focus:outline-hidden disabled:opacity-50',
            fullscreen ? 'text-[13px] text-[#f3f3f3]' : 'text-[12px] text-[#f3f3f3]',
          )}
          autoComplete="off"
          spellCheck={false}
        />
        <button
          type="submit"
          disabled={commandBusy || !input.trim()}
          className="inline-flex h-7 items-center gap-1 rounded bg-[#3b82f6] px-2.5 text-[11.5px] font-semibold text-white transition-colors hover:bg-[#2f6fd8] disabled:opacity-40"
          aria-label="执行命令"
        >
          {commandBusy ? <Loader2 className="h-3 w-3 animate-spin" aria-hidden /> : null}
          执行
        </button>
      </form>
    </div>
  );
}
