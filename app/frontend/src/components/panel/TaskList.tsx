import { Check, CircleDot, Loader2 } from 'lucide-react';
import type { Task } from '@/lib/types';
import { AGENT_MAP } from '@/lib/agents';
import { cn } from '@/lib/utils';
import { AgentAvatar } from '@/components/chat/AgentAvatar';

interface TaskListProps {
  tasks: Task[];
  activeTaskId?: string | null;
  onSelect?: (taskId: string) => void;
}

export function TaskList({ tasks, activeTaskId, onSelect }: TaskListProps) {
  if (tasks.length === 0) {
    return (
      <div className="rounded-xl border border-dashed border-line px-4 py-6 text-center">
        <p className="text-[13px] font-medium text-ink">暂无任务</p>
        <p className="mt-1 text-[12px] leading-relaxed text-ink-muted">
          主控 Agent 拆解需求后，任务会出现在这里，并随执行进度更新状态。
        </p>
      </div>
    );
  }

  return (
    <ul className="space-y-2" aria-label="任务清单">
      {tasks.map((task) => {
        const agent = AGENT_MAP[task.assignee_agent_id];
        const running = task.status === 'in_progress';
        const done = task.status === 'done';
        const active = activeTaskId === task.id;

        return (
          <li key={task.id}>
            <button
              type="button"
              onClick={() => onSelect?.(task.id)}
              aria-expanded={active}
              className={cn(
                'w-full rounded-xl border px-3.5 py-3 text-left transition-colors duration-200',
                active ? 'border-ink/25 bg-surface' : 'border-line bg-surface hover:border-ink/15',
                running && 'border-run/35 bg-run/[0.04]',
              )}
            >
              <div className="flex items-start gap-2">
                <span
                  className={cn(
                    'mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full',
                    running && 'bg-run/15 text-run',
                    done && 'bg-ok/12 text-ok',
                    !running && !done && 'bg-secondary text-ink-muted',
                  )}
                  aria-hidden
                >
                  {running ? (
                    <Loader2 className="h-3 w-3 animate-spin" />
                  ) : done ? (
                    <Check className="h-3 w-3" />
                  ) : (
                    <CircleDot className="h-3 w-3" />
                  )}
                </span>
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2">
                    <span className="font-mono-num text-[11px] font-semibold text-ink-muted">
                      T{task.seq}
                    </span>
                    <span className="text-[13.5px] font-semibold leading-snug text-ink">
                      {task.title}
                    </span>
                  </div>
                  <p className="mt-1 text-[12.5px] leading-relaxed text-ink-muted">
                    {task.description}
                  </p>
                  <div className="mt-2 flex flex-wrap items-center gap-2">
                    <span className="inline-flex items-center gap-1.5 rounded-full bg-secondary px-2 py-0.5">
                      <AgentAvatar
                        agentId={task.assignee_agent_id}
                        size="sm"
                        className="h-4 w-4 rounded-[5px] text-[8px]"
                      />
                      <span className="text-[11.5px] font-medium text-ink">{agent?.name}</span>
                    </span>
                    <span
                      className={cn(
                        'rounded-full px-2 py-0.5 text-[11px] font-semibold',
                        running && 'bg-run/10 text-run',
                        done && 'bg-ok/10 text-ok',
                        !running && !done && 'bg-secondary text-ink-muted',
                      )}
                    >
                      {running ? '执行中' : done ? '已完成' : '待处理'}
                    </span>
                  </div>
                  {(active || running || done) && task.result && (
                    <div className="mt-2 rounded-lg border border-line bg-canvas px-2.5 py-2 text-[12.5px] leading-relaxed text-ink">
                      <span className="mb-0.5 block text-[11px] font-semibold text-ink-muted">
                        产出结果
                      </span>
                      {task.result}
                    </div>
                  )}
                </div>
              </div>
            </button>
          </li>
        );
      })}
    </ul>
  );
}
