import { memo } from 'react';
import { ArrowRight, CircleAlert, Check, Loader2, UserCheck, X } from 'lucide-react';
import type { Assignment } from '@/lib/types';
import { AGENT_MAP, agentDisplayName } from '@/lib/agents';
import { cn } from '@/lib/utils';
import { AgentAvatar } from './AgentAvatar';

interface AssignmentCardProps {
  assignment: Assignment;
  onOpenTask?: (taskId: string) => void;
}

const STATUS_LABEL: Record<Assignment['status'], string> = {
  pending: '待接手',
  accepted: '已接手',
  done: '已完成',
  cancelled: '已取消',
};

/** Lead → sub-agent handoff card: who assigned what to whom, and whether it was picked up. */
export const AssignmentCard = memo(function AssignmentCard({ assignment, onOpenTask }: AssignmentCardProps) {
  const from = AGENT_MAP[assignment.from];
  const to = AGENT_MAP[assignment.to];
  const status = assignment.status;
  return (
    <div
      className="rounded-[14px] border border-line bg-surface px-3.5 py-3"
      data-testid="assignment-card"
      data-assignment-status={status}
    >
      <div className="flex flex-wrap items-center gap-1.5 text-[12.5px]">
        <span className="inline-flex items-center gap-1.5 font-semibold text-ink">
          <AgentAvatar agentId={assignment.from} size="sm" className="h-5 w-5 rounded-md text-[9px]" />
          {agentDisplayName(assignment.from)}
        </span>
        <ArrowRight className="h-3.5 w-3.5 shrink-0 text-ink-muted" aria-hidden />
        <span className="inline-flex items-center gap-1.5 font-semibold text-ink">
          <AgentAvatar agentId={assignment.to} size="sm" className="h-5 w-5 rounded-md text-[9px]" />
          {agentDisplayName(assignment.to)}
          <span className="font-normal text-ink-muted">{to?.role}</span>
        </span>
        <span
          className={cn(
            'ml-auto inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-semibold',
            status === 'pending' && 'bg-run/10 text-run',
            status === 'accepted' && 'bg-brand-soft text-brand',
            status === 'done' && 'bg-ok/10 text-ok',
            status === 'cancelled' && 'bg-ink-muted/10 text-ink-muted',
          )}
        >
          {status === 'pending' && <Loader2 className="h-3 w-3 animate-spin" aria-hidden />}
          {status === 'accepted' && <UserCheck className="h-3 w-3" aria-hidden />}
          {status === 'done' && <Check className="h-3 w-3" aria-hidden />}
          {status === 'cancelled' && <X className="h-3 w-3" aria-hidden />}
          {STATUS_LABEL[status]}
        </span>
      </div>

      <p className="mt-2 text-[13.5px] font-semibold leading-snug text-ink">{assignment.title}</p>
      {assignment.detail && (
        <p className="mt-1 text-[12.5px] leading-relaxed text-ink-muted">{assignment.detail}</p>
      )}

      <div className="mt-2 flex flex-wrap items-center gap-1.5 text-[11.5px] text-ink-muted">
        <span className="inline-flex items-center gap-1">
          <CircleAlert className="h-3 w-3 opacity-0" aria-hidden />
          指派：{from?.personName ?? from?.name} → {to?.personName ?? to?.name}
        </span>
        {assignment.task_ref && onOpenTask && (
          <button
            type="button"
            onClick={() => assignment.task_ref && onOpenTask(assignment.task_ref)}
            className="ml-auto inline-flex h-6 items-center rounded-full border border-line bg-canvas px-2 text-[11.5px] font-medium text-ink-muted transition-colors hover:border-ink/20 hover:text-ink"
          >
            查看关联任务 →
          </button>
        )}
      </div>
    </div>
  );
})
