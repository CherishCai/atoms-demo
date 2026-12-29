import type {
  FileArtifact,
  FileVersion,
  ProcessStep,
  Project,
  Session,
  Task,
} from '../types';
import { byteLength } from '../format';
import { iso } from './common';

export const project: Project = {
  id: 'prj_demo',
  name: 'AI 多智能体工程',
  description: '主控 Agent 调度子 Agent 的协作工作台初版：网页端 + Rust(adk-rust/axum) 后端。',
  instructions: '优先保证多智能体协作链路可完整走通；新增功能需补充单元测试与集成测试。',
  created_at: iso(180),
  updated_at: iso(30),
};

export const session: Session = {
  id: 'ses_demo',
  project_id: project.id,
  title: '多智能体协作初版方案',
  status: 'done',
  created_at: iso(120),
  updated_at: iso(30),
};

const stepSeed: Array<[ProcessStep['key'], string, string, ProcessStep['agent_id'], number]> = [
  ['decompose', '主控拆解', '理解需求并拆解为 4 个可执行任务', 'lead', 120],
  ['dispatch', '分派子 Agent', '按任务类型分派给调研、写作、编码与评审', 'lead', 118],
  ['execute', '子 Agent 执行', '调研、写作、编码并行产出，评审同步检查', 'coder', 112],
  ['review', '评审', '核对数据模型一致性与交付完整性，并复检修复结果', 'reviewer', 40],
  ['summarize', '汇总回复', '整合两轮协作结果，输出交付说明', 'lead', 30],
];

export const steps: ProcessStep[] = stepSeed.map(([key, title, detail, agent, min], i) => ({
  id: `stp_demo_${key}`,
  session_id: session.id,
  seq: i + 1,
  key,
  title,
  detail,
  agent_id: agent,
  status: 'done',
  created_at: iso(min + 1),
  updated_at: iso(min),
}));

export const tasks: Task[] = [
  {
    id: 'tsk_demo_1',
    session_id: session.id,
    seq: 1,
    title: '梳理信息架构与交互范围',
    description: '从参考截图与文档中提炼页面区域、核心流程与初版边界。',
    assignee_agent_id: 'research',
    status: 'done',
    result: '确认首页 / 会话工作台两段式结构，初版聚焦项目、会话、对话流、任务与文件面板。',
    created_at: iso(119),
    updated_at: iso(100),
  },
  {
    id: 'tsk_demo_2',
    session_id: session.id,
    seq: 2,
    title: '编写初版方案说明文档',
    description: '输出交付说明、接口清单与后续扩展边界。',
    assignee_agent_id: 'writer',
    status: 'done',
    result: '已完成 docs/初版方案说明.md，覆盖目标、流程与边界。',
    created_at: iso(119),
    updated_at: iso(90),
  },
  {
    id: 'tsk_demo_3',
    session_id: session.id,
    seq: 3,
    title: '设计前后端一致的数据模型',
    description: '定义项目、会话、消息、任务、文件、过程步骤与流式事件。',
    assignee_agent_id: 'coder',
    status: 'done',
    result: '在 types.ts 与 models.rs 中落地 7 个实体和 8 类流式事件。',
    created_at: iso(119),
    updated_at: iso(72),
  },
  {
    id: 'tsk_demo_4',
    session_id: session.id,
    seq: 4,
    title: '评审一致性与边界',
    description: '检查字段命名、状态流转与错误处理是否完整。',
    assignee_agent_id: 'reviewer',
    status: 'done',
    result: '初审通过，提出 2 个待改进项：字段命名不一致、异常路径缺少兜底；复检已全部关闭。',
    created_at: iso(119),
    updated_at: iso(40),
  },
  {
    id: 'tsk_demo_5',
    session_id: session.id,
    seq: 5,
    title: '修复评审问题并复检',
    description: '按评审意见统一字段命名并补充异常路径兜底，再由评审复检关闭问题。',
    assignee_agent_id: 'coder',
    status: 'done',
    result: '已统一字段命名并补齐 error 事件兜底，检查与复检均通过。',
    created_at: iso(54),
    updated_at: iso(40),
  },
];

export const fileResearchMd = `# 调研报告

## 调研背景
为主控 Agent 调度子 Agent 的多智能体协作工作台初版提供背景与边界依据。

## 目标用户与核心场景
- 需求提出者：希望把想法交给智能体团队落地的产品与研发人员
- 核心场景：需求输入 → 主控拆解 → 子 Agent 执行 → 评审 → 汇总交付
- 初版范围：前端页面 + 后端接口的最小闭环

## 约束与风险
- 需求边界不清会导致返工，需要先确认优先级
- 前后端字段命名与事件协议需保持一致
- 异常路径需要兜底提示，避免静默失败

## 关键发现
1. 需求适合拆成调研、写作、编码、评审四个可核对的任务
2. 每个任务都应产出可查阅的文件（报告 / 文档 / 代码）
3. 过程与文件需要实时可见，便于中途介入

## 结论与建议
建议按「调研 → 文档 → 实现 → 评审」四步推进，每步产出可核对的结果，并在评审后安排一次修复复检。
`;

