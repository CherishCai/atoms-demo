import { describe, expect, it, vi } from 'vitest';
import { createSeedState } from '@/lib/seed';
import {
  buildSessionExport,
  buildSessionJson,
  buildSessionMarkdown,
  downloadText,
  fenceFor,
  sessionExportFilename,
} from '@/lib/sessionExport';

function seedExportData(overrides: Partial<Parameters<typeof buildSessionMarkdown>[0]> = {}) {
  const state = createSeedState();
  const session = state.sessions[0];
  return {
    session,
    project: state.projects[0],
    messages: state.messages.filter((m) => m.session_id === session.id),
    tasks: state.tasks.filter((t) => t.session_id === session.id),
    files: state.files.filter((f) => f.session_id === session.id),
    steps: state.steps.filter((s) => s.session_id === session.id),
    runs: [],
    exportedAt: '2026-12-22T08:00:00.000Z',
    ...overrides,
  };
}

describe('sessionExport markdown', () => {
  it('renders session meta, tasks, deliverables with fenced code, steps and timeline', () => {
    const md = buildSessionMarkdown(seedExportData());
    expect(md).toContain('# 多智能体协作初版方案');
    expect(md).toContain('- 项目：AI 多智能体工程');
    expect(md).toContain('- 会话状态：已完成');
    expect(md).toContain('- 导出时间：2026-12-22T08:00:00.000Z');
    expect(md).toContain('## 任务清单');
    expect(md).toContain('| 1 | 梳理信息架构与交互范围 | 调研 | 已完成 |');
    expect(md).toContain('## 产出文件');
    expect(md).toContain('### docs/调研报告.md');
    expect(md).toContain('```markdown');
    expect(md).toContain('# 调研报告');
    expect(md).toContain('### rust-backend/src/models.rs');
    expect(md).toContain('```rust');
    expect(md).toContain('pub struct Task');
    expect(md).toContain('## 过程步骤');
    expect(md).toContain('1. **主控拆解**');
    expect(md).toContain('## 会话记录');
    expect(md).toContain('需求提出者'.length > 0 ? '### 1. 用户' : '');
    expect(md).toContain('信息架构梳理完成');
    expect(md).toContain('**工具调用**');
    expect(md).toContain('检索资料 需求关键词 · 完成');
    expect(md).toContain('- 指派：主控调度 Mike → 调研');
    expect(md).toContain('评审已完成。在收尾前');
    expect(md).toContain('- 状态：已确认');
    expect(md).toContain('（子任务回复）');
    expect(md.endsWith('\n')).toBe(true);
  });

  it('renders runs when present and handles a session without tasks, files, steps or messages', () => {
    const base = seedExportData();
    const md = buildSessionMarkdown({
      ...base,
      tasks: [],
      files: [],
      steps: [],
      messages: [],
      runs: [
        {
          id: 'run_1',
          session_id: base.session.id,
          file_id: null,
          command: 'cargo run',
          status: 'success',
          output: 'ok',
          exit_code: 0,
          container_id: null,
          runtime: 'podman',
          created_at: '2026-12-22T07:00:00.000Z',
          finished_at: '2026-12-22T07:00:01.000Z',
        },
      ],
    });
    expect(md).toContain('暂无任务。');
    expect(md).toContain('暂无产出文件。');
    expect(md).toContain('暂无过程步骤。');
    expect(md).toContain('暂无消息。');
    expect(md).toContain('## 运行记录');
    expect(md).toContain('`cargo run` · 成功 · 退出码 0 · podman');
  });

  it('uses a longer fence when the file content already contains a triple-backtick block', () => {
    const base = seedExportData();
    const content = '# 嵌套\n\n```js\nconsole.log(1);\n```\n';
    const md = buildSessionMarkdown({
      ...base,
      files: [
        {
          ...base.files[0],
          id: 'fil_nested',
          name: 'nested.md',
          path: 'docs/nested.md',
          language: 'markdown',
          content,
        },
      ],
    });
    expect(fenceFor(content)).toBe('````');
    expect(md).toContain('````markdown');
    expect(md).toContain('```js');
    expect(md).toMatch(/````markdown[\s\S]*````\n/);
  });
});

describe('sessionExport json', () => {
  it('serializes a complete, re-parseable payload with sorted collections', () => {
    const data = seedExportData();
    const raw = buildSessionJson(data);
    expect(raw.endsWith('\n')).toBe(true);
    const parsed = JSON.parse(raw);
    expect(parsed.version).toBe(1);
    expect(parsed.exported_at).toBe('2026-12-22T08:00:00.000Z');
    expect(parsed.session.title).toBe('多智能体协作初版方案');
    expect(parsed.project.name).toBe('AI 多智能体工程');
    expect(parsed.messages).toHaveLength(data.messages.length);
    expect(parsed.messages.map((m: { seq: number }) => m.seq)).toEqual(
      [...data.messages].map((m) => m.seq).sort((a, b) => a - b),
    );
    expect(parsed.tasks).toHaveLength(5);
    expect(parsed.files).toHaveLength(4);
    expect(parsed.files[0].path).toBe('docs/调研报告.md');
    expect(parsed.steps).toHaveLength(5);
    expect(parsed.runs).toEqual([]);
  });

  it('dispatches by format', () => {
    const data = seedExportData();
    expect(buildSessionExport(data, 'markdown')).toBe(buildSessionMarkdown(data));
    expect(buildSessionExport(data, 'json')).toBe(buildSessionJson(data));
  });
});

describe('sessionExport filename and download', () => {
  it('sanitizes illegal filesystem characters and picks the extension by format', () => {
    expect(sessionExportFilename('多智能体协作初版方案', 'markdown')).toBe('多智能体协作初版方案.md');
    expect(sessionExportFilename('a/b:c*d?e"f<g>h|i', 'json')).toBe('a b c d e f g h i.json');
    expect(sessionExportFilename('   ', 'markdown')).toBe('会话记录.md');
    expect(sessionExportFilename('x'.repeat(80), 'markdown')).toHaveLength(60 + 3);
    expect(sessionExportFilename('标题... ', 'json')).toBe('标题.json');
  });

  it('creates an object URL, clicks a hidden anchor and revokes the URL', () => {
    const created: Blob[] = [];
    const createObjectURL = vi.fn((blob: Blob) => {
      created.push(blob);
      return 'blob:export';
    });
    const revokeObjectURL = vi.fn();
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    const originalCreate = URL.createObjectURL;
    const originalRevoke = URL.revokeObjectURL;
    Object.assign(URL, { createObjectURL, revokeObjectURL });

    try {
      expect(downloadText('会话.md', '# 内容', 'text/markdown;charset=utf-8')).toBe(true);
      expect(createObjectURL).toHaveBeenCalledTimes(1);
      expect(created[0].type).toBe('text/markdown;charset=utf-8');
      expect(click).toHaveBeenCalledTimes(1);
      const anchor = click.mock.instances[0] as HTMLAnchorElement;
      expect(anchor.download).toBe('会话.md');
      expect(anchor.href).toContain('blob:export');
    } finally {
      click.mockRestore();
      URL.createObjectURL = originalCreate;
      URL.revokeObjectURL = originalRevoke;
    }
  });
});
