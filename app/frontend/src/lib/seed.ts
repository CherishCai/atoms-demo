import type {
  FileArtifact,
  FileVersion,
  Message,
  ProcessStep,
  Project,
  Session,
  Task,
  ToolCall,
  WorkspaceState,
} from './types';
import { byteLength } from './format';

const now = Date.now();
const iso = (minutesAgo: number) => new Date(now - minutesAgo * 60000).toISOString();

/** Completed tool call used by the seeded sample conversation. */
const tool = (
  id: string,
  name: string,
  action: string,
  target: string,
  note: string,
  input: Record<string, unknown>,
  output: string,
  minutesAgo: number,
): ToolCall => ({
  id,
  name,
  action,
  target,
  note,
  input: JSON.stringify(input, null, 2),
  output,
  status: 'done',
  started_at: iso(minutesAgo),
  finished_at: iso(minutesAgo - 0.4),
});

const project: Project = {
  id: 'prj_demo',
  name: 'AI 多智能体工程',
  description: '主控 Agent 调度子 Agent 的协作工作台初版：网页端 + Rust(adk-rust/axum) 后端。',
  created_at: iso(180),
  updated_at: iso(30),
};

const session: Session = {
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

const steps: ProcessStep[] = stepSeed.map(([key, title, detail, agent, min], i) => ({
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

const tasks: Task[] = [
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

const fileResearchMd = `# 调研报告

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

const fileVersions: FileVersion[] = [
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

const filePlanMd = `# 初版方案说明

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

const fileSchemaRs = `// 与前端 src/lib/types.ts 对齐的实体定义（节选，可直接用 rustc 编译运行）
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

const files: FileArtifact[] = [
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

const messages: Message[] = [
  {
    id: 'msg_demo_1',
    session_id: session.id,
    seq: 1,
    role: 'user',
    content: '请帮我设计一个主控 Agent 调度子 Agent 的多智能体协作工作台初版，前端用 React，后端用 Rust（adk-rust + axum）并带数据存储。',
    status: 'done',
    created_at: iso(120),
  },
  {
    id: 'msg_demo_activity_1',
    session_id: session.id,
    seq: 2,
    role: 'agent',
    agent_id: 'lead',
    content: '',
    status: 'done',
    kind: 'activity',
    run_ref: 'demo',
    created_at: iso(120),
  },
  {
    id: 'msg_demo_2',
    session_id: session.id,
    seq: 3,
    role: 'agent',
    agent_id: 'lead',
    content: '收到需求（已确认：先做可运行版本 + 设计文档）。我先把它拆成 4 个任务：调研参考信息架构、编写初版方案文档、设计前后端一致的数据模型、评审一致性与边界；随后分派给对应子 Agent 执行。',
    status: 'done',
    kind: 'normal',
    created_at: iso(118),
  },
  {
    id: 'msg_demo_dispatch_1',
    session_id: session.id,
    seq: 4,
    role: 'agent',
    agent_id: 'lead',
    content:
      '任务已分派：@调研 负责背景约束，@写作 负责方案文档，@编码 负责核心模块，@评审 负责质量把关。',
    status: 'done',
    kind: 'dispatch',
    created_at: iso(117),
  },
  // ---------- 分派卡片（主控 → 子 Agent）----------
  {
    id: 'msg_demo_assign_research',
    session_id: session.id,
    seq: 5,
    role: 'agent',
    agent_id: 'lead',
    content: '',
    status: 'done',
    kind: 'assignment',
    task_ref: 'tsk_demo_1',
    assignment: {
      from: 'lead',
      to: 'research',
      title: '梳理信息架构与交互范围',
      detail: '从参考截图与文档中提炼页面区域、核心流程与初版边界。',
      task_ref: 'tsk_demo_1',
      status: 'done',
    },
    created_at: iso(116),
  },
  {
    id: 'msg_demo_assign_writer',
    session_id: session.id,
    seq: 6,
    role: 'agent',
    agent_id: 'lead',
    content: '',
    status: 'done',
    kind: 'assignment',
    task_ref: 'tsk_demo_2',
    assignment: {
      from: 'lead',
      to: 'writer',
      title: '编写初版方案说明文档',
      detail: '输出交付说明、接口清单与后续扩展边界。',
      task_ref: 'tsk_demo_2',
      status: 'done',
    },
    created_at: iso(115),
  },
  {
    id: 'msg_demo_assign_coder',
    session_id: session.id,
    seq: 7,
    role: 'agent',
    agent_id: 'lead',
    content: '',
    status: 'done',
    kind: 'assignment',
    task_ref: 'tsk_demo_3',
    assignment: {
      from: 'lead',
      to: 'coder',
      title: '设计前后端一致的数据模型',
      detail: '定义项目、会话、消息、任务、文件、过程步骤与流式事件。',
      task_ref: 'tsk_demo_3',
      status: 'done',
    },
    created_at: iso(114),
  },
  // ---------- 子 Agent 执行（嵌套回复 + 工具调用）----------
  {
    id: 'msg_demo_3',
    session_id: session.id,
    seq: 8,
    role: 'agent',
    agent_id: 'research',
    task_ref: 'tsk_demo_1',
    parent_ref: 'msg_demo_assign_research',
    content: '信息架构梳理完成：页面采用「首页输入 → 会话工作台」两段式；会话页由对话流、过程步骤、任务与文件面板组成，核心流程可完整走通。',
    status: 'done',
    tools: [
      tool(
        'tool_demo_research_1',
        'search_notes',
        '检索资料',
        '需求关键词',
        '先把需求拆成关键词，检索项目里已有的说明与约束，避免重复设计。',
        { query: '多智能体 协作 工作台 初版', scope: 'docs/**' },
        '命中 3 条相关说明：产品定位、五步协作流程、初版边界。',
        102,
      ),
      tool(
        'tool_demo_research_2',
        'read_file',
        '读取文件',
        'docs/初版方案说明.md',
        '对照已有说明确认约束条件。',
        { path: 'docs/初版方案说明.md' },
        '已读取 42 行：确认初版范围为首页 / 会话工作台两段式结构。',
        101,
      ),
      tool(
        'tool_demo_research_3',
        'write_file',
        '写入文件',
        '调研报告.md',
        '把调研发现整理成结构化报告，写入 docs/调研报告.md。',
        { path: 'docs/调研报告.md', bytes: byteLength(fileResearchMd) },
        '调研报告已写入 docs/调研报告.md，共 6 个小节。',
        100.5,
      ),
    ],
    created_at: iso(100),
  },
  {
    id: 'msg_demo_4',
    session_id: session.id,
    seq: 9,
    role: 'agent',
    agent_id: 'writer',
    task_ref: 'tsk_demo_2',
    parent_ref: 'msg_demo_assign_writer',
    content: '方案文档已写入 docs/初版方案说明.md，按「目标 → 五步流程 → 初版边界」组织，可直接作为交付说明查阅。',
    status: 'done',
    tools: [
      tool(
        'tool_demo_writer_1',
        'read_file',
        '读取文件',
        'docs/调研报告.md',
        '先读调研报告，再整理成结构化文档。',
        { path: 'docs/调研报告.md' },
        '已读取调研要点：目标用户、核心场景、约束条件与主要风险。',
        92,
      ),
      tool(
        'tool_demo_writer_2',
        'write_file',
        '写入文件',
        '初版方案说明.md',
        '按「目标 → 流程 → 边界」组织正文，避免空话。',
        { path: 'docs/初版方案说明.md', bytes: byteLength(filePlanMd) },
        '文档已写入 docs/初版方案说明.md，共 4 个小节。',
        91,
      ),
    ],
    created_at: iso(90),
  },
  {
    id: 'msg_demo_5',
    session_id: session.id,
    seq: 10,
    role: 'agent',
    agent_id: 'coder',
    task_ref: 'tsk_demo_3',
    parent_ref: 'msg_demo_assign_coder',
    content: '数据模型已落地：Project / Session / Message / Task / FileArtifact / ProcessStep，流式事件通过 SSE 与本地演示引擎共享同一套定义，方便后续切换真实后端。',
    status: 'done',
    tools: [
      tool(
        'tool_demo_coder_1',
        'read_file',
        '读取文件',
        'src/lib/types.ts',
        '先读现有类型定义，保证前后端字段命名一致。',
        { path: 'src/lib/types.ts' },
        '已读取 158 行：Project / Session / Message / Task / FileArtifact / ProcessStep。',
        75,
      ),
      tool(
        'tool_demo_coder_2',
        'write_file',
        '写入文件',
        'models.rs',
        '把核心实体与流式事件写成接口契约草稿。',
        { path: 'rust-backend/src/models.rs', bytes: byteLength(fileSchemaRs) },
        '已写入 rust-backend/src/models.rs（节选）。',
        74,
      ),
      tool(
        'tool_demo_coder_3',
        'run_tests',
        '运行检查',
        'cargo check',
        '跑一遍静态检查，确认字段与事件类型对齐。',
        { command: 'cargo check --quiet' },
        '检查通过：0 errors，2 warnings（未使用字段提示）。',
        73,
      ),
      tool(
        'tool_demo_coder_4',
        'run_lint',
        '运行检查',
        'pnpm lint',
        '再跑一遍前端 lint，确认类型改动没有引入新的告警。',
        { command: 'pnpm run lint' },
        'lint 通过：0 errors，0 warnings。',
        73.2,
      ),
    ],
    created_at: iso(72),
  },
  // ---------- 评审（指派卡片 + 嵌套回复 + 工具调用）----------
  {
    id: 'msg_demo_assign_reviewer',
    session_id: session.id,
    seq: 11,
    role: 'agent',
    agent_id: 'lead',
    content: '',
    status: 'done',
    kind: 'assignment',
    task_ref: 'tsk_demo_4',
    assignment: {
      from: 'lead',
      to: 'reviewer',
      title: '评审一致性与边界',
      detail: '检查字段命名、状态流转与错误处理是否完整。',
      task_ref: 'tsk_demo_4',
      status: 'done',
    },
    created_at: iso(62),
  },
  {
    id: 'msg_demo_review',
    session_id: session.id,
    seq: 12,
    role: 'agent',
    agent_id: 'reviewer',
    task_ref: 'tsk_demo_4',
    parent_ref: 'msg_demo_assign_reviewer',
    content: '评审结论：字段命名与状态流转基本一致，五步流程闭环完整。发现 2 个待改进项：run_ref 字段命名不统一、error 事件缺少兜底消息；建议安排编码 Agent 修复后复检。',
    status: 'done',
    tools: [
      tool(
        'tool_demo_review_1',
        'read_file',
        '读取文件',
        'docs/初版方案说明.md',
        '逐项核对交付文档是否覆盖目标、流程与边界。',
        { path: 'docs/初版方案说明.md' },
        '文档结构完整；发现风险：异常路径缺少兜底说明。',
        61,
      ),
      tool(
        'tool_demo_review_2',
        'read_file',
        '读取文件',
        'rust-backend/src/models.rs',
        '核对数据模型与前端字段是否一致。',
        { path: 'rust-backend/src/models.rs' },
        '字段命名一致；发现问题：run_ref 与 kind 在前端转换处命名不统一。',
        60,
      ),
      tool(
        'tool_demo_review_3',
        'run_lint',
        '运行检查',
        'pnpm lint',
        '再跑一遍 lint，确认没有阻断问题。',
        { command: 'pnpm run lint' },
        'lint 通过（0 error）；2 条待确认项已记录到评审意见。',
        59,
      ),
    ],
    created_at: iso(58),
  },
  // ---------- 追问确认（已完成：立即修复并复检）----------
  {
    id: 'msg_demo_question_fix',
    session_id: session.id,
    seq: 13,
    role: 'agent',
    agent_id: 'lead',
    content: '评审已完成。在收尾前，还有一个点需要与你确认：评审发现 2 个待改进项，确认后我会安排编码 Agent 修复并请评审复检。',
    status: 'done',
    kind: 'question',
    question: {
      prompt: '评审已完成。在收尾前，还有一个点需要与你确认：评审发现 2 个待改进项（字段命名不一致、异常路径缺少兜底），是否立即安排编码 Agent 修复并复检？',
      options: [
        { id: 'opt_fix', label: '立即修复并复检' },
        { id: 'opt_note', label: '只记录问题，暂不修复' },
        { id: 'opt_ship', label: '先交付，下一轮再修' },
      ],
      allow_custom: true,
      selected_option_id: 'opt_fix',
      status: 'answered',
    },
    created_at: iso(56),
  },
  // ---------- Round 2: 编码修复 + 评审复检 ----------
  {
    id: 'msg_demo_assign_fix',
    session_id: session.id,
    seq: 14,
    role: 'agent',
    agent_id: 'lead',
    content: '',
    status: 'done',
    kind: 'assignment',
    task_ref: 'tsk_demo_5',
    assignment: {
      from: 'lead',
      to: 'coder',
      title: '修复评审问题',
      detail: '修正字段命名不一致，并补充异常路径兜底；完成后交给评审复检。',
      task_ref: 'tsk_demo_5',
      status: 'done',
    },
    created_at: iso(54),
  },
  {
    id: 'msg_demo_fix',
    session_id: session.id,
    seq: 15,
    role: 'agent',
    agent_id: 'coder',
    task_ref: 'tsk_demo_5',
    parent_ref: 'msg_demo_assign_fix',
    content: '修复完成：已统一前后端字段命名，并为异常路径补上兜底提示；本地检查与 lint 均通过，可以请评审复检。',
    status: 'done',
    tools: [
      tool(
        'tool_demo_fix_1',
        'update_file',
        '更新文件',
        'src/lib/types.ts',
        '按评审意见统一字段命名，并补上异常路径的兜底分支。',
        { path: 'src/lib/types.ts', changes: ['统一 run_ref 命名', '补充 error 兜底'] },
        '已更新 2 处：字段命名统一，error 事件兜底消息补齐。',
        50,
      ),
      tool(
        'tool_demo_fix_2',
        'run_tests',
        '运行检查',
        'cargo check',
        '修改后重新检查，确认没有引入回归。',
        { command: 'cargo check --quiet' },
        '检查通过：0 errors，0 warnings。',
        49,
      ),
    ],
    created_at: iso(48),
  },
  {
    id: 'msg_demo_assign_recheck',
    session_id: session.id,
    seq: 16,
    role: 'agent',
    agent_id: 'lead',
    content: '',
    status: 'done',
    kind: 'assignment',
    task_ref: 'tsk_demo_5',
    assignment: {
      from: 'lead',
      to: 'reviewer',
      title: '复检修复结果',
      detail: '确认 2 个待改进项均已关闭。',
      task_ref: 'tsk_demo_5',
      status: 'done',
    },
    created_at: iso(44),
  },
  {
    id: 'msg_demo_recheck',
    session_id: session.id,
    seq: 17,
    role: 'agent',
    agent_id: 'reviewer',
    task_ref: 'tsk_demo_5',
    parent_ref: 'msg_demo_assign_recheck',
    content: '复检通过：2 个待改进项均已关闭，本轮协作可以进入汇总。',
    status: 'done',
    tools: [
      tool(
        'tool_demo_recheck_1',
        'run_lint',
        '运行检查',
        'pnpm lint',
        '复检：重新跑 lint，并核对修复点。',
        { command: 'pnpm run lint' },
        '复检通过：2 个待改进项均已关闭。',
        42,
      ),
    ],
    created_at: iso(40),
  },
  {
    id: 'msg_demo_6',
    session_id: session.id,
    seq: 18,
    role: 'agent',
    agent_id: 'lead',
    content:
      '初版方案已完成汇总，本次共经过两轮协作（拆解 → 指派 → 执行 → 评审 → 确认 → 修复复检 → 汇总）：\n\n1. 前端：项目 / 会话管理、流式对话、过程可视化、任务与文件面板，全部数据保存在浏览器本地。\n2. 后端：独立的 rust-backend 工程，提供 REST CRUD 与 SSE 流式协作接口，SQLite 持久化。\n3. 文件产出：docs/调研报告.md、docs/初版方案说明.md、rust-backend/src/models.rs、docs/评审报告.md。\n4. 修复复检：已按确认结果修复 2 个待改进项并复检通过。\n\n你可以直接查看右侧的任务与文件面板，也可以继续追问开启新一轮协作。',
    status: 'done',
    kind: 'summary',
    created_at: iso(30),
  },
];

export function createSeedState(): WorkspaceState {
  return {
    version: 1,
    projects: [project],
    sessions: [session],
    messages,
    tasks,
    files,
    file_versions: fileVersions,
    steps,
    queued: [],
    editor: null,
    runs: [],
    terminal: [],
    active_project_id: project.id,
    active_session_id: null,
  };
}
