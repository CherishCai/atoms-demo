# Atoms 多智能体工作台

输入一句需求，主控 Agent（Mike）把任务拆解并分派给调研 / 写作 / 编码 / 评审子 Agent，流式产出任务计划、设计文档与可运行代码（如 Python 需求生成 `.py`），在浏览器内直接看代码、调参数，并在容器沙箱里真实运行。支持接入任意 OpenAI 兼容大模型与原生 Tools 调用；前端构建产物可由后端直接托管，单服务即可同时提供页面与 API。

![多智能体协作会话](docs/assets/screenshots/01-collaboration.jpg)

*交互式提问确认方向后，主控拆解 4 个子任务并驱动子 Agent 协作；右侧实时同步过程步骤、任务、文件与协作进度。*

| 模块 | 技术栈 | 位置 |
|------|--------|------|
| 前端 | React 19 + Vite 8 + TypeScript + Tailwind 4 + React Router 7 + shadcn/ui | `app/frontend/` |
| 后端 | Rust edition 2024，adk-rust 3.1 + axum 0.8 + sqlx 0.9 / SQLite + AG-UI 1.0 | `rust-backend/` |
| 文档 | 功能详解、验收指南、评审记录、截图 | `docs/` |

## 核心功能

### 1. 多智能体协作与交互式提问

- **主控 + 4 个子 Agent**：主控 Mike 负责理解需求、拆解任务、分派给调研 / 写作 / 编码 / 评审子 Agent 并汇总结果，全程以 AG-UI 事件流实时推送到时间线。
- **首轮子 Agent 并行执行**：调研 / 写作 / 编码等互不依赖（且交付路径不冲突）的首轮任务按 `MAX_PARALLEL_SUBAGENTS`（默认 `4`，范围 `1..=8`，`1` 为串行）有界并发执行，真实模型与演示模式均并行流式回传，多消息事件交错但按 `message_id` 严格归属；任务 / 消息 / 文件版本写入与事件广播并发安全，消息先按计划顺序创建以保证最终排序稳定，交付文件按计划顺序创建、并行写入；无交付或与更早任务共享交付路径的任务保留顺序执行，取消时并行任务立即中止且不标记 `done`。README 下方配置说明与 [docs/FEATURES.md](docs/FEATURES.md) 记录行为边界。
- **可编辑 Agent 系统提示词**：在连接设置页「Agent 系统提示词」区块可修改主控调度 / 调研 / 写作 / 编码 / 评审 5 个角色的系统提示词，持久化到后端 SQLite，支持逐角色保存与恢复默认，真实模型模式后续模型调用立即生效（接口见 `/api/settings/agent-prompts`）。
- **提问卡片**：主控在关键节点发出单选 / 多选 / 自定义输入 / 全部跳过的追问卡片（60 秒倒计时）；远端模式下编排会真实等待用户作答（`POST /api/messages/{id}/answer`），用户选择直接影响初版方向与是否执行修复复检轮。真实模型模式首轮两处固定提问改由主控按需调用 `AskUserQuestion` 发出多问题卡片（1–4 题），演示模式保留固定模板。
- **协作可视化**：每个 Agent 输出框按时间顺序交错渲染「思考过程（可折叠）→ 消息 → 工具调用卡片」，嵌套子任务回复、活动步骤折叠、指派卡片（待接手 / 已接手 / 已完成 / 已取消）与右侧任务 / 文件 / 步骤面板。
- **项目与会话**：项目切换、项目规范配置（创建 / 编辑项目可填写纯文本规范，保存时 trim 且最多 8000 字符，项目页展示摘要与「编辑规范」入口；真实模型编排自动追加 `【项目规范】` 到各角色系统提示词）、会话历史、全局搜索（侧栏检索跨会话消息与工作区文件正文，后端使用 SQLite FTS5 trigram 索引、短查询回退 LIKE，本地演示模式同样可用；展示命中片段并跳转会话）、会话分叉（页头复制当前会话或从快照抽屉按快照文件分叉，副本标题追加 ` (副本)`，不复制附件 / 运行记录 / 摘要 / 快照 / 审批策略，分叉归一化在途状态并重映射任务 / 消息引用）、继续协作（存在未完成任务 / 步骤且非运行时页头入口，构造列出未完成任务的追问继续推进）、标题自动生成（首条消息 > 10 个词时模型总结为 20 秒超时、单次尝试，超时 / 失败回退本地规则）、消息复制 / 重新发送与消息队列；未知前端路由显示应用壳内 404 页面并可返回首页，中文输入法组合期间 Enter 不会误提交项目创建 / 重命名；完整能力见 [docs/FEATURES.md](docs/FEATURES.md)。
- **附件上传**：首页与会话页输入框支持 `<input type="file" multiple>` 多选附件，展示名称 / 大小 / 上传中 / 失败状态 chips（可重试或移除；上传中 / 失败时禁用发送）。远端模式选择后立即上传（首页首条消息在创建会话后、启动运行前上传；失败回滚会话并保留待发送文件供重试），发送时把附件 id 与消息一起提交（AG-UI `forwardedProps.attachmentIds` / 旧版 stream `attachment_ids`），后端绑定到该用户消息并内嵌到消息响应；文本类附件物化到会话工作区 `uploads/<安全唯一文件名>`（重名追加 `-2`、`-3`，可由 Agent 工具读写、代码面板查看、沙箱 `/workspace` 使用、工作区快照回退），DOCX（读取 `word/document.xml` 剥标签、段落换行并解码 XML 实体）与 PDF（`pdf-extract` 抽取文本层）自动抽取文本并物化为 `uploads/<原文件名>.extracted.txt`（在 blocking 线程池异步执行并限制 10 秒超时与 32 MiB PDF 输入上限；截断至 50 万字符；扫描版 / 纯图片 PDF 与解析失败仅保存字节并告警，不阻塞上传；删除未修改附件时同步回收抽取副本），二进制 / 图片仅保存字节并保留下载（前端通过 `Authorization` 头 fetch blob 下载，令牌不出现在 URL），HTML / SVG / XML 等危险 MIME 下载强制 `application/octet-stream` + `Content-Disposition: attachment` + CSP `sandbox`，不内联渲染；附件清单（文件名、大小、类型、工作区路径）会注入真实模型首轮与多轮追问上下文。本地 mock / 离线模式保留附件元数据并随消息持久化在时间线展示。默认限制：单文件 10 MiB、单会话 20 个 / 总计 50 MiB（`ATTACHMENT_*` 环境变量可调），空文件与非法文件名会被清洗 / 拒绝。接口见 [rust-backend/docs/API.md](rust-backend/docs/API.md)。

