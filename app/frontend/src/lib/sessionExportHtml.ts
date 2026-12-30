import type { Assignment, Clarification, Message } from './types';
import { agentDisplayName, agentName } from './agents';
import { formatTime } from './format';
import {
  assignmentStatusLabel,
  buildQuestionView,
  buildSessionExportModel,
  fileMetaLines,
  messageRoleLabel,
  runExitSuffix,
  runStatusLabel,
  stepStatusLabel,
  taskStatusLabel,
  toolOutput,
  toolStatusLabel,
  type SessionHtmlExportInput,
} from './sessionExportShared';

/** 转义 HTML 文本 / 属性值，防止导出文档中的用户与文件内容触发 XSS。 */
export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function renderHtmlAssignment(assignment: Assignment): string {
  const items = [
    `<li>指派：${escapeHtml(agentDisplayName(assignment.from))} → ${escapeHtml(agentDisplayName(assignment.to))}</li>`,
    `<li>任务：${escapeHtml(assignment.title)}</li>`,
  ];
  if (assignment.detail) items.push(`<li>说明：${escapeHtml(assignment.detail)}</li>`);
  if (assignment.task_ref) items.push(`<li>关联任务：${escapeHtml(assignment.task_ref)}</li>`);
  items.push(`<li>状态：${escapeHtml(assignmentStatusLabel(assignment.status))}</li>`);
  return `<div class="card"><strong>任务指派</strong><ul>${items.join('')}</ul></div>`;
}

function renderHtmlQuestion(question: Clarification): string {
  const view = buildQuestionView(question);
  const parts: string[] = [];
  if (view.multiple) {
    parts.push('<ol class="questions">');
    for (const item of view.prompts) {
      const header = item.header ? `<span class="tag">${escapeHtml(item.header)}</span> ` : '';
      parts.push(`<li>${header}${escapeHtml(item.prompt)}`);
      if (item.options.length > 0) {
        const options = item.options
          .map((option) => {
            const mark = option.selected ? '[x]' : '[ ]';
            const description = option.description ? ` — ${escapeHtml(option.description)}` : '';
            return `<li>${mark} ${escapeHtml(option.label)}${description}</li>`;
          })
          .join('');
        parts.push(`<ul class="options">${options}</ul>`);
      }
      if (item.customAnswer) {
        parts.push(`<p>自定义回答：${escapeHtml(item.customAnswer)}</p>`);
      }
      parts.push('</li>');
    }
    parts.push('</ol>');
  } else {
    const prompt = view.prompts[0];
    if (prompt.prompt) {
      parts.push(`<p class="question-prompt">${escapeHtml(prompt.prompt)}</p>`);
    }
    if (prompt.options.length > 0) {
      const items = prompt.options
        .map(
          (option) =>
            `<li>${option.selected ? '[x]' : '[ ]'} ${escapeHtml(option.label)}</li>`,
        )
        .join('');
      parts.push(`<ul class="options">${items}</ul>`);
    }
    if (view.chosenLabel) parts.push(`<p>选择：${escapeHtml(view.chosenLabel)}</p>`);
    else if (view.customAnswer) {
      parts.push(`<p>自定义回答：${escapeHtml(view.customAnswer)}</p>`);
    }
  }
  parts.push(`<p class="meta">状态：${escapeHtml(view.status)}</p>`);
  return `<div class="card"><strong>提问</strong>${parts.join('')}</div>`;
}

