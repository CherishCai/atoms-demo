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
import { compareIsoAsc, compareSeqAsc } from './sort';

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

export type SessionExportFormat = 'markdown' | 'json' | 'html';

export type SessionHtmlExportInput = SessionExportData;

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

export function taskStatusLabel(status: string): string {
  return TASK_STATUS_LABEL[status] ?? status;
}

export function stepStatusLabel(status: string): string {
  return STEP_STATUS_LABEL[status] ?? status;
}

function questionStatusLabel(status: string): string {
  return QUESTION_STATUS_LABEL[status] ?? status;
}

export function toolStatusLabel(status: string): string {
  return TOOL_STATUS_LABEL[status] ?? status;
}

function messageKindLabel(kind: string): string {
  return MESSAGE_KIND_LABEL[kind] ?? kind;
}

export function assignmentStatusLabel(status: string): string {
  return status === 'done'
    ? '已完成'
    : status === 'accepted'
      ? '已接受'
      : status === 'cancelled'
        ? '已取消'
        : '待处理';
}

export function runStatusLabel(status: string): string {
  return status === 'success' ? '成功' : status === 'failed' ? '失败' : '运行中';
}

function fileStatusLabel(status: string | undefined): string {
  return status === 'streaming' ? '正在生成' : '已完成';
}

/** 消息角色展示文案：用户 / 系统 / Agent 显示名（附带消息类型标签）。 */
export function messageRoleLabel(message: Message): string {
  if (message.role === 'user') return '用户';
  if (message.role === 'system') return '系统';
  const kind = message.kind ? messageKindLabel(message.kind) : '';
  return `${agentDisplayName(message.agent_id ?? 'lead')}${kind ? ` · ${kind}` : ''}`;
}

/** 文件元信息行（名称 / 产出 / 状态 / 摘要），Markdown 与 HTML 导出共享。 */
export function fileMetaLines(file: FileArtifact): string[] {
  const lines = [
    `名称：${file.name}`,
    `产出：${file.agent_id ? agentDisplayName(file.agent_id) : '未标注'} · ${formatBytes(file.size_bytes)}`,
    `状态：${fileStatusLabel(file.status)}`,
  ];
  if (file.summary) lines.push(`摘要：${file.summary}`);
  return lines;
}

export function runExitSuffix(run: RunRecord): string {
  return run.exit_code !== null && run.exit_code !== undefined ? ` · 退出码 ${run.exit_code}` : '';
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
  const extension = format === 'json' ? 'json' : format === 'html' ? 'html' : 'md';
  return `${base}.${extension}`;
}

function sortedMessages(messages: Message[]): Message[] {
  return [...messages].sort(compareSeqAsc);
}

function sortedTasks(tasks: Task[]): Task[] {
  return [...tasks].sort(compareSeqAsc);
}

function sortedFiles(files: FileArtifact[]): FileArtifact[] {
  return [...files].sort(
    (a, b) => compareIsoAsc(a.created_at, b.created_at) || a.path.localeCompare(b.path),
  );
}

function sortedSteps(steps: ProcessStep[]): ProcessStep[] {
  return [...steps].sort(compareSeqAsc);
}

function sortedRuns(runs: RunRecord[]): RunRecord[] {
  return [...runs].sort((a, b) => compareIsoAsc(a.created_at, b.created_at));
}

export interface QuestionOptionView {
  id: string;
  label: string;
  description?: string;
  selected: boolean;
}

export interface QuestionPromptView {
  header?: string;
  prompt: string;
  options: QuestionOptionView[];
  customAnswer?: string;
}

export interface QuestionView {
  status: string;
  multiple: boolean;
  prompts: QuestionPromptView[];
  chosenLabel?: string;
  customAnswer?: string;
}

/**
 * 将提问卡片归一化为共享渲染模型（多题 / 旧版单题），Markdown 与 HTML 导出共享同一选项选中态与回答解析。
 */
export function buildQuestionView(question: Clarification): QuestionView {
  const status = questionStatusLabel(question.status);
  if (question.questions?.length) {
    const answers = question.answers ?? [];
    return {
      status,
      multiple: true,
      prompts: question.questions.map((item) => {
        const answer = answers.find((a) => a.question_id === item.id);
        const selected = new Set(answer?.selected_option_ids ?? []);
        return {
          header: item.header,
          prompt: item.prompt ?? '',
          options: (item.options ?? []).map((option) => ({
            id: option.id,
            label: option.label,
            description: option.description,
            selected: selected.has(option.id),
          })),
          customAnswer: answer?.custom_text ?? undefined,
        };
      }),
    };
  }
  const options = question.options ?? [];
  const chosen = options.find((o) => o.id === question.selected_option_id);
  return {
    status,
    multiple: false,
    prompts: [
      {
        prompt: question.prompt ?? '',
        options: options.map((option) => ({
          id: option.id,
          label: option.label,
          selected: option.id === question.selected_option_id,
        })),
      },
    ],
    chosenLabel: chosen?.label,
    customAnswer: chosen ? undefined : question.custom_text,
  };
}