### 2. 真实大模型：任务计划与动态产物

- 设置 `LLM_ENABLED=true` 后，后端通过 adk-rust 的 `OpenAICompatible` 客户端调用任意 OpenAI 兼容服务（OpenAI、DeepSeek、通义千问、vLLM、Ollama 等）。
- **真·模型生成产物（多文件 + 首轮工具调用）**：主控模型输出 JSON 任务计划（每个任务 1–5 个 `deliverables`，兼容旧 `deliverable` 单文件格式），决定各交付文件的路径与语言；首轮调研 / 写作 / 编码 / 评审由角色模型通过会话工具（`write_file` / `edit_file` / `run_command` 等）直接写入工作区并可运行验证，支持多文件项目；模型未写出计划文件时回退单文件生成与占位内容，修复复检轮通过工具把修改写回已有产物并记录新版本（复检轮同样可读取 / 验证最新文件）。
- **按角色模型路由**：`LLM_MODEL_LEAD` / `LLM_MODEL_RESEARCH` / `LLM_MODEL_WRITER` / `LLM_MODEL_CODER` / `LLM_MODEL_REVIEWER` 可分别覆盖各角色模型名（留空 / 未设置回退 `LLM_MODEL`）；任务规划与会话标题使用主模型，澄清 / 评审后决策 / 汇总 / 追问主控 / 对话摘要使用 lead 模型，首轮各角色阶段、交付文件生成、修复复检与角色历史摘要使用对应角色模型。
- **模型用量统计**：会话页头展示当前会话用量 chip（`GET /api/sessions/{id}/usage`），设置页「模型用量统计」展示全局总 Token / 调用次数 / 费用估算、按角色 / 模型明细与会话 Top（`GET /api/usage`，迁移 `0018`）；可配置 `LLM_BUDGET_TOKENS` / `LLM_BUDGET_COST_USD` 全局预算阈值（仅真实模型模式生效），超限后新运行返回 429（统一错误信封；预算状态通过 `/api/usage` 的 `budget` 字段与 `/api/metrics` 的预算指标查看）；真实模型调用返回 `usage_metadata` 时逐次落库 `llm_usage`（角色含 `lead` / `research` / `writer` / `coder` / `reviewer` 与内部阶段 `planner` / `title` / `summary`，随会话删除级联清理）。
- **各角色独立历史上下文与长会话治理**：每个角色模型的请求都注入该角色自身的历史工作轨迹（历次任务、回复、工具调用摘要、产出文件与原始需求；总长 ≤4000 字、最近窗口任务数与配置 `CONTEXT_RECENT_TASK_LIMIT` 一致，子 Agent 之间互不可见）。历史内容超过 `CONTEXT_SUMMARY_TRIGGER_CHARS`（默认 6000）时，系统滚动生成会话 / 角色摘要并落库 `session_summaries`，后续上下文按「早期摘要 + 最近窗口」组合，模型失败时回退本地摘要不中断流程；已产出文件按相关性 Top-K 检索注入并遵守摘录与总字符预算。
- **联动适配**：工具调用目标与默认运行命令随产物语言切换（`.py` → `python3 ...`，`.rs` → `rustc ...`）。
- **失败分级回退**：计划 / 单文件 / 对话阶段失败分别回退演示计划、注释占位内容与演示文案，并发送 `warning`；仅致命错误发送终止性 `error` 并回收会话状态。

### 3. 真实模型 Tools 工具调用

首轮各角色（调研 / 写作 / 编码 / 评审）、修复复检轮、复检、多轮追问与追问分派子 Agent 通过 OpenAI 兼容 Function Calling 向模型提供 6 个会话工具，模型可自主读写/局部编辑工作区文件并在沙箱中执行命令验证（会话「命令执行审批」为 `ask` 时 `run_command` 执行前需用户批准，见第 5 节）；主控追问另可调用 `dispatch_agent`（按需分派子 Agent，每次追问最多 3 次，子 Agent 仅具备 6 个会话工具）与 `AskUserQuestion`（按需发多问题卡片，每次工具循环最多 2 次，评审后决策循环最多 1 次）：

| 工具 | 作用 |
|------|------|
| `list_files` | 列出工作区文件（路径、语言、大小、摘要） |
| `search_files` | 在文件内容中按关键字检索（大小写不敏感），返回 path:行号:内容（可按 max_results 限制条数） |
| `read_file` | 读取文件内容 |
| `write_file` | 创建或覆盖文件（路径清洗，落库并刷新代码面板） |
| `edit_file` | 对已有文件做精确片段替换（默认要求唯一匹配，支持 `replace_all`，更新版本并刷新代码面板） |
| `run_command` | 在会话沙箱容器 `/workspace` 执行命令（终端白名单限制，输出与退出码回传模型；命令执行审批 `ask` 模式下执行前需用户批准） |
| `dispatch_agent` | 仅主控追问可用：把任务分派给指定子 Agent（建任务 / 指派卡片 / 嵌套子 Agent 消息，结果回填主控） |
| `AskUserQuestion` | 仅主控可用：发布 1–4 题多问题卡片并等待作答（不渲染工具卡片） |

- 每次会话工具调用以真实工具卡片（动作 / 目标 / 入参 / 结果 / 状态）实时展示，结果以 `FunctionResponse` 回传模型继续推理。
- **上限与终止保证**：单轮最多 **256 轮模型调用 / 256 次工具调用**；达到上限立即停止，发送 `warning`（「工具调用已终止：…」）并在回复末尾追加引用块说明原因，前端以专属 toast 提示，随后正常发出 `message_end` / `session_done`，不会无限循环或让页面一直等待。

