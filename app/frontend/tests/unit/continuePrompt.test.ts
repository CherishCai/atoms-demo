import { describe, expect, it } from 'vitest';
import { buildContinuePrompt } from '@/pages/session/continuePrompt';
import type { Task } from '@/lib/types';

const ts = '2026-01-01T00:00:00.000Z';

function task(overrides: Partial<Task>): Task {
  return {
    id: 'tsk_1',
    session_id: 'ses_1',
    seq: 1,
    title: '任务',
    description: '',
    assignee_agent_id: 'lead',
    status: 'pending',
    created_at: ts,
    updated_at: ts,
    ...overrides,
  };
}

describe('buildContinuePrompt', () => {
  it('lists unfinished task titles with their status in sequence order', () => {
    const prompt = buildContinuePrompt([
      task({ id: 'tsk_2', seq: 2, title: '补充测试', status: 'in_progress' }),
      task({ id: 'tsk_3', seq: 3, title: '已完成任务标题', status: 'done' }),
      task({ id: 'tsk_1', seq: 1, title: '整理文档', status: 'pending' }),
    ]);
    expect(prompt).toContain('请结合当前工作区已有产物继续完成以下未完成任务：');
    expect(prompt).toContain('1. 整理文档（待处理）');
    expect(prompt).toContain('2. 补充测试（进行中）');
    expect(prompt).not.toContain('已完成任务标题');
    expect(prompt).toContain('完成后汇总说明结果');
  });

  it('falls back to a general continuation prompt when no tasks are unfinished', () => {
    const prompt = buildContinuePrompt([task({ status: 'done' })]);
    expect(prompt).toContain('请结合当前工作区已有产物继续完成上一轮未完成的工作');
  });
});
