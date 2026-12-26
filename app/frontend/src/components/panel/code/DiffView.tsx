import { cn } from '@/lib/utils';
import type { DiffLine } from '@/lib/diff';

interface DiffViewProps {
  compareVersion: number;
  diffResult: DiffLine[];
  diffStat: { additions: number; deletions: number };
  wrap: boolean;
  onExit: () => void;
}

/** Unified line diff between a historical version and the current file content. */
export function DiffView({ compareVersion, diffResult, diffStat, wrap, onExit }: DiffViewProps) {
  return (
    <div data-testid="code-diff" className="min-w-0">
      <div className="sticky top-0 z-10 flex flex-wrap items-center gap-2 border-b border-black/40 bg-[#252526] px-3 py-1.5 text-[11.5px] text-[#c5c5c5]">
        <span className="font-medium text-[#f3f3f3]">对比：v{compareVersion} → 当前</span>
        <span className="font-mono-num text-[#4ec9b0]" data-testid="diff-additions">
          +{diffStat.additions}
        </span>
        <span className="font-mono-num text-[#f48771]" data-testid="diff-deletions">
          -{diffStat.deletions}
        </span>
        <button
          type="button"
          onClick={onExit}
          aria-label="退出对比"
          className="ml-auto rounded px-1.5 py-0.5 text-[11px] text-[#c5c5c5] transition-colors hover:bg-white/10 hover:text-white"
        >
          退出对比
        </button>
      </div>
      {diffResult.length === 0 ? (
        <p className="px-4 py-3 text-[12px] text-[#9d9d9d]">该版本与当前内容一致</p>
      ) : (
        <div className="py-2 font-mono-num text-[12.5px] leading-[1.6]">
          {diffResult.map((line, i) => (
            <div
              key={i}
              data-testid={`diff-${line.kind}`}
              className={cn(
                'flex',
                line.kind === 'add' && 'bg-[#1e3a2a]',
                line.kind === 'remove' && 'bg-[#4b1818]',
              )}
            >
              <span className="w-9 shrink-0 select-none pr-2 text-right text-[#6e7681]" aria-hidden>
                {line.oldLine ?? ''}
              </span>
              <span className="w-9 shrink-0 select-none pr-2 text-right text-[#6e7681]" aria-hidden>
                {line.newLine ?? ''}
              </span>
              <span
                className={cn(
                  'w-4 shrink-0 select-none',
                  line.kind === 'add'
                    ? 'text-[#4ec9b0]'
                    : line.kind === 'remove'
                      ? 'text-[#f48771]'
                      : 'text-transparent',
                )}
                aria-hidden
              >
                {line.kind === 'add' ? '+' : line.kind === 'remove' ? '-' : ' '}
              </span>
              <code className={cn('pr-6', wrap ? 'whitespace-pre-wrap break-words' : 'whitespace-pre')}>
                {line.text || ' '}
              </code>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
