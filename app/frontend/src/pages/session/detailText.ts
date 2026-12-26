import type { Message, ProcessStep, ToolCall } from '@/lib/types';
import { AGENT_MAP, agentDisplayName } from '@/lib/agents';
import { formatTime } from '@/lib/format';

/** A non-file tab in the code panel (tool-call detail or process-step detail); derived live from state. */
export type DetailRef =
  | { id: string; kind: 'tool'; messageId: string; toolId: string }
  | { id: string; kind: 'step'; stepId: string };

/** Detail document for a tool call (regenerated from state, so status updates are reflected live). */
export function toolDetailText(message: Message, tool: ToolCall): string {
  const lines = [
    `// 工具调用详情 · ${tool.name}`,
    `// 动作：${tool.action} ${tool.target}`,
    `// 发起：${agentDisplayName(message.agent_id ?? 'lead')} · ${formatTime(tool.started_at)}`,
    `// 状态：${tool.status === 'running' ? '执行中' : tool.status === 'error' ? '失败' : '完成'}`,
    tool.note ? `// 说明：${tool.note}` : '',
    '',
    '// 入参',
    tool.input ?? '{}',
    '',
    '// 结果',
    tool.output ?? (tool.status === 'running' ? '等待返回…' : '已完成'),
  ];
  return lines.filter((l) => l !== '').join('\n');
}

/** Detail document for a process step, including the live messages of its run. */
export function stepDetailText(step: ProcessStep, runMessages: Message[]): string {
  const statusLabel = step.status === 'done' ? '已完成' : step.status === 'in_progress' ? '进行中' : '待处理';
  const agent = AGENT_MAP[step.agent_id];
  const parts: string[] = [
    `# 步骤详情 · ${step.seq}. ${step.title}`,
    '',
    `- 负责：${agent ? `${agent.name}${agent.personName ? ` ${agent.personName}` : ''}` : step.agent_id}`,
    `- 状态：${statusLabel}`,
    `- 更新时间：${formatTime(step.updated_at)}`,
    `- 说明：${step.detail}`,
  ];
  const live = runMessages.filter((m) => m.content.trim() && m.kind !== 'question' && m.kind !== 'assignment');
  if (live.length > 0) {
    parts.push('', '---', '', '## 相关交互');
    for (const m of live) {
      parts.push('', `**${agentDisplayName(m.agent_id ?? 'lead')}** · ${formatTime(m.created_at)}`, '', m.content.trim());
    }
  }
  return parts.join('\n');
}
