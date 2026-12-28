import type {
  Assignment,
  Clarification,
  FileArtifact,
  Message,
  ProcessStep,
  Project,
  RunRecord,
  Session,
  Task,
  ToolCall,
} from './types';
import { agentDisplayName, agentName } from './agents';
import { formatBytes, formatTime } from './format';

/** Everything a session export needs; all arrays are sorted by the builder. */
export interface SessionExportData {
  session: Session;
  project?: Project | null;
  messages: Message[];
  tasks: Task[];
  files: FileArtifact[];
  steps: ProcessStep[];
  runs?: RunRecord[];
  /** ISO timestamp; defaults to the current time. */
  exportedAt?: string;
}

export type SessionExportFormat = 'markdown' | 'json';

const SESSION_STATUS_LABEL: Record<string, string> = {
  idle: '待开始',
  running: '协作中',
  done: '已完成',
};

const TASK_STATUS_LABEL: Record<string, string> = {
  pending: '待处理',
  in_progress: '进行中',
  done: '已完成',
};

const STEP_STATUS_LABEL: Record<string, string> = {
  pending: '待处理',
  in_progress: '进行中',
  done: '已完成',
};

const QUESTION_STATUS_LABEL: Record<string, string> = {
  waiting: '等待回答',
  answered: '已确认',
  skipped: '已跳过',
  expired: '已超时',
};

const TOOL_STATUS_LABEL: Record<string, string> = {
  running: '执行中',
  awaiting_approval: '待审批',
  done: '完成',
  error: '失败',
};

const MESSAGE_KIND_LABEL: Record<string, string> = {
  normal: '',
  summary: '汇总',
  dispatch: '分派',
  activity: '进度',
  question: '提问',
  assignment: '指派',
};

function sessionStatusLabel(status: string): string {
  return SESSION_STATUS_LABEL[status] ?? status;
}

/** Picks a backtick fence longer than any run inside the content so the block cannot be closed early. */
export function fenceFor(content: string): string {
  const runs: string[] = content.match(/`+/g) ?? [];
  const longest = runs.reduce((max, run) => Math.max(max, run.length), 0);
  return '`'.repeat(Math.max(3, longest + 1));
}

/** File name for the downloaded export; strips characters that are illegal on common filesystems. */
export function sessionExportFilename(title: string, format: SessionExportFormat): string {
  const cleaned = Array.from(title)
    .map((ch) => (ch.charCodeAt(0) < 0x20 || '\\/:*?"<>|'.includes(ch) ? ' ' : ch))
    .join('')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 60)
    .replace(/[. ]+$/g, '');
  const base = cleaned || '会话记录';
  return `${base}.${format === 'json' ? 'json' : 'md'}`;
}

function sortedMessages(messages: Message[]): Message[] {
  return [...messages].sort((a, b) => a.seq - b.seq);
}

function sortedTasks(tasks: Task[]): Task[] {
  return [...tasks].sort((a, b) => a.seq - b.seq);
}

function sortedFiles(files: FileArtifact[]): FileArtifact[] {
  return [...files].sort((a, b) =>
    a.created_at === b.created_at ? a.path.localeCompare(b.path) : a.created_at < b.created_at ? -1 : 1,
  );
}

function sortedSteps(steps: ProcessStep[]): ProcessStep[] {
  return [...steps].sort((a, b) => a.seq - b.seq);
}

function sortedRuns(runs: RunRecord[]): RunRecord[] {
  return [...runs].sort((a, b) => (a.created_at < b.created_at ? -1 : a.created_at > b.created_at ? 1 : 0));
}

function renderAssignment(assignment: Assignment): string[] {
  const lines = [
    `- 指派：${agentDisplayName(assignment.from)} → ${agentDisplayName(assignment.to)}`,
    `- 任务：${assignment.title}`,
  ];
  if (assignment.detail) lines.push(`- 说明：${assignment.detail}`);
  if (assignment.task_ref) lines.push(`- 关联任务：${assignment.task_ref}`);
  const statusLabel =
    assignment.status === 'done'
      ? '已完成'
      : assignment.status === 'accepted'
        ? '已接受'
        : assignment.status === 'cancelled'
          ? '已取消'
          : '待处理';
  lines.push(`- 状态：${statusLabel}`);
  return lines;
}

