import { memo } from 'react';
import { Check, CircleAlert, Compass, GitBranch, ListChecks, Loader2, Send, ShieldCheck } from 'lucide-react';
import type { ProcessStep, StepKey } from '@/lib/types';
import { AGENT_MAP } from '@/lib/agents';
import { cn } from '@/lib/utils';
import { AgentAvatar } from './AgentAvatar';

const STEP_ICON: Record<StepKey, typeof Compass> = {
  decompose: Compass,
  dispatch: GitBranch,
  execute: ListChecks,
  review: ShieldCheck,
  summarize: Send,
};

export const STEP_ORDER: StepKey[] = ['decompose', 'dispatch', 'execute', 'review', 'summarize'];

interface ProcessRailProps {
  steps: ProcessStep[];
  compact?: boolean;
  /** Opens the step detail in the code panel (clicking the step title). */
  onOpenStep?: (step: ProcessStep) => void;
}

/** Five-stage collaboration rail: decompose → dispatch → execute → review → summarize. */
export const ProcessRail = memo(function ProcessRail({ steps, compact = false, onOpenStep }: ProcessRailProps) {
  if (steps.length === 0) {
    return (
      <div className="rounded-xl border border-dashed border-line px-4 py-6 text-center">
        <p className="text-[13px] font-medium text-ink">等待开始协作</p>
        <p className="mt-1 text-[12px] leading-relaxed text-ink-muted">
          发送需求后，这里会实时展示主控拆解、分派、子 Agent 执行、评审与汇总的进度。
        </p>
      </div>
    );
  }

  return (
    <ol className={cn('relative', compact ? 'space-y-1' : 'space-y-2')} aria-label="协作过程步骤">
      {steps.map((step, i) => {
        const Icon = STEP_ICON[step.key] ?? Compass;
        const running = step.status === 'in_progress';
        const done = step.status === 'done';
        const agent = AGENT_MAP[step.agent_id];
        const isLast = i === steps.length - 1;

        return (
          <li key={step.id} className="relative flex gap-3">
            {!isLast && (
              <span
                aria-hidden
                className={cn(
                  'absolute left-[17px] top-9 h-[calc(100%-16px)] w-px',
                  done ? 'bg-ok/40' : 'bg-line',
                )}
              />
            )}
            <span
              className={cn(
                'relative z-10 mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border transition-colors',
                running && 'border-run/40 bg-run/10 text-run',
                done && 'border-ok/30 bg-ok/10 text-ok',
                !running && !done && 'border-line bg-surface text-ink-muted',
              )}
            >
              {running ? (
                <Loader2 className="h-4 w-4 animate-spin" aria-hidden />
              ) : done ? (
                <Check className="h-4 w-4" aria-hidden />
              ) : (
                <Icon className="h-4 w-4" aria-hidden />
              )}
              {running && (
                <span className="absolute inset-0 -z-10 rounded-xl bg-run/30 animate-soft-ping" aria-hidden />
              )}
            </span>

            <div
              className={cn(
                'min-w-0 flex-1 rounded-xl border px-3 py-2 transition-colors',
                running ? 'border-run/30 bg-run/[0.04]' : 'border-transparent bg-transparent',
              )}
            >
              <div className="flex items-center gap-2">
                <span className="font-mono-num text-[11px] font-semibold text-ink-muted">
                  {String(step.seq).padStart(2, '0')}
                </span>
                <span
                  className={cn(
                    'text-[13.5px] font-semibold',
                    running ? 'text-ink' : done ? 'text-ink' : 'text-ink-muted',
                  )}
                >
                  {onOpenStep ? (
                    <button
                      type="button"
                      onClick={() => onOpenStep(step)}
                      className="rounded text-left underline-offset-2 transition-colors hover:text-brand hover:underline"
                      aria-label={`查看步骤 ${step.title} 详情`}
                    >
                      {step.title}
                    </button>
                  ) : (
                    step.title
                  )}
                </span>
                <span
                  className={cn(
                    'ml-auto inline-flex items-center gap-1 rounded-full px-1.5 py-0.5 text-[10.5px] font-semibold',
                    running && 'bg-run/10 text-run',
                    done && 'bg-ok/10 text-ok',
                    !running && !done && 'bg-secondary text-ink-muted',
                  )}
                >
                  {running ? '进行中' : done ? '已完成' : '待处理'}
                </span>
              </div>
              <p className="mt-0.5 text-[12.5px] leading-relaxed text-ink-muted">{step.detail}</p>
              <div className="mt-1.5 flex items-center gap-1.5">
                <AgentAvatar agentId={step.agent_id} size="sm" className="h-5 w-5 rounded-md text-[9px]" />
                <span className="text-[12px] font-medium text-ink-muted">{agent?.name}</span>
              </div>
            </div>
          </li>
        );
      })}
      {steps.some((s) => s.status === 'pending') && (
        <li className="flex items-center gap-1.5 pl-12 pt-1 text-[11.5px] text-ink-muted">
          <CircleAlert className="h-3 w-3" aria-hidden />
          等待前序步骤完成
        </li>
      )}
    </ol>
  );
})