function renderHtmlMessage(message: Message, index: number): string {
  const roleLabel = messageRoleLabel(message);
  const parts: string[] = [
    `<header><span class="badge role-${escapeHtml(message.role)}">${escapeHtml(roleLabel)}</span>` +
      `<span class="meta">#${index} · ${escapeHtml(formatTime(message.created_at))}</span>` +
      (message.parent_ref ? '<span class="tag">子任务回复</span>' : '') +
      '</header>',
  ];
  const content = message.content.trim();
  if (content) parts.push(`<div class="message-content">${escapeHtml(content)}</div>`);
  if (message.kind === 'assignment' && message.assignment) {
    parts.push(renderHtmlAssignment(message.assignment));
  }
  if (message.kind === 'question' && message.question) {
    parts.push(renderHtmlQuestion(message.question));
  }
  if (message.tools && message.tools.length > 0) {
    const tools = message.tools
      .map((tool) => {
        const note = tool.note ? `<div>说明：${escapeHtml(tool.note)}</div>` : '';
        const output = tool.output
          ? `<div>结果：${escapeHtml(toolOutput(tool))}</div>`
          : '';
        return (
          `<li><strong>${escapeHtml(tool.action)}</strong> ${escapeHtml(tool.target)} · ` +
          `${escapeHtml(toolStatusLabel(tool.status))}${note}${output}</li>`
        );
      })
      .join('');
    parts.push(`<div class="tools"><h4>工具调用</h4><ul>${tools}</ul></div>`);
  }
  return `<article class="message">${parts.join('')}</article>`;
}

export const HTML_EXPORT_STYLES = `
:root { color-scheme: light; }
* { box-sizing: border-box; }
body { margin: 0; padding: 32px 20px; background: #f7f6f3; color: #1f1f1c; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif; line-height: 1.65; }
main { max-width: 920px; margin: 0 auto; background: #fff; border: 1px solid #e5e2da; border-radius: 16px; padding: 32px; }
h1 { margin: 0 0 12px; font-size: 26px; line-height: 1.3; word-break: break-word; }
h2 { margin: 32px 0 12px; padding-bottom: 6px; border-bottom: 1px solid #e5e2da; font-size: 18px; }
h3 { margin: 20px 0 8px; font-size: 15px; word-break: break-word; }
h4 { margin: 12px 0 6px; font-size: 13px; color: #5c5a54; }
p { margin: 8px 0; }
ul, ol { margin: 8px 0; padding-left: 22px; }
.meta { color: #6b6a64; font-size: 12px; }
.summary { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 8px 20px; margin: 16px 0 8px; padding: 14px 16px; background: #f7f6f3; border-radius: 12px; list-style: none; }
.summary li { font-size: 12.5px; word-break: break-word; }
.summary strong { color: #5c5a54; font-weight: 600; margin-right: 4px; }
table { width: 100%; border-collapse: collapse; font-size: 12.5px; }
th, td { border: 1px solid #e5e2da; padding: 7px 9px; text-align: left; vertical-align: top; word-break: break-word; }
th { background: #f7f6f3; font-weight: 600; }
.file { margin-top: 16px; border: 1px solid #e5e2da; border-radius: 12px; overflow: hidden; }
.file-head { padding: 10px 14px; background: #f7f6f3; }
.file-head h3 { margin: 0 0 4px; }
.file pre { margin: 0; padding: 14px; overflow-x: auto; background: #1f1f1c; color: #f5f4f0; font-size: 12px; line-height: 1.55; white-space: pre-wrap; word-break: break-word; }
.file pre code { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
.message { margin-top: 16px; padding: 14px 16px; border: 1px solid #e5e2da; border-radius: 12px; }
.message header { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin-bottom: 8px; }
.badge { display: inline-block; padding: 1px 8px; border-radius: 999px; background: #ece9e1; font-size: 11.5px; font-weight: 600; }
.badge.role-user { background: #e6efff; color: #1f4fa8; }
.badge.role-system { background: #f1e8ff; color: #6b34a8; }
.tag { display: inline-block; padding: 1px 6px; border-radius: 6px; background: #f1efe9; color: #5c5a54; font-size: 11px; }
.message-content { white-space: pre-wrap; word-break: break-word; }
.card { margin-top: 10px; padding: 10px 12px; border: 1px solid #e5e2da; border-radius: 10px; background: #faf9f6; font-size: 12.5px; }
.card ul, .card ol { margin: 6px 0; }
.tools { margin-top: 10px; padding: 10px 12px; border: 1px dashed #d8d4ca; border-radius: 10px; font-size: 12.5px; }
.tools ul { margin: 4px 0 0; }
.empty { color: #6b6a64; font-size: 12.5px; }
pre, code { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
@media print { body { background: #fff; padding: 0; } main { border: none; padding: 0; } }
`.trim();