function renderQuestion(question: Clarification): string[] {
  const status = QUESTION_STATUS_LABEL[question.status] ?? question.status;
  if (question.questions?.length) {
    const answers = question.answers ?? [];
    const lines: string[] = [];
    question.questions.forEach((item, index) => {
      const header = item.header ? `[${item.header}] ` : '';
      lines.push(`${index + 1}. ${header}${item.prompt ?? ''}`);
      const answer = answers.find((a) => a.question_id === item.id);
      const selected = new Set(answer?.selected_option_ids ?? []);
      for (const option of item.options ?? []) {
        const mark = selected.has(option.id) ? '[x]' : '[ ]';
        const description = option.description ? ` — ${option.description}` : '';
        lines.push(`- ${mark} ${option.label}${description}`);
      }
      if (answer?.custom_text) lines.push(`- 自定义回答：${answer.custom_text}`);
      if (index < question.questions!.length - 1) lines.push('');
    });
    lines.push('', `- 状态：${status}`);
    return lines;
  }
  const lines: string[] = [question.prompt ?? '', ''];
  const options = question.options ?? [];
  const chosen = options.find((o) => o.id === question.selected_option_id);
  for (const option of options) {
    lines.push(`- ${option.id === question.selected_option_id ? '[x]' : '[ ]'} ${option.label}`);
  }
  if (chosen) lines.push('', `- 选择：${chosen.label}`);
  else if (question.custom_text) lines.push('', `- 自定义回答：${question.custom_text}`);
  lines.push(`- 状态：${status}`);
  return lines;
}

function renderTool(tool: ToolCall): string[] {
  const lines = [
    `- ${tool.action} ${tool.target} · ${TOOL_STATUS_LABEL[tool.status] ?? tool.status}`,
  ];
  if (tool.note) lines.push(`  - 说明：${tool.note}`);
  if (tool.output) lines.push(`  - 结果：${tool.output.replace(/\s+/g, ' ').trim()}`);
  return lines;
}

function renderMessage(message: Message, index: number): string[] {
  const lines: string[] = [];
  if (message.role === 'user') {
    lines.push(`### ${index}. 用户 · ${formatTime(message.created_at)}`);
  } else if (message.role === 'system') {
    lines.push(`### ${index}. 系统 · ${formatTime(message.created_at)}`);
  } else {
    const kind = message.kind ? MESSAGE_KIND_LABEL[message.kind] ?? message.kind : '';
    lines.push(
      `### ${index}. ${agentDisplayName(message.agent_id ?? 'lead')}${kind ? ` · ${kind}` : ''} · ${formatTime(message.created_at)}`,
    );
  }
  if (message.parent_ref) lines.push('（子任务回复）');

  const content = message.content.trim();
  if (content) lines.push('', content);

  if (message.kind === 'assignment' && message.assignment) {
    lines.push('', ...renderAssignment(message.assignment));
  }
  if (message.kind === 'question' && message.question) {
    lines.push('', ...renderQuestion(message.question));
  }
  if (message.tools && message.tools.length > 0) {
    lines.push('', '**工具调用**');
    for (const tool of message.tools) lines.push(...renderTool(tool));
  }
  return lines;
}

