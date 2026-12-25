import type {
  AgentId,
  Clarification,
  EngineEvent,
  FileArtifact,
  Message,
  ProcessStep,
  QuestionAnswer,
  StepKey,
  Task,
  ToolCall,
} from './types';
import { agentMention } from './agents';
import { byteLength, fileLanguage, nowIso, truncate, uid } from './format';

/** State of an interrupted run, used to continue from the step it stopped at. */
export interface DemoResumeState {
  runId: string;
  steps: ProcessStep[];
  tasks: Task[];
  files: FileArtifact[];
}

export interface DemoRunOptions {
  sessionId: string;
  prompt: string;
  /** Message / task sequence offsets so follow-up rounds continue numbering. */
  existingMessageCount: number;
  existingTaskCount?: number;
  /** Present when the user continues an interrupted run. */
  resume?: DemoResumeState;
  /** Resolves when the user answers (or skips) the lead's question card. */
  waitForAnswer?: (question: Clarification) => Promise<QuestionAnswer>;
  emit: (event: EngineEvent) => void;
  signal: { cancelled: boolean };
}

/** Seconds before a question card auto-continues with its default option. */
export const QUESTION_TIMEOUT_MS = 60_000;

const sleep = (ms: number) => new Promise<void>((resolve) => window.setTimeout(resolve, ms));

const STEP_KEYS: StepKey[] = ['decompose', 'dispatch', 'execute', 'review', 'summarize'];

/** Run id a process step belongs to: `stp_<runId>_<key>` → `<runId>`. */
export function runKeyOfStep(step: ProcessStep): string {
  return step.id.slice(0, step.id.lastIndexOf('_')).replace(/^stp_/, '');
}

/** A file deliverable produced by a sub-agent (shown in the file panel and code panel). */
export interface Deliverable {
  name: string;
  path: string;
  summary: string;
  content: string;
}

interface TaskPlan {
  title: string;
  description: string;
  agent: AgentId;
  result: string;
  deliverable?: Deliverable;
}

