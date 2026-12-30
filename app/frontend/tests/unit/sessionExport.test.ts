import { describe, expect, it, vi } from 'vitest';
import {
  expiredQuestionMessage,
  legacySkippedQuestionMessage,
  multiQuestionMessage,
  seedExportData,
} from '../helpers/exportFixtures';
import {
  buildSessionExport,
  buildSessionExportModel,
  buildSessionJson,
  buildSessionMarkdown,
  downloadText,
  fenceFor,
  sessionExportFilename,
} from '@/lib/sessionExport';

describe('sessionExport shared model', () => {
  it('sorts collections and builds shared summary and stats for markdown / html / json', () => {
    const base = seedExportData();
    const model = buildSessionExportModel({
      ...base,
      messages: [...base.messages].reverse(),
      tasks: [...base.tasks].reverse(),
      files: [...base.files].reverse(),
      steps: [...base.steps].reverse(),
    });
    expect(model.messages.map((m) => m.seq)).toEqual(
      [...base.messages].map((m) => m.seq).sort((a, b) => a - b),
    );
    expect(model.tasks.map((t) => t.seq)).toEqual([...base.tasks].map((t) => t.seq).sort((a, b) => a - b));
    expect(model.stats).toBe(
      `${model.messages.length} 条消息 · ${model.tasks.length} 个任务 · ${model.files.length} 个产出文件 · ${model.steps.length} 个步骤`,
    );
    expect(model.summary).toEqual([
      ['项目', 'AI 多智能体工程'],
      ['会话状态', '已完成'],
      ['会话 ID', base.session.id],
      ['创建时间', model.summary[3][1]],
      ['导出时间', '2026-12-22T08:00:00.000Z'],
      ['统计', model.stats],
      ['项目说明', base.project?.description],
    ]);
  });
});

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

  it('renders multi-question cards with per-question selections, custom text and status', () => {
    const base = seedExportData();
    const messages = [
      multiQuestionMessage(base.session.id, '2026-12-22T07:00:00.000Z'),
      expiredQuestionMessage(base.session.id, '2026-12-22T07:01:00.000Z'),
    ];
    const md = buildSessionMarkdown({ ...base, messages });

    expect(md).toContain('[交付重点] 初版希望优先交付什么？');
    expect(md).toContain('- [x] 前端原型 — 先出可交互原型');
    expect(md).toContain('- [ ] 后端接口 — 先定义接口契约');
    expect(md).toContain('[配套产出] 需要哪些配套产出？');
    expect(md).toContain('- [x] 设计文档 — 架构与接口说明');
    expect(md).toContain('- [x] 测试用例 — 核心流程测试');
    expect(md).toContain('自定义回答：希望兼容旧数据');
    expect(md).toContain('- 状态：已确认');

    expect(md).toContain('[修复确认] 评审发现的问题是否立即修复？');
    expect(md).toContain('- [ ] 立即修复');
    expect(md).toContain('- [ ] 暂不修复');
    expect(md).toContain('- 状态：已超时');
  });

  it('renders legacy single-question cards with custom answers', () => {
    const base = seedExportData();
    const md = buildSessionMarkdown({
      ...base,
      messages: [legacySkippedQuestionMessage(base.session.id, '2026-12-22T07:00:00.000Z')],
    });
    expect(md).toContain('旧版单题？');
    expect(md).toContain('- [ ] 选项一');
    expect(md).toContain('- [ ] 选项二');
    expect(md).toContain('- 自定义回答：先做命令行版本');
    expect(md).toContain('- 状态：已跳过');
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
