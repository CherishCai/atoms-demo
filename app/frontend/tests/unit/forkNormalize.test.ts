import { describe, expect, it } from 'vitest';
import {
  cloneForkMessage,
  normalizeForkAssignment,
  normalizeForkQuestion,
} from '@/lib/workspace/forkNormalize';
import type { Message } from '@/lib/types';

const ts = '2026-01-01T00:00:00.000Z';

describe('fork normalization helpers', () => {
  it('normalizes waiting questions to skipped with an empty answers array', () => {
    const normalized = normalizeForkQuestion({
      prompt: '确认？',
      options: [],
      status: 'waiting',
    });
    expect(normalized?.status).toBe('skipped');
    expect(normalized?.answers).toEqual([]);
    const answered = { prompt: 'q', options: [], status: 'answered' as const };
    expect(normalizeForkQuestion(answered)).toBe(answered);
    expect(normalizeForkQuestion(undefined)).toBeUndefined();
  });

  it('remaps assignment task_ref and clears unknown or missing references', () => {
    const map = new Map([['tsk_old', 'tsk_new']]);
    expect(
      normalizeForkAssignment(
        { from: 'lead', to: 'coder', title: 't', task_ref: 'tsk_old', status: 'pending' },
        map,
      )?.task_ref,
    ).toBe('tsk_new');
    expect(
      normalizeForkAssignment(
        { from: 'lead', to: 'coder', title: 't', task_ref: 'tsk_missing', status: 'pending' },
        map,
      )?.task_ref,
    ).toBeUndefined();
    expect(
      normalizeForkAssignment(
        { from: 'lead', to: 'coder', title: 't', status: 'pending' },
        map,
      )?.task_ref,
    ).toBeUndefined();
  });

  it('clones fork messages with remapped refs, cleared run_ref and normalized in-flight state', () => {
    const source: Message = {
      id: 'msg_src',
      session_id: 'ses_src',
      seq: 3,
      role: 'agent',
      agent_id: 'lead',
      content: 'hello',
      status: 'streaming',
      kind: 'assignment',
      task_ref: 'tsk_old',
      run_ref: 'run_src',
      assignment: {
        from: 'lead',
        to: 'coder',
        title: 't',
        task_ref: 'tsk_old',
        status: 'pending',
      },
      question: { prompt: 'q', options: [], status: 'waiting' },
      tools: [
        {
          id: 'tool_1',
          name: 'write_file',
          action: '写文件',
          target: 'a.md',
          status: 'awaiting_approval',
          started_at: ts,
          approval_id: 'apr_1',
        },
      ],
      parent_ref: 'msg_parent',
      created_at: ts,
      attachments: [
        {
          id: 'att_1',
          session_id: 'ses_src',
          filename: 'a.md',
          mime: 'text/markdown',
          size_bytes: 1,
          created_at: ts,
        },
      ],
    };
    const clone = cloneForkMessage(source, {
      id: 'msg_clone',
      sessionId: 'ses_clone',
      taskIdMap: new Map([['tsk_old', 'tsk_new']]),
      messageIdMap: new Map([['msg_parent', 'msg_parent_clone']]),
    });
    expect(clone).toMatchObject({
      id: 'msg_clone',
      session_id: 'ses_clone',
      status: 'done',
      task_ref: 'tsk_new',
      parent_ref: 'msg_parent_clone',
      assignment: expect.objectContaining({ task_ref: 'tsk_new' }),
    });
    expect(clone.run_ref).toBeUndefined();
    expect(clone.question).toMatchObject({ status: 'skipped', answers: [] });
    expect(clone.tools?.[0]).toMatchObject({ status: 'error' });
    expect(clone.tools?.[0].approval_id).toBeUndefined();
    expect('attachments' in clone).toBe(false);
  });
});