/** Derives a four-part plan from the user's prompt so the demo feels responsive to input. */
export function planFromPrompt(prompt: string): TaskPlan[] {
  const kw = prompt.toLowerCase();
  const isBackend =
    kw.includes('rust') || kw.includes('后端') || kw.includes('axum') || kw.includes('api');
  const isFrontend =
    kw.includes('前端') || kw.includes('react') || kw.includes('vue') || kw.includes('页面');
  const isDoc = kw.includes('文档') || kw.includes('方案') || kw.includes('说明');

  const topic = truncate(prompt, 36);

  const researchReport = `# 调研报告

## 调研背景
${prompt.trim().slice(0, 180)}

## 目标用户与核心场景
- 需求提出者：希望把想法交给智能体团队落地的产品与研发人员
- 核心场景：需求输入 → 主控拆解 → 子 Agent 执行 → 评审 → 汇总交付
- 初版范围：${isBackend || isFrontend ? '前端页面 + 后端接口的最小闭环' : '围绕核心流程的最小闭环'}

## 约束与风险
- 需求边界不清会导致返工，需要先确认优先级
- 前后端字段命名与事件协议需保持一致
- 异常路径需要兜底提示，避免静默失败

## 关键发现
1. 「${topic}」适合拆成调研、写作、编码、评审四个可核对的任务
2. 每个任务都应产出可查阅的文件（报告 / 文档 / 代码）
3. 过程与文件需要实时可见，便于中途介入

## 结论与建议
建议按「调研 → 文档 → 实现 → 评审」四步推进，每步产出可核对的结果，并在评审后安排一次修复复检。
`;

  const reviewReport = `# 评审报告

## 评审结论
初审通过：五步流程闭环成立，调研报告、方案文档与接口契约均已产出。

## 核对项
| 检查项 | 结果 |
| --- | --- |
| 调研结论是否覆盖目标与约束 | 通过 |
| 方案文档结构是否完整 | 通过 |
| 前后端字段命名是否一致 | 待改进 |
| 异常路径是否有兜底 | 待改进 |

## 待改进项
1. run_ref 字段命名在前后端转换处不统一
2. error 事件缺少兜底消息

## 复检结果
编码 Agent 已统一字段命名并补齐异常路径兜底；复检通过，2 个待改进项均已关闭。
`;

  const plans: TaskPlan[] = [
    {
      title: '调研背景与约束',
      description: `围绕「${topic}」梳理目标用户、核心场景与约束条件。`,
      agent: 'research',
      result:
        '已梳理目标与边界：核心流程为「需求输入 → 主控拆解 → 子 Agent 执行 → 评审 → 汇总」，初版应优先保证主流程可完整体验。',
      deliverable: {
        name: '调研报告.md',
        path: 'docs/调研报告.md',
        summary: '调研背景、目标用户与场景、约束与风险、结论与建议。',
        content: researchReport,
      },
    },
    {
      title: isDoc ? '撰写方案与交付文档' : '整理结构化说明文档',
      description: '把调研结论整理为结构清晰、可直接查阅的说明文档。',
      agent: 'writer',
      result: '文档已完成，包含目标、流程、数据模型与后续扩展建议。',
      deliverable: {
        name: '协作方案说明.md',
        path: 'docs/协作方案说明.md',
        summary: '目标、五步协作流程与初版交付边界。',
        content: `# 协作方案说明\n\n## 背景\n${prompt.trim().slice(0, 180)}\n\n## 协作流程\n1. 主控拆解：理解需求并拆成可执行任务\n2. 分派子 Agent：按任务类型分派给调研 / 写作 / 编码 / 评审\n3. 子 Agent 执行：并行产出，流式回传进展\n4. 评审：检查一致性、完整性与风险\n5. 汇总回复：主控整合结果并交付\n\n## 后续扩展\n- 接入真实大模型，替换内置演示脚本\n- 对接 rust-backend 的 SSE 接口，实现前后端联调\n- 支持多轮追问与任务重跑\n`,
      },
    },
    {
      title: isBackend || isFrontend ? '实现前后端核心模块' : '实现核心功能模块',
      description: isBackend
        ? '搭建接口层与存储层，保证数据模型与前端一致。'
        : '按方案实现核心交互与数据持久化。',
      agent: 'coder',
      result:
        '核心模块已实现：统一数据模型 + 流式事件接口，前端与后端共享同一套字段定义。',
      deliverable: {
        name: 'api-contract.rs',
        path: 'rust-backend/src/models.rs',
        summary: '核心实体与流式事件定义（节选）。',
        content: `// 与前端 src/lib/types.ts 对齐（可直接用 rustc 编译运行）
pub struct Message {
    pub id: String,
    pub session_id: String,
    pub seq: i64,
    pub role: String,       // user | agent | system
    pub agent_id: Option<String>,
    pub content: String,
    pub status: String,     // streaming | done | error
    pub created_at: String,
}

pub struct Task {
    pub id: String,
    pub session_id: String,
    pub seq: i64,
    pub title: String,
    pub description: String,
    pub assignee_agent_id: String,
    pub status: String,     // pending | in_progress | done
    pub result: Option<String>,
}

fn main() {
    let task = Task {
        id: "tsk_demo".to_string(),
        session_id: "ses_demo".to_string(),
        seq: 1,
        title: "调研背景与约束".to_string(),
        description: "梳理目标与约束".to_string(),
        assignee_agent_id: "research".to_string(),
        status: "pending".to_string(),
        result: None,
    };
    println!("models ok: {} {}", task.id, task.title);
}
`,
      },
    },
    {
      title: '评审产出与风险',
      description: '核对任务闭环、字段一致性与异常处理，给出改进建议。',
      agent: 'reviewer',
      result:
        '评审通过：五步流程闭环成立，数据模型前后端一致。建议后续补充模型超时重试与并发任务上限。',
      deliverable: {
        name: '评审报告.md',
        path: 'docs/评审报告.md',
        summary: '评审结论、核对项、待改进项与复检结果。',
        content: reviewReport,
      },
    },
  ];
  return plans;
}

/** Single-choice clarification the lead asks before drafting; auto-continues on timeout. */
export function buildClarification(prompt: string, autoContinueAt: string): Clarification {
  const topic = truncate(prompt, 26);
  return {
    prompt: `在生成草案前，还有一个关键点需要与你确认：围绕「${topic}」，初版希望优先交付什么？`,
    options: [
      { id: 'opt_runnable', label: '先做可运行版本 + 设计文档' },
      { id: 'opt_prototype', label: '前端原型 + 后端代码' },
      { id: 'opt_frontend', label: '只做前端原型' },
    ],
    allow_custom: true,
    status: 'waiting',
    auto_continue_at: autoContinueAt,
  };
}