![真实模型 Tools 工具调用](docs/assets/screenshots/03-tool-calling.jpg)

*真实模型在追问中依次调用 `list_files` → `run_command` → `read_file`，工具卡片展示入参与真实输出。*

### 4. 多轮追问与上下文续聊

- 同一会话再次发送消息时，主控结合历史对话（含提问卡片问答摘要）、已产出文件摘要与任务列表回复，**不重跑**提问 / 拆解流程，不新增过程步骤；真实模型模式可按需通过 `dispatch_agent` 分派子 Agent（新增任务 / 指派卡片 / 嵌套子 Agent 消息，主控汇总消息在最后创建）或 `AskUserQuestion` 提问；演示模式按关键词路由（`coder → reviewer → research → writer`）命中时走分派流程，未命中直接回复。
- 真实模型可在追问中调用工具修改文件并在沙箱运行验证；被中断的旧轮次「已中断」提示会在后续轮次完成回复后自动隐藏。

![多轮追问与上下文续聊](docs/assets/screenshots/04-follow-up.jpg)

*多轮追问：主控基于既有工作区产物直接确认可运行状态，代码面板展示完整的 `app/`、`docs/`、`rust/`、`scripts/` 目录树。*

### 5. 容器沙箱：代码面板、运行参数、终端与预览

- **代码面板**：目录树搜索、基于 CodeMirror 6 的源码 / Diff 视图（行号、多语言语法高亮 Rust / TS / JS / JSON / Markdown / HTML / CSS / Python / Shell / SQL / TOML / YAML、括号匹配、代码折叠、搜索替换、多光标、原生撤销 / 重做栈）、格式化、自动换行、复制 / 下载、Markdown 源码 / 预览切换、流式写入自动滚动；**文件管理**支持新建文件（相对路径 + 可选初始内容）、重命名 / 移动（仅更新名称 / 路径 / 语言，不改正文与版本历史，冲突返回 409）与确认删除（`POST /api/sessions/{id}/files`、`POST /api/files/{id}/rename`、`DELETE /api/files/{id}`，流式文件禁用，未保存草稿先确认）；支持**手动编辑保存**（「编辑」按钮或 Ctrl/Cmd+S，保存追加 `user` 版本快照），**历史版本**抽屉支持版本列表、Unified Diff 对比当前内容与确认回滚（回滚追加新版本，不丢失历史）。
- **会话级工作区快照（checkpoint）**：每轮协作开始前自动保存完整工作区快照，也可在会话页「快照」抽屉手动创建、查看文件清单、跨快照对比（文件统计与按行差异）、恢复或删除。恢复会还原快照内文件（更新或新建并追加 `restore` 版本，历史版本保留）；快照之后新增的文件默认被移除（软删除，版本历史仍可查，可在确认框取消勾选保留）。默认保留最近 20 个自动快照、单会话最多 50 个快照。
- **Agent 写文件前审批（ask 模式）**：会话页与首页输入框底部操作栏可切换写文件审批策略（默认 `auto` 自动应用；`ask` 下模型通过 `write_file` / `edit_file` 写文件前先展示路径、变更类型与统一 Diff，由用户批准或填写原因拒绝，覆盖首轮工具循环、修复复检、多轮追问与 `dispatch_agent` 子 Agent）。待审批状态跨刷新重连可恢复，超时 / 取消 / 中断自动收束，审批记录可审计（设置页提供跨会话「写文件 / 命令执行审批记录」面板，可按状态筛选）；写前审批开启时，模型未调用工具触发的单文件生成回退会被跳过并发出 warning，不绕过审批落库。
- **Agent 命令执行前审批（ask 模式）**：会话页输入框底部操作栏提供「命令执行审批」切换（`GET/PUT /api/sessions/{id}/exec-policy`，默认 `auto` 直接执行；`ask` 下模型 `run_command` 先做终端白名单校验，再展示待执行命令代码块由用户批准或填写原因拒绝，覆盖首轮工具循环、修复复检、多轮追问与 `dispatch_agent` 子 Agent，批准后走原沙箱 / 后台任务闸门 / 白名单流程，拒绝 / 超时返回原因给模型且不执行）。命令审批复用写文件审批记录表、`write_approval_update` 事件与 `POST /api/approvals/{id}`（`change_type=command`、`path=command`），审计面板展示「执行命令」类型；用户主动发起的运行 / 终端不受影响。
- **文件正文懒加载与草稿保护**：远端会话首屏只拉取文件元数据（`GET /api/sessions/{id}/files?meta=1`，`content` 为空、保留 `size_bytes` 等元数据），打开文件时再按需读取正文（`GET /api/files/{id}`），导出前自动加载当前会话尚未加载的文件正文；未保存草稿在关闭 / 切换标签 / 外部更新 / 进入流式或只读状态 / 站内导航与离开页面时确认保护，外部更新会显示冲突横幅，可重新加载最新内容或确认覆盖保存（只读 / 流式状态禁用 Ctrl/Cmd+S 保存）。
- **运行输出并入终端**：底部停靠区只保留「终端 / 预览」两个页签；点击「运行当前文件」后终端自动打开，命令、stdout / stderr 与退出码摘要都写入终端会话记录。终端顶部提供「参数 / 完整命令」设置栏（追加参数或整体覆盖默认命令）与运行状态、重新运行入口，需要传参的脚本（如 `python3 'scripts/sales_stats.py' data/sales.csv --top 10`）可直接运行。
- **容器沙箱**：后端封装 podman / docker CLI 创建单会话容器，产物挂载 `/workspace`，默认 `--network none` 无网络并施加内存 / CPU / 进程限制（设置 `SANDBOX_NETWORK_ENABLED=true` 可开放运行时默认网络的出站请求）；默认镜像 `rust:1-bookworm` 自带 Python 3.11 与 rustc / cargo；识别为前端需求的会话（首条用户消息命中前端关键词，如 React / Vue / 页面 / 界面 / Node 等）自动改用 `SANDBOX_IMAGE_NODE`（默认 `node:24-bookworm`），其余使用默认镜像；Node 镜像不可用时回退默认镜像；仅 `SANDBOX_ENABLED=false` 或启动时未检测到可用运行时（podman / docker 均不可用或 `SANDBOX_RUNTIME=none`）时使用模拟运行，已启用真实运行时但容器准备 / 启动或执行失败会显式报错而非模拟成功。
- **应用预览（路线 A 静态托管）**：页头 / 停靠区「预览」入口对会话产物做沙箱隔离 iframe 预览（响应带 CSP `sandbox` 指令以 opaque origin 运行，并注入内存版 localStorage 兜底）——React / JSX 组件套用内置 Vite + React 18 模板，含 `package.json` build 脚本的完整 Vite 多文件项目按自身配置构建（类型检查失败时回退 `vite build`），在启用默认网络的会话容器内执行 `npm install --prefer-offline` 与构建（保留会话 `node_modules` 与 npm 缓存，首次约 1~2 分钟、二次约十余秒），静态 HTML 产物直接复制托管；预览容器会显式清空 Podman / 系统注入的代理变量，并使用受限重试与请求超时的 npm 参数，避免失效代理拖满 240 秒；会话中文件与目录路径冲突（如同时存在 `.tmp` 与 `.tmp/x`）时跳过冲突文件；构建产物由 `/api/sessions/{id}/preview/` 同源提供，支持刷新、新窗口打开、重新构建、停止清理与构建日志；宿主机 npm 缓存根目录（`SANDBOX_NPM_CACHE_DIR`，默认 `data/npm-cache`）按会话子目录挂载到容器 `/npm-cache`，在避免跨会话缓存污染的前提下复用缓存；预览构建结束后立即销毁临时联网容器。
- **终端**：全屏（Esc 退出）、清屏、命令历史（↑ / ↓）、命令与文件补全（Tab / 点击建议）；运行与终端共用同一套命令白名单，按 shell 语义解析引号、转义、管道与重定向，支持 `env` 嵌套命令校验、阻止命令替换与危险环境变量，并仅在通过 `rustc -o /tmp/app` 构建后放行默认产物执行。

