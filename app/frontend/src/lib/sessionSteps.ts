import type { Message, ProcessStep } from './types';

/** 步骤集合中最近一次更新时间（ISO 字符串，可直接字典序比较）；空集合返回空串。 */
export function latestStepUpdatedAt(steps: ProcessStep[]): string {
  return steps.reduce((max, step) => (step.updated_at > max ? step.updated_at : max), '');
}

/** 步骤 id 所属的运行 id：`stp_<runId>_<key>` → `<runId>`。 */
export function stepRunIdOf(id: string): string {
  const cut = id.lastIndexOf('_');
  if (cut <= 0) return '';
  return id.slice(0, cut).replace(/^stp_/, '');
}

/** 步骤所属的运行 id：`stp_<runId>_<key>` → `<runId>`。 */
export function stepRunId(steps: ProcessStep[]): string {
  return stepRunIdOf(steps[0]?.id ?? '');
}

/**
 * 在后续轮次（`run_ref` 与步骤所属运行不同）的主控/子 Agent 正式回复
 * （normal / summary / dispatch）完成时间晚于步骤更新时间时，
 * 说明旧的未完成步骤已被后续追问轮覆盖，不再代表当前轮次的中断状态。
 */
export function hasCompletedReplyAfterSteps(steps: ProcessStep[], messages: Message[]): boolean {
  const latestStep = latestStepUpdatedAt(steps);
  if (!latestStep) return false;
  const ownerRun = stepRunId(steps);
  // 倒序查找最近一条完成回复，找到即可提前返回，避免正序全量扫描与额外数组分配。
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i]!;
    if (
      m.role === 'agent' &&
      m.status === 'done' &&
      (m.kind === 'normal' || m.kind === 'summary' || m.kind === 'dispatch') &&
      m.created_at > latestStep &&
      (!ownerRun || m.run_ref !== ownerRun)
    ) {
      return true;
    }
  }
  return false;
}

/**
 * 是否应展示「本轮协作已中断」：未在运行、存在未完成步骤，且之后没有已完成的主控回复覆盖旧步骤。
 */
export function hasUnfinishedSteps(
  steps: ProcessStep[],
  messages: Message[],
  running: boolean,
): boolean {
  if (running || steps.length === 0) return false;
  if (!steps.some((s) => s.status !== 'done')) return false;
  return !hasCompletedReplyAfterSteps(steps, messages);
}
