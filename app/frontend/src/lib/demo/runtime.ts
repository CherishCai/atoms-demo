import type {
  AgentId,
  Clarification,
  FileArtifact,
  Message,
  ProcessStep,
  StepKey,
  Task,
  ToolCall,
} from '../types';
import { byteLength, fileLanguage, nowIso, uid } from '../format';
import { planFromPrompt, type Deliverable, type TaskPlan } from './plan';
import type { DemoRunOptions } from './types';

export const sleep = (ms: number) => new Promise<void>((resolve) => window.setTimeout(resolve, ms));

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

export function createDemoRuntime(opts: DemoRunOptions) {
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

  return {
    plans,
    runId,
    taskBase,
    alive,
    wait,
    stepDone,
    startMessage,
    streamInto,
    endMessage,
    runTool,
    streamFile,
    openAssignment,
    closeAssignment,
    askQuestion,
    steps,
    setStep,
    setTask,
  };
}