![运行参数与沙箱运行](docs/assets/screenshots/02-run-args-sandbox.jpg)

*终端顶部运行栏追加参数 `--data a.json record -a 1 -c 餐饮 -d 2024-05-01`，在 Podman 容器内运行 `app/mini_ledger.py` 并退出码 0。*

![沙箱终端全屏](docs/assets/screenshots/05-sandbox-terminal.jpg)

*沙箱终端：在 Podman 容器（`rust:1-bookworm`）内离线编译 Rust cdylib，并由 Python 通过 ctypes 调用完成自测。*

### 6. 可控与可靠

- **中断与状态回收**：点击前端「中断」才会取消后台运行并回收会话状态（仅会话当前处于 `running` 时回收，`done` / `idle` 会话保持不变；流式消息 / 文件 / 任务 / 待答提问归位）；刷新页面、离开会话或断开 SSE 连接不会中断进行中的 `agent_loop` 轮次，页面会自动重连并重放 / 续听当前轮次输出；重连按绝对事件游标续传，事件历史同时受 20,000 条与 16 MiB 近似体积预算约束，超出从队首淘汰最旧事件。
- **不残留「会话正在运行 / 运行记录」**：后端启动时自动回收上次进程残留的 `running` 会话与 `running` 运行记录（后者标记 `failed`，保留已有退出码 / 结束时间，缺失时补 130 与当前时间）；运行令牌校验保证被中断的旧运行不会覆盖新运行。
- **退出回收与并发保护**：优雅退出时取消活跃协作、关闭沙箱后台任务闸门并等待在途运行 / 后台任务收尾，超时后回收残留运行记录（30 秒硬超时看门狗）；`MAX_ACTIVE_RUNS`（默认 0 不限）限制全局活跃协作会话，`MAX_CONCURRENT_SANDBOX_TASKS`（默认 0 不限）限制全局沙箱后台任务（运行 / 终端 / 预览构建与 Agent `run_command` 共享计数），超限返回 429，退出等待期优先返回 503；`GET /api/metrics`（受访问令牌保护）返回版本、运行时长、活跃计数与上限、模型模式、沙箱运行时、基础数据表计数与用量预算状态。运行事件同时持久化到 `run_events`（迁移 `0020`，每会话保留最近 2000 条且近似体积上限 16 MiB，有界写入队列 2048：队列满时丢弃非终止事件并限频告警、终止事件 `session_done` / `error` 不丢），进程重启后重连可重放最近一轮事件；日志重放完成后清理该会话重放目标（仅当仍指向同一 `run_id`，避免误清新一轮运行），无活动运行再次 attach 返回 204，`run_events` 保留供排查 / 新 run reset 清理；启动恢复收束残留 running 会话 / 运行记录、挂起的待审批（`cancelled`）与等待中的提问（`skipped`）。
- **管理员登录认证（单管理员，可选）**：设置 `AUTH_ENABLED=true` + `ADMIN_USERNAME` / `ADMIN_PASSWORD`（至少 12 字符、3 类字符；或提供 Argon2id PHC 哈希 `ADMIN_PASSWORD_HASH`）后，前端展示管理员登录页，所有受保护 `/api/*` 请求需携带 HttpOnly + SameSite=Strict 会话 Cookie（Argon2id 64 MiB / 3 轮哈希密码；会话令牌仅以 SHA-256 落库、默认 12 小时绝对有效期、修改凭据后旧会话自动失效）；写请求与带副作用的流式 GET 还需 `X-CSRF-Token` 头，登录接口按 IP / 用户名独立限流并限制并发密码校验；显式 `CORS_ORIGIN` 支持凭据，`*` 不开启凭据。默认关闭以兼容本地演示与现有令牌模式；仍保留 `API_TOKEN` Bearer 令牌作为 API 客户端鉴权，二者可同时使用。
- **HTTP 安全边界**：静态 / 前端响应附加安全响应头（`X-Content-Type-Options`、`Referrer-Policy`、`X-Frame-Options: SAMEORIGIN`、`Strict-Transport-Security`、`Permissions-Policy`、`COOP`、`CORP: same-origin`、`X-XSS-Protection: 0`）与 CSP（`img-src` / `connect-src` / `frame-src` 放开 http(s) 以支持外链图片、任意后端地址与跨源预览 iframe，不放行 ws/wss）；`/api` 响应带 `Cache-Control: no-store`；`/api` 错误（含 400 / 401 / 403 / 404 / 405 / 413 / 415 / 422 / 429 / 503 等）统一为 `{"error":{"code","message"}}` JSON 信封；启用登录后公开健康检查不再暴露模型与沙箱细节，SQLite 数据目录 / 文件权限收紧为 `0700` / `0600`；宿主机会话 / 预览目录写入、读取与删除均以可信根目录为锚点使用目录 fd + `openat` + `O_NOFOLLOW` 防符号链接替换（TOCTOU），预览非 HTML 资源流式回传。
- **流式收尾与业务拒绝**：远端流提前结束且未收到 `session_done` / `error` 时，前端补发 `error` 收束运行状态；沙箱运行 / 终端流提前结束且未收到 `run_finished` / `terminal_done` 时补发失败终态并保留已输出内容；401 / 429 / 503 属于业务拒绝（鉴权失败 / 限流 / 服务关闭），提示原因并收尾而不回退本地 mock，其中 401 引导在「连接设置」保存访问令牌；永久 4xx 写失败不阻塞重试队列，401 不自动重试，手动恢复（保存地址 / 令牌或刷新工作区）解除阻塞。