/** Renders a session (timeline, tasks, deliverables, steps and runs) into a self-contained Markdown document. */
export function buildSessionMarkdown(data: SessionExportData): string {
  const { session, project } = data;
  const exportedAt = data.exportedAt ?? new Date().toISOString();
  const messages = sortedMessages(data.messages);
  const tasks = sortedTasks(data.tasks);
  const files = sortedFiles(data.files);
  const steps = sortedSteps(data.steps);
  const runs = sortedRuns(data.runs ?? []);

  const lines: string[] = [
    `# ${session.title}`,
    '',
    `- 项目：${project?.name ?? '未归属项目'}`,
    `- 会话状态：${sessionStatusLabel(session.status)}`,
    `- 会话 ID：${session.id}`,
    `- 创建时间：${formatTime(session.created_at)}`,
    `- 导出时间：${exportedAt}`,
    `- 统计：${messages.length} 条消息 · ${tasks.length} 个任务 · ${files.length} 个产出文件 · ${steps.length} 个步骤`,
  ];
  if (project?.description) lines.push(`- 项目说明：${project.description}`);
  lines.push('', '---', '');

  lines.push('## 任务清单', '');
  if (tasks.length === 0) {
    lines.push('暂无任务。');
  } else {
    lines.push('| # | 任务 | 负责 | 状态 | 结果 |', '| --- | --- | --- | --- | --- |');
    for (const task of tasks) {
      const result = (task.result ?? '').replace(/\|/g, '\\|').replace(/\s+/g, ' ').trim() || '—';
      lines.push(
        `| ${task.seq} | ${task.title.replace(/\|/g, '\\|')} | ${agentName(task.assignee_agent_id)} | ${TASK_STATUS_LABEL[task.status] ?? task.status} | ${result} |`,
      );
    }
  }
  lines.push('');

  lines.push('## 产出文件', '');
  if (files.length === 0) {
    lines.push('暂无产出文件。');
  } else {
    for (const file of files) {
      lines.push(`### ${file.path}`, '');
      lines.push(
        `- 名称：${file.name}`,
        `- 产出：${file.agent_id ? agentDisplayName(file.agent_id) : '未标注'} · ${formatBytes(file.size_bytes)}`,
        `- 状态：${file.status === 'streaming' ? '正在生成' : '已完成'}`,
      );
      if (file.summary) lines.push(`- 摘要：${file.summary}`);
      const fence = fenceFor(file.content);
      lines.push('', `${fence}${file.language || ''}`, file.content.replace(/\n$/, ''), fence, '');
    }
  }
  lines.push('');

  lines.push('## 过程步骤', '');
  if (steps.length === 0) {
    lines.push('暂无过程步骤。');
  } else {
    for (const step of steps) {
      lines.push(
        `${step.seq}. **${step.title}** · ${agentName(step.agent_id)} · ${STEP_STATUS_LABEL[step.status] ?? step.status} — ${step.detail}`,
      );
    }
  }
  lines.push('');

  if (runs.length > 0) {
    lines.push('## 运行记录', '');
    for (const run of runs) {
      const status = run.status === 'success' ? '成功' : run.status === 'failed' ? '失败' : '运行中';
      const exit = run.exit_code !== null && run.exit_code !== undefined ? ` · 退出码 ${run.exit_code}` : '';
      lines.push(`- \`${run.command}\` · ${status}${exit} · ${run.runtime} · ${formatTime(run.created_at)}`);
    }
    lines.push('');
  }

  lines.push('## 会话记录', '');
  if (messages.length === 0) {
    lines.push('暂无消息。');
  } else {
    messages.forEach((message, i) => {
      const rendered = renderMessage(message, i + 1);
      if (message.parent_ref) {
        lines.push(...rendered.map((line) => (line ? `> ${line}` : '>')));
      } else {
        lines.push(...rendered);
      }
      lines.push('');
    });
  }

  return lines.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd() + '\n';
}

/** Serializes a session and all of its artifacts into a pretty-printed JSON document. */
export function buildSessionJson(data: SessionExportData): string {
  const payload = {
    version: 1,
    exported_at: data.exportedAt ?? new Date().toISOString(),
    session: data.session,
    project: data.project ?? null,
    messages: sortedMessages(data.messages),
    tasks: sortedTasks(data.tasks),
    files: sortedFiles(data.files),
    steps: sortedSteps(data.steps),
    runs: sortedRuns(data.runs ?? []),
  };
  return JSON.stringify(payload, null, 2) + '\n';
}

export function buildSessionExport(data: SessionExportData, format: SessionExportFormat): string {
  return format === 'json' ? buildSessionJson(data) : buildSessionMarkdown(data);
}

/** Triggers a browser download for the given text; returns false when the environment cannot download. */
export function downloadText(filename: string, content: string, mime: string): boolean {
  if (typeof document === 'undefined' || typeof URL === 'undefined' || !URL.createObjectURL) return false;
  try {
    const blob = new Blob([content], { type: mime });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    link.rel = 'noopener';
    link.style.display = 'none';
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    return true;
  } catch {
    return false;
  }
}