/**
 * Renders a session into a self-contained HTML document. All user / file content is HTML-escaped,
 * styles are inline, and a restrictive CSP meta tag disables scripts and external resources.
 */
export function buildSessionHtmlExport(input: SessionHtmlExportInput): string {
  const model = buildSessionExportModel(input);
  const { session, messages, tasks, files, steps, runs } = model;

  const summaryHtml = model.summary
    .map(
      ([label, value]) =>
        `<li><strong>${escapeHtml(label)}</strong>${escapeHtml(value)}</li>`,
    )
    .join('');

  const tasksHtml =
    tasks.length === 0
      ? '<p class="empty">暂无任务。</p>'
      : `<table><thead><tr><th>#</th><th>任务</th><th>负责</th><th>状态</th><th>结果</th></tr></thead><tbody>${tasks
          .map((task) => {
            const result = (task.result ?? '').trim() || '—';
            return (
              `<tr><td>${escapeHtml(String(task.seq))}</td>` +
              `<td>${escapeHtml(task.title)}</td>` +
              `<td>${escapeHtml(agentName(task.assignee_agent_id))}</td>` +
              `<td>${escapeHtml(taskStatusLabel(task.status))}</td>` +
              `<td>${escapeHtml(result)}</td></tr>`
            );
          })
          .join('')}</tbody></table>`;

  const filesHtml =
    files.length === 0
      ? '<p class="empty">暂无产出文件。</p>'
      : files
          .map((file) => {
            const meta = fileMetaLines(file);
            const language = file.language || 'text';
            return (
              `<article class="file" data-path="${escapeHtml(file.path)}">` +
              `<div class="file-head"><h3>${escapeHtml(file.path)}</h3>` +
              `<p class="meta">${meta.map((line) => escapeHtml(line)).join(' · ')}</p></div>` +
              `<pre><code class="language-${escapeHtml(language)}">${escapeHtml(file.content.replace(/\n$/, ''))}</code></pre>` +
              `</article>`
            );
          })
          .join('');

  const stepsHtml =
    steps.length === 0
      ? '<p class="empty">暂无过程步骤。</p>'
      : `<ol>${steps
          .map(
            (step) =>
              `<li><strong>${escapeHtml(step.title)}</strong> · ` +
              `${escapeHtml(agentName(step.agent_id))} · ` +
              `${escapeHtml(stepStatusLabel(step.status))} — ` +
              `${escapeHtml(step.detail)}</li>`,
          )
          .join('')}</ol>`;

  const runsHtml =
    runs.length === 0
      ? ''
      : `<section><h2>运行记录</h2><ul>${runs
          .map(
            (run) =>
              `<li><code>${escapeHtml(run.command)}</code> · ${escapeHtml(runStatusLabel(run.status))}` +
              `${escapeHtml(runExitSuffix(run))} · ${escapeHtml(run.runtime)} · ` +
              `${escapeHtml(formatTime(run.created_at))}</li>`,
          )
          .join('')}</ul></section>`;

  const messagesHtml =
    messages.length === 0
      ? '<p class="empty">暂无消息。</p>'
      : messages.map((message, index) => renderHtmlMessage(message, index + 1)).join('');

  return [
    '<!DOCTYPE html>',
    '<html lang="zh-CN">',
    '<head>',
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'">`,
    `<title>${escapeHtml(session.title)}</title>`,
    `<style>${HTML_EXPORT_STYLES}</style>`,
    '</head>',
    '<body>',
    '<main>',
    `<h1>${escapeHtml(session.title)}</h1>`,
    `<ul class="summary">${summaryHtml}</ul>`,
    `<section><h2>任务清单</h2>${tasksHtml}</section>`,
    `<section><h2>产出文件</h2>${filesHtml}</section>`,
    `<section><h2>过程步骤</h2>${stepsHtml}</section>`,
    runsHtml,
    `<section><h2>会话记录</h2>${messagesHtml}</section>`,
    '</main>',
    '</body>',
    '</html>',
  ]
    .filter((line) => line.length > 0)
    .join('\n') + '\n';
}
