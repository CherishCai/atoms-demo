import { describe, expect, it } from 'vitest';
import {
  QUESTION_TIMEOUT_MS,
  buildClarification,
  buildFollowUpClarification,
  planFromPrompt,
  runDemoSession,
  runKeyOfStep,
} from '@/lib/demoEngine';
import type { EngineEvent, ProcessStep, QuestionAnswer } from '@/lib/types';

describe('demoEngine pure helpers', () => {
  it('QUESTION_TIMEOUT_MS is 60 seconds', () => {
    expect(QUESTION_TIMEOUT_MS).toBe(60_000);
  });

  it('runKeyOfStep extracts the run id from a step id', () => {
    const step = { id: 'stp_run_abc_decompose' } as ProcessStep;
    expect(runKeyOfStep(step)).toBe('run_abc');
  });

  it('planFromPrompt always yields four deterministic tasks in fixed agent order', () => {
    const plans = planFromPrompt('帮我做一个多智能体协作工作台');
    expect(plans).toHaveLength(4);
    expect(plans.map((p) => p.agent)).toEqual(['research', 'writer', 'coder', 'reviewer']);
    expect(plans.map((p) => p.title)).toEqual([
      '调研背景与约束',
      '整理结构化说明文档',
      '实现核心功能模块',
      '评审产出与风险',
    ]);
    expect(plans.every((p) => p.deliverable)).toBe(true);
    expect(plans[0].deliverable?.name).toBe('调研报告.md');
    expect(plans[2].deliverable?.path).toBe('rust-backend/src/models.rs');
  });

  it('planFromPrompt reacts to backend/frontend/doc keywords', () => {
    const backend = planFromPrompt('用 Rust + axum 做后端 API');
    expect(backend[1].title).toBe('整理结构化说明文档');
    expect(backend[2].title).toBe('实现前后端核心模块');
    expect(backend[2].description).toContain('接口层与存储层');
    expect(backend[0].deliverable?.content).toContain('前端页面 + 后端接口的最小闭环');

    const doc = planFromPrompt('写一份产品方案文档');
    expect(doc[1].title).toBe('撰写方案与交付文档');

    const frontend = planFromPrompt('做一个 React 前端页面');
    expect(frontend[2].title).toBe('实现前后端核心模块');
    expect(frontend[2].description).toContain('核心交互与数据持久化');
  });

  it('planFromPrompt embeds a truncated prompt in the research report', () => {
    const prompt = '  需求关键词  在这里  ';
    const plans = planFromPrompt(prompt);
    expect(plans[0].deliverable?.content).toContain('需求关键词 在这里');
    expect(plans[0].description).toContain('需求关键词 在这里');
  });

  it('buildClarification produces a waiting card with three options', () => {
    const autoContinueAt = '2026-01-01T00:01:00.000Z';
    const q = buildClarification('做一个多智能体协作工作台', autoContinueAt);
    expect(q.status).toBe('waiting');
    expect(q.allow_custom).toBe(true);
    expect(q.auto_continue_at).toBe(autoContinueAt);
    expect(q.options?.map((o) => o.id)).toEqual(['opt_runnable', 'opt_prototype', 'opt_frontend']);
    expect(q.prompt).toContain('做一个多智能体协作工作台');
    expect(q.selected_option_id).toBeUndefined();
  });

  it('buildClarification truncates long prompts to 26 characters', () => {
    const q = buildClarification('一'.repeat(40), '2026-01-01T00:01:00.000Z');
    expect(q.prompt).toContain('一'.repeat(26) + '…');
  });

  it('buildFollowUpClarification asks about the two review findings', () => {
    const q = buildFollowUpClarification('2026-01-01T00:01:00.000Z');
    expect(q.status).toBe('waiting');
    expect(q.allow_custom).toBe(true);
    expect(q.options?.map((o) => o.id)).toEqual(['opt_fix', 'opt_note', 'opt_ship']);
    expect(q.prompt).toContain('2 个待改进项');
  });
});