export function renderAssignment(assignment: Assignment): string[] {
  const lines = [
    `- 指派：${agentDisplayName(assignment.from)} → ${agentDisplayName(assignment.to)}`,
    `- 任务：${assignment.title}`,
  ];
  if (assignment.detail) lines.push(`- 说明：${assignment.detail}`);
  if (assignment.task_ref) lines.push(`- 关联任务：${assignment.task_ref}`);
  lines.push(`- 状态：${assignmentStatusLabel(assignment.status)}`);
  return lines;
}

export function renderQuestion(question: Clarification): string[] {
  const view = buildQuestionView(question);
  if (view.multiple) {
    const lines: string[] = [];
    view.prompts.forEach((item, index) => {
      const header = item.header ? `[${item.header}] ` : '';
      lines.push(`${index + 1}. ${header}${item.prompt}`);
      for (const option of item.options) {
        const mark = option.selected ? '[x]' : '[ ]';
        const description = option.description ? ` — ${option.description}` : '';
        lines.push(`- ${mark} ${option.label}${description}`);
      }
      if (item.customAnswer) lines.push(`- 自定义回答：${item.customAnswer}`);
      if (index < view.prompts.length - 1) lines.push('');
    });
    lines.push('', `- 状态：${view.status}`);
    return lines;
  }
  const prompt = view.prompts[0];
  const lines: string[] = [prompt.prompt, ''];
  for (const option of prompt.options) {
    lines.push(`- ${option.selected ? '[x]' : '[ ]'} ${option.label}`);
  }
  if (view.chosenLabel) lines.push('', `- 选择：${view.chosenLabel}`);
  else if (view.customAnswer) lines.push('', `- 自定义回答：${view.customAnswer}`);
  lines.push(`- 状态：${view.status}`);
  return lines;
}

export function toolOutput(tool: ToolCall): string {
  return (tool.output ?? '').replace(/\s+/g, ' ').trim();
}

export function renderTool(tool: ToolCall): string[] {
  const lines = [`- ${tool.action} ${tool.target} · ${toolStatusLabel(tool.status)}`];
  if (tool.note) lines.push(`  - 说明：${tool.note}`);
  if (tool.output) lines.push(`  - 结果：${toolOutput(tool)}`);
  return lines;
}

export function renderMessage(message: Message, index: number): string[] {
  const lines: string[] = [
    `### ${index}. ${messageRoleLabel(message)} · ${formatTime(message.created_at)}`,
  ];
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

export interface SessionExportModel {
  session: Session;
  project: Project | null;
  exportedAt: string;
  messages: Message[];
  tasks: Task[];
  files: FileArtifact[];
  steps: ProcessStep[];
  runs: RunRecord[];
  /** 概览统计文案（Markdown 与 HTML 共享）。 */
  stats: string;
  /** 概览条目（标签 + 值，Markdown 与 HTML 共享）。 */
  summary: Array<[string, string]>;
}

/**
 * 构建导出中立模型：统一排序、概览摘要与统计，Markdown / HTML / JSON 渲染只做各自格式的排版。
 */
export function buildSessionExportModel(data: SessionExportData): SessionExportModel {
  const session = data.session;
  const project = data.project ?? null;
  const exportedAt = data.exportedAt ?? new Date().toISOString();
  const messages = sortedMessages(data.messages);
  const tasks = sortedTasks(data.tasks);
  const files = sortedFiles(data.files);
  const steps = sortedSteps(data.steps);
  const runs = sortedRuns(data.runs ?? []);
  const stats = `${messages.length} 条消息 · ${tasks.length} 个任务 · ${files.length} 个产出文件 · ${steps.length} 个步骤`;
  const summary: Array<[string, string]> = [
    ['项目', project?.name ?? '未归属项目'],
    ['会话状态', sessionStatusLabel(session.status)],
    ['会话 ID', session.id],
    ['创建时间', formatTime(session.created_at)],
    ['导出时间', exportedAt],
    ['统计', stats],
  ];
  if (project?.description) summary.push(['项目说明', project.description]);
  return { session, project, exportedAt, messages, tasks, files, steps, runs, stats, summary };
}

export { agentName, formatTime };
