# DESIGN.md

## Direction & Layout

- **Product**: 「Atoms 多智能体工作台」— 一个以主控 Agent 调度子 Agent 的 AI 协作工作台。首页输入想法即可立项，随后进入会话工作台观看拆解 → 分派 → 执行 → 评审 → 汇总的全过程。
- **Mood**: 克制、明亮、高效率。以暖米白画布 + 浅灰侧栏还原参考截图的 Atoms 工作台气质；用暖红（#C8322B）作为唯一强强调色（取自截图顶部促销横幅），仅在品牌横幅、发送主按钮、关键进行中状态上少量使用。
- **First visual signal**: 顶部深红细横幅（公告 + 倒计时）下方的巨大圆角输入框，承载「输入想法，产出产品」。
- **Reference**: 用户提供截图 `/workspace/attachments/image-1.png`（已通过图像理解读取其布局与文案）。信息架构沿用：顶部横幅 / 左侧浅灰侧栏 / 右侧米白主区；主区右上角计划标签与升级按钮。
- **Focal point & hierarchy**:
  - 首页：中心 720px 宽输入卡片为唯一焦点；上方为轻量装饰图形（多智能体节点轨道插画，内联 SVG，替代参考中的节日插画），下方是标题、输入框、已连接工具行、快捷能力胶囊。
  - 会话页：主区三等分网格 — 对话流（弹性，最小 520px） + 右侧 340px 信息面板（过程 / 任务 / 文件 三个页签）。顶部为会话标题栏与当前 Agent 状态条。
- **Grid & spacing**:
  - 桌面（≥1280px）：侧栏 260px 固定；主区内边距 32px；会话页主列与右栏间距 20px。
  - 平板（768–1279px）：侧栏折叠为 64px 图标栏；右栏下沉为底部抽屉式面板（页签固定在对话上方）。
  - 移动（<768px）：侧栏收进顶部抽屉按钮；会话页单列，右栏作为可切换的「过程/任务/文件」区块，输入框吸底。
  - 最大内容宽度：首页 820px 居中；会话页 1440px。
- **Do**:
  - 保留参考截图的信息架构：顶部促销条、侧栏分组（导航 / 项目 / 最近）、右上角计划区、大圆角输入框、底部快捷胶囊。
  - 使用真实的圆角、细边框（1px #E7E3DC）与轻投影；正文中文黑体。
  - 所有次要入口（资源、定时任务、设置、邀请、升级、通知）点击后进入统一的「即将上线」占位面板。
- **Don't**:
  - 不使用深色背景 + 蓝紫渐变、玻璃拟态卡片、彩色左边框卡片。
  - 不允许按钮文字与背景同色；最小点击目标 36px（移动端 44px）。
  - 不把参考截图的节日插画当作产品主视觉；节日元素仅保留顶部横幅的「限时优惠」文案与倒计时。

## Tokens

