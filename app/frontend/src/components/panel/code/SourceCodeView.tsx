import { cn } from '@/lib/utils';
import { TOKEN_COLORS, tokenizeLine } from '@/lib/highlight';
import type { CodeTab } from './types';

interface SourceCodeViewProps {
  active: CodeTab;
  displayContent: string;
  lines: string[];
  wrap: boolean;
  formatted: boolean;
}

/** Line-numbered, syntax-highlighted source view for the active tab. */
export function SourceCodeView({ active, displayContent, lines, wrap, formatted }: SourceCodeViewProps) {
  return (
    <div
      className={cn('py-2 font-mono-num text-[12.5px] leading-[1.6]', !wrap && 'min-w-max')}
      data-wrap={wrap ? 'on' : 'off'}
      data-formatted={formatted ? 'true' : 'false'}
    >
      {displayContent === '' && active.streaming && (
        <div className="px-4 py-1 text-[12px] text-[#9d9d9d]" data-testid="code-panel-streaming">
          正在写入文件…
        </div>
      )}
      {(displayContent === '' ? [] : lines).map((line, i) => (
        <div key={i} className="flex hover:bg-white/[0.03]" data-line-number={i + 1}>
          <span className="w-11 shrink-0 select-none pr-3 text-right text-[#6e7681]" aria-hidden>
            {i + 1}
          </span>
          <code className={cn('pr-6', wrap ? 'whitespace-pre-wrap break-words' : 'whitespace-pre')}>
            {tokenizeLine(line, active.language).map((tok, j) => (
              <span key={j} style={{ color: TOKEN_COLORS[tok.kind] }}>
                {tok.text}
              </span>
            ))}
            {line === '' ? ' ' : null}
          </code>
        </div>
      ))}
      {active.streaming && displayContent !== '' && (
        <span className="stream-caret-dark" aria-hidden />
      )}
    </div>
  );
}
