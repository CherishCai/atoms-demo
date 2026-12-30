import { describe, expect, it } from 'vitest';
import {
  legacyChoiceQuestionMessage,
  multiQuestionMessage,
  seedExportData,
} from '../helpers/exportFixtures';
import {
  buildSessionExport,
  buildSessionHtmlExport,
  escapeHtml,
  sessionExportFilename,
} from '@/lib/sessionExport';

describe('sessionExport html', () => {
  it('builds a self-contained html document with title, metadata, tasks, files and messages', () => {
    const html = buildSessionHtmlExport(seedExportData());
    expect(html.startsWith('<!DOCTYPE html>')).toBe(true);
    expect(html).toContain('<html lang="zh-CN">');
    expect(html).toContain('<meta charset="utf-8">');
    expect(html).toContain('Content-Security-Policy');
    expect(html).toContain("<style>");
    expect(html).toContain('多智能体协作初版方案');
    expect(html).toContain('AI 多智能体工程');
    expect(html).toContain('任务清单');
    expect(html).toContain('梳理信息架构与交互范围');
    expect(html).toContain('产出文件');
    expect(html).toContain('docs/调研报告.md');
    expect(html).toContain('过程步骤');
    expect(html).toContain('会话记录');
    expect(html).toContain('请帮我设计一个主控 Agent');
    expect(html).not.toContain('<script');
    expect(html.endsWith('\n')).toBe(true);
  });

  it('escapes all user and file content to prevent XSS', () => {
    const base = seedExportData();
    const payload = `<script>alert('xss')</script> & "quoted"`;
    const html = buildSessionHtmlExport({
      ...base,
      session: { ...base.session, title: `标题 ${payload}` },
      project: base.project ? { ...base.project, name: `项目 ${payload}`, description: payload } : null,
      messages: [
        {
          id: 'msg_xss',
          session_id: base.session.id,
          seq: 1,
          role: 'user',
          content: `<img src=x onerror="alert(1)"> ${payload}`,
          status: 'done',
          created_at: '2026-12-22T07:00:00.000Z',
        },
        {
          id: 'msg_xss_agent',
          session_id: base.session.id,
          seq: 2,
          role: 'agent',
          agent_id: 'lead',
          content: '<svg onload=alert(2)>',
          status: 'done',
          tools: [
            {
              id: 'tool_xss',
              name: 'write_file',
              action: '<b>写入</b>',
              target: `</code><script>alert(3)</script>`,
              note: payload,
              output: payload,
              status: 'done',
              started_at: '2026-12-22T07:00:01.000Z',
            },
          ],
          created_at: '2026-12-22T07:00:01.000Z',
        },
      ],
      tasks: [
        {
          ...base.tasks[0],
          id: 'tsk_xss',
          title: `任务 ${payload}`,
          result: `</td></tr><script>alert(4)</script>`,
        },
      ],
      files: [
        {
          ...base.files[0],
          id: 'fil_xss',
          name: 'x.md',
          path: 'docs/<svg onload=alert(5)>.md',
          summary: payload,
          content: `</code></pre><script>alert('file')</script>\n${payload}`,
        },
      ],
      steps: [
        {
          ...base.steps[0],
          id: 'stp_xss',
          title: `步骤 ${payload}`,
          detail: payload,
        },
      ],
      runs: [
        {
          id: 'run_xss',
          session_id: base.session.id,
          file_id: null,
          command: `echo ${payload}`,
          status: 'failed',
          output: '',
          exit_code: 1,
          container_id: null,
          runtime: 'podman',
          created_at: '2026-12-22T07:00:02.000Z',
          finished_at: '2026-12-22T07:00:03.000Z',
        },
      ],
    });

    expect(html).not.toContain('<script');
    expect(html).not.toContain('<img src=x');
    expect(html).not.toContain('<svg onload');
    expect(html).not.toContain('onerror="alert');
    expect(html).toContain('&lt;script&gt;alert(&#39;xss&#39;)&lt;/script&gt; &amp; &quot;quoted&quot;');
    expect(html).toContain('&lt;img src=x onerror=&quot;alert(1)&quot;&gt;');
    expect(html).toContain('&lt;svg onload=alert(2)&gt;');
    expect(html).toContain(
      '&lt;/code&gt;&lt;/pre&gt;&lt;script&gt;alert(&#39;file&#39;)&lt;/script&gt;',
    );
    expect(html).toContain('data-path="docs/&lt;svg onload=alert(5)&gt;.md"');
  });

  it('renders multi-question and legacy question cards with shared selection state', () => {
    const base = seedExportData();
    const html = buildSessionHtmlExport({
      ...base,
      messages: [
        multiQuestionMessage(base.session.id, '2026-12-22T07:00:00.000Z'),
        legacyChoiceQuestionMessage(base.session.id, '2026-12-22T07:01:00.000Z'),
      ],
    });
    expect(html).toContain('<span class="tag">交付重点</span> 初版希望优先交付什么？');
    expect(html).toContain('[x] 前端原型 — 先出可交互原型');
    expect(html).toContain('[ ] 后端接口 — 先定义接口契约');
    expect(html).toContain('自定义回答：希望兼容旧数据');
    expect(html).toContain('旧版单题？');
    expect(html).toContain('[x] 选项二');
    expect(html).toContain('选择：选项二');
    expect(html).toContain('状态：已确认');
  });

  it('handles empty collections and dispatches html format / filename', () => {
    const base = seedExportData();
    const empty = buildSessionHtmlExport({
      ...base,
      messages: [],
      tasks: [],
      files: [],
      steps: [],
      runs: [],
      project: null,
    });
    expect(empty).toContain('未归属项目');
    expect(empty).toContain('暂无任务。');
    expect(empty).toContain('暂无产出文件。');
    expect(empty).toContain('暂无过程步骤。');
    expect(empty).toContain('暂无消息。');
    expect(empty).not.toContain('运行记录');

    const data = seedExportData();
    expect(buildSessionExport(data, 'html')).toBe(buildSessionHtmlExport(data));
    expect(sessionExportFilename('会话标题', 'html')).toBe('会话标题.html');
    expect(escapeHtml('<a href="x">&\'</a>')).toBe(
      '&lt;a href=&quot;x&quot;&gt;&amp;&#39;&lt;/a&gt;',
    );
  });
});