- **Colors** (HSL 变量写入 `src/index.css`，Tailwind token 映射见 `tailwind.config.ts`):
  - `--canvas`: 38 33% 97% (#FAF8F4) 主区画布；`--sidebar`: 40 10% 96% (#F6F5F2)；`--surface`: 0 0% 100% (#FFFFFF)。
  - `--ink`: 24 10% 12% (#221F1C) 主文字；`--ink-muted`: 28 6% 42% (#716C65)；`--line`: 36 18% 89% (#E7E3DC)。
  - `--brand`: 3 65% 48% (#C8322B) 暖红；`--brand-deep`: 3 70% 33% (#8F1D18) 顶部横幅；`--brand-soft`: 4 80% 96% (#FDEEEC)。
  - 状态色：进行中 `--run`: 28 88% 46% (#D97706 琥珀)；完成 `--ok`: 152 52% 36% (#2C8C5E)；待处理 `--idle`: 30 8% 55%；错误 `--err`: 0 68% 48%。
  - Agent 识别色（仅用于头像与标签圆点）：主控 #C8322B、调研 #2563A8、写作 #8A5A2B、编码 #2F7D5B、评审 #6B4FA3。
- **Typography**:
  - 字体栈：`"Plus Jakarta Sans", "Noto Sans SC", "PingFang SC", "Microsoft YaHei", system-ui, sans-serif`；数字/倒计时使用 `"JetBrains Mono", ui-monospace` 等宽。通过 Google Fonts 免费加载，失败时自然回退系统字体。
  - Display H1：34px / 800 / 1.25 / -0.02em（移动 26px）。区域标题：18px / 700。正文：14px / 400 / 1.7。辅助说明：12.5px / 400。按钮：14px / 600。消息气泡：14px / 1.75。
- **Spacing & shapes**: 4px 基准刻度（4/8/12/16/20/24/32/40）。卡片 `rounded-2xl`（20px）；输入框 24px；消息气泡 16px（用户右下 6px 切角）；按钮胶囊 999px 或 10px 圆角；图标按钮为 36px 圆形或圆角方形。
- **Elevation**: 侧栏与画布无阴影，以 1px 细线分隔；输入卡片投影 `0 18px 50px -22px rgba(34,31,28,.28), 0 2px 6px rgba(34,31,28,.05)`；浮层 `0 12px 32px -12px rgba(34,31,28,.25)`。

## Shared Patterns & States

- **TopBanner**：深红横幅，白字公告 + 等宽倒计时 + 白底红字「领取优惠 ↗」按钮；点击打开「即将上线」占位。
- **Sidebar**：品牌行（Atoms 标识 + 折叠图标）→ 工作空间选择器 → 导航（首页 / 资源 / 项目 / 定时任务）→「项目」列表（可新建）→「最近」会话列表 → 底部邀请卡 + 头像 + 设置/通知图标。
- **PromptComposer**：白色大圆角输入卡；textarea 自增高；工具行左侧 `+`（附件占位，点击提示即将上线），右侧模型/计划下拉（内置演示脚本/多智能体调度）、发送圆按钮（黑色，hover #C8322B）。空内容时发送按钮禁用（opacity .35）；生成中变为「停止」按钮。
- **ChatTimeline**：用户消息右对齐深色气泡；Agent 消息左对齐白色卡片，含 Agent 头像、角色标签（主控调度 Mike / 编码 Alex 等人名）、状态（思考中 / 输出中 / 已完成）、流式光标；主控汇总消息带「汇总」标记；分派消息（`kind=dispatch`）将 `@调研 @写作 @编码 @评审` 渲染为 brand-soft 高亮胶囊；每条完整消息带「复制」，用户消息额外带「重新发送」。
- **ActivityCard**：每轮开始时主控在时间线发布的可折叠活动卡片——收起态显示「正在处理 N 个步骤 / 已处理 N 个步骤」，展开列出五步活动说明（序号、标题、负责 Agent、状态图标）。通过消息 `run_ref` 与该轮 `stp_<run_ref>_*` 步骤关联；运行中显示旋转态，结束后显示「已处理 N 个步骤」。
- **中断与继续**：会话被停止或页面刷新导致步骤未完成时，顶部徽标显示「已中断」，输入框上方出现「上次协作已中断，还有 N 个步骤未完成」提示条与「继续任务」按钮；点击后从首个未完成步骤继续，已完成的任务/文件不重复产出。远端数据源（`aguiSource() === 'remote'`）没有续跑语义，此时文案改为「本轮协作已中断，还有 N 个步骤未完成。」+「重新发起本轮」按钮，点击后按最后一条用户消息发起新的一轮（不传 `resume`），保证文案与行为一致。
- **QuestionCard（提问卡片）**：`kind=question` 的主控消息在气泡内渲染提问卡片——头部「问题」+ 右侧「N 秒后自动继续」倒计时（默认 60 秒，归零自动按默认选项继续），单选选项 +「其他（请输入你的想法）」行内输入，底部「全部跳过」/「下一个」按钮（未选择时禁用）；等待中气泡下方显示「Mike 正在等待回答」，结束后折叠为「问题已确认：<选项 / 其他：… / 已跳过 / 已自动继续（默认选项）」一行。本地 mock 通过 `waitForAnswer` 回调等待作答；远端模式点击选项 / 跳过时调用 `POST /api/messages/{id}/answer`（`{option_id}` / `{custom_text}` / `{skip}` / `{answers}`），状态以后端 `question_update` 事件为准，倒计时到点由后端定时器按默认选项继续。
- **多问题提问卡片（真实模型模式 `AskUserQuestion`）**：`Clarification.questions` 存在时卡片按题渲染（短标签 `header`、问题文本 `prompt`、单选圆点 `radiogroup` / `multiSelect` 复选 `role="checkbox"`、选项 `description` 次级说明、每题「其他」自定义输入框）；所有题目均已作答（选选项或填自定义文本）才可提交，提交 `POST /api/messages/{id}/answer` 的 `{answers:[{question_id, selected_option_ids, custom_text?}]}`（`remoteData.answerQuestion` 透传 `answers`）；已回答按题展示摘要，倒计时到期按每题第一个选项继续（后端置 `status: expired`、`answers` 为空数组，卡片折叠显示「已自动继续（默认选项）」）；「全部跳过」提交 `{skip:true}`。旧单问题载荷（无 `questions`）渲染完全保持原样。演示模式后端始终发旧单问题固定模板卡片。
- **队列（QueueBar）**：会话运行中发送的消息进入队列，输入框 placeholder 提示「按 Return 将消息加入队列 · 本轮协作结束后自动发送」并提供「加入队列」按钮；输入框上方「队列 (N)」面板可折叠/展开、支持「移出队列」，本轮协作结束后自动按顺序发送队首消息。
- **工作流程标记**：主控提问消息的气泡头部在姓名角色旁显示「工作流程」标签，对应用户截图中的流程说明样式。
- **AssignmentCard（指派卡片）**：`kind=assignment` 的主控消息渲染为交接卡片，头部显示「主控 Mike → 子 Agent 名称 + 角色」、状态徽标（`待接手` 旋转 / `已接手` / `已完成` / `已取消`），正文为主控给出的任务标题与说明，底行再次标明「指派：Mike → <子 Agent>」与「查看关联任务 →」按钮（切换到右侧任务面板并高亮任务）。`Assignment.status = 'cancelled'`（追问分派被取消）时显示「已取消」徽标与 `data-assignment-status="cancelled"`，不显示已完成样式。
- **有序输出分段（`Message.segments`）**：每个 Agent 输出框按 `thinking` / `message` / `tool` 的真实发生顺序渲染，而不是把正文压在顶部、工具全部堆到末尾。思考分段渲染为可折叠的「思考过程」（运行中默认展开并显示「正在思考」，结束或后续消息 / 工具出现后自动收起；点击可展开）；正文分段按 Markdown 渲染；工具分段在对应位置渲染工具卡片（沿用 `ToolCallList` 单条卡片：图标按 `read/write/update/run/search` 选择 + 动作名 + 对象 + 状态，展开显示入参 / 结果）。`tool.note` 仍显示在对应工具卡片上方作为思考意图。过程部分超过 3 次工具调用时只展示前 3 次及其间思考 / 消息，其余折叠为「显示 N 个更多 / 收起」，最终回复始终保留可见；历史消息没有 `segments` 时按「工具在前、正文在后」回退渲染。
- **等待态与慢速流**：主控/子 Agent 在模拟后端处理期间先出现「正在思考」占位（旋转图标 + 跳动三点），工具执行时显示「调用工具中，等待返回」；正文按不等长分块（3–6 字/块，约 28ms/块并带轻微抖动）流式输出，节奏清晰可感知。旧数据或刷新时仍为 `running` 的工具会自动归一为已完成。
- **嵌套回复**：消息带 `parent_ref` 且父消息存在时缩进显示（`ml-7`），头部标注「子任务回复」，与上方的指派卡片构成「主控指派 → 子 Agent 执行」的父子层级。
- **多轮协作**：首轮包含「提问确认 → 拆解 → 分派（指派卡片）→ 子 Agent 执行（工具调用）→ 评审 → 追问确认 → 修复 → 复检 → 汇总」两轮协作；样例任务「多智能体协作初版方案」预置了同样的两轮记录（含已完成的追问卡片、5 张指派卡片与各子 Agent 的工具调用）。首轮结束后在同一会话继续发送消息为「多轮追问」：远端后端由主控结合历史对话与已产出文件回复（不重跑提问 / 拆解流程，不新增过程步骤）；真实模型模式按需 `dispatch_agent` 分派子 Agent（产生任务 / 指派卡片 / 嵌套子 Agent 消息，主控汇总消息最后创建）或 `AskUserQuestion` 提问，演示模式按关键词路由命中时走分派流程、未命中直接回复；前端交互与首轮一致（本地追加用户消息 → 远端流式回传主控回复 / 分派事件）。
- **ProcessRail**：五步垂直/横向步骤条（拆解 → 分派 → 子 Agent 执行 → 评审 → 汇总）。每步含序号、标题、说明、负责 Agent、状态图标（待处理空心 / 进行中旋转 / 完成对勾）。当前步骤琥珀色高亮。
- **TaskList**：任务卡显示序号、标题、负责 Agent 标签、状态徽标、结果摘要；状态变更带 200ms 背景过渡。
- **FileList**：文件行显示文件类型图标（按扩展名）、名称、路径、大小、来源任务、生成时间；点击展开查看内容预览（文本）。
- **InfoPanel（`src/components/panel/InfoPanel.tsx`）**：宽屏（≥ `xl`）作为右侧 352px 固定栏常驻，顶部为「过程 / 任务 / 文件」图标标签行（`role="tab"` + 数量角标）。窄屏（< `xl`）不渲染右侧栏，改由页头「信息面板切换」一组胶囊按钮（`role="group"`，`aria-label="信息面板切换"`：「进度 x/5」状态胶囊 + 「过程 N / 任务 N / 文件 N」）作为唯一入口；展开后的抽屉（`data-testid="mobile-info-panel"`，`flex-1 min-h-0`）占满页头与输入区之间的全部内容区，时间线以 `max-xl:hidden` 让位，抽屉内传 `hideTabs` 不再重复显示内部标签行，避免两套「过程/任务/文件」入口上下堆叠。打开终端或运行产物时抽屉自动收起；窄屏下三个入口互斥（抽屉与终端停靠区共用内容区）。
- **PlaceholderPanel / ComingSoon**：真实产品命名的入口点击后展示「即将上线」占位卡片与返回按钮，不留死链。
- **Motion**: 流式文字逐块出现；步骤切换 200ms ease-out；气泡进入 `fade-in + translateY(6px)` 180ms；遵循 `prefers-reduced-motion`。首屏内容不依赖动画即可见。
- **Accessibility**: 文字与背景对比 ≥ 4.5:1；焦点环 2px `--brand`；图标按钮带 `aria-label`；对话日志 `aria-live="polite"`；输入框 `Ctrl/Cmd + Enter` 发送。

## Media

- 不使用位图素材。首页主视觉为内联 SVG「多智能体轨道图」（五个 Agent 节点环绕主控节点，细线连接），与产品语义直接相关；颜色取自 Agent 识别色。工具连接行使用简单文字徽标与单色小图标，不拉取第三方品牌图片。

## AG-UI 协议适配层

前后端流式交互统一走 **AG-UI 1.0** 协议，前端在现有 `EngineEvent` 之上加了一层协议适配，不改变任何 UI 组件与 `applyEngineEvent` 归约逻辑：

- **`src/lib/agui.ts`**：AG-UI 事件类型（`RUN_STARTED` / `RUN_FINISHED` / `RUN_ERROR` / `TEXT_MESSAGE_*` / `TOOL_CALL_*` / `STEP_*` / `CUSTOM`）与 `AGUI_CUSTOM` 名称常量；`AgUiDecoder` 把 AG-UI 事件（标准事件 + 本项目 `CUSTOM` 扩展）映射回 `EngineEvent` 后交给 `applyEngineEvent`；`MockAgUiEncoder` 则把演示脚本的 `EngineEvent` 编码为标准 AG-UI 事件序列。同一 id 的文本消息只开启一次；`CUSTOM name="message"` 携带完整 `Message`（含 `question` / `assignment` / `run_ref` / `parent_ref`），`tool_update` / `step_update` / `task_update` / `file_created` 携带完整业务对象，保证无损。
- **`src/lib/aguiClient.ts`**：`runAgUiSession(opts)` 是统一入口（`SessionPage.launchRun` 调用它）。配置了端点时以 `POST` 发送 `RunAgentInput` 并逐帧解析 `text/event-stream`；未配置时使用「本地 mock AG-UI 事件流」：演示脚本 → `MockAgUiEncoder` → `AgUiDecoder` → `applyEngineEvent`，与直连后端走同一条协议通路，现有全部交互（提问卡片倒计时等待、两轮协作、指派卡片、工具调用、嵌套回复、队列、停止/中断续跑、刷新持久化）保持不变。
- **告警提示**：`warning` 事件不改变会话状态；消息包含「工具调用已终止」时以 `toast('工具调用已终止')` + 原因展示（12 秒），否则沿用「部分阶段已回退演示文案」轻提示（6 秒）；工具循环终止原因同时以引用块形式持久化在回复消息末尾。
- **未完成步骤判定（`src/lib/sessionSteps.ts`）**：「已中断」徽标与提示横幅仅在会话未运行、存在未完成步骤且之后没有「不同 `run_ref` 的已完成正式回复（normal / summary / dispatch）」时显示；同一轮内的消息晚于步骤更新时间不视为覆盖，避免被中断的旧步骤在后续追问完成后常驻提示。
- **停止与重连（远端）**：只有点击「中断」才调用 `POST /api/sessions/{id}/interrupt` 取消后端运行并立即回收会话状态；刷新页面、卸载会话页或断开 SSE 只中止当前本地监听，不取消后端 `agent_loop` 轮次。刷新后若会话仍为 `running`，`SessionPage` 在快照加载完成后调用 `attachAgUiSession`（`GET /api/ag-ui/sessions/{id}/stream`）重放当前运行历史并继续监听输出，直到收到 `session_done` / `error`；重放事件在 `replay_complete` 之前静默应用（不重复通知 / 打开编辑器 / 刷新会话排序）；流提前结束或重连异常时自动退避重连；后端已无活动运行时返回 `204`，前端拉取最终快照并在本地收尾。
- **远端流终止保证**：`runAgUiSession` 在远端流已收到部分事件但提前结束、且未收到 `session_done` / `error` 时，自动补发带 `session_id` 的 `error` 事件，通过 `applyEngineEvent` 收束会话状态，避免页面一直停留在等待最后结果；`session_done` / `error` 任一出现即视为正常终止。
- **真实模型工具卡片**：`Message.tools` 在后端真实模型（修复复检轮 / 追问轮 / 追问分派子 Agent）由模型 FunctionCall 生成，沿用现有 `ToolCall` 结构（`name` 如 `list_files` / `read_file` / `write_file` / `run_command` / `dispatch_agent`、`action` 中文动作如「分派任务」、`target` 路径 / 命令 / 「角色 · 任务标题」、`input` JSON 文本、`output` 结果、`status` running → done / error），前端无需额外改动即可渲染；`write_file` 同时推送 `file_created` / `file_update` / `editor_open` 更新文件树与代码面板。`AskUserQuestion` 不渲染工具卡片，而是直接以多问题提问卡片（`kind=question`）呈现；`dispatch_agent` 产生任务 / 指派卡片 / 嵌套子 Agent 消息，主控汇总消息在最后创建（`seq` 排在子 Agent 消息之后）。
- **切换开关**：`src/lib/config.ts` 的 `getAgUiEndpoint()` 读取优先级为「连接设置页保存的本地覆盖（`localStorage` 的 `atoms.connection.v1`）→ 运行时配置 `/api/config` 的 `AGUI_ENDPOINT` → 构建环境变量 `VITE_AGUI_ENDPOINT`」（例如 `http://127.0.0.1:8080/api/ag-ui`，不含 `/sessions/{id}/stream` 后缀）；为空则使用 mock 数据源。远端模式下用户消息由前端本地写入，解码器会过滤后端回显的 `role=user` 消息；远端提问卡片（含多问题卡片）等待用户选择，由 `SessionPage.handleAnswerQuestion` 调用 `POST /api/messages/{id}/answer` 提交（单问题 `{option_id}` / `{custom_text}` / `{skip}`，多问题 `{answers}`），状态以后端 `question_update` 为准（倒计时到点由后端自动按默认选项继续）。
- **远端不可用回退**：配置了端点但后端不可达、返回非 2xx、浏览器不支持流式响应，或远端流正常结束却没有产出任何可用事件时，`runAgUiSession` 调用 `onFallback(reason)` 后自动改走本地 mock 事件流继续完成本轮协作；`runArtifact` / `runTerminalCommand` 在远端未输出任何事件即失败时同样回退 mock 运行流 / mock 终端（`TerminalRejected` 的 HTTP 400 白名单拒绝不回退，按 stderr + 退出码 1 呈现）。`SessionPage` 收到回退后显示提示条（`data-testid="backend-fallback-notice"`，`role="status"`，「后端不可用，已回退本地演示」+ 原因 +「知道了」关闭按钮）并弹出 toast——提示条现已提升到 `AppShell` 顶部全局渲染（见「远端数据层」一节），所有页面共享同一入口；若远端已输出部分事件后才中断，则发送 `error` 事件收尾，不重复播放演示。
- **数据源标识**：`aguiSource()` 返回 `'mock' | 'remote'`，便于调试时确认当前数据源；连接设置页保存的本地覆盖会立即改变它。
- **业务错误（404 / 409）**：远端返回 404（本地演示会话在远端不存在）或 409（远端会话正在运行）时不做「后端不可用」回退——`runRemoteAgUi` 抛出携带 `status` 的 `RemoteHttpError`，`runAgUiSession` 通过 `onRemoteRejected(status, message)` 交给页面 toast 提示（404「远端无此会话，已按本地演示处理」后按本地演示继续；409「会话正在运行，请稍候」并以 `error` 事件收尾，不重放 mock）。其余网络错误 / 5xx 仍按上面的回退逻辑处理。`runArtifact` / `runTerminalCommand` 对运行 / 终端接口返回的 404 / 409 同样抛出 `RemoteHttpError` 并经 `onRemoteRejected(status, message)` 交给 `SessionPage` toast 提示（404 提示后继续走本地 mock 运行流 / mock 终端；409 提示后直接结束、不重放 mock），不触发回退提示条。
- **阶段级回退提示（`warning`）**：`EngineEvent` 新增非终止 `warning {message, session_id?}`；后端阶段级模型调用失败时下发 `CUSTOM name="warning"`，`AgUiDecoder` 解码为 `warning` 事件、`MockAgUiEncoder` 同步编码，且不触发终止守卫（后续事件照常解码）。`applyEngineEvent` 收到 `warning` 时不修改任何状态（会话保持运行），仅弹出 toast「部分阶段已回退演示文案」+ 原因。
- **错误事件按会话收尾**：`EngineEvent` 的 `error` 事件新增可选 `session_id`（后端致命错误带当前会话 id；`AgUiDecoder` 解码 `RUN_ERROR` 时补上 `this.ctx.sessionId`；mock / 沙箱 / 连接错误同样带 `opts.sessionId`）。`applyEngineEvent` 收到带 `session_id` 的 `error` 时只收尾该会话（`running → done`、流式消息 → `error`、等待中的提问 → `skipped`、流式文件 → `done`、进行中的任务 / 步骤回落 `pending`），其他运行中的会话不受影响；缺省 `session_id` 的旧事件仍按全局收尾。
- **`waitForAnswer` 仅本地 mock 使用**：远端模式不消费该回调，提问回答通过 `remoteData.answerQuestion` 提交给后端并由 `question_update` 驱动；`SessionPage.launchRun` 的 `finally` 会在运行结束时对仍未回答的提问 `resolve({ skip: true })`，避免等待方悬挂。

## 远端数据层（REST 读写与刷新恢复）

远端模式（配置了 `AGUI_ENDPOINT` 或显式 `VITE_REMOTE_DATA=1`）下，项目 / 会话 / 消息 / 任务 / 文件 / 步骤 / 运行记录通过 `src/lib/remoteData.ts` 直接读写 rust-backend 的 REST 接口，默认本地 mock 行为完全不变。

- **开关与基址**：`isRemoteDataEnabled()`：`VITE_REMOTE_DATA=0|false` 强制关闭；`=1|true` 显式开启；未设置时配置了 `AGUI_ENDPOINT` 即自动开启。`remoteApiBase()` 由 `AGUI_ENDPOINT` 去掉 `/ag-ui`（及 `/api`）后缀推导，否则取 `VITE_API_BASE_URL` / 运行时 `API_BASE_URL`（同样去掉 `/api` 后缀）。
- **探测与缓存**：`probeBackendDetailed()` 请求 `GET {base}/api/health`（8 秒超时），结果按 base + 30 秒 TTL 缓存；失败时记录原因。`markBackendDegraded(reason)` 在任一请求失败后立即降级，TTL 内不再重复请求远端，所有操作走本地 mock / `localStorage`。`remoteOperational()` 判断当前是否走远端。
- **字段映射**：后端实体字段与前端 `types.ts` 完全一致（snake_case 直传，含 `file_id`、`size_bytes`、`created_at` 等）；仅 `AgentRole.personName` 为 camelCase（本层不使用）。错误统一读取 `{"error":{"code","message"}}` 并抛出 `RemoteError(status, message)`；404 表示资源不存在（如本地演示会话在远端无记录）按静默处理，409 表示冲突（如 id 已存在）按幂等处理，均不触发回退提示。
- **封装接口**：`listProjects / createProject / updateProject / deleteProject`、`listSessions / createSession / updateSession / deleteSession`、`listMessages / createMessage / deleteMessage`、`listTasks / createTask / updateTask / deleteTask`、`listFiles / createFile / deleteFile`、`listSteps`、`listRuns`、`fetchSessionData`（并行拉取会话五类子数据）、`answerQuestion`（透传 `option_id` / `custom_text` / `skip` / `expired` / `answers`）。
- **启动水合**：`WorkspaceProvider` 挂载时（仅远端启用）探测后端并并行拉取 `GET /api/projects` 与 `GET /api/sessions`，经 `hydrate_remote` 替换本地项目 / 会话列表并清理已不存在的会话子数据；若当前激活会话仍存在，则继续拉取其消息 / 任务 / 文件 / 步骤 / 运行记录。加载期间 `remoteLoading` 为 true，会话页以「正在从后端加载会话…」占位，不会闪现「会话不存在」。项目列表在归约层统一按 `updated_at` 降序排序（`sortProjects`：新建、更新、同步、水合后都保持「最近更新在前」，与后端 `list_projects` 一致），侧栏、项目页与首页取 `projects[0]` 时即最近更新的项目。
- **进入会话恢复**：`SessionPage` 进入会话（或刷新）时调用 `refreshSession(sessionId)` 拉取 `GET /api/sessions/{id}/{messages,tasks,files,steps,runs}` 并写入本地状态；`?new=1` 待发起协作的新会话跳过，避免覆盖待发送的用户消息。
- **写操作同步**：`createProject / updateProject / deleteProject / createSession / updateSession / deleteSession` 先乐观更新本地状态，再经串行队列（`runRemoteWrite`）调用对应 REST 接口，成功后用返回实体 `sync_project` / `sync_session`；创建项目 / 会话时把本地生成的 `id` 一并提交（后端 `CreateProject.id` / `CreateSession.id` 可选字段），保证前后端 id 一致。`addUserMessage` 在远端模式下不再 `POST /messages` 或提前 `PATCH status`：`user` 消息与 `running` 状态由 AG-UI 流式端点统一落库，避免与流式端点的 `409` 校验冲突；流式请求发出前通过 `waitForRemoteWrites()` 等待已排队的远端写入完成（例如刚创建的项目 / 会话）。
- **回退提示**：`WorkspaceProvider` 持有 `remoteFallback` 状态与 `notifyRemoteFallback(reason)`（标记降级 + 设置提示 + toast），`AppShell` 顶部统一渲染 `data-testid="backend-fallback-notice"` 提示条（`role="status"`，文案「后端不可用，已回退本地演示」+ 原因 + `aria-label="关闭回退提示"` 的「知道了」按钮），各页面共享同一提示；`SessionPage` 的流式 / 运行 / 终端回退同样汇入该入口。
- **测试**：`tests/unit/remoteData.test.ts`（开关 / 基址 / 探测缓存 / 字段映射 / 错误与 404-409 判定，14 条）；`tests/integration/remoteWorkspace.test.tsx`（内存 REST 后端模拟：启动水合、不可用回退、写操作同步与 id 对齐、刷新恢复五类数据、刷新失败回退、会话页直开远端会话，6 条）；`tests/integration/projectsPage.test.tsx`（会话搜索 / 行内重命名 / 删除确认，4 条）。

## 项目页会话管理

`src/pages/ProjectsPage.tsx` 的会话记录区支持：

- **搜索**：`aria-label="搜索会话"` 输入框按标题与会话 ID 不区分大小写过滤，带「清除搜索」按钮；无结果时显示「没有匹配的会话」空态。
- **行内重命名**：每行 `aria-label="重命名会话 <标题>"` 铅笔按钮进入行内编辑，输入框 `aria-label` 同名；Enter 保存（空值或未修改则保持原标题），Esc 取消，另有「保存会话名称」「取消重命名」按钮；保存后调用 `updateSession(id, { title })`（远端模式同步 `PATCH /api/sessions/{id}`）。
- **删除确认弹窗**：每行 `aria-label="删除会话 <标题>"` 删除按钮打开 Radix `Dialog`（标题「删除会话？」，「保留会话」/「确认删除」），不再使用原生 `confirm`；确认后调用 `deleteSession(id)` 并 toast。

## 连接设置页

`src/pages/SettingsPage.tsx`（路由 `/settings`，同时兼容旧占位地址 `/coming-soon/settings`；侧栏底部齿轮按钮改为跳转 `/settings`，`aria-label="连接设置"`，`COMING_SOON.settings` 占位项已移除，其它占位入口保持不变）把前端指向本地运行的 Rust 后端。

- **配置优先级（覆盖口径）**：`src/lib/config.ts` 新增 `localStorage` 本地覆盖键 `atoms.connection.v1`（值为规范化后的后端根地址，如 `http://127.0.0.1:8080`）。读取优先级为 **本地连接设置覆盖 > 运行时配置 `/api/config` → `VITE_AGUI_ENDPOINT` / `VITE_API_BASE_URL` > 默认本地演示**。`getAgUiEndpoint()` 在存在覆盖时返回 `${base}/api/ag-ui`，`getAPIBaseURL()` 返回 `${base}`；无覆盖时行为与之前完全一致（默认本地 mock）。`normalizeBackendBase()` 去空白、去尾部斜杠、去掉误填的 `/ag-ui`、`/api` 后缀，仅接受 `http://` / `https://` 开头；非法或空值等价于清空覆盖。`saveConnectionOverride()` / `clearConnectionOverride()` 负责写入与清除。
- **当前状态区**：展示当前数据模式（`data-testid="connection-mode"`：本地演示（mock）/ 远端后端）、远端数据同步是否开启（`remote-sync-state`：`isRemoteDataEnabled()`）、当前 AG-UI 端点（`current-endpoint`：`getAgUiEndpoint()`，为空显示「未配置（使用本地 mock 事件流）」）、后端基址（`remoteApiBase()`）、配置来源（本地连接设置 / 环境变量或运行时配置 / 默认）。
- **后端地址输入**：`Label htmlFor="backend-address"` 绑定输入框（`type="url"`、`placeholder="http://127.0.0.1:8080"`、`aria-describedby` 说明无需 `/api` 或 `/ag-ui` 后缀、非法时 `aria-invalid` + `role="alert"` 提示）。输入与已生效值不同时显示「有未保存的修改」。保存后写入覆盖并 `resetRemoteState()` 清空探测缓存，通过 `refreshRemoteWorkspace()` 立即按新地址重新水合（无需刷新页面）；toast「连接设置已保存」。「恢复默认」清除覆盖与探测缓存、恢复输入框为环境配置值或空串，toast「已恢复默认配置」，远端启用时同样立即刷新；回到本地演示模式。
- **测试连接**：`src/lib/connection.ts` 的 `testBackendConnection(rawBase, timeoutMs)` 执行 `GET {base}/api/health`（8 秒超时，不走 `remoteData` 的 30 秒探测缓存），用 `normalizeBackendBase` 规范化后拼接 `healthUrl(base)`；`parseHealthPayload()` 要求响应体为对象且含字符串 `status`；HTTP 2xx 且 `status === "ok"` 视为成功。结果区 `data-testid="connection-result"`、`role="status"`、`data-status="ok|error"`：成功显示「连接成功」、`已连接到 {base}`，并列出 `llm_mode`（`llm` 时附 `llm_model`）、`sandbox_runtime`、`sandbox_image`、`service`；失败显示「连接失败」+ 原因（HTTP 状态 / 「健康检查返回异常状态」/「健康检查返回了无法解析的响应」/ 网络错误或超时）+ 中文启动提示（在 `rust-backend` 目录执行 `cargo run`，默认 `http://127.0.0.1:8080`，检查地址与跨域）。测试连接只校验输入框中的地址，不自动保存；若地址未保存则提示点击「保存并应用」。
- **布局与可访问性**：`AppShell` 内 `max-w-[880px]` 单列卡片（`rounded-2xl border-line bg-surface`，与项目页一致）；状态区 `sm:grid-cols-2` 网格、长地址 `break-all`，按钮行 `flex-wrap`，窄屏不溢出。输入框、按钮均带可见文本与 `aria-label` / `aria-labelledby`，结果区 `aria-live="polite"`。
- **Agent 系统提示词区块（`src/components/settings/AgentPromptsSection.tsx`）**：位于访问令牌之后（`data-testid="agent-prompts-section"`，标题「Agent 系统提示词」）。远端模式加载 `GET /api/settings/agent-prompts`，按角色渲染名称 / 角色 / 描述、状态徽标（`agent-prompt-status-<id>`：「默认」/「已自定义」）与文本框（`aria-label` 为「<角色名> 系统提示词」，按 Unicode 字符上限 8000，与后端口径一致）；编辑后显示「有未保存的修改」，空白时提示「系统提示词不能为空」并禁用保存。逐角色 **保存**（`aria-label="保存 <角色名> 系统提示词"`，`PUT /api/settings/agent-prompts/{id}`）与 **恢复默认**（`aria-label="恢复默认 <角色名> 提示词"`，`DELETE /api/settings/agent-prompts/{id}`），成功后更新状态 / 文本框并 toast；加载失败显示原因与「重新加载」，保存 / 恢复失败在卡片内显示后端原因（`role="alert"`）；文本框在空值或错误时通过 `aria-invalid` / `aria-describedby` 关联提示。本地演示模式显示 `agent-prompts-local-hint` 提示先连接后端，不发起请求；连接保存、令牌保存或地址 / 令牌变化时自动重新加载，请求按连接/令牌代次丢弃过期响应，忙碌状态按角色独立跟踪。
- **测试**：`tests/unit/connection.test.ts`（规范化与覆盖优先级、清空覆盖恢复默认 / 环境值、`healthUrl` / `parseHealthPayload`、成功与失败（HTTP 错误 / 异常状态 / 非 JSON / 网络失败 / 超时 / 空地址），11 条）；`tests/unit/remoteData.test.ts` 覆盖 Agent 提示词接口映射；`tests/integration/settingsPage.test.tsx`（默认状态与本页渲染、保存切换远端与恢复默认、非法地址拒绝保存、测试连接成功展示 `llm_mode`/`sandbox_runtime`、失败展示原因与启动提示、读取已有覆盖、API Token、Agent 提示词本地提示 / 连接与令牌切换重载 / 加载 / 保存 / 恢复默认 / 失败重试 / Unicode 8000 截断 / 过期响应丢弃 / 按角色独立忙碌，14 条）；`tests/e2e/app.spec.ts` 新增「连接设置页」用例（`page.route('**/api/health')` 模拟 200 成功与 503 失败，验证测试连接、保存、恢复默认）。

## 会话标题生成

会话首条用户消息到达时按统一规则生成标题，并同步更新侧栏「最近」列表与会话页页头标题（`src/lib/sessionTitle.ts`，规则与后端 `rust-backend/src/title.rs` 一致）：

- **词数口径**：CJK 字符（汉字 / 假名 / 谚文）每字计 1 个词；其他语言的连续字母数字串（按空白 / 标点切分）每段计 1 个词；标点不计。纯空白折叠为单个空格并去掉首尾空白（换行同样折叠）。
- **≤ 10 个词**：规范化后的首条消息直接作为标题（`source = 'message'`），不经过总结、无延迟。
- **> 10 个词**：调用总结函数生成标题。本地 mock 数据源使用 `mockSummarize`（约 300ms 模拟延迟后按本地关键词规则产出，`source = 'llm'`）；总结抛错或清洗后为空时回退本地规则 `localTitle`（`source = 'fallback'`）。
- **长度约束**：生成标题（总结与回退）≤ 9 个词且 ≤ 24 个字符；`cleanTitle` 去掉「标题：/title：」前缀、成对引号与首尾标点；`localTitle` 去掉「请帮我 / 帮我 / 做一个 / 写一个…」等客套前缀与「一个 / 的 / 和…」等功能词，超长时直接按词数 / 字符上限截断，**不追加省略号**（与后端 `local_title` 口径一致）。
- **事件同步**：`EngineEvent` 新增 `session_title {session_id, title, source}`；AG-UI 适配层以 `CUSTOM name="session_title"`（`value`：`{sessionId, title, source}`，来源非法时归一为 `fallback`）传输，`AgUiDecoder` 解码后由 `applyEngineEvent` 更新对应会话的 `title` 与 `updated_at`。mock 数据源在会话首条用户消息时先发出 `session_title` 事件（早于本轮 `session_status` 与消息流），远端模式由后端自动生成并随 SSE 下发。
- **占位与保护**：发送首条消息时前端先写入占位标题（≤ 10 词直接原文，长句截断为 24 字符），收到 `session_title` 后替换；后续消息不再改变已有标题（`workspace.tsx` 的 `add_user_message` 仅在 `session_title` 缺省时保留原标题）。空气泡发送不触发标题变化。

## 代码面板与文件流式生成

- **CodePanel（`src/components/panel/CodePanel.tsx`）**：深色代码查看与编辑区（面板底色 `#1e1e1e`，标签栏 `#252526`，细滚动条 `.scroll-dark`），由左侧文件目录树与右侧「标签页 + 预览区」组成；文件标签提供「编辑」模式（`CodeEditor` 行号 textarea，Ctrl/Cmd+S 保存、取消、未保存提示），保存走 `onSaveContent` 生成 `user` 版本并同步更新文件内容。顶部标签页：文件图标 + 文件名 + `×` 关闭（活动标签顶部 2px 蓝线 `#3b82f6`；`streaming` 时带旋转图标）。工具行：语言、`#` 行数、「复制」与「下载」（`aria-label` 分别为「复制文件内容」「下载当前文件」）、关闭面板（`aria-label="关闭代码面板"`）。面包屑显示路径，右侧为「正在生成…」徽标或「N 行」；Markdown 文件提供「源码 / 预览」切换（`aria-pressed`），预览用 `markdown-to-jsx` 配合深色排版覆盖。
- **文件目录树（`src/components/panel/FileTree.tsx` + `src/lib/fileTree.ts`，`data-testid="file-tree"`）**：代码面板左侧 196px 深色栏（`#181818`，右侧细线分隔），按会话全部产出文件的 `path` 构建树形结构（文件夹在前、按名称排序；`docs/调研报告.md`、`docs/协作方案说明.md`、`docs/评审报告.md`、`rust-backend/src/models.rs` 等按目录展示）。顶部搜索框（`aria-label="搜索文件"`，按文件名 / 路径过滤，匹配文件夹时保留全部子项）。文件夹行含展开/收起箭头（`ChevronRight`/`ChevronDown`）、文件夹图标（`Folder`/`FolderOpen`）与 `aria-expanded`，点击切换展开状态（默认展开）。文件行按语言显示图标（Markdown / JSON / Shell / 代码），点击调用 `onOpenFile` 打开或聚焦到对应标签页；当前活动文件以深蓝底色 `#2d4686` + 白色文字高亮（`aria-current="true"`），流式生成中的文件在行尾显示旋转指示。会话页把全部产出文件传入 `CodePanel.files`，未传时树由已打开的文件标签推导；工具 / 步骤详情标签不进入目录树。
- **语法高亮（`src/lib/highlight.ts`）**：覆盖 Rust、TypeScript / JavaScript（含 JSX）、JSON、Markdown、HTML、CSS、Python、Shell、SQL、TOML、YAML（未知语言回退 TypeScript 关键字）；`languageLabel` 提供面包屑中的语言标签。Rust / TS / JS / Java / Go / C / C++ 支持 `//` 与 `/* */` 注释、关键字、类型、字符串、数字；Python 支持 `#` 注释、装饰器 `@`、三引号字符串；Shell 支持 `#` 注释、关键字、`$VAR` / `${VAR}` 变量与 `--flag` 参数；CSS 支持选择器、属性、`@media` 等 at-rule、十六进制颜色与关键字；HTML 支持标签名、属性名、属性值字符串、注释与 `<!DOCTYPE>`；TOML 支持 `[table]` 与键名；YAML 支持键名。
- **格式化与显示控制**：工具行提供「格式化代码」按钮（`aria-label="格式化代码"`，`Wand2`，`aria-pressed`，仅对 `canFormat` 语言显示）与「自动换行」开关（`aria-label="自动换行"`，`WrapText`，`aria-pressed`，`data-wrap="on|off"`）。格式化由 `src/lib/formatter.ts` 实现：JSON 美化（`JSON.stringify(…, null, 2)`，非法 JSON 仅整理空白）、Markdown 标题规范化与空行整理、Rust / TS / JS / Java / Go / C / C++ / CSS / SQL 按 `{}` 层级缩进（忽略字符串与注释内的括号）、HTML 标签嵌套缩进（void 标签与同行闭合标签不增加层级）、Python Tab 转 4 空格并去行尾空白、Shell / TOML / YAML 去行尾空白并压缩连续空行。格式化后的内容仅用于预览显示（`data-formatted="true"`），复制 / 下载 / 行数统计随之更新，再次点击恢复原文；文件内容流式更新时自动取消格式化快照；切换标签时重置视图与格式化状态。等宽字体 `font-mono-num`、行号列（`data-line-number`）与行宽由容器滚动控制。
- **行号与语法高亮**：正文逐行渲染，行号列右对齐（`data-line-number`，色 `#6e7681`），每行由 `src/lib/highlight.ts` 的 `tokenizeLine(line, language)` 拆分为 token；支持 rust / sql / ts / json / toml / yaml / css / markdown / html。配色（VS Code Dark+）：plain `#D4D4D4`、comment `#6A9955`、string `#CE9178`、keyword `#569CD6`、type `#4EC9B0`、number `#B5CEA8`、property `#9CDCFE`、punctuation `#808080`、heading `#DCDCAA`、meta `#C586C0`。不做整文件解析，纯逐行轻量着色，流式追加时无需重排全文。
- **入口**：文件面板每条文件下的「在代码面板打开」（`FileList.onOpenFile`）；工具调用卡片点击或展开面板底部「在代码面板查看 →」（`ToolCallList.onOpenTool`，生成一条「工具」标签：注释头 + 入参 + 结果）；步骤条标题点击（`ProcessRail.onOpenStep`，生成一条「步骤」标签：`# 步骤详情` + 关联消息）。
- **数据流**：子 Agent 产出文件时按 `file_created(status=streaming, content="")` → `editor_open` → `file_delta` × N → `file_update(status=done, 完整 content)` 推送；`applyEngineEvent` 对 `file_delta` 追加内容并按 `TextEncoder` 重算 `size_bytes`，`file_created` 为 upsert；`session_done` / `interrupt_session` 把仍为 `streaming` 的文件归一为 `done`。AG-UI 适配层以 `CUSTOM` 事件同名透传（`file_created` / `file_delta` / `file_update` / `editor_open`，`value` 键为 camelCase：`fileId`、`sessionId`）。
- **产出文件**：演示模式固定为 4 个——调研 Agent → `docs/调研报告.md`（依据用户需求动态生成：调研背景、目标用户与核心场景、约束与风险、关键发现、结论与建议）；写作 Agent → `docs/协作方案说明.md`；编码 Agent → `rust-backend/src/models.rs`（`api-contract.rs` 标签）；评审 Agent → `docs/评审报告.md`（核对项表格、待改进项、复检结果）。真实模型模式下，4 个交付文件的路径与语言由模型生成的任务计划决定（例如 Python 需求生成 `scripts/sales_stats.py`，语言推断为 `python`），文件正文也由对应角色模型产出。
- **Streaming 表现**：`content` 为空且 `streaming` 时显示「正在写入文件…」；随后每收到 `file_delta` 即增长并自动滚动到底部（`.scroll-dark` 容器）。文件面板中该文件行同时显示「正在生成…」。
- **编辑器状态**：`WorkspaceState.editor`（`{ session_id, active_file_id, tabs }`）记录当前打开的文件标签，随工作区持久化；刷新或重新进入会话时保留（`normalize` 把 `editor` 归一为 `null` 或原对象）。工具/步骤详情标签属于页面内临时状态，不持久化。
- **布局**：桌面宽屏（≥ `lg`）代码面板为右侧 46% 栏（`min-w-[400px]`、`max-w-[720px]`，左侧黑色细分隔线），内部左侧 196px 目录树 + 右侧预览区（面包屑 / 工具行 / 编辑区）；打开时右侧信息面板让位（仅在 `2xl` 显示）；小于 `lg` 时为 `fixed inset-0 z-50` 全屏浮层（目录树与预览并排）。关闭全部标签或点击关闭按钮即收起。

## 运行面板与终端

把会话产物从「可查看」推进到「可运行」：代码面板提供「运行」入口，会话主列底部新增停靠式「运行输出 / 终端」面板（`SandboxDock`），默认使用本地 mock 运行流与 mock 终端保证 Preview 完整可用，配置 `VITE_AGUI_ENDPOINT`（或 `/api/config` 的 `AGUI_ENDPOINT`）后改走远端 `/api/sessions/{id}/run`、`/api/sessions/{id}/terminal`（SSE，AG-UI `CUSTOM` 帧）。

- **运行参数 / 完整命令（`RunPanel.tsx` + `SessionPage.tsx`）**：运行面板顶部提供设置栏（`data-testid="run-command-bar"`）：模式切换「参数」（`aria-pressed`，在目标文件默认命令后追加 `args`：`${defaultRunCommand(file)} ${args}`）与「完整命令」（切换时若为空则预填默认命令，可整体改写）；输入框 `aria-label="运行参数"` / `"完整运行命令"`，回车或点击「按当前设置运行」触发 `runFile(targetFile, composeRunCommand(...))`，运行中禁用；命令超过 400 字符或完整命令为空时不提交并 toast 提示。参数 / 命令状态由 `SessionPage` 持有（切换终端页签不丢失），切换运行其他文件时重置；「重新运行」沿用上次运行保存的完整命令。
- **运行入口（`CodePanel.tsx`）**：顶部工具行在「复制」前新增蓝色「运行」按钮（`aria-label="运行当前文件"`，`Play` 图标，`runBusy` 或文件 `streaming` 时禁用）。只对文件类标签（`kind` 为 `file` 或未设置）生效，工具/步骤详情标签不显示。点击后打开底部停靠区并切到「运行输出」标签，流式显示本次运行。
- **SandboxDock（`src/components/panel/SandboxDock.tsx`）**：位于会话主列标题栏与输入区之间，打开时占据两者之间的**全部区域**（`flex-1 min-h-0` 填满剩余高度，`data-dock-layout="fill"`），不再使用固定 `52vh` 高度；`ChatTimeline` 容器同时以 `hidden` 让位（保持挂载以保留滚动位置），收起停靠区后时间线恢复显示。1720×1040 视口下停靠区约高 570px（约视口高度 55%），输出区随高度自适应并自动滚底。深色底 `#1e1e1e`、顶部分隔线 `border-t border-black/60`。`role="tablist"` 两个标签：`运行输出`（带历史运行次数与运行中蓝点）与 `终端`；右侧为全屏切换按钮（`aria-label` 在「全屏显示」/「退出全屏」间切换，`Maximize2`/`Minimize2` 图标，`aria-pressed`）与 `aria-label="收起运行与终端面板"` 关闭按钮（全屏时点击关闭会同时退出全屏并收起）。页头新增「终端」开关按钮（`aria-label="打开终端"`，`aria-pressed`，与「导出」并排），再次点击收起。
- **全屏模式**：`SandboxDock` 接受 `fullscreen` / `onToggleFullscreen`（状态由 `SessionPage` 的 `dockFullscreen` 持有，`data-fullscreen` 标记）。全屏时停靠区以 `fixed inset-0 z-[60]` 铺满整个内容区域（终端输出区随高度自适应并自动滚底），终端标题栏显示「全屏模式 · 按 Esc 退出」提示，输入框自动聚焦（`TerminalPanel` 在 `fullscreen` 变为 true 时 focus）。按 `Esc` 仅退出全屏、不关闭停靠区；`SessionPage` 在 `dockFullscreen` 为 true 时监听 `keydown` 处理。
- **RunPanel（`src/components/panel/RunPanel.tsx`，`data-testid="run-panel"`）**：头部「运行输出」+ 文件名 + 状态徽标（`data-testid="run-status"`：`运行中…` 旋转 / `运行成功 · 退出码 0` / `运行失败 · 退出码 1`）+ sandbox 徽标（`data-testid="run-sandbox"`：`Podman 容器 · atoms-sbx-<id>`，模拟回退时显示 `模拟运行（未检测到 podman / docker）`），右侧「重新运行」（`aria-label="重新运行"`）与关闭（`aria-label="关闭运行面板"`）。命令行以 `$ <command>` 单行展示，输出区（`data-testid="run-output"`）等宽字体渲染 stdout/stderr 文本并自动滚底；无输出时按 busy / 未运行显示提示。
- **TerminalPanel（`src/components/panel/TerminalPanel.tsx`，`data-testid="terminal-panel"`）**：头部「终端」+ 运行时徽标（`data-testid="terminal-runtime"`）+（全屏时）「全屏模式 · 按 Esc 退出」提示 +「清屏」（`aria-label="清屏"`，清空当前持久化的终端行）+ 关闭（`aria-label="关闭终端"`）。输出区（`data-testid="terminal-output"`）按行着色：输入 `$ cmd` 蓝色（`input`）、stdout 亮灰、stderr 红色、system 灰色斜体；行尾在流式接收时显示光标。底部命令表单：`$` 前缀 + 输入框（`aria-label="终端命令输入"`，busy 时占位「命令执行中…」，全屏下字号 `13px` 并自动聚焦）+「执行」按钮（`aria-label="执行命令"`，空输入或 busy 时禁用，回车提交）。
- **终端历史与补全（`src/lib/terminalHistory.ts`）**：历史命令由持久化终端行中的 `input` 行（`$ <命令>`）推导（`historyFromLines`，去尾换行、丢弃连续重复、保留最近 50 条），刷新/清屏语义随之保持一致而无需新增存储键；输入框内 `↑` 进入/回看更早命令、`↓` 前进并在越过最新一条时恢复原草稿（`stepHistory`，随输入编辑重置游标）。建议条（`data-testid="terminal-suggestions"`，`role="listbox"`、`aria-label="命令建议"`）在输入命令前缀（`ls`、`cat`、`pwd`、`whoami`、`uname`、`echo`、`head`、`wc`、`rustc`、`cargo`、`help`）时为命令补全，在 `cat` / `head` / `wc` 后带空格时为会话文件名/路径补全；`Tab` 填入首条建议，点击建议条填入并聚焦输入框，busy（命令执行中）时不显示建议；与全屏、`Esc` 退出全屏、清屏、关闭互不干扰。
- **事件与数据流**：新增 `EngineEvent`：`run_started {run}`、`run_output {run_id, stream, delta}`、`run_finished {run}`、`terminal_output {session_id, stream, delta}`、`terminal_done {session_id, command, exit_code}`；AG-UI 适配层同名 `CUSTOM`（value 键 camelCase：`runId`、`sessionId`、`exitCode`），`AgUiDecoder` 与 `MockAgUiEncoder` 同步支持。`WorkspaceState` 新增 `runs?: RunRecord[]`（按 id upsert，保留最近 30 条）与 `terminal?: TerminalLine[]`（同一 stream 的连续增量合并为一行，保留最近 400 行）；删除会话/项目时同步清理。
- **mock 运行（`src/lib/sandboxClient.ts`）**：`runArtifact` 在无端点时调用 `runArtifactMock`——先发 `run_started`（`runtime: 'podman'`、`container_id: atoms-sbx-<session 尾段>`），再按产物类型生成输出并分块流式发送 `run_output`：`.rs` 产出 `Compiling / Finished / Running` 与 `pub struct <名>` 字段数摘要，`.md` 产出 `wc -l` 行数与前 12 行，含 `fail` 或 `compile_error!` 时返回 `failed` 并输出编译错误，最后发 `run_finished`（状态、退出码、`finished_at`）。`defaultRunCommand(file)` 与后端 `sandbox::default_command_for` 推导一致。
- **mock 终端**：`runTerminalCommand` 支持 `pwd`（`/workspace`）、`ls`（`docs/` 与全部产物路径）、`whoami`、`uname`、`echo`、`cat`、`head`、`wc`、`rustc`、`cargo`、`help`，未知命令返回 `sh: 1: <cmd>: not found` 且退出码 `127`；输出分块经 `terminal_output` 流式发送，结束发 `terminal_done`。提交命令前先写入一行 `input` 流 `$ <command>`。远端返回 `400` 时把后端中文错误消息作为 stderr 输出并以退出码 1 结束。
- **远端对接**：`runArtifact` / `runTerminalCommand` 从 `getAgUiEndpoint()` 去掉 `/ag-ui` 后缀得到 API 基址，分别 `POST /sessions/{id}/run`（`{file_id, command}`）与 `POST /sessions/{id}/terminal`（`{command}`），SSE 经 `parseSse` + `AgUiDecoder` 解码；请求异常且已收到 `run_started` 时补发 `run_finished(failed)`，未输出任何事件即失败时回退 mock 并触发回退提示条；HTTP 400 白名单拒绝按 stderr + 退出码 1 呈现；404 / 409 视为业务错误（`RemoteHttpError`），经 `onRemoteRejected` 提示后 404 继续 mock、409 直接结束，不触发回退提示条。
- **持久化与刷新恢复**：`runs` 与 `terminal` 随工作区写入 `localStorage`；`store.normalize` 把刷新时仍为 `running` 的运行归一为 `failed`（`exit_code: 130` 并补 `finished_at`），终端行 `open: true` 归一为 `false`，刷新后输出与状态保留。终端行带 `session_id`，按会话隔离显示。
- **可访问性**：所有图标按钮与输入框带 `aria-label`，标签使用 `role="tab"` / `aria-selected`，运行状态与终端输出以文本 + 颜色双重表达。

## 会话导出（`src/lib/sessionExport.ts`）

把会话消息、任务清单、过程步骤、运行记录与产出文件导出为可归档的文件（纯前端，本地生成，无后端依赖）。

- **入口**：会话页头「导出」按钮（`aria-label="导出会话"`，`sm` 以上显示，带 `ChevronDown` 指示）改为 Radix `DropdownMenu`，含「导出为 Markdown」与「导出为 JSON」两项；点击后在浏览器内生成文件并触发下载，同时弹出 toast（成功显示文件名与内容说明，失败提示当前环境不支持下载）。原 `COMING_SOON.export` 占位条目已移除（`SessionPage` 不再调用 `openComingSoon('export')`）。
- **Markdown（`buildSessionMarkdown`）**：`# 标题` + 项目/状态/ID/创建与导出时间/统计；`## 任务清单`（表格：# / 任务 / 负责 / 状态 / 结果，`|` 转义）；`## 产出文件`（每个文件：路径、名称、产出 Agent 与大小、状态、摘要、按语言标注的代码块；内容包含 ``` 时自动使用更长的 fence，见 `fenceFor`）；`## 过程步骤`；有运行记录时追加 `## 运行记录`；`## 会话记录` 按 `seq` 输出每条消息（用户/系统/Agent·类型·时间，子任务回复以 `>` 引用缩进，提问卡片含选项勾选与选择结果，指派卡片含 `A → B`、任务与状态，工具调用含动作、目标、状态、说明与结果）。
- **JSON（`buildSessionJson`）**：`{ version: 1, exported_at, session, project, messages, tasks, files, steps, runs }`，集合按 `seq` / 创建时间排序，2 空格缩进。
- **文件名（`sessionExportFilename`）**：取会话标题，去除 `\\ / : * ? " < > |` 与控制字符，合并空白，截断至 60 字符并去掉末尾 `.`/空格；空标题回退「会话记录」；扩展名 `.md` / `.json`。
- **下载（`downloadText`）**：`Blob` → `URL.createObjectURL` → 隐藏 `<a download>` 点击 → 1 秒后 `revokeObjectURL`；环境不支持时返回 `false`，由调用方给出错误 toast。
- **测试**：`tests/unit/sessionExport.test.ts` 覆盖 Markdown/JSON 内容与排序、空会话与运行记录、嵌套 fence、文件名清洗/截断与下载流程；`tests/integration/sessionPage.test.tsx` 覆盖导出菜单的两种格式下载与文件内容；`tests/e2e/app.spec.ts` 校验真实浏览器下载的建议文件名与内容。