describe('runDemoSession', () => {
  it('stops before starting work when the signal is already cancelled', async () => {
    const events: EngineEvent[] = [];
    await runDemoSession({
      sessionId: 'ses_1',
      prompt: '帮我做一个多智能体协作工作台',
      existingMessageCount: 0,
      emit: (e) => events.push(e),
      signal: { cancelled: true },
    });
    expect(events.some((e) => e.type === 'session_status' && e.status === 'running')).toBe(true);
    expect(events.some((e) => e.type === 'session_done')).toBe(false);
  });

  it('posts a question card first and emits its answered update', async () => {
    const events: EngineEvent[] = [];
    const signal = { cancelled: false };
    const answers: QuestionAnswer[] = [{ optionId: 'opt_runnable' }];
    await runDemoSession({
      sessionId: 'ses_1',
      prompt: '帮我做一个多智能体协作工作台',
      existingMessageCount: 0,
      emit: (e) => {
        events.push(e);
        if (e.type === 'question_update') signal.cancelled = true;
      },
      waitForAnswer: async () => answers.shift() ?? { skip: true },
      signal,
    });
    const qStart = events.find(
      (e) => e.type === 'message_start' && e.message.kind === 'question',
    );
    expect(qStart).toBeTruthy();
    const update = events.find((e) => e.type === 'question_update');
    expect(update).toMatchObject({
      type: 'question_update',
      question: { status: 'answered', selected_option_id: 'opt_runnable' },
    });
  });

  it('skips the question and continues when waitForAnswer is absent', async () => {
    const events: EngineEvent[] = [];
    const signal = { cancelled: false };
    await runDemoSession({
      sessionId: 'ses_1',
      prompt: '帮我做一个多智能体协作工作台',
      existingMessageCount: 0,
      emit: (e) => {
        events.push(e);
        if (e.type === 'step_update' && e.step.status === 'in_progress') signal.cancelled = true;
      },
      signal,
    });
    expect(events.some((e) => e.type === 'message_start' && e.message.kind === 'question')).toBe(false);
    const inProgress = events.find(
      (e) => e.type === 'step_update' && e.step.status === 'in_progress',
    );
    expect(inProgress).toMatchObject({ type: 'step_update', step: { key: 'decompose' } });
  });

  it('marks the question skipped when the user skips', async () => {
    const events: EngineEvent[] = [];
    const signal = { cancelled: false };
    await runDemoSession({
      sessionId: 'ses_1',
      prompt: '帮我做一个多智能体协作工作台',
      existingMessageCount: 0,
      emit: (e) => {
        events.push(e);
        if (e.type === 'question_update') signal.cancelled = true;
      },
      waitForAnswer: async () => ({ skip: true }),
      signal,
    });
    expect(events.find((e) => e.type === 'question_update')).toMatchObject({
      question: { status: 'skipped' },
    });
  });

  it('resumes from the first unfinished step when a resume state is provided', async () => {
    const events: EngineEvent[] = [];
    const signal = { cancelled: false };
    const steps: ProcessStep[] = [
      {
        id: 'stp_run_r1_decompose',
        session_id: 'ses_1',
        seq: 1,
        key: 'decompose',
        title: '主控拆解',
        detail: 'done',
        agent_id: 'lead',
        status: 'done',
        created_at: '2026-01-01T00:00:00.000Z',
        updated_at: '2026-01-01T00:00:00.000Z',
      },
    ];
    await runDemoSession({
      sessionId: 'ses_1',
      prompt: '帮我做一个多智能体协作工作台',
      existingMessageCount: 5,
      existingTaskCount: 4,
      resume: { runId: 'run_r1', steps, tasks: [], files: [] },
      emit: (e) => {
        events.push(e);
        if (e.type === 'step_update' && e.step.status === 'in_progress') signal.cancelled = true;
      },
      signal,
    });
    expect(events.some((e) => e.type === 'message_start' && e.message.kind === 'question')).toBe(false);
    const inProgress = events.find(
      (e) => e.type === 'step_update' && e.step.status === 'in_progress',
    );
    expect(inProgress).toMatchObject({
      step: { id: 'stp_run_r1_dispatch', key: 'dispatch' },
    });
  });
});