const researchDraftV1 = `# 调研报告

## 调研背景
为主控 Agent 调度子 Agent 的多智能体协作工作台初版提供背景与边界依据。

## 目标用户与核心场景
- 需求提出者：希望把想法交给智能体团队落地的产品与研发人员
- 核心场景：需求输入 → 主控拆解 → 子 Agent 执行 → 评审 → 汇总交付

## 结论与建议
建议先完成前端原型与核心对话流程。
`;

export const fileVersions: FileVersion[] = [
  {
    id: 'filv_demo_research_1',
    file_id: 'fil_demo_research',
    session_id: session.id,
    version: 1,
    content: researchDraftV1,
    size_bytes: byteLength(researchDraftV1),
    source: 'model',
    summary: '初版调研提纲',
    created_at: iso(110),
  },
  {
    id: 'filv_demo_research_2',
    file_id: 'fil_demo_research',
    session_id: session.id,
    version: 2,
    content: fileResearchMd,
    size_bytes: byteLength(fileResearchMd),
    source: 'model',
    summary: '补充约束、风险与关键发现',
    created_at: iso(100),
  },
];

const fileReviewMd = `# 评审报告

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

export const filePlanMd = `# 初版方案说明

## 目标
构建主控 Agent 调度子 Agent 的多智能体工作台初版。

## 五步协作流程
1. 主控拆解：理解需求，拆成可执行任务
2. 分派子 Agent：按任务类型分派给调研 / 写作 / 编码 / 评审
3. 子 Agent 执行：流式输出各自结果
4. 评审：核对一致性、完整性与风险
5. 汇总回复：主控整合结果并交付

## 初版边界
- 前端：项目 / 会话管理、多智能体对话流、过程可视化、任务与文件面板
- 后端：项目、会话、消息、任务、文件 CRUD 与 SSE 流式输出
- 模型：内置演示脚本（可后续替换为真实模型）
`;

export const fileSchemaRs = `// 与前端 src/lib/types.ts 对齐的实体定义（节选，可直接用 rustc 编译运行）
pub struct Task {
    pub id: String,
    pub session_id: String,
    pub seq: i64,
    pub title: String,
    pub description: String,
    pub assignee_agent_id: String,
    pub status: String,
    pub result: Option<String>,
    pub created_at: String,
    pub updated_at: String,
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
        created_at: "2026-01-01T00:00:00.000Z".to_string(),
        updated_at: "2026-01-01T00:00:00.000Z".to_string(),
    };
    println!("models ok: {} {}", task.id, task.title);
}
`;

export const files: FileArtifact[] = [
  {
    id: 'fil_demo_research',
    session_id: session.id,
    task_id: 'tsk_demo_1',
    agent_id: 'research',
    name: '调研报告.md',
    path: 'docs/调研报告.md',
    language: 'markdown',
    size_bytes: byteLength(fileResearchMd),
    summary: '调研背景、目标用户与场景、约束与风险、结论与建议。',
    content: fileResearchMd,
    status: 'done',
    created_at: iso(100),
  },
  {
    id: 'fil_demo_1',
    session_id: session.id,
    task_id: 'tsk_demo_2',
    agent_id: 'writer',
    name: '初版方案说明.md',
    path: 'docs/初版方案说明.md',
    language: 'markdown',
    size_bytes: byteLength(filePlanMd),
    summary: '目标、五步协作流程与初版边界。',
    content: filePlanMd,
    status: 'done',
    created_at: iso(90),
  },
  {
    id: 'fil_demo_2',
    session_id: session.id,
    task_id: 'tsk_demo_3',
    agent_id: 'coder',
    name: 'models.rs',
    path: 'rust-backend/src/models.rs',
    language: 'rust',
    size_bytes: byteLength(fileSchemaRs),
    summary: '任务实体的 SQLx 映射定义（节选）。',
    content: fileSchemaRs,
    status: 'done',
    created_at: iso(72),
  },
  {
    id: 'fil_demo_review',
    session_id: session.id,
    task_id: 'tsk_demo_4',
    agent_id: 'reviewer',
    name: '评审报告.md',
    path: 'docs/评审报告.md',
    language: 'markdown',
    size_bytes: byteLength(fileReviewMd),
    summary: '评审结论、核对项、待改进项与复检结果。',
    content: fileReviewMd,
    status: 'done',
    created_at: iso(58),
  },
];
