# Agent 独立上下文、追问按需分派与 AskUserQuestion 设计

- 日期：2026-12-24
- 状态：已评审
- 范围：`rust-backend`（真实模型模式为主，演示模式保持兼容）+ 前端提问卡片多问题渲染
- 关联文档：`docs/API.md`、`rust-backend/README.md`、`.atoms/ARCHITECTURE.md`

## 1. 背景与目标

当前真实模型模式存在三个问题：

1. 子 Agent 每次模型调用只有一行 `system`（角色提示词）和一行 `user`（当前任务），不包含它自己此前的历史工作；
2. 后续追问阶段固定由 `lead` 单次回答，不能按需分派给子 Agent，与首轮的分派体验割裂；
3. 首轮的两处提问卡片（规划前确认、评审后修复确认）是写死的模板文案和固定选项，模型不能按需向用户澄清。

目标：

- 每个 Agent 的模型请求都带上它自己的历史工作轨迹；
- 追问阶段由主控按需调用 `dispatch_agent` 分派给子 Agent，子 Agent 可用会话工具，过程沿用任务与指派卡片；
- 主控可通过 `AskUserQuestion` 工具按需向用户发多问题卡片，替换真实模型模式下的两处固定提问模板；
- 默认演示模式（`LLM_ENABLED=false`）与前端本地演示引擎行为保持不变；
- 不新增数据库迁移，旧会话数据可直接生效。

## 2. 关键决策（已确认）

| 主题 | 决策 |
|------|------|
| 追问分派决策 | 主控工具调用 `dispatch_agent`，模型自行决定是否分派、分派给谁；演示模式用关键词规则路由 |
| 每个 Agent 的历史构成 | 完整工作轨迹：历次指派任务说明 + 该角色回复 + 工具调用摘要 + 产出文件清单 + 原始需求背景 |
| 分派呈现 | 沿用主流程：新建 `Task` + `assignment` 卡片（pending → accepted → done；取消时 `cancelled`）+ 嵌套子 Agent 消息 + `TaskUpdate` |
| 追问子 Agent 工具 | 全部可用 4 个会话工具（`list_files` / `read_file` / `write_file` / `run_command`） |
| 演示模式追问 | 关键词规则路由命中时走同一套任务 + 指派卡片 + 子 Agent 流程，否则主控直接回复 |
| AskUserQuestion 覆盖范围 | 替换真实模型模式首轮两处固定提问（规划前、评审后）；追问阶段也可用；子 Agent 不直接提问 |
| 演示模式提问 | 保留现有固定模板卡片与倒计时行为，不改 |
| 卡片形态 | 多问题数组（1–4 问，含 header、选项 description、multiSelect），同步改造后端存储与前端卡片 |
| 整体方案 | 方案 A：派生式 per-agent 上下文（按需从现有表重建）+ 在现有工具循环内联分派 |

## 3. 设计

### 3.1 各 Agent 历史上下文

新增模块 `rust-backend/src/agent_history.rs`：

- `pub async fn build_agent_history(pool, session_id, role_id) -> String`，从现有 `messages`、`tasks`、`file_artifacts` 重建该角色的工作轨迹，不新增表。
- 内容组成：
  - **原始需求**：会话第一条 `user` 消息（裁剪到 600 字）作为背景头。
  - **按任务组织**：按 `seq` 升序取 `tasks` 中 `assignee_agent_id = role` 的记录，每个任务输出：
    - 任务说明：`title` + `description`；
    - 该角色回复：`messages` 中 `role = agent`、`agent_id = role`、`task_ref = task.id`、`kind` 为 `normal`/`summary` 的消息内容（单条裁剪 600 字；无消息时回退 `task.result`）；
    - 工具调用摘要：解析消息的 `tools` JSON，列出 `name → target（status）`，如 `write_file → scripts/todo.py（done）`；
    - 产出文件：`file_artifacts` 中 `task_id = task.id` 的 `path（summary）`。
  - 该角色不带 `task_ref` 的回复兜底附在末尾。
