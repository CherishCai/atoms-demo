import type { AgentId, Clarification } from '../types';
import { truncate } from '../format';

/** A file deliverable produced by a sub-agent (shown in the file panel and code panel). */
export interface Deliverable {
  name: string;
  path: string;
  summary: string;
  content: string;
}

export interface TaskPlan {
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
