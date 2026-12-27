import { useEffect, useRef, useState } from 'react';
import { ChevronDown, ChevronRight, Loader2 } from 'lucide-react';

/** Simulated backend wait: "正在思考 / 等待响应" placeholder shown before the first chunk arrives. */
export function WaitingState({ label = '正在思考' }: { label?: string }) {
  return (
    <span
      className="inline-flex items-center gap-2 text-[13px] text-ink-muted"
      data-testid="waiting-state"
    >
      <Loader2 className="h-3.5 w-3.5 animate-spin text-run" aria-hidden />
      {label}
      <span className="inline-flex gap-0.5" aria-hidden>
        <span className="h-1 w-1 animate-bounce rounded-full bg-ink-muted [animation-delay:-0.3s]" />
        <span className="h-1 w-1 animate-bounce rounded-full bg-ink-muted [animation-delay:-0.15s]" />
        <span className="h-1 w-1 animate-bounce rounded-full bg-ink-muted" />
      </span>
    </span>
  );
}

/** Collapsible thinking block; auto-collapses once the model moves on to a message or tool. */
export function ThinkingBlock({ content, active }: { content: string; active: boolean }) {
  const [open, setOpen] = useState(active);
  const prevActiveRef = useRef(active);
  useEffect(() => {
    if (prevActiveRef.current && !active) setOpen(false);
    prevActiveRef.current = active;
  }, [active]);
  const preview = content.trim().replace(/\s+/g, ' ').slice(0, 56);
  return (
    <div className="mt-2 first:mt-0" data-testid="thinking-block" data-active={active || undefined}>
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        className="inline-flex max-w-full items-center gap-1 rounded-md px-1 py-0.5 text-[12px] font-medium text-ink-muted transition-colors hover:bg-secondary hover:text-ink"
      >
        {active ? (
          <Loader2 className="h-3 w-3 shrink-0 animate-spin text-run" aria-hidden />
        ) : open ? (
          <ChevronDown className="h-3.5 w-3.5 shrink-0" aria-hidden />
        ) : (
          <ChevronRight className="h-3.5 w-3.5 shrink-0" aria-hidden />
        )}
        <span>{active ? '正在思考' : '思考过程'}</span>
        {!open && preview && (
          <span className="truncate text-[11.5px] text-ink-muted/80">
            {preview}
            {content.trim().length > preview.length ? '…' : ''}
          </span>
        )}
      </button>
      {open && (
        <div
          data-testid="thinking-content"
          className="mt-1.5 whitespace-pre-wrap break-words rounded-[10px] border border-line bg-canvas px-3 py-2 text-[12.5px] leading-[1.7] text-ink-muted"
        >
          {content}
        </div>
      )}
    </div>
  );
}
