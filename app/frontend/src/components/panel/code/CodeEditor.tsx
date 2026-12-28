import { useMemo, type KeyboardEvent } from 'react';
import { cn } from '@/lib/utils';

interface CodeEditorProps {
  value: string;
  onChange: (value: string) => void;
  onSave?: () => void;
  wrap?: boolean;
  readOnly?: boolean;
  ariaLabel?: string;
}

/** Plain textarea editor with a synced line-number gutter for manual file edits. */
export function CodeEditor({
  value,
  onChange,
  onSave,
  wrap = false,
  readOnly = false,
  ariaLabel = '编辑文件内容',
}: CodeEditorProps) {
  const lines = useMemo(() => (value === '' ? [''] : value.split('\n')), [value]);

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 's') {
      event.preventDefault();
      if (!readOnly) onSave?.();
    }
  };

  return (
    <div
      className="flex min-h-full font-mono-num text-[12.5px] leading-[1.6]"
      data-testid="code-editor"
    >
      <div
        aria-hidden
        className="sticky left-0 shrink-0 select-none bg-[#1e1e1e] py-2 text-[#6e7681]"
      >
        {lines.map((_, index) => (
          <div key={index} className="w-11 pr-3 text-right">
            {index + 1}
          </div>
        ))}
      </div>
      <textarea
        value={value}
        onChange={(event) => onChange(event.target.value)}
        onKeyDown={handleKeyDown}
        aria-label={ariaLabel}
        readOnly={readOnly}
        aria-busy={readOnly || undefined}
        spellCheck={false}
        wrap={wrap ? 'soft' : 'off'}
        className={cn(
          'min-h-[360px] flex-1 resize-none bg-transparent px-3 py-2 text-[#d4d4d4] outline-none',
          wrap ? 'whitespace-pre-wrap break-words' : 'whitespace-pre',
          readOnly && 'cursor-wait opacity-90',
        )}
      />
    </div>
  );
}
