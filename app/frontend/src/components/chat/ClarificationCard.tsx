import { useEffect, useState } from 'react';
import { CircleHelp, SkipForward } from 'lucide-react';
import type { Clarification, QuestionAnswer } from '@/lib/types';
import { cn } from '@/lib/utils';

interface ClarificationCardProps {
  question: Clarification;
  /** Called with the chosen option id, custom text, or `skip: true`. */
  onAnswer?: (answer: QuestionAnswer) => void;
}

/** Lead's interactive single-choice question card: options, countdown, skip / next actions. */
export function ClarificationCard({ question, onAnswer }: ClarificationCardProps) {
  const waiting = question.status === 'waiting';
  const [selected, setSelected] = useState<string | undefined>(question.selected_option_id);
  const [custom, setCustom] = useState(question.custom_text ?? '');
  const [remaining, setRemaining] = useState(() => secondsLeft(question.auto_continue_at));

  useEffect(() => {
    if (!waiting || !question.auto_continue_at) return;
    const tick = () => setRemaining(secondsLeft(question.auto_continue_at));
    tick();
    const timer = window.setInterval(tick, 1000);
    return () => window.clearInterval(timer);
  }, [waiting, question.auto_continue_at]);

  // Auto-continue with the default option when the countdown reaches zero.
  useEffect(() => {
    if (!waiting || !question.auto_continue_at || remaining > 0) return;
    onAnswer?.({ skip: true, expired: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [remaining, waiting]);

  const chosenOption = question.options.find((o) => o.id === question.selected_option_id);
  const canSubmit = Boolean(selected || custom.trim());

  if (!waiting) {
    const summary =
      question.status === 'answered'
        ? question.custom_text?.trim()
          ? `其他：${question.custom_text.trim()}`
          : chosenOption?.label ?? '已选择'
        : question.status === 'expired'
          ? '已自动继续（默认选项）'
          : '已跳过';
    return (
      <div className="rounded-[14px] border border-line bg-canvas px-3.5 py-2.5 text-[12.5px] text-ink-muted">
        <span className="inline-flex items-center gap-1.5">
          <CircleHelp className="h-3.5 w-3.5" aria-hidden />
          问题已确认：<span className="font-medium text-ink">{summary}</span>
        </span>
      </div>
    );
  }

  return (
    <div className="rounded-[14px] border border-line bg-surface">
      <div className="flex items-center justify-between gap-2 border-b border-line px-3.5 py-2.5">
        <span className="inline-flex items-center gap-1.5 text-[13px] font-semibold text-ink">
          <CircleHelp className="h-4 w-4 text-brand" aria-hidden />
          问题
        </span>
        {remaining > 0 && (
          <span className="font-mono-num text-[11.5px] text-ink-muted">
            {remaining} 秒后自动继续
          </span>
        )}
      </div>

      <div className="px-3.5 py-3">
        <p className="text-[13.5px] leading-relaxed text-ink">{question.prompt}</p>

        <div className="mt-2.5 space-y-1.5" role="radiogroup" aria-label="问题选项">
          {question.options.map((opt) => {
            const active = selected === opt.id;
            return (
              <button
                key={opt.id}
                type="button"
                role="radio"
                aria-checked={active}
                onClick={() => {
                  setSelected(opt.id);
                  setCustom('');
                }}
                className={cn(
                  'flex w-full items-center gap-2 rounded-lg border px-2.5 py-2 text-left text-[13px] transition-colors',
                  active
                    ? 'border-brand/40 bg-brand-soft text-ink'
                    : 'border-line bg-surface text-ink hover:border-ink/20',
                )}
              >
                <span
                  className={cn(
                    'flex h-4 w-4 shrink-0 items-center justify-center rounded-full border',
                    active ? 'border-brand' : 'border-ink-muted/50',
                  )}
                  aria-hidden
                >
                  {active && <span className="h-2 w-2 rounded-full bg-brand" />}
                </span>
                {opt.label}
              </button>
            );
          })}

          {question.allow_custom && (
            <div className="flex items-start gap-2 rounded-lg border border-line px-2.5 py-2">
              <span
                className={cn(
                  'mt-1 flex h-4 w-4 shrink-0 items-center justify-center rounded-full border',
                  custom.trim() && !selected ? 'border-brand' : 'border-ink-muted/50',
                )}
                aria-hidden
              >
                {custom.trim() && !selected && <span className="h-2 w-2 rounded-full bg-brand" />}
              </span>
              <input
                value={custom}
                onChange={(e) => {
                  setCustom(e.target.value);
                  if (e.target.value.trim()) setSelected(undefined);
                }}
                placeholder="其他（请输入你的想法）"
                aria-label="其他答案"
                className="min-w-0 flex-1 bg-transparent text-[13px] text-ink placeholder:text-ink-muted/70 focus:outline-none"
              />
            </div>
          )}
        </div>

        <div className="mt-3 flex items-center justify-end gap-2">
          <button
            type="button"
            onClick={() => onAnswer?.({ skip: true })}
            className="inline-flex h-8 items-center gap-1 rounded-full border border-line bg-surface px-3 text-[12.5px] font-medium text-ink-muted transition-colors hover:text-ink"
          >
            <SkipForward className="h-3.5 w-3.5" aria-hidden />
            全部跳过
          </button>
          <button
            type="button"
            disabled={!canSubmit}
            onClick={() =>
              onAnswer?.(selected ? { optionId: selected } : { customText: custom.trim() })
            }
            className="inline-flex h-8 items-center rounded-full bg-ink px-4 text-[12.5px] font-semibold text-white transition-colors hover:bg-brand disabled:cursor-not-allowed disabled:opacity-35"
          >
            下一个
          </button>
        </div>
      </div>
    </div>
  );
}

function secondsLeft(iso?: string): number {
  if (!iso) return 0;
  return Math.max(0, Math.ceil((new Date(iso).getTime() - Date.now()) / 1000));
}