- 预算：总长上限 4000 字，最多保留最近 6 个任务；超出时丢弃更早任务并标注“（更早的工作记录已省略）”；无历史返回空串，不注入空段。
- 注入位置（所有以角色身份发起的模型调用）：
  - `stream_from_llm`（各阶段文本、复检）的用户提示词；
  - 编码修复的 `stream_llm_with_tools` 调用（[orchestrator.rs](file:///Users/cherishcai/opensource/atoms-demo/rust-backend/src/orchestrator.rs) 修复阶段）；
  - 新增的追问分派子 Agent 调用；
  - `planner::generate_deliverable_content`（新增参数或并入 context）。
- `lead` 的追问调用保持现有 `build_follow_up_history`（会话级对话 + 文件 + 任务），主控需要全局视角；子 Agent 之间严格只看自己的轨迹。
- `build_follow_up_history` 的【历史对话】补充 `kind=question` 卡片问答摘要（`主控提问：… → 用户选择：…`），覆盖旧单问题与新增多问题结构。

### 3.2 追问按需分派 `dispatch_agent`

- **工具声明**（`agent_tools.rs`）：`dispatch_agent` 仅主控追问请求携带，与会话工具并列；子 Agent 请求只带 4 个会话工具，分派只有一层。
  - 参数：`agent`（枚举 `research | writer | coder | reviewer`）、`title`、`description`，均必填。
  - UI 文案：`action_label` = “分派任务”，`target_for` = “角色 · 任务标题”，入参预览裁剪 `description`。
  - `stream_llm_with_tools` 增加控制参数（是否允许分派），现有调用方默认关闭；主控追问调用开启。
- **工具循环处理**：遇到 `name == "dispatch_agent"` 走专门路径（不交给 `agent_tools::execute`）：先把调用记入主控消息的 `tools` 并广播 running/done，再同步执行分派，把子 Agent 结果作为 `FunctionResponse` `{ ok, output }` 回填主控。
- **限额与校验**：`MAX_DISPATCHES = 3`（计数存于 `RunContext`，本次 run 内有效）。超限、角色非法、参数为空时返回 `ok:false` 错误结果给模型，不建任务、不发卡片。
- **单次分派执行（LLM 模式）**：
  1. 建 `Task`（`assignee_agent_id = 目标角色`，`seq` 递增，状态 `in_progress`），广播 `TaskUpdate`；
  2. `open_assignment` 发指派卡片（pending → accepted，`task_ref` 指向新任务）；
  3. 以目标角色开嵌套回复消息（`agent_id = 角色`、`parent_ref = 指派卡片 id`、`run_ref` 为本次追问 run）；
  4. 系统提示词 = 角色提示词 + 追问分派补充说明（可用工具、修改后验证、只输出结果、不能再次分派、有疑问在结果中写明由主控决定是否询问用户）；
  5. 用户提示词 = 当前追问问句 + 主控下发的任务标题/说明 + 3.1 构建的该角色历史轨迹；
  6. 调用 `stream_llm_with_tools`（4 个会话工具），完成后 `update_task(done, result)`、`close_assignment`，结果裁剪到 4000 字回传主控；
  7. 子 Agent 调用失败时发 `warning` 事件并回退 `mock::stage_text` 文案，仍标记任务完成并回传结果；取消信号直接终止。
- **演示模式分支**：新增 `mock::route_follow_up(prompt) -> Option<role>`，关键词优先级路由（每次按下列顺序判定，命中即返回）：
  1. `coder`：修改/代码/脚本/运行/测试/报错/bug/实现/修复
  2. `reviewer`：评审/风险/检查/改进/复检
  3. `research`：调研/分析/比较/研究
  4. `writer`：文档/说明/方案/README/总结
  （`方案` 也可能出现在「调研类似方案的比较」这类追问中，因此 `research` 先于 `writer` 判定。）
  命中时走同样的建任务 + 指派卡片 + 嵌套消息流程，文案由 `mock::stage_text` 生成；未命中保持主控直接回复。
  取消分派时任务回落为 `pending`（`result` 记为「已取消」）、指派卡片标记为 `cancelled`、子 Agent 嵌套消息以 `error` 收尾。

### 3.3 追问消息时序与界面

现有实现中追问开始时即创建主控回复消息（seq N），分派产生的卡片/子 Agent 消息 seq 大于 N，而最终汇总仍写回 seq N，时间线会错序。

- **未发生分派**：保持现状，主控流式文本和工具卡片都写入开场创建的同一条 `lead` 消息，不新增消息。
- **发生 `dispatch_agent`**：拆成两段：
  - 开场 `lead` 工作消息承载叙述文本和工具调用卡片（含 `dispatch_agent` 卡片）；
  - 分派产生的 `assignment` 卡片与子 Agent 嵌套消息按正常顺序排列；
  - 最终答复在最后一个分派完成后新建一条 `lead` 汇总消息（`kind = normal`，`run_ref` 指向本次 run）流式写入。
  - 实现：工具循环按轮处理文本——出现工具调用的轮次文本写入工作消息；无工具调用的最终轮根据本次是否发生过分派决定写入原消息或新建汇总消息；文本按现有分块节奏重放。
- **演示模式**：关键词命中时先生成主控分派说明（`kind = dispatch`），再创建任务、指派卡片、子 Agent 嵌套回复，最后生成主控汇总消息；未命中仍为单条回复。
- **事件与前端**：不新增事件类型，复用 `TaskUpdate` / `AssignmentUpdate` / `ToolUpdate` / `MessageStart` / `MessageDelta` 等；前端现有 `AssignmentCard`、`TaskList`、`parent_ref` 嵌套缩进可直接工作，预期无需改前端代码。不创建 `process_steps`（步骤面板仅首轮）。

### 3.4 `AskUserQuestion` 工具与流程替换（仅真实模型模式）

- **工具声明**：新增 `AskUserQuestion`，只在主控的 LLM 请求中声明；子 Agent 不提供。入参：

```json
{
  "questions": [
    {
      "question": "完整问题",
      "header": "≤12 字的短标签",
      "multiSelect": false,
      "options": [
        { "label": "选项文案", "description": "选项说明" }
      ]
    }
  ]
}
```

  - 校验：1–4 个问题、每问 2–4 个非空选项、问题文本非空；非法返回 `ok:false` 给模型，不发卡片。
  - 每个问题始终允许“其他”自定义输入（对应现有 `allow_custom`）。
- **调用与等待**：工具循环遇到 `AskUserQuestion` 由编排器处理，不执行会话工具、不渲染工具卡片：
  1. 创建 `kind=question`、`agent_id=lead` 的消息并落库，载荷使用 3.5 的多问题结构；
  2. 复用 `questions.rs` 按消息 id 的等待通道：`POST /api/messages/{id}/answer` 提交；60 秒超时按每题第一个选项自动继续；`DEMO_DELAY_MS=0` 全速模式立即按第一个选项继续；跳过则标记 skipped；
  3. 等待结束后更新 `status` / `answers` 并广播 `question_update`，把逐题答案（选项标签、说明、自定义文本、状态）作为 `FunctionResponse` 回填模型；
  4. 每次主控工具循环最多触发 2 次 `AskUserQuestion`（`MAX_ASK_USER = 2`），超限返回错误结果；首轮澄清循环最多 2 轮，评审后循环最多 1 次提问，追问沿用主控循环上限。
- **替换首轮固定提问**：LLM 模式下去掉 `mock::build_question` + `ask_question_wait` 固定块，改为拆解前运行主控工具循环（只挂 `AskUserQuestion`，最多 2 轮）：有关键歧义则按需提问，否则直接返回“可以开始”。答案汇总为 `confirmed`，传给 `plan_with_llm` 的 direction 和主控开场白；没提问时不产生问题卡片。
- **替换评审后固定确认**：LLM 模式下去掉 `mock::build_follow_up_question` + 固定选项判断，改为评审后运行主控工具循环（只挂 `AskUserQuestion`，最多 1 次提问），输入为评审结果与前序产出摘要；模型可先确认再给结论，最终回复必须是 JSON：`{"action":"fix"|"skip","note":"..."}`。解析失败或调用失败发 `warning` 并按原默认行为继续（`fix`）；`skip` 跳过修复复检，`fix` 沿用现有 coder 修复 + reviewer 复检流程。
- **追问阶段**：主控工具集 = 4 个会话工具 + `dispatch_agent` + `AskUserQuestion`。
- **演示模式不受影响**：`LLM_ENABLED=false` 沿用两张固定模板卡片和现有流程；前端本地演示引擎不变。

### 3.5 多问题卡片数据结构、应答接口与前端

- **卡片载荷**（`message.question`，向后兼容旧单问题字段 `prompt` / `options` / `selected_option_id` / `custom_text`）：

```json
{
  "questions": [
    {
      "id": "q1",
      "prompt": "完整问题",
      "header": "短标签",
      "multi_select": false,
      "options": [
        { "id": "opt_1", "label": "选项文案", "description": "选项说明" }
      ]
    }
  ],
  "answers": [
    { "question_id": "q1", "selected_option_ids": ["opt_1"], "custom_text": null }
  ],
  "allow_custom": true,
  "status": "waiting | answered | skipped | expired",
  "auto_continue_at": "..."
}
```

  - `questions[].id` / `options[].id` 由编排器生成（`q1..q4`，每问 `opt_1..opt_n`）。
  - `answered` 填用户选择；`skipped` 与 `expired` 时 `answers` 为空数组（`expired` 按每题第一个选项继续仅体现在回填模型的「超时默认：<首选项 label>」文本与前端「已自动继续（默认选项）」摘要；仅 `DEMO_DELAY_MS=0` 全速模式自动填入每题第一个选项并标记 `answered`）。
- **应答接口**：`POST /api/messages/{id}/answer` 请求体新增可选 `answers: [{ question_id, selected_option_ids, custom_text? }]`（规范字段 `selected_option_ids`，兼容 `option_ids` / `optionIds` / `selectedOptionIds` 别名）；优先级 `expired > skip > answers > custom_text > option_id`。
  - 路由层按该消息已存的 `questions` 校验：每题必须有选择或自定义文本、选项 id 必须存在、非 `multiSelect` 最多选一个；不合法返回 400 且不唤醒等待；`skip` / `expired` 对两种结构都适用。
  - `questions.rs` 的 `AnswerKind` 增加多题答案变体，等待与超时逻辑复用现有通道。
- **回填给模型**：`QuestionOutcome` 扩展为逐题结果；`FunctionResponse` 按题输出问题、所选标签（含选项说明）/ 自定义文本 / 已跳过 / 超时默认。
- **前端改动**：
  - `types.ts`：新增 `ClarificationQuestion` 与答案条目类型；`ClarificationOption` 增加可选 `description`；`Clarification` 增加可选 `questions` / `answers`；`QuestionAnswer` 增加可选 `answers`。
  - `ClarificationCard`：存在 `questions` 时渲染多问题表单——短标签、问题、选项（单选圆点 / `multiSelect` 复选）、选项说明次级文字、每题“其他”输入框；保留倒计时、“全部跳过”和“提交”（所有问题均已作答才可提交）；已回答按题列出摘要。旧单问题载荷渲染保持原样。
  - `remoteData.answerQuestion` 透传 `answers`；`SessionPage` / `workspace` 的远端提交与 `question_update` 同步沿用现有链路（`agui.ts` 已透传 JSON）；中断时等待中卡片标记跳过逻辑覆盖多问题结构。

## 4. 兼容性、测试与落地顺序

- **兼容边界**：演示模式与前端本地演示引擎不变；旧单问题卡片载荷与旧应答字段继续有效；不新增数据库迁移，旧会话数据直接可用。
- **后端单元测试**：
  - `agent_history`：按任务组装、只含目标角色内容、工具摘要与文件清单、4000 字/6 任务裁剪与省略提示、无历史返回空串；
  - `AskUserQuestion` 入参校验、多题应答校验、`FunctionResponse` 文案格式；
  - `dispatch_agent` 参数解析、`MAX_DISPATCHES` 限额、`mock::route_follow_up` 路由分支。
- **后端集成测试（FakeLlm / ScriptedLlm + 内存 SQLite）**：
  - 各 Agent 历史注入：二次分派/修复时 coder 请求带自己首轮任务、回复与文件且不含 writer 专有内容；首轮首次调用无历史段；
  - 追问分派：产生 `task_update` / `assignment_update` / 嵌套子 Agent 消息；子 Agent 请求只声明 4 个会话工具且带自己历史；结果以 FunctionResponse 回填；消息 seq 顺序为“主控工作消息 → 指派卡片 → 子 Agent → 主控汇总”；子 Agent 内 `write_file` / `run_command` 产出文件与工具事件；非法角色、超限返回错误结果；子 Agent 失败发 `warning` 并回退演示文案；
  - `AskUserQuestion`：首轮多题/多选/自定义 → `question_update` → 答案进入 planner direction；不调用时无卡片；评审后 `skip` / `fix` / 非法 JSON 回退；追问中提问与 `MAX_ASK_USER=2`；超时、跳过、全速默认首选项；
  - 回归：演示模式仍发两张固定模板卡片；更新受影响的既有用例（`interaction.rs` 追问用例拆成未命中直接回复与命中分派两例；`agent_tools.rs` 工具集合断言调整）。
- **前端测试**：`ClarificationCard` 多问题渲染（单选、多选、描述、自定义、提交载荷、已回答摘要、倒计时过期）；旧单问题渲染回归；`remoteData.answerQuestion` 透传 `answers`；`workspace` 的 `question_update` 同步。运行 `vitest` + typecheck/lint/build；后端运行 `cargo test`。
- **文档同步**：`rust-backend/README.md`、`rust-backend/docs/API.md`、`.atoms/ARCHITECTURE.md`、`.atoms/ATOMS.md`。
- **落地顺序**（每步可独立验证）：
  1. `agent_history` 模块与各调用点注入；
  2. 追问 `dispatch_agent` 分派（含演示模式关键词路由与消息时序）；
  3. `AskUserQuestion` 后端工具、首轮/评审后流程替换与多题应答接口；
  4. 前端多问题卡片、全量回归与文档同步。

## 5. 非目标

- 不实现常驻 Agent / 独立 Actor 或每 Agent 持久会话表；
- 不改默认演示模式流程、前端本地演示引擎与首轮其余固定流程（除两处提问替换）；
- 不新增 `process_steps` 或事件类型；
- 不支持子 Agent 直接向用户发起提问卡片。