> 更多次要能力与细节（项目与会话管理、消息队列、代码面板、终端交互、会话导出、连接设置页、AG-UI / REST 数据层与降级回退、测试覆盖明细、已知限制等）见 [docs/FEATURES.md](docs/FEATURES.md)。

## 快速开始

### 前置要求

- **Rust 1.95+**（`edition = "2024"`，`adk-rust 3.1.0` 要求 `rust-version = "1.95"`）；SQLite 由 `sqlx` 捆绑编译，无需单独安装。
- **Node.js 20+** 与 **pnpm**。
- 可选：**podman** 或 **docker**，并提前拉取镜像 `rust:1-bookworm` 与 `node:24-bookworm`（真实容器运行与终端需要；前端需求会话使用后者，未拉取时回退默认镜像）。

### 1. 启动后端

```bash
cd rust-backend
cp .env.example .env      # 按需修改 HOST / PORT / FRONTEND_DIST / 编排模式 / 沙箱配置
cargo run                 # 首次会拉取依赖并编译
```

- 默认监听 `http://127.0.0.1:8080`；健康检查：`curl http://127.0.0.1:8080/api/health`（返回 `llm_mode: "mock" | "llm"`、`sandbox_runtime` 等）。
- **直接托管前端**：前端执行 `pnpm run build` 后，若 `../app/frontend/dist/index.html` 存在，后端会自动托管前端构建产物：`GET /` 返回页面、前端路由回退 `index.html`、`/api/*` 保持 REST / SSE，未知 `/api/*` 仍返回 JSON 404。`FRONTEND_DIST` 可指定其他目录（默认 `../app/frontend/dist`，从仓库根目录启动时也兼容 `app/frontend/dist`）；找不到 `index.html` 时 `GET /` 退回服务信息 JSON。
- 数据库文件默认 `rust-backend/data/multiagent.db`，启动时自动创建并执行迁移（`migrations/0001`–`0023`）。
- 生产构建：`cargo build --release && ./target/release/multiagent-backend`。
- 完整环境变量见 `rust-backend/.env.example` 与 `rust-backend/README.md`。

**启用登录认证（推荐）**：在 `.env` 设置 `AUTH_ENABLED=true`、`ADMIN_USERNAME=admin`、`ADMIN_PASSWORD=<至少 12 位且含 3 类字符的强密码>`（或 `ADMIN_PASSWORD_HASH=<Argon2id PHC 哈希>`，可用任意 Argon2id 工具如 `argon2` CLI 生成 `$argon2id$` 开头的 PHC 字符串；建议生产环境配合 HTTPS 并设置 `AUTH_COOKIE_SECURE=true`）。开启后除 `GET /api/health`、`GET /api/health/live`、`GET /api/config`、`POST /api/auth/login`、`GET /api/auth/session`、`POST /api/auth/logout`、`OPTIONS` 预检以及预览 iframe 只读静态资源 `GET /api/sessions/{id}/preview/...` 外，所有 `/api/*` 请求都必须携带有效管理员会话 Cookie；写请求与 `GET /api/sessions/{id}/stream` 需 `X-CSRF-Token` 头（前端自动注入）。前端探测到登录启用且未登录时会展示登录页，退出入口位于侧边栏与设置页。默认关闭登录以保持本地演示与现有令牌模式。

**启用访问控制（可选，令牌模式）**：在 `.env` 设置 `API_TOKEN=<长随机令牌>` 后，除 `GET /api/health`、`GET /api/health/live`、`GET /api/config`、`OPTIONS` 预检以及预览 iframe 的只读静态资源 `GET /api/sessions/{id}/preview/...` 外，所有 `/api/*` 请求必须携带 `Authorization: Bearer <token>`（未设置时保持本地演示无需令牌）；`GET /api/metrics` 受访问令牌保护。前端可在「连接设置」中保存同一令牌，自动注入请求头（「测试连接」会额外访问受保护的 `GET /api/projects` 验证令牌）。`RATE_LIMIT_PER_MINUTE`（默认 `0` 关闭）可开启按客户端 IP 的固定窗口限流，超限返回 429。`MAX_ACTIVE_RUNS` / `MAX_CONCURRENT_SANDBOX_TASKS`（默认 `0` 不限，非法值按 `0`）可限制并发活跃协作会话与沙箱后台任务，超限返回 429 `too_many_requests`，服务优雅退出期间新请求返回 503 `unavailable`；`MAX_PARALLEL_SUBAGENTS`（默认 `4`，范围 `1..=8`，`1` 为串行，非法值回退默认）控制同轮首轮子 Agent 并行上限。

