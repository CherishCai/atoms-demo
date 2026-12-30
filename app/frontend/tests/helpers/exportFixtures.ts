import { createSeedState } from '@/lib/seed';
import type { Message } from '@/lib/types';
import type { SessionExportData } from '@/lib/sessionExport';

/** 导出测试共享种子数据与提问消息夹具（Markdown / HTML 导出用例共用，避免重复构造）。 */
export function seedExportData(overrides: Partial<SessionExportData> = {}): SessionExportData {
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

/** 多题提问卡片（含单选 / 多选 / 自定义回答）。 */
export function multiQuestionMessage(sessionId: string, createdAt: string): Message {
  return {
    id: 'msg_q_multi',
    session_id: sessionId,
    seq: 1,
    role: 'agent',
    agent_id: 'lead',
    content: '',
    status: 'done',
    kind: 'question',
    question: {
      questions: [
        {
          id: 'q1',
          prompt: '初版希望优先交付什么？',
          header: '交付重点',
          multi_select: false,
          options: [
            { id: 'opt_1', label: '前端原型', description: '先出可交互原型' },
            { id: 'opt_2', label: '后端接口', description: '先定义接口契约' },
          ],
        },
        {
          id: 'q2',
          prompt: '需要哪些配套产出？',
          header: '配套产出',
          multi_select: true,
          options: [
            { id: 'opt_1', label: '设计文档', description: '架构与接口说明' },
            { id: 'opt_2', label: '测试用例', description: '核心流程测试' },
          ],
        },
        {
          id: 'q3',
          prompt: '还有补充说明吗？',
          header: '补充',
          multi_select: false,
          options: [
            { id: 'opt_1', label: '没有' },
            { id: 'opt_2', label: '有' },
          ],
        },
      ],
      answers: [
        { question_id: 'q1', selected_option_ids: ['opt_1'], custom_text: null },
        { question_id: 'q2', selected_option_ids: ['opt_1', 'opt_2'], custom_text: null },
        { question_id: 'q3', selected_option_ids: [], custom_text: '希望兼容旧数据' },
      ],
      allow_custom: true,
      status: 'answered',
    },
    created_at: createdAt,
  };
}

/** 已超时的多题卡片（无回答）。 */
export function expiredQuestionMessage(sessionId: string, createdAt: string): Message {
  return {
    id: 'msg_q_expired',
    session_id: sessionId,
    seq: 2,
    role: 'agent',
    agent_id: 'lead',
    content: '',
    status: 'done',
    kind: 'question',
    question: {
      questions: [
        {
          id: 'q1',
          prompt: '评审发现的问题是否立即修复？',
          header: '修复确认',
          multi_select: false,
          options: [
            { id: 'opt_1', label: '立即修复' },
            { id: 'opt_2', label: '暂不修复' },
          ],
        },
      ],
      answers: [],
      allow_custom: true,
      status: 'expired',
    },
    created_at: createdAt,
  };
}

/** 旧版单题卡片（已跳过，带自定义回答）。 */
export function legacySkippedQuestionMessage(sessionId: string, createdAt: string): Message {
  return {
    id: 'msg_q_legacy',
    session_id: sessionId,
    seq: 1,
    role: 'agent',
    agent_id: 'lead',
    content: '',
    status: 'done',
    kind: 'question',
    question: {
      prompt: '旧版单题？',
      options: [
        { id: 'opt_1', label: '选项一' },
        { id: 'opt_2', label: '选项二' },
      ],
      custom_text: '先做命令行版本',
      status: 'skipped',
    },
    created_at: createdAt,
  };
}

/** 旧版单题卡片（已确认选中项）。 */
export function legacyChoiceQuestionMessage(sessionId: string, createdAt: string): Message {
  return {
    id: 'msg_q_legacy_choice',
    session_id: sessionId,
    seq: 2,
    role: 'agent',
    agent_id: 'lead',
    content: '',
    status: 'done',
    kind: 'question',
    question: {
      prompt: '旧版单题？',
      options: [
        { id: 'opt_1', label: '选项一' },
        { id: 'opt_2', label: '选项二' },
      ],
      selected_option_id: 'opt_2',
      status: 'answered',
    },
    created_at: createdAt,
  };
}