/** Follow-up confirmation the lead asks after the review round, before the fix round. */
export function buildFollowUpClarification(autoContinueAt: string): Clarification {
  return {
    prompt: '评审已完成。在收尾前，还有一个点需要与你确认：评审发现 2 个待改进项（字段命名不一致、异常路径缺少兜底），是否立即安排编码 Agent 修复并复检？',
    options: [
      { id: 'opt_fix', label: '立即修复并复检' },
      { id: 'opt_note', label: '只记录问题，暂不修复' },
      { id: 'opt_ship', label: '先交付，下一轮再修' },
    ],
    allow_custom: true,
    status: 'waiting',
    auto_continue_at: autoContinueAt,
  };
}

function makeStep(
  sessionId: string,
  runId: string,
  seq: number,
  key: StepKey,
  title: string,
  detail: string,
  agent: AgentId,
  status: ProcessStep['status'],
): ProcessStep {
  const ts = nowIso();
  return {
    id: `stp_${runId}_${key}`,
    session_id: sessionId,
    seq,
    key,
    title,
    detail,
    agent_id: agent,
    status,
    created_at: ts,
    updated_at: ts,
  };
}

interface ToolSpec {
  name: string;
  action: string;
  target: string;
  note?: string;
  input?: string;
  output: string;
}