**接入真实大模型**：在 `rust-backend/.env` 中设置（`rust-backend/.env` 已被 git 忽略，不要把 API Key 提交或写入仓库）：

```dotenv
LLM_ENABLED=true
LLM_API_KEY=你的APIKey
LLM_BASE_URL=https://api.openai.com/v1   # 不带 /chat/completions 后缀
LLM_MODEL=gpt-4o-mini
# 可选：按角色覆盖模型名（留空或未设置回退 LLM_MODEL）
# LLM_MODEL_LEAD=...
# LLM_MODEL_RESEARCH=...
# LLM_MODEL_WRITER=...
# LLM_MODEL_CODER=...
# LLM_MODEL_REVIEWER=...
```

**启用容器沙箱**：安装 podman / docker 并拉取镜像（`podman pull rust:1-bookworm node:24-bookworm`，或 `docker pull` 对应镜像），`.env` 保持 `SANDBOX_ENABLED=true`、`SANDBOX_RUNTIME=auto` 即可；前端需求会话使用 `SANDBOX_IMAGE_NODE`（默认 `node:24-bookworm`），其余使用 `SANDBOX_IMAGE`（默认 `rust:1-bookworm`）；沙箱默认 `--network none` 禁止网络，需要联网（如访问外部 API）时在 `.env` 设置 `SANDBOX_NETWORK_ENABLED=true`（使用运行时默认网络，仍不发布入站端口）；应用预览的 React 构建会自动为会话容器启用默认网络以执行 `npm install`（随后普通运行 / 终端会按全局配置自动重建为 `--network none`）；`SANDBOX_ENABLED=false` 或启动时未检测到可用运行时（`SANDBOX_RUNTIME=none` 或 podman / docker 均不可用）时使用模拟运行；已启用真实运行时但容器准备 / 启动或执行失败会显式失败，不会回退模拟。容器默认以只读根文件系统 + `tmpfs /tmp` 运行（`SANDBOX_READ_ONLY_ROOT=true`、`SANDBOX_TMPFS_SIZE=64m`），并按 `SANDBOX_DISK_LIMIT_MB`（默认 512，0 关闭）在真实运行时执行命令前限制会话工作区体积；`SANDBOX_PREVIEW_NETWORK` 可指定预览容器使用的专用网络（留空为运行时默认网络，设为 `none` 可禁用预览联网），`SANDBOX_NPM_IGNORE_SCRIPTS` 默认 `true`（`npm install` 追加 `--ignore-scripts` 禁用依赖生命周期脚本；依赖原生二进制安装后脚本的项目可显式设为 `false`）。只读根文件系统与专用网络需在真实 podman/docker 环境进一步验证。

### 2. 启动前端

```bash
cd app/frontend
pnpm install          # 首次安装依赖
pnpm run dev          # 默认 http://127.0.0.1:3000
```

- **单服务模式（后端托管前端）**：`pnpm run build` 产出 `dist/`，启动后端后直接访问 `http://127.0.0.1:8080/`，不需要另行启动 Vite；后端会自动托管 `dist/` 并下发同源 AG-UI 端点。
- **前后端分离开发**：`pnpm run dev` 默认走 Vite 开发服务器；未配置端点时使用内置演示脚本与本地 mock AG-UI 事件流，数据默认保存在浏览器 IndexedDB（`atoms-workspace`），IndexedDB 不可用时回退 `localStorage`。
- 其他脚本：`pnpm run build`（生产构建到 `dist/`）、`pnpm run preview`（本地预览）、`pnpm run lint`、`pnpm run typecheck`、`pnpm run test`、`pnpm run test:e2e`。
- 前端端口相关环境变量：`VITE_PORT`（开发服务器端口，默认 `3000`）、`VITE_HOST`（开发服务器监听地址，默认 `127.0.0.1`；需要局域网 / 容器访问时设为 `0.0.0.0`）、`BACKEND_PORT`（Vite `/api` 代理目标端口，默认 `8080`，与后端默认端口一致）、`VITE_USE_POLLING=1`（按需开启开发文件监听 polling，默认关闭）。

### 3. 连接前后端

- **后端托管前端（单服务，推荐）**：先 `pnpm run build`，浏览器访问后端地址（如 `http://127.0.0.1:8080/`）。`AGUI_ENDPOINT` 留空时，`/api/config` 会按请求地址自动推导同源端点 `<origin>/api/ag-ui`（反向代理场景读取 `Host` / `X-Forwarded-Host` / `X-Forwarded-Proto`）；显式配置 `AGUI_ENDPOINT` 时仍以配置为准。
- **前后端分离开发**，任选其一：
  1. **后端下发端点**：在 `rust-backend/.env` 设置 `AGUI_ENDPOINT=http://127.0.0.1:8080/api/ag-ui`，并把 `CORS_ORIGIN` 设为前端来源（如 `http://localhost:3000,http://127.0.0.1:3000`；默认仅同源），启动前端后自动通过 `GET /api/config` 获取 AG-UI 端点并切换到远端模式。
  2. **页面连接设置**：启动前端后点击侧栏底部齿轮进入 `/settings`（「连接设置」），填写后端地址 `http://127.0.0.1:8080`（无需 `/api` 或 `/ag-ui` 后缀）→「测试连接」→「保存并应用」。地址写入浏览器本地并立即生效；「恢复默认」清除覆盖回到本地演示。
  3. **构建期端点**：在 `/api/config` 不可用时，可通过 `VITE_AGUI_ENDPOINT=http://127.0.0.1:8080/api/ag-ui` 指定（跨源直连时同样需要配置 `CORS_ORIGIN`）。

前端连接设置优先级：**本地连接设置覆盖 > `/api/config` 下发的 `AGUI_ENDPOINT`（`/api/config` 不可用时回退 `VITE_AGUI_ENDPOINT`）> 本地 mock**。远端不可用时自动回退本地演示并提示「后端不可用，已回退本地演示」。

