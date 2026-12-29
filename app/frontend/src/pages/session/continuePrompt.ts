import type { Task } from '@/lib/types';

/**
 * 构造「继续协作」追问提示词：列出未完成任务标题与状态，并请模型结合当前工作区产物继续完成。
 * 不引入新的后端运行接口，复用现有追问发送流程。
 */
export function buildContinuePrompt(tasks: Task[]): string {
  const unfinished = tasks
    .filter((task) => task.status !== 'done')
    .slice()
    .sort((a, b) => a.seq - b.seq);
  if (unfinished.length === 0) {
    return '请结合当前工作区已有产物继续完成上一轮未完成的工作，并在完成后汇总说明结果。';
  }
  const lines = unfinished.map((task, index) => {
    const status = task.status === 'in_progress' ? '进行中' : '待处理';
    return `${index + 1}. ${task.title}（${status}）`;
  });
  return [
    '请结合当前工作区已有产物继续完成以下未完成任务：',
    ...lines,
    '请在已有产出基础上继续推进，避免重复已完成的工作，完成后汇总说明结果。',
  ].join('\n');
}
