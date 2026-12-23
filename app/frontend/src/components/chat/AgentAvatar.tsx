import type { AgentId } from '@/lib/types';
import { AGENT_MAP } from '@/lib/agents';
import { cn } from '@/lib/utils';

const SIZES = {
  sm: 'h-6 w-6 text-[10px]',
  md: 'h-8 w-8 text-[11px]',
  lg: 'h-9 w-9 text-xs',
};

/** Square-rounded monogram avatar tinted with the agent's accent color. */
export function AgentAvatar({
  agentId,
  size = 'md',
  className,
}: {
  agentId: AgentId;
  size?: keyof typeof SIZES;
  className?: string;
}) {
  const agent = AGENT_MAP[agentId];
  const label = agent ? agent.name.slice(0, 2) : 'AI';
  return (
    <span
      aria-hidden
      className={cn(
        'inline-flex shrink-0 select-none items-center justify-center rounded-[10px] font-bold leading-none text-white',
        SIZES[size],
        className,
      )}
      style={{ backgroundColor: agent?.accent ?? '#716C65' }}
    >
      {label}
    </span>
  );
}
