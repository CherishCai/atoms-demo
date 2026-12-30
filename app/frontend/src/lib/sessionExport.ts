import { agentName } from './agents';
import { formatTime } from './format';
import {
  buildSessionExportModel,
  fenceFor,
  fileMetaLines,
  renderMessage,
  runExitSuffix,
  runStatusLabel,
  stepStatusLabel,
  taskStatusLabel,
  type SessionExportData,
  type SessionExportFormat,
} from './sessionExportShared';
import { buildSessionHtmlExport } from './sessionExportHtml';

export {
  buildSessionExportModel,
  fenceFor,
  sessionExportFilename,
  type SessionExportData,
  type SessionExportFormat,
  type SessionExportModel,
  type SessionHtmlExportInput,
} from './sessionExportShared';
export { buildSessionHtmlExport, escapeHtml } from './sessionExportHtml';

/** Renders a session (timeline, tasks, deliverables, steps and runs) into a self-contained Markdown document. */
export function buildSessionMarkdown(data: SessionExportData): string {
  const model = buildSessionExportModel(data);
  const { session, messages, tasks, files, steps, runs } = model;

  const lines: string[] = [`# ${session.title}`, ''];
  for (const [label, value] of model.summary) lines.push(`- ${label}：${value}`);
  lines.push('', '---', '');

  lines.push('## 任务清单', '');
  if (tasks.length === 0) {
    lines.push('暂无任务。');
  } else {
    lines.push('| # | 任务 | 负责 | 状态 | 结果 |', '| --- | --- | --- | --- | --- |');
    for (const task of tasks) {
      const result = (task.result ?? '').replace(/\|/g, '\\|').replace(/\s+/g, ' ').trim() || '—';
      lines.push(
        `| ${task.seq} | ${task.title.replace(/\|/g, '\\|')} | ${agentName(task.assignee_agent_id)} | ${taskStatusLabel(task.status)} | ${result} |`,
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
      for (const meta of fileMetaLines(file)) lines.push(`- ${meta}`);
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
        `${step.seq}. **${step.title}** · ${agentName(step.agent_id)} · ${stepStatusLabel(step.status)} — ${step.detail}`,
      );
    }
  }
  lines.push('');

  if (runs.length > 0) {
    lines.push('## 运行记录', '');
    for (const run of runs) {
      lines.push(
        `- \`${run.command}\` · ${runStatusLabel(run.status)}${runExitSuffix(run)} · ${run.runtime} · ${formatTime(run.created_at)}`,
      );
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
  const model = buildSessionExportModel(data);
  const payload = {
    version: 1,
    exported_at: model.exportedAt,
    session: model.session,
    project: model.project,
    messages: model.messages,
    tasks: model.tasks,
    files: model.files,
    steps: model.steps,
    runs: model.runs,
  };
  return JSON.stringify(payload, null, 2) + '\n';
}

export function buildSessionExport(data: SessionExportData, format: SessionExportFormat): string {
  if (format === 'json') return buildSessionJson(data);
  if (format === 'html') return buildSessionHtmlExport(data);
  return buildSessionMarkdown(data);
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