### 4. 暴露 80 端口与公网部署

后端直接托管前端后，只需要暴露一个服务：把 80/443 全部转发到后端 `127.0.0.1:8080` 即可，无需再单独托管 `dist/`。

**方式 A：后端直出 + Caddy（推荐，单服务 + 自动 HTTPS）**

```bash
cd app/frontend && pnpm run build
cd ../rust-backend && cargo build --release
# .env：HOST=127.0.0.1、PORT=8080，AGUI_ENDPOINT 留空即可（自动推导同源端点）
./target/release/multiagent-backend
```

`/etc/caddy/Caddyfile`：

```caddyfile
atoms.example.com {
    reverse_proxy 127.0.0.1:8080 {
        flush_interval -1   # SSE 流式输出立即刷出
    }
}
```

Caddy 自动申请 HTTPS 证书并转发原始 `Host` 与 `X-Forwarded-Proto`，前端会通过 `/api/config` 自动得到 `https://atoms.example.com/api/ag-ui`。

**方式 B：后端直出 + nginx**

后端 `.env` 同上（`AGUI_ENDPOINT` 留空）；nginx 把全部路径反代到后端，不再需要单独配置静态目录：

```nginx
server {
    listen 443 ssl http2;
    server_name atoms.example.com;

    # ssl_certificate / ssl_certificate_key ...（如用 certbot 申请）

    location / {
        proxy_pass http://127.0.0.1:8080;   # 保留原始路径（含 /api 与前端路由）
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-Host $host;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_buffering off;                # SSE 流式输出需要关闭缓冲
        proxy_read_timeout 3600s;
    }
}
```

`sudo nginx -t && sudo nginx -s reload` 后访问 `https://atoms.example.com/`。

**方式 C：没有 nginx / Caddy 时**

- **Cloudflare Tunnel**：后端运行在 `127.0.0.1:8080`，用 `cloudflared` 命名隧道把公网域名指向 `http://127.0.0.1:8080`，TLS 由 Cloudflare 处理；`Host` 与 `X-Forwarded-Proto` 会传给后端，`AGUI_ENDPOINT` 同样留空即可。
- **临时直连**：让后端直接监听 80（`.env` 设置 `HOST=0.0.0.0`、`PORT=80`，需要 root 权限，无 HTTPS），适合临时验证，不建议长期公网使用。

**方式 D：Vite 开发服务器监听 80（仅本地 / 临时调试）**

```bash
cd app/frontend
sudo env PATH="$PATH" VITE_HOST=0.0.0.0 VITE_PORT=80 BACKEND_PORT=8080 pnpm dev
```

此时后端 `.env` 需显式设置 `AGUI_ENDPOINT=http://<浏览器访问地址>/api/ag-ui`（如 `http://localhost/api/ag-ui` 或 `http://192.168.1.10/api/ag-ui`），Vite 通过 `VITE_HOST=0.0.0.0` 监听 `0.0.0.0:80` 并把 `/api` 代理到 `127.0.0.1:8080`。

> 说明：要让其它机器直接访问后端 `8080`，将 `.env` 的 `HOST` 改为 `0.0.0.0` 并按需配置 `CORS_ORIGIN`（默认留空仅同源；`*` 仅限本地开发）；默认关闭鉴权，公网暴露前请设置 `AUTH_ENABLED=true` 与强 `ADMIN_PASSWORD`（推荐置于 HTTPS 反向代理之后并设置 `AUTH_COOKIE_SECURE=true`、开启 `RATE_LIMIT_PER_MINUTE`），或至少设置 `API_TOKEN` 并加反向代理访问控制。预览 iframe 静态资源在开启登录 / `API_TOKEN` 后仍按高熵会话 id 公开读取（后端生成会话 id 为 UUID 级随机值；自定义会话 id 需至少 12 字符且包含至少 6 个不同字符；iframe 导航与 CSP sandbox 子资源无法可靠附加 Cookie / Authorization 头；内容经 CSP sandbox 隔离），对预览内容有保密要求时请通过反代保护或关闭预览；仍建议仅在可信环境运行模型生成代码。前端若部署在独立静态托管平台，构建时设置 `VITE_AGUI_ENDPOINT=https://<后端公网地址>/api/ag-ui`，并把该静态站点来源加入 `CORS_ORIGIN`；跨站部署下 SameSite=Strict 会话 Cookie 不会随跨站请求发送，请将前后端置于同一站点（同源或同站不同端口 / 子域）或使用 `API_TOKEN` Bearer 令牌。

## 测试与验证

```bash
# 前端
cd app/frontend
pnpm run lint && pnpm run typecheck && pnpm run build
pnpm exec vitest run tests/unit tests/integration
pnpm exec playwright test tests/e2e

# 后端
cd rust-backend
cargo test

# 可选：真实容器分支（需要 podman/docker 与 rust:1-bookworm 镜像）
ATOMS_REAL_CONTAINER_TESTS=1 cargo test --test sandbox_api \
  run_python_artifact_in_real_container_when_enabled -- --nocapture

# 可选：真实后端 Node 沙箱 / React 预览 e2e（需要后端 + Podman/Docker + Node 镜像；
# 真实模型用例还要求 LLM_ENABLED=true；缺失浏览器时可用 PLAYWRIGHT_CHROMIUM_EXECUTABLE 指定）
cd app/frontend
E2E_REAL_BACKEND=1 E2E_BACKEND_URL=http://127.0.0.1:8080 \
  pnpm exec playwright test tests/e2e/react-preview.spec.ts
```

**当前验证状态（2026-12-29）**

