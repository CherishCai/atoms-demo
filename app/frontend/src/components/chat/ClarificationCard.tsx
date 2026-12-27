import { memo, useEffect, useRef, useState } from 'react';
import { CircleHelp, SkipForward } from 'lucide-react';
import type { Clarification, ClarificationQuestion, QuestionAnswer } from '@/lib/types';
import { cn } from '@/lib/utils';

interface ClarificationCardProps {
  question: Clarification;
  /** Called with the chosen option id, custom text, multi answers, or `skip: true`. */
  onAnswer?: (answer: QuestionAnswer) => void;
}

/** Lead's interactive question card: options, countdown, skip / next actions. */
function ClarificationCardComponent({ question, onAnswer }: ClarificationCardProps) {
  const questions = question.questions ?? [];
  const isMulti = questions.length > 0;
  const waiting = question.status === 'waiting';
  const [selected, setSelected] = useState<string | undefined>(question.selected_option_id);
  const [custom, setCustom] = useState(question.custom_text ?? '');
  const [remaining, setRemaining] = useState(() => secondsLeft(question.auto_continue_at));
  const [selectedMap, setSelectedMap] = useState<Record<string, string[]>>(() => {
    const init: Record<string, string[]> = {};
    for (const q of questions) {
      const item = question.answers?.find((a) => a.question_id === q.id);
      init[q.id] = item?.selected_option_ids ?? [];
    }
    return init;
  });
  const [customMap, setCustomMap] = useState<Record<string, string>>(() => {
    const init: Record<string, string> = {};
    for (const q of questions) {
      const item = question.answers?.find((a) => a.question_id === q.id);
      init[q.id] = item?.custom_text ?? '';
    }
    return init;
  });

  useEffect(() => {
    if (!waiting || !question.auto_continue_at) return;
    setRemaining(secondsLeft(question.auto_continue_at));
    const tick = () => setRemaining(secondsLeft(question.auto_continue_at));
    const timer = window.setInterval(tick, 1000);
    return () => window.clearInterval(timer);
  }, [waiting, question.auto_continue_at]);

  // Auto-continue with the default option when the countdown reaches zero (including a
  // card mounted after its deadline). Compute from the timestamp directly so a changed
  // deadline cannot reuse stale remaining state; guard per deadline to fire only once.
  const expiredFiredRef = useRef<string | null>(null);
  useEffect(() => {
    if (!waiting || !question.auto_continue_at || !onAnswer) return;
    if (secondsLeft(question.auto_continue_at) > 0) return;
    if (expiredFiredRef.current === question.auto_continue_at) return;
    expiredFiredRef.current = question.auto_continue_at;
    onAnswer({ skip: true, expired: true });
  }, [remaining, waiting, question.auto_continue_at, onAnswer]);

  const legacyOptions = question.options ?? [];
  const chosenOption = legacyOptions.find((o) => o.id === question.selected_option_id);

  if (!waiting) {
    if (isMulti) {
      return (
        <div className="rounded-[14px] border border-line bg-canvas px-3.5 py-2.5 text-[12.5px] text-ink-muted">
          <span className="inline-flex items-center gap-1.5">
            <CircleHelp className="h-3.5 w-3.5" aria-hidden />
            问题已确认：
          </span>
          <ul className="mt-1.5 space-y-1">
            {questions.map((q) => (
              <li key={q.id} className="flex items-baseline gap-2">
                <span className="text-ink-muted">{q.prompt}</span>
                <span className="font-medium text-ink">{multiSummary(question, q)}</span>
              </li>
            ))}
          </ul>
        </div>
      );
    }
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

  if (isMulti) {
    const answered = (q: ClarificationQuestion) =>
      (selectedMap[q.id]?.length ?? 0) > 0 || Boolean(customMap[q.id]?.trim());
    const canSubmit = questions.every(answered);

    const toggleOption = (q: ClarificationQuestion, optId: string) => {
      setSelectedMap((prev) => {
        const cur = prev[q.id] ?? [];
        const next = q.multi_select
          ? cur.includes(optId)
            ? cur.filter((id) => id !== optId)
            : [...cur, optId]
          : [optId];
        return { ...prev, [q.id]: next };
      });
      setCustomMap((prev) => ({ ...prev, [q.id]: '' }));
    };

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

        <div className="space-y-4 px-3.5 py-3">
          {questions.map((q) => (
            <div key={q.id}>
              <div className="flex flex-wrap items-center gap-2">
                {q.header && (
                  <span className="rounded-full bg-brand-soft px-2 py-0.5 text-[11px] font-medium text-brand">
                    {q.header}
                  </span>
                )}
                <p className="text-[13.5px] leading-relaxed text-ink">{q.prompt}</p>
              </div>

              <div
                className="mt-2.5 space-y-1.5"
                role={q.multi_select ? 'group' : 'radiogroup'}
                aria-label={q.prompt}
              >
                {q.options.map((opt, index) => {
                  const active = selectedMap[q.id]?.includes(opt.id) ?? false;
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      role={q.multi_select ? 'checkbox' : 'radio'}
                      aria-checked={active}
                      data-option-id={opt.id}
                      onClick={() => toggleOption(q, opt.id)}
                      onKeyDown={(e) => {
                        if (q.multi_select) return;
                        if (!['ArrowDown', 'ArrowUp', 'ArrowLeft', 'ArrowRight'].includes(e.key)) {
                          return;
                        }
                        e.preventDefault();
                        const delta = e.key === 'ArrowDown' || e.key === 'ArrowRight' ? 1 : -1;
                        const next = q.options[(index + delta + q.options.length) % q.options.length];
                        toggleOption(q, next.id);
                        e.currentTarget.parentElement
                          ?.querySelector<HTMLButtonElement>(`[data-option-id="${CSS.escape(next.id)}"]`)
                          ?.focus();
                      }}
                      className={cn(
                        'flex w-full items-start gap-2 rounded-lg border px-2.5 py-2 text-left text-[13px] transition-colors',
                        active
                          ? 'border-brand/40 bg-brand-soft text-ink'
                          : 'border-line bg-surface text-ink hover:border-ink/20',
                      )}
                    >
                      <span
                        className={cn(
                          'mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center border',
                          q.multi_select ? 'rounded-xs' : 'rounded-full',
                          active ? 'border-brand' : 'border-ink-muted/50',
                        )}
                        aria-hidden
                      >
                        {active &&
                          (q.multi_select ? (
                            <span className="h-2 w-2 rounded-[2px] bg-brand" />
                          ) : (
                            <span className="h-2 w-2 rounded-full bg-brand" />
                          ))}
                      </span>
                      <span className="flex min-w-0 flex-col">
                        <span>{opt.label}</span>
                        {opt.description && (
                          <span className="mt-0.5 text-[11.5px] leading-relaxed text-ink-muted">
                            {opt.description}
                          </span>
                        )}
                      </span>
                    </button>
                  );
                })}

                {question.allow_custom && (
                  <div className="flex items-start gap-2 rounded-lg border border-line px-2.5 py-2">
                    <span
                      className={cn(
                        'mt-1 flex h-4 w-4 shrink-0 items-center justify-center rounded-full border',
                        customMap[q.id]?.trim() && !(selectedMap[q.id]?.length ?? 0)
                          ? 'border-brand'
                          : 'border-ink-muted/50',
                      )}
                      aria-hidden
                    >
                      {customMap[q.id]?.trim() && !(selectedMap[q.id]?.length ?? 0) && (
                        <span className="h-2 w-2 rounded-full bg-brand" />
                      )}
                    </span>
                    <input
                      value={customMap[q.id] ?? ''}
                      onChange={(e) => {
                        const value = e.target.value;
                        setCustomMap((prev) => ({ ...prev, [q.id]: value }));
                        if (value.trim()) {
                          setSelectedMap((prev) => ({ ...prev, [q.id]: [] }));
                        }
                      }}
                      placeholder="其他（请输入你的想法）"
                      aria-label={`其他答案-${q.id}`}
                      className="min-w-0 flex-1 bg-transparent text-[13px] text-ink placeholder:text-ink-muted/70 focus:outline-hidden"
                    />
                  </div>
                )}
              </div>
            </div>
          ))}

          <div className="flex items-center justify-end gap-2">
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
                onAnswer?.({
                  answers: questions.map((q) => ({
                    question_id: q.id,
                    selected_option_ids: selectedMap[q.id] ?? [],
                    custom_text: customMap[q.id]?.trim() || null,
                  })),
                })
              }
              className="inline-flex h-8 items-center rounded-full bg-ink px-4 text-[12.5px] font-semibold text-white transition-colors hover:bg-brand disabled:cursor-not-allowed disabled:opacity-35"
            >
              提交
            </button>
          </div>
        </div>
      </div>
    );
  }

  const canSubmit = Boolean(selected || custom.trim());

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
          {legacyOptions.map((opt) => {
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
                className="min-w-0 flex-1 bg-transparent text-[13px] text-ink placeholder:text-ink-muted/70 focus:outline-hidden"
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

export const ClarificationCard = memo(ClarificationCardComponent);

/** Per-question summary text for a finished multi-question card. */
function multiSummary(question: Clarification, q: ClarificationQuestion): string {
  if (question.status === 'skipped') return '已跳过';
  const item = question.answers?.find((a) => a.question_id === q.id);
  const labels = (item?.selected_option_ids ?? []).map((id) => {
    return q.options.find((o) => o.id === id)?.label ?? id;
  });
  const customText = item?.custom_text?.trim();
  const parts: string[] = [];
  if (customText) parts.push(`其他：${customText}`);
  if (labels.length > 0) parts.push(labels.join('、'));
  if (parts.length > 0) return parts.join('；');
  if (question.status === 'expired') return '已自动继续（默认选项）';
  return '已选择';
}

function secondsLeft(iso?: string): number {
  if (!iso) return 0;
  return Math.max(0, Math.ceil((new Date(iso).getTime() - Date.now()) / 1000));
}
