import { memo, useState } from 'react';
import { Check, ChevronDown, CircleAlert, Loader2, ListChecks } from 'lucide-react';
import type { ProcessStep } from '@/lib/types';
import { AGENT_MAP } from '@/lib/agents';
import { cn } from '@/lib/utils';
import { AgentAvatar } from './AgentAvatar';

interface ActivityCardProps {
  steps: ProcessStep[];
  running?: boolean;
}

/** Collapsible "已处理 N 个步骤" activity card posted by the lead at the start of a run. */
export const ActivityCard = memo(function ActivityCard({ steps, running = false }: ActivityCardProps) {
  const [open, setOpen] = useState(false);
  const done = steps.filter((s) => s.status === 'done').length;
  const active = running || steps.some((s) => s.status === 'in_progress');
  const headline = active
    ? steps.length
      ? `正在处理 ${steps.length} 个步骤`
      : '正在规划步骤'
    : `已处理 ${done} 个步骤`;

  return (
    <div className="rounded-[14px] border border-line bg-surface">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        className="flex w-full items-center gap-2.5 rounded-[14px] px-3.5 py-2.5 text-left transition-colors hover:bg-secondary/60"
      >
        <span
          className={cn(
            'flex h-7 w-7 shrink-0 items-center justify-center rounded-lg',
            active ? 'bg-run/10 text-run' : 'bg-ok/10 text-ok',
          )}
          aria-hidden
        >
          {active ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
          ) : (
            <ListChecks className="h-3.5 w-3.5" />
          )}
        </span>
        <span className="min-w-0 flex-1">
          <span className="block text-[13px] font-semibold text-ink">{headline}</span>
          <span className="mt-0.5 block text-[11.5px] text-ink-muted">
            主控调度 · {active ? '展开查看当前进展' : '展开查看活动说明'}
          </span>
        </span>
        <ChevronDown
          className={cn('h-4 w-4 shrink-0 text-ink-muted transition-transform', open && 'rotate-180')}
          aria-hidden
        />
      </button>

      {open && (
        <ol className="space-y-1.5 border-t border-line px-3.5 py-3" aria-label="活动步骤说明">
          {steps.length === 0 && (
            <li className="text-[12.5px] text-ink-muted">主控正在规划步骤…</li>
          )}
          {steps.map((step) => {
            const agent = AGENT_MAP[step.agent_id];
            const stepRunning = step.status === 'in_progress';
            const stepDone = step.status === 'done';
            return (
              <li key={step.id} className="flex items-start gap-2.5">
                <span
                  className={cn(
                    'mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full',
                    stepRunning && 'bg-run/15 text-run',
                    stepDone && 'bg-ok/10 text-ok',
                    !stepRunning && !stepDone && 'bg-secondary text-ink-muted',
                  )}
                  aria-hidden
                >
                  {stepRunning ? (
                    <Loader2 className="h-3 w-3 animate-spin" />
                  ) : stepDone ? (
                    <Check className="h-3 w-3" />
                  ) : (
                    <CircleAlert className="h-3 w-3" />
                  )}
                </span>
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                    <span className="text-[12.5px] font-semibold text-ink">
                      {step.seq}. {step.title}
                    </span>
                    <span className="inline-flex items-center gap-1 text-[11px] text-ink-muted">
                      <AgentAvatar
                        agentId={step.agent_id}
                        size="sm"
                        className="h-4 w-4 rounded-[5px] text-[8px]"
                      />
                      {agent?.name}
                    </span>
                  </div>
                  <p className="mt-0.5 text-[12px] leading-relaxed text-ink-muted">{step.detail}</p>
                </div>
              </li>
            );
          })}
        </ol>
      )}
    </div>
  );
})
