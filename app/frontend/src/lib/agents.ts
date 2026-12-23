import type { Agent, AgentId } from './types';

export const AGENTS: Agent[] = [
  {
    id: 'lead',
    name: '主控调度',
    personName: 'Mike',
    role: 'Lead Orchestrator',
    description: '理解需求、拆解任务并分派给子 Agent，最后汇总结果回复用户。',
    accent: '#C8322B',
    status: 'idle',
  },
  {
    id: 'research',
    name: '调研',
    role: 'Researcher',
    description: '收集背景信息、梳理约束与风险，为方案提供依据。',
    accent: '#2563A8',
    status: 'idle',
  },
  {
    id: 'writer',
    name: '写作',
    role: 'Writer',
    description: '撰写文档、方案与说明，保证结构清晰、表达准确。',
    accent: '#8A5A2B',
    status: 'idle',
  },
  {
    id: 'coder',
    name: '编码',
    personName: 'Alex',
    role: 'Engineer',
    description: '产出工程代码、配置与脚本，落实可执行的实现。',
    accent: '#2F7D5B',
    status: 'idle',
  },
  {
    id: 'reviewer',
    name: '评审',
    role: 'Reviewer',
    description: '检查产出质量、一致性与风险，给出改进意见。',
    accent: '#6B4FA3',
    status: 'idle',
  },
];

export const AGENT_MAP: Record<AgentId, Agent> = AGENTS.reduce(
  (acc, a) => ({ ...acc, [a.id]: a }),
  {} as Record<AgentId, Agent>,
);

export function agentName(id?: AgentId): string {
  return id ? AGENT_MAP[id]?.name ?? 'Agent' : '系统';
}

export function agentAccent(id?: AgentId): string {
  return (id && AGENT_MAP[id]?.accent) || '#716C65';
}

/** `@` mention used when the lead hands a task to a teammate, e.g. `@调研`. */
export function agentMention(id: AgentId): string {
  return `@${AGENT_MAP[id]?.name ?? 'Agent'}`;
}

/** Display label for lead messages, e.g. `主控调度 Mike`. */
export function agentDisplayName(id?: AgentId): string {
  const agent = id ? AGENT_MAP[id] : undefined;
  if (!agent) return 'Agent';
  return agent.personName ? `${agent.name} ${agent.personName}` : agent.name;
}
