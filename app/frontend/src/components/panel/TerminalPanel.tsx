import { useEffect, useMemo, useRef, useState } from 'react';
import { Eraser, Loader2, SquareTerminal, X } from 'lucide-react';
import type { TerminalLine } from '@/lib/types';
import { completeCommand, historyFromLines, stepHistory, suggestCommands } from '@/lib/terminalHistory';
import { cn } from '@/lib/utils';

interface TerminalPanelProps {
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
}

const STREAM_CLASS: Record<TerminalLine['stream'], string> = {
  stdout: 'text-[#d4d4d4]',
  stderr: 'text-[#f48771]',
  input: 'text-[#7fb3ff] font-semibold',
  system: 'text-[#9d9d9d] italic',
};

/**
 * Interactive terminal attached to the session's sandbox container. Commands are validated by a
 * whitelist on the backend; without a container runtime the mock stream answers with demo output.
 * The prompt keeps command history (↑ / ↓, derived from the persisted transcript) and offers
 * command / file suggestions (click or Tab to complete).
 */
export function TerminalPanel({
  lines,
  runtimeLabel,
  busy,
  fileNames = [],
  onSubmit,
  onClear,
  onClose,
  fullscreen = false,
}: TerminalPanelProps) {
  const [input, setInput] = useState('');
  const [historyCursor, setHistoryCursor] = useState<number | null>(null);
  const draftRef = useRef('');
  const bodyRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const lastLen = lines.reduce((n, l) => n + l.text.length, 0);
  const history = useMemo(() => historyFromLines(lines), [lines]);
  const suggestions = useMemo(
    () => (busy ? [] : suggestCommands(input, fileNames)),
    [busy, input, fileNames],
  );

  useEffect(() => {
    const el = bodyRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [lastLen]);

  // Entering fullscreen focuses the prompt so the user can type right away.
  useEffect(() => {
    if (fullscreen) inputRef.current?.focus();
  }, [fullscreen]);

  const submit = () => {
    const cmd = input.trim();
    if (!cmd || busy) return;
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

      <div
        ref={bodyRef}
        className="scroll-dark min-h-0 flex-1 overflow-auto px-3 py-2 font-mono-num text-[12px] leading-[1.65]"
        data-testid="terminal-output"
      >
        {lines.length === 0 ? (
          <p className="text-[#9d9d9d]">
            已连接到会话沙箱容器。输入命令后回车执行（例如 ls、cat 调研报告.md、wc -l models.rs、rustc models.rs）。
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
          placeholder={busy ? '命令执行中…' : '输入命令，例如 ls 或 cat 调研报告.md'}
          aria-label="终端命令输入"
          className={cn(
            'min-w-0 flex-1 bg-transparent font-mono-num placeholder:text-[#6e7681] focus:outline-hidden',
            fullscreen ? 'text-[13px] text-[#f3f3f3]' : 'text-[12px] text-[#f3f3f3]',
          )}
          autoComplete="off"
          spellCheck={false}
        />
        <button
          type="submit"
          disabled={busy || !input.trim()}
          className="inline-flex h-7 items-center gap-1 rounded bg-[#3b82f6] px-2.5 text-[11.5px] font-semibold text-white transition-colors hover:bg-[#2f6fd8] disabled:opacity-40"
          aria-label="执行命令"
        >
          {busy ? <Loader2 className="h-3 w-3 animate-spin" aria-hidden /> : null}
          执行
        </button>
      </form>
    </div>
  );
}