export async function runDemoSession(opts: DemoRunOptions): Promise<void> {
  const { sessionId, prompt, emit, signal, resume } = opts;
  const plans = planFromPrompt(prompt);
  const runId = resume?.runId ?? uid('run');
  const taskOffset = opts.existingTaskCount ?? 0;
  let seq = opts.existingMessageCount;

  const alive = () => !signal.cancelled;

  /** Simulated backend latency: "等待响应 / 正在思考" while the placeholder is on screen. */
  const wait = async (ms: number) => {
    const slice = 60;
    for (let t = 0; t < ms; t += slice) {
      if (!alive()) return false;
      await sleep(Math.min(slice, ms - t));
    }
    return alive();
  };

  const prevStep = (key: StepKey) => resume?.steps.find((s) => s.key === key);
  const stepDone = (key: StepKey) => prevStep(key)?.status === 'done';

  const startMessage = (
    role: Message['role'],
    agentId: AgentId | undefined,
    kind?: Message['kind'],
    taskRef?: string,
    runRef?: string,
    extra?: Partial<Message>,
  ): Message => {
    seq += 1;
    const msg: Message = {
      id: uid('msg'),
      session_id: sessionId,
      seq,
      role,
      agent_id: agentId,
      content: '',
      status: 'streaming',
      kind,
      task_ref: taskRef,
      run_ref: runRef,
      created_at: nowIso(),
      ...extra,
    };
    emit({ type: 'message_start', message: msg });
    return msg;
  };

  const CHUNK = [3, 5, 2, 6, 4];
  /** Streams text in uneven chunks with a slow, perceptible rhythm. */
  const streamInto = async (msg: Message, text: string, chunk = 4, delay = 28) => {
    let i = 0;
    let k = 0;
    while (i < text.length) {
      if (!alive()) return;
      const size = Math.max(1, Math.round((CHUNK[k % 5] * chunk) / 4));
      emit({ type: 'message_delta', message_id: msg.id, delta: text.slice(i, i + size) });
      i += size;
      k += 1;
      await sleep(delay + (k % 3) * 6);
    }
  };

  const endMessage = (msg: Message, kind?: Message['kind']) => {
    if (!alive()) return;
    emit({ type: 'message_end', message_id: msg.id, kind: kind ?? msg.kind });
  };

  /** Runs one tool call on a message: running → done, emitting `tool_update` each time. */
  const runTool = async (msg: Message, spec: ToolSpec, workMs = 380) => {
    const call: ToolCall = {
      id: uid('tool'),
      name: spec.name,
      action: spec.action,
      target: spec.target,
      note: spec.note,
      input: spec.input,
      status: 'running',
      started_at: nowIso(),
    };
    emit({ type: 'tool_update', message_id: msg.id, tool: call });
    if (!(await wait(workMs))) return;
    const done: ToolCall = { ...call, status: 'done', output: spec.output, finished_at: nowIso() };
    emit({ type: 'tool_update', message_id: msg.id, tool: done });
    await sleep(100);
  };

  /** Streams a deliverable file: `file_created(streaming)` → `file_delta` chunks → `file_update(done)`. */
  const streamFile = async (
    agent: AgentId,
    taskId: string | undefined,
    d: Deliverable,
    existing?: FileArtifact,
  ) => {
    if (existing) {
      // 续跑：文件已交付，只把代码面板切到该文件。
      emit({ type: 'editor_open', session_id: sessionId, file_id: existing.id });
      return;
    }
    const base: FileArtifact = {
      id: uid('fil'),
      session_id: sessionId,
      task_id: taskId,
      agent_id: agent,
      name: d.name,
      path: d.path,
      language: fileLanguage(d.name),
      size_bytes: 0,
      summary: d.summary,
      content: '',
      status: 'streaming',
      created_at: nowIso(),
    };
    emit({ type: 'file_created', file: base });
    // 打开代码面板，生成过程实时可见。
    emit({ type: 'editor_open', session_id: sessionId, file_id: base.id });
    const FILE_CHUNK = [22, 36, 16, 44, 28];
    let acc = '';
    let i = 0;
    let k = 0;
    while (i < d.content.length) {
      if (!alive()) return;
      const size = FILE_CHUNK[k % 5];
      const delta = d.content.slice(i, i + size);
      acc += delta;
      emit({ type: 'file_delta', file_id: base.id, delta });
      i += size;
      k += 1;
      await sleep(34 + (k % 3) * 8);
    }
    if (!alive()) return;
    emit({
      type: 'file_update',
      file: { ...base, content: acc, size_bytes: byteLength(acc), status: 'done' },
    });
    await sleep(200);
  };

  /** Opens a lead → sub-agent handoff card and marks it accepted shortly after. */
  const openAssignment = async (
    to: AgentId,
    title: string,
    detail: string,
    taskRef?: string,
  ): Promise<Message> => {
    const msg = startMessage('agent', 'lead', 'assignment', taskRef, runId, {
      status: 'done',
      content: '',
      assignment: { from: 'lead', to, title, detail, task_ref: taskRef, status: 'pending' },
    });
    endMessage(msg, 'assignment');
    await wait(420);
    if (msg.assignment) {
      msg.assignment = { ...msg.assignment, status: 'accepted' };
      emit({ type: 'assignment_update', message_id: msg.id, assignment: msg.assignment });
    }
    await sleep(140);
    return msg;
  };

  const closeAssignment = (msg: Message | undefined) => {
    if (!msg?.assignment || !alive()) return;
    msg.assignment = { ...msg.assignment, status: 'done' };
    emit({ type: 'assignment_update', message_id: msg.id, assignment: msg.assignment });
  };

  /** Lead posts a question card and waits for the answer; returns the chosen label or null. */
  const askQuestion = async (question: Clarification, intro: string): Promise<string | null> => {
    if (!opts.waitForAnswer) return null;
    const qMsg = startMessage('agent', 'lead', 'question', undefined, runId, {
      content: intro,
      status: 'done',
      question,
    });
    endMessage(qMsg, 'question');
    const answer = await opts.waitForAnswer(question);
    if (!alive()) return null;
    const status: Clarification['status'] = answer.expired
      ? 'expired'
      : answer.skip
        ? 'skipped'
        : 'answered';
    const answered: Clarification = {
      ...question,
      status,
      selected_option_id: answer.optionId,
      custom_text: answer.customText,
    };
    emit({ type: 'question_update', message_id: qMsg.id, question: answered });
    if (status !== 'answered') return null;
    return question.options?.find((o) => o.id === answer.optionId)?.label ?? answer.customText?.trim() ?? null;
  };

  const steps: Record<StepKey, ProcessStep> = {
    decompose:
      prevStep('decompose') ??
      makeStep(sessionId, runId, 1, 'decompose', '主控拆解', '理解需求并拆解为可执行任务', 'lead', 'pending'),
    dispatch:
      prevStep('dispatch') ??
      makeStep(sessionId, runId, 2, 'dispatch', '分派子 Agent', '按任务类型分派给调研、写作、编码与评审', 'lead', 'pending'),
    execute:
      prevStep('execute') ??
      makeStep(sessionId, runId, 3, 'execute', '子 Agent 执行', '各子 Agent 并行产出并流式回传', 'coder', 'pending'),
    review:
      prevStep('review') ??
      makeStep(sessionId, runId, 4, 'review', '评审', '核对一致性、完整性与风险', 'reviewer', 'pending'),
    summarize:
      prevStep('summarize') ??
      makeStep(sessionId, runId, 5, 'summarize', '汇总回复', '主控整合各子 Agent 结果并交付', 'lead', 'pending'),
  };

  const setStep = (key: StepKey, status: ProcessStep['status'], detail?: string) => {
    steps[key] = { ...steps[key], status, detail: detail ?? steps[key].detail, updated_at: nowIso() };
    emit({ type: 'step_update', step: steps[key] });
  };

  const makeTask = (index: number, plan: TaskPlan): Task => ({
    id: `tsk_${runId}_${index + 1}`,
    session_id: sessionId,
    seq: taskOffset + index + 1,
    title: plan.title,
    description: plan.description,
    assignee_agent_id: plan.agent,
    status: 'pending',
    result: undefined,
    created_at: nowIso(),
    updated_at: nowIso(),
  });

  const taskBase: Task[] = plans.map((plan, i) => {
    const existing = resume?.tasks.find((t) => t.id === `tsk_${runId}_${i + 1}`);
    return existing ?? makeTask(i, plan);
  });

  const setTask = (index: number, patch: Partial<Task>) => {
    taskBase[index] = { ...taskBase[index], ...patch, updated_at: nowIso() };
    emit({ type: 'task_update', task: taskBase[index] });
  };

  try {
    emit({ type: 'session_status', session_id: sessionId, status: 'running' });

    // ---------- Round 0: confirmation question before drafting ----------
    let confirmed: string | null = null;
    if (!resume) {
      confirmed = await askQuestion(
        buildClarification(prompt, new Date(Date.now() + QUESTION_TIMEOUT_MS).toISOString()),
        '我已收到你的需求。在生成草案前，还有一个关键点需要与你确认，确认后我会立即开始拆解任务。',
      );
      if (!alive()) return;
    }

    // Activity card + five process steps
    if (!resume) {
      const activity = startMessage('agent', 'lead', 'activity', undefined, runId);
      endMessage(activity, 'activity');
      for (const key of STEP_KEYS) {
        emit({ type: 'step_update', step: steps[key] });
      }
    }

    // ---------- Round 1: 主控拆解 ----------
    if (!stepDone('decompose')) {
      setStep('decompose', 'in_progress');
      const lead1 = startMessage('agent', 'lead');
      if (!(await wait(600))) return;
      const leadIntro = `收到需求${confirmed ? `（已确认：${confirmed}）` : ''}。我先将「${truncate(prompt, 30)}」拆解为 ${plans.length} 个任务，再逐一指派给对应的子 Agent：\n`;
      await streamInto(lead1, leadIntro, 4, 26);
      for (let i = 0; i < plans.length; i += 1) {
        if (!alive()) return;
        if (!resume || taskBase[i].status === 'pending') setTask(i, { status: 'pending' });
        const line = `${i + 1}. ${plans[i].title} → ${agentLabel(plans[i].agent)}\n`;
        await streamInto(lead1, line, 4, 26);
        await sleep(140);
      }
      endMessage(lead1);
      setStep('decompose', 'done', `已拆解为 ${plans.length} 个任务`);
      await sleep(260);
    }

    // ---------- Round 1: 分派（@ 提及 + 指派卡片）----------
    const assigns: Partial<Record<AgentId, Message>> = {};
    if (!alive()) return;
    if (!stepDone('dispatch')) {
      setStep('dispatch', 'in_progress');
      const lead2 = startMessage('agent', 'lead', 'dispatch', undefined, runId);
      if (!(await wait(520))) return;
      const dispatchText =
        `任务已分派：${agentMention('research')} 负责背景约束，` +
        `${agentMention('writer')} 负责方案文档，${agentMention('coder')} 负责核心模块，` +
        `${agentMention('reviewer')} 负责质量把关。`;
      await streamInto(lead2, dispatchText, 4, 26);
      endMessage(lead2, 'dispatch');
      await sleep(200);

      assigns.research = await openAssignment(
        'research',
        plans[0].title,
        plans[0].description,
        taskBase[0].id,
      );
      if (!alive()) return;
      assigns.writer = await openAssignment(
        'writer',
        plans[1].title,
        plans[1].description,
        taskBase[1].id,
      );
      if (!alive()) return;
      assigns.coder = await openAssignment(
        'coder',
        plans[2].title,
        plans[2].description,
        taskBase[2].id,
      );
      if (!alive()) return;
      setStep('dispatch', 'done');
      await sleep(260);
    }

    // ---------- Round 1: 子 Agent 执行（工具调用 + 慢速流式 + 交付文件）----------
    if (!alive()) return;
    if (!stepDone('execute')) {
      setStep('execute', 'in_progress');
      for (let i = 0; i < plans.length - 1; i += 1) {
        if (!alive()) return;
        if (taskBase[i].status === 'done') continue;
        const plan = plans[i];
        const assign = assigns[plan.agent];
        setTask(i, { status: 'in_progress' });
        const msg = startMessage('agent', plan.agent, 'normal', taskBase[i].id, runId, {
          parent_ref: assign?.id,
        });

        if (plan.agent === 'research') {
          if (!(await wait(650))) return;
          await runTool(msg, {
            name: 'search_notes',
            action: '检索资料',
            target: '需求关键词',
            note: '先把需求拆成关键词，检索项目里已有的说明与约束，避免重复设计。',
            input: JSON.stringify({ query: truncate(prompt, 40), scope: 'docs/**' }, null, 2),
            output: '命中 3 条相关说明：产品定位、五步协作流程、初版边界。',
          });
          await runTool(msg, {
            name: 'read_file',
            action: '读取文件',
            target: 'docs/初版方案说明.md',
            note: '对照已有说明确认约束条件。',
            input: JSON.stringify({ path: 'docs/初版方案说明.md' }, null, 2),
            output: '已读取 42 行：确认初版范围为首页 / 会话工作台两段式结构。',
          });
          await runTool(msg, {
            name: 'write_file',
            action: '写入文件',
            target: plan.deliverable?.name ?? '调研报告.md',
            note: '把调研发现整理成结构化报告，写入 docs/调研报告.md。',
            input: JSON.stringify(
              { path: plan.deliverable?.path, bytes: byteLength(plan.deliverable?.content ?? '') },
              null,
              2,
            ),
            output: '调研报告已写入 docs/调研报告.md，共 6 个小节。',
          });
        } else if (plan.agent === 'writer') {
          if (!(await wait(560))) return;
          await runTool(msg, {
            name: 'read_file',
            action: '读取文件',
            target: 'docs/调研报告.md',
            note: '先读调研报告，再整理成结构化文档。',
            input: JSON.stringify({ path: 'docs/调研报告.md' }, null, 2),
            output: '已读取调研要点：目标用户、核心场景、约束条件与主要风险。',
          });
          await runTool(msg, {
            name: 'write_file',
            action: '写入文件',
            target: plan.deliverable?.name ?? '协作方案说明.md',
            note: '按「背景 → 流程 → 交付 → 扩展」组织正文，避免空话。',
            input: JSON.stringify({ path: plan.deliverable?.path, bytes: byteLength(plan.deliverable?.content ?? '') }, null, 2),
            output: '文档已写入 docs/协作方案说明.md，共 4 个小节。',
          });
        } else {
          if (!(await wait(600))) return;
          await runTool(msg, {
            name: 'read_file',
            action: '读取文件',
            target: 'src/lib/types.ts',
            note: '先读现有类型定义，保证前后端字段命名一致。',
            input: JSON.stringify({ path: 'src/lib/types.ts' }, null, 2),
            output: '已读取 158 行：Project / Session / Message / Task / FileArtifact / ProcessStep。',
          });
          await runTool(msg, {
            name: 'write_file',
            action: '写入文件',
            target: plan.deliverable?.name ?? 'api-contract.rs',
            note: '把核心实体与流式事件写成接口契约草稿。',
            input: JSON.stringify({ path: plan.deliverable?.path, bytes: byteLength(plan.deliverable?.content ?? '') }, null, 2),
            output: '已写入 rust-backend/src/models.rs（节选）。',
          });
          await runTool(msg, {
            name: 'run_tests',
            action: '运行检查',
            target: 'cargo check',
            note: '跑一遍静态检查，确认字段与事件类型对齐。',
            input: JSON.stringify({ command: 'cargo check --quiet' }, null, 2),
            output: '检查通过：0 errors，2 warnings（未使用字段提示）。',
          });
        }
        // 文件产物：调研 / 写作 / 编码各自产出对应文件，生成过程实时推送到代码面板。
        if (plan.deliverable) {
          const d = plan.deliverable;
          const existingFile = resume?.files.find(
            (f) => f.task_id === taskBase[i].id && f.path === d.path,
          );
          await streamFile(plan.agent, taskBase[i].id, d, existingFile);
        }
        if (!alive()) return;
        await wait(320);
        await streamInto(msg, plan.result, 4, 28);
        endMessage(msg);
        setTask(i, { status: 'done', result: plan.result });
        closeAssignment(assign);
      }
      setStep('execute', 'done');
      await sleep(240);
    }

    // ---------- Round 1: 评审（工具调用 + 追问确认 + 修复复检 = Round 2）----------
    if (!alive()) return;
    if (!stepDone('review')) {
      setStep('review', 'in_progress');
      const reviewIdx = plans.length - 1;
      const reviewAssign = await openAssignment(
        'reviewer',
        plans[reviewIdx].title,
        plans[reviewIdx].description,
        taskBase[reviewIdx].id,
      );
      if (!alive()) return;
      setTask(reviewIdx, { status: 'in_progress' });
      const reviewMsg = startMessage('agent', 'reviewer', 'normal', taskBase[reviewIdx].id, runId, {
        parent_ref: reviewAssign.id,
      });
      if (!(await wait(620))) return;
      await runTool(reviewMsg, {
        name: 'read_file',
        action: '读取文件',
        target: 'docs/协作方案说明.md',
        note: '逐项核对交付文档是否覆盖目标、流程与边界。',
        input: JSON.stringify({ path: 'docs/协作方案说明.md' }, null, 2),
        output: '文档结构完整；发现风险：异常路径缺少兜底说明。',
      });
      await runTool(reviewMsg, {
        name: 'read_file',
        action: '读取文件',
        target: 'rust-backend/src/models.rs',
        note: '核对数据模型与前端字段是否一致。',
        input: JSON.stringify({ path: 'rust-backend/src/models.rs' }, null, 2),
        output: '字段命名一致；发现问题：run_ref 与 kind 拼写在前端为 camelCase 转换处不统一。',
      });
      await runTool(reviewMsg, {
        name: 'run_lint',
        action: '运行检查',
        target: 'pnpm lint',
        note: '再跑一遍 lint，确认没有阻断问题。',
        input: JSON.stringify({ command: 'pnpm run lint' }, null, 2),
        output: 'lint 通过（0 error）；2 条待确认项已记录到评审意见。',
      });
      await wait(320);
      await streamInto(reviewMsg, plans[reviewIdx].result, 4, 28);
      endMessage(reviewMsg);
      if (plans[reviewIdx].deliverable) {
        const d = plans[reviewIdx].deliverable!;
        const existingFile = resume?.files.find(
          (f) => f.task_id === taskBase[reviewIdx].id && f.path === d.path,
        );
        await streamFile('reviewer', taskBase[reviewIdx].id, d, existingFile);
      }
      if (!alive()) return;
      await sleep(260);

      // ---------- 追问确认：是否立即安排修复 ----------
      let doFix = true;
      if (!resume) {
        const fixLabel = await askQuestion(
          buildFollowUpClarification(new Date(Date.now() + QUESTION_TIMEOUT_MS).toISOString()),
          '评审已完成。在收尾前，还有一个点需要与你确认：评审发现 2 个待改进项，确认后我会安排编码 Agent 修复并请评审复检。',
        );
        if (!alive()) return;
        if (fixLabel === '只记录问题，暂不修复' || fixLabel === '先交付，下一轮再修') doFix = false;

        // ---------- Round 2: 编码修复 + 评审复检 ----------
        if (doFix) {
          const fixAssign = await openAssignment(
            'coder',
            '修复评审问题',
            '修正字段命名不一致，并补充异常路径兜底；完成后交给评审复检。',
          );
          if (!alive()) return;
          const fixMsg = startMessage('agent', 'coder', 'normal', taskBase[2].id, runId, {
            parent_ref: fixAssign.id,
          });
          if (!(await wait(600))) return;
          await runTool(fixMsg, {
            name: 'update_file',
            action: '更新文件',
            target: 'src/lib/types.ts',
            note: '按评审意见统一字段命名，并补上异常路径的兜底分支。',
            input: JSON.stringify({ path: 'src/lib/types.ts', changes: ['统一 run_ref 命名', '补充 error 兜底'] }, null, 2),
            output: '已更新 2 处：字段命名统一，error 事件兜底消息补齐。',
          });
          await runTool(fixMsg, {
            name: 'run_tests',
            action: '运行检查',
            target: 'cargo check',
            note: '修改后重新检查，确认没有引入回归。',
            input: JSON.stringify({ command: 'cargo check --quiet' }, null, 2),
            output: '检查通过：0 errors，0 warnings。',
          });
          await wait(300);
          await streamInto(
            fixMsg,
            '修复完成：已统一前后端字段命名，并为异常路径补上兜底提示；本地检查与 lint 均通过，可以请评审复检。',
            4,
            28,
          );
          endMessage(fixMsg);
          closeAssignment(fixAssign);
          await sleep(220);

          const recheckAssign = await openAssignment(
            'reviewer',
            '复检修复结果',
            '确认 2 个待改进项均已关闭。',
            taskBase[reviewIdx].id,
          );
          if (!alive()) return;
          const recheckMsg = startMessage('agent', 'reviewer', 'normal', taskBase[reviewIdx].id, runId, {
            parent_ref: recheckAssign.id,
          });
          if (!(await wait(520))) return;
          await runTool(recheckMsg, {
            name: 'run_lint',
            action: '运行检查',
            target: 'pnpm lint',
            note: '复检：重新跑 lint，并核对修复点。',
            input: JSON.stringify({ command: 'pnpm run lint' }, null, 2),
            output: '复检通过：2 个待改进项均已关闭。',
          });
          await wait(260);
          await streamInto(recheckMsg, '复检通过：2 个待改进项均已关闭，本轮协作可以进入汇总。', 4, 28);
          endMessage(recheckMsg);
          closeAssignment(recheckAssign);
          await sleep(220);
        }
      }

      closeAssignment(reviewAssign);
      setTask(reviewIdx, { status: 'done', result: plans[reviewIdx].result });
      setStep('review', 'done');
      await sleep(240);
    }

    // ---------- Round 1/2: 汇总回复 ----------
    if (!alive()) return;
    if (!stepDone('summarize')) {
      setStep('summarize', 'in_progress');
      const summary = startMessage('agent', 'lead', 'summary', undefined, runId);
      if (!(await wait(700))) return;
      const files = plans.filter((p) => p.deliverable).map((p) => p.deliverable!.path);
      const summaryText =
        `本次协作已完成，共经过两轮协作（拆解 → 指派 → 执行 → 评审 → 确认 → 修复复检 → 汇总），汇总如下：\n\n` +
        `1. 调研：${plans[0].result}\n` +
        `2. 写作：${plans[1].result}\n` +
        `3. 编码：${plans[2].result}\n` +
        `4. 评审：${plans[3].result}\n` +
        `5. 修复复检：按确认结果完成修复并复检通过。\n\n` +
        (files.length ? `产出文件：${files.join('、')}。\n` : '') +
        `你可以在右侧「任务 / 文件」面板查看详情，也可以继续追问，我会开启新一轮协作。`;
      await streamInto(summary, summaryText, 5, 24);
      endMessage(summary, 'summary');
      setStep('summarize', 'done');
    }

    emit({ type: 'session_done', session_id: sessionId });
  } catch (err) {
    emit({ type: 'error', message: err instanceof Error ? err.message : '演示脚本执行失败', session_id: sessionId });
  }
}

function agentLabel(id: AgentId): string {
  switch (id) {
    case 'lead':
      return '主控调度';
    case 'research':
      return '调研 Agent';
    case 'writer':
      return '写作 Agent';
    case 'coder':
      return '编码 Agent';
    case 'reviewer':
      return '评审 Agent';
  }
}