- 后端：`cargo fmt --check`、`cargo clippy --locked --all-targets -- -D warnings`、`cargo test --locked` **555 项全部通过**（298 单元 + 集成 257 项、33 组：`agent_history` 1 + `agent_prompts_api` 5 + `agent_tools` 8 + `agui_stream` 8 + `ask_user` 12 + `attachment_extract` 3 + `attachments_api` 10 + `auth_api` 13 + `auth_login_api` 19 + `command_approval` 7 + `context_governance` 5 + `eval_replay` 1 + `features_api` 6 + `file_versions` 6 + `follow_up_dispatch` 7 + `fork_api` 7 + `http_hardening` 7 + `interaction` 8 + `lazy_files` 5 + `llm_artifacts` 23 + `ops_platform` 5 + `parallel_subagents` 4 + `preview_api` 9 + `rest_api` 21 + `run_journal` 6 + `runtime_recovery` 1 + `sandbox_api` 11 + `search_api` 10 + `session_lifecycle` 6 + `static_frontend` 4 + `usage_api` 7 + `workspace_checkpoints` 5 + `write_approval` 7 = 257 项，含项目规范持久化与提示词注入 / 文件重命名 / 按角色模型路由、命令执行审批（批准 / 拒绝 / 超时 / 取消 / 子 Agent）、模型用量落库与汇总、跨会话搜索、会话分叉（按消息截断 / 按快照）、DOCX / PDF 附件抽取物化、首轮子 Agent 并行 / 取消 / 消息事件一致 / 并发 seq、运行事件日志与启动恢复重放 / 确定性评测回放 / 会话生命周期与删除竞态、长会话滚动摘要与文件检索治理、附件上传 / 列表 / 下载 / 删除与限制鉴权、HTTP 安全头 / CSP / 统一错误信封、文件元数据模式、指标与并发上限、启动 / 退出回收、Agent 系统提示词配置、文件版本、工作区快照与写文件审批测试），CI 固定 Rust 1.95.0；真实容器分支 `run_python_artifact_in_real_container_when_enabled` 已以 `ATOMS_REAL_CONTAINER_TESTS=1` + Podman `rust:1-bookworm` 实机复跑通过（1 passed）；真实后端预览 e2e 实机复跑 **3 passed + 1 skipped**（mock LLM + Podman 6.2.0 + `node:24-slim`：两个 Vite 构建 fixture 与静态隔离 fixture 通过，真实模型用例因未启用真实模型跳过；本地复跑依赖 npm registry 网络，偶发 `ETIMEDOUT` 时重跑单项可通过）。
- 前端：`lint`、`typecheck`、`build` 通过；Vitest 单元 + 集成 **81 个文件 913 项全部通过**（含项目规范创建 / 编辑 / 展示、代码面板新建 / 重命名 / 删除文件与草稿保护、会话页头用量 chip 与设置页模型用量统计、命令审批策略切换 / 审批对话框命令类型 / 审计面板、侧栏全局搜索（消息 / 文件命中、空态、错误态、跳转）、会话分叉（页头 / 快照抽屉 / 拒绝保留当前会话）、继续协作入口与未完成任务提示词、并行子 Agent 交错事件归并 / 双流式消息不串消息、附件上传 / 选择 / chips / 失败重试 / 下载鉴权 / 本地 mock 元数据持久化 / 切换会话 / 卸载后在途上传清理服务端残留附件、CodeMirror 编辑器 / Diff 与草稿保存、会话工作区快照 / 草稿保护交互与恢复刷新、写文件审批策略切换 / 审批卡片 Diff 与批准拒绝 / 刷新恢复、代码面板草稿保护 / 冲突 / 站内导航确认、文件正文懒加载与 401、大文件 / 长会话窗口化渲染、IndexedDB 持久化与 localStorage 迁移回退、Workspace context 拆分、401 / 429 / 503 业务拒绝不回退 mock、写队列分类与手动恢复、404 路由、IME、跨会话状态隔离、Agent 系统提示词恢复默认确认等测试）；Playwright 默认 mock 用例 **6/6** 全量复跑通过（`tests/e2e/app.spec.ts`，本地演示引擎）；真实后端 Node / 预览 e2e **3 passed + 1 skipped**（Podman 6.2.0 + `node:24-slim` + mock LLM，真实模型用例按预期跳过）。
- 真实模型联调：OpenAI 兼容接口 `deepseek-v4.1-flash` 历史实测生成任务计划与 4 个交付文件（含 Python 脚本），脚本在 Podman 容器内运行成功；真实工具调用（`list_files` / `read_file` / `run_command` / `write_file`）为流程改造前实测；交互式 `AskUserQuestion` 与追问 `dispatch_agent` 分派在本轮由 FakeLlm 集成测试覆盖，真实模型端到端复跑待启用 `LLM_API_KEY` 后补测。

更详细的测试覆盖与验收步骤见 [docs/FEATURES.md](docs/FEATURES.md) 与 [docs/ACCEPTANCE.md](docs/ACCEPTANCE.md)。

## 目录结构

```
atoms-demo/
├── app/frontend/     # React 前端（src/、tests/、DESIGN.md、README.md）
├── rust-backend/     # Rust 后端（src/、migrations/、tests/、docs/API.md、README.md）
├── docs/             # 功能详解、验收指南、评审记录、assets/screenshots 截图
└── README.md         # 本文件
```

完整目录说明见 [docs/FEATURES.md](docs/FEATURES.md) 第 12 节。

## 文档入口

| 文档 | 内容 |
|------|------|
| [docs/FEATURES.md](docs/FEATURES.md) | 完整功能详解、次要能力、环境变量、测试明细、已知限制与扩展方向 |
| [docs/ACCEPTANCE.md](docs/ACCEPTANCE.md) | 5 分钟验收路径与逐项检查清单 |
| [docs/REVIEW.md](docs/REVIEW.md) | 架构与前后端一致性评审 |
| [docs/REVIEW-VERIFY.md](docs/REVIEW-VERIFY.md) | 实现与验证复核报告 |
| [rust-backend/README.md](rust-backend/README.md) | 后端部署、配置项与测试说明 |
| [rust-backend/docs/API.md](rust-backend/docs/API.md) | REST / SSE / AG-UI 接口文档与 curl 示例 |
| [app/frontend/DESIGN.md](app/frontend/DESIGN.md) | 前端视觉与交互设计规范 |
| [app/frontend/README.md](app/frontend/README.md) | 前端模板与命令说明 |
