import { useState } from 'react';
import { ChevronDown, ChevronUp, ListTodo, Paperclip, X } from 'lucide-react';
import type { QueuedMessage } from '@/lib/types';

interface QueueBarProps {
  items: QueuedMessage[];
  onRemove: (id: string) => void;
}

/** Messages typed while a run is active; they are sent automatically once the run finishes. */
export function QueueBar({ items, onRemove }: QueueBarProps) {
  const [open, setOpen] = useState(true);
  if (items.length === 0) return null;

  return (
    <div className="mb-2.5 rounded-xl border border-line bg-surface">
      <div className="flex items-center gap-2 px-3 py-2">
        <span className="inline-flex items-center gap-1.5 text-[12.5px] font-semibold text-ink">
          <ListTodo className="h-3.5 w-3.5 text-brand" aria-hidden />
          队列 ({items.length})
        </span>
        <span className="min-w-0 flex-1 truncate text-[11.5px] text-ink-muted">
          本轮协作结束后自动发送
        </span>
        <button
          type="button"
          onClick={() => setOpen((v) => !v)}
          aria-expanded={open}
          aria-label={open ? '收起队列' : '展开队列'}
          className="flex h-6 w-6 items-center justify-center rounded-md text-ink-muted transition-colors hover:bg-secondary hover:text-ink"
        >
          {open ? (
            <ChevronDown className="h-3.5 w-3.5" aria-hidden />
          ) : (
            <ChevronUp className="h-3.5 w-3.5" aria-hidden />
          )}
        </button>
      </div>

      {open && (
        <ul className="space-y-1 border-t border-line px-3 py-2" aria-label="待发送队列">
          {items.map((item) => (
            <li key={item.id} className="flex items-start gap-2">
              <div className="min-w-0 flex-1">
                <p className="whitespace-pre-wrap break-words text-[12.5px] leading-relaxed text-ink">
                  {item.content}
                </p>
                {item.attachments && item.attachments.length > 0 && (
                  <div className="mt-1 flex flex-wrap items-center gap-1 text-[11px] text-ink-muted">
                    <Paperclip className="h-3 w-3" aria-hidden />
                    {item.attachments.map((attachment) => (
                      <span
                        key={attachment.id}
                        className="max-w-[140px] truncate rounded bg-secondary px-1.5 py-0.5"
                        title={attachment.filename}
                      >
                        {attachment.filename}
                      </span>
                    ))}
                  </div>
                )}
              </div>
              <button
                type="button"
                onClick={() => onRemove(item.id)}
                aria-label="移出队列"
                className="mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-md text-ink-muted transition-colors hover:bg-secondary hover:text-ink"
              >
                <X className="h-3.5 w-3.5" aria-hidden />
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
