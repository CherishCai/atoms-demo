import { describe, expect, it } from 'vitest';
import { hasCompletedReplyAfterSteps, hasUnfinishedSteps, latestStepUpdatedAt, stepRunId, stepRunIdOf } from '@/lib/sessionSteps';
import type { Message, ProcessStep } from '@/lib/types';

function step(key: ProcessStep['key'], status: ProcessStep['status'], updated_at: string): ProcessStep {
  return {
    id: `stp_run1_${key}`,
    session_id: 'ses_1',
    seq: 1,
    key,
    title: key,
    detail: '',
    agent_id: 'lead',
    status,
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at,
  };
}

function message(overrides: Partial<Message>): Message {
  return {
    id: 'msg_1',
    session_id: 'ses_1',
    seq: 1,
    role: 'agent',
    agent_id: 'lead',
    content: '回复',
    status: 'done',
    kind: 'normal',
    run_ref: 'run_1',
    created_at: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

const unfinished = [
  step('decompose', 'done', '2026-01-01T00:01:00.000Z'),
  step('dispatch', 'done', '2026-01-01T00:01:10.000Z'),
  step('execute', 'done', '2026-01-01T00:01:20.000Z'),
  step('review', 'in_progress', '2026-01-01T00:01:30.000Z'),
  step('summarize', 'pending', '2026-01-01T00:01:20.000Z'),
];

describe('sessionSteps', () => {
  it('reports the latest step update timestamp and owning run id', () => {
    expect(latestStepUpdatedAt(unfinished)).toBe('2026-01-01T00:01:30.000Z');
    expect(latestStepUpdatedAt([])).toBe('');
    expect(stepRunId(unfinished)).toBe('run1');
    expect(stepRunId([])).toBe('');
    expect(stepRunIdOf('stp_run_abc_decompose')).toBe('run_abc');
    expect(stepRunIdOf('stp_run2_review')).toBe('run2');
    expect(stepRunIdOf('malformed')).toBe('');
  });

  it('shows interrupted state for stale unfinished steps without a newer reply', () => {
    const messages = [
      message({ kind: 'question', created_at: '2026-01-01T00:00:30.000Z' }),
      message({ kind: 'assignment', created_at: '2026-01-01T00:02:00.000Z' }),
      message({ id: 'msg_error', status: 'error', created_at: '2026-01-01T00:03:00.000Z' }),
      // 旧轮次的 streaming 消息不算已完成回复
      message({ id: 'msg_stream', status: 'streaming', created_at: '2026-01-01T00:04:00.000Z' }),
    ];
    expect(hasCompletedReplyAfterSteps(unfinished, messages)).toBe(false);
    expect(hasUnfinishedSteps(unfinished, messages, false)).toBe(true);
    // 运行中不显示中断
    expect(hasUnfinishedSteps(unfinished, messages, true)).toBe(false);
  });

  it('does not treat same-run messages after the step update as a follow-up reply', () => {
    const messages = [
      message({ id: 'msg_same_run', run_ref: 'run1', created_at: '2026-01-01T00:02:00.000Z' }),
    ];
    expect(hasCompletedReplyAfterSteps(unfinished, messages)).toBe(false);
    expect(hasUnfinishedSteps(unfinished, messages, false)).toBe(true);
  });

  it('hides interrupted state once a follow-up reply completed after the stale steps', () => {
    const messages = [
      message({ id: 'msg_old', run_ref: 'run1', created_at: '2026-01-01T00:00:10.000Z' }),
      message({ id: 'msg_followup', run_ref: 'run2', kind: 'normal', created_at: '2026-01-01T00:05:00.000Z' }),
    ];
    expect(hasCompletedReplyAfterSteps(unfinished, messages)).toBe(true);
    expect(hasUnfinishedSteps(unfinished, messages, false)).toBe(false);
    // summary 类型且来自后续运行同样算正式回复
    expect(
      hasUnfinishedSteps(
        unfinished,
        [message({ run_ref: 'run2', kind: 'summary', created_at: '2026-01-01T00:05:00.000Z' })],
        false,
      ),
    ).toBe(false);
  });

  it('does not flag interrupted state when all steps are done', () => {
    const done = unfinished.map((s) => ({ ...s, status: 'done' as const }));
    expect(hasUnfinishedSteps(done, [], false)).toBe(false);
    expect(hasUnfinishedSteps([], [], false)).toBe(false);
  });
});
