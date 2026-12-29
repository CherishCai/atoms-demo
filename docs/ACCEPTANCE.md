# 验收指南（ACCEPTANCE）

> **一句话说明**：这是一个「Rust + React 的多智能体协作工作台」——输入一句需求，5 个角色（主控 Mike、调研、写作、编码 Alex、评审）分步骤协作产出代码、文件与报告，并在内置代码面板/运行终端里查看与运行结果。
>
> **当前状态**：前端演示路径开箱即用；Rust 后端已在本机 Rust 1.100.1 环境完成编译与全量 `cargo test`（**450 项通过：252 单元 + 198 集成**，`cargo fmt --check` / `cargo clippy --locked --all-targets -- -D warnings` 通过，CI 固定 Rust 1.95.0；真实容器分支因未设置 `ATOMS_REAL_CONTAINER_TESTS=1` 按预期跳过），Podman 真实容器与 OpenAI 兼容大模型（`deepseek-v4.1-flash`）历史实机联调通过（模型生成 `.py` 产物并在容器内运行）；后端也可直接托管前端构建产物（`pnpm run build` 后的单服务模式历史实测）；前端需求会话自动选用 Node 镜像、其余使用默认镜像；沙箱默认禁网，可通过 `SANDBOX_NETWORK_ENABLED=true` 可选开放默认网络，支持只读根文件系统/`tmpfs`、工作区磁盘保护与预览网络配置（历史 Podman 6.2.0 + `rust:1-bookworm` / `node:24-slim` 复跑真实容器测试与预览 e2e：3 passed + 1 skipped，真实模型用例无密钥跳过）；可选管理员登录（`AUTH_ENABLED=true`，Argon2id 密码哈希、HttpOnly + SameSite=Strict 会话 Cookie 与写请求 `X-CSRF-Token`，迁移 `0015`）与 `API_TOKEN` 访问令牌鉴权（含受保护的 `GET /api/metrics` 与测试连接令牌校验）、`RATE_LIMIT_PER_MINUTE` 限流与 `MAX_ACTIVE_RUNS` / `MAX_CONCURRENT_SANDBOX_TASKS` 并发上限（429 / 退出期 503）已启用；静态响应安全头 / CSP 与统一 JSON 错误信封、文件列表元数据模式与正文懒加载、Workspace context 拆分、代码面板草稿保护 / 冲突处理、401/429/503 业务拒绝不回退 mock、404 路由与跨会话状态隔离已实现；路线 A 应用预览（React 模板在临时启网容器内构建（构建后销毁容器）并经 CSP sandbox 隔离 iframe 预览）历史实机复跑通过；真实模型模式支持各角色独立历史上下文、追问按需 `dispatch_agent` 分派与 `AskUserQuestion` 多问题卡片；5 个预置 Agent 的系统提示词可在设置页编辑并持久化到 SQLite（`agent_prompts`，迁移 `0011`）；前端 Vitest **55 个文件 698 项通过**、默认 Playwright mock e2e **6/6 通过**；工作区持久化默认 IndexedDB（回退 localStorage 并可迁移旧快照），大文件与长会话已窗口化渲染；代码面板草稿支持浏览器前进/后退拦截（Navigation API 可用时）。本地对接前置要求：Rust 1.95+，可选 podman / docker + `rust:1-bookworm`、`node:24-bookworm` 镜像。

---

## 1. 快速体验路径（约 5 分钟）

> 建议从首页开始按顺序走一遍，覆盖全部核心能力。

### ① 首页：输入需求 → 自动生成会话标题
1. 首页输入框输入一句话需求（占位提示：「描述你想完成的任务，例如：帮我设计一个多智能体协作工作台初版…」），点击 **发送需求**。
2. **标题规则**：短句（中文按字计，其他语言按词计，≤10 词且 ≤24 字符）直接作为标题；超过 10 词会总结缩写为短标题且**末尾不带省略号**（真实模型总结为 20 秒超时、单次尝试，超时 / 失败 / 截断回退本地规则）。
   - 例：输入「写一个登录页」→ 标题直接是「写一个登录页」。
   - 例：输入「帮我做一个 Rust + React 的多智能体协作工作台」→ 缩写为「Rust React 多智能体协作工」。
3. 也可直接点首页的示例需求快速开始，自动进入会话工作台。

### ② 会话工作台：看一次完整协作
进入 `/sessions/:id` 后，依次可以观察到：
- **活动卡片**：显示「已处理 N 个步骤」，可展开查看每一步详情。
- **提问卡片**：协作过程中向用户提问，带 60 秒倒计时；连真实后端时编排会等待你的选择（`POST /api/messages/{id}/answer`），可点选选项 / 填写 **其他** / **全部跳过**，倒计时结束按默认选项继续；真实模型模式下首轮两处固定提问改由主控按需调用 `AskUserQuestion` 发出多问题卡片（1–4 题，支持单选 / 多选与选项说明，逐题提交 `answers`），信息明确时不提问；演示模式保留两张固定单问题模板卡片与倒计时行为。你的选择会体现在后续任务计划与执行中（例如初版方向，或第二张卡片选择「只记录问题，暂不修复」跳过修复复检轮）。
- **消息队列**：协作进行中继续输入，输入框 placeholder 提示「按 Return 将消息加入队列 · 本轮协作结束后自动发送」，队列显示「队列 (N)」，轮到时自动发送。
- **多轮追问**：会话完成后继续发送消息，主控会结合历史对话与已产出文件回复，不再重跑提问 / 拆解流程；真实模型模式下各角色请求带自身历史工作轨迹，主控可按需 `dispatch_agent` 分派子 Agent（最多 3 次，产生任务 / 指派卡片 / 嵌套子 Agent 消息，主控汇总消息最后创建）或 `AskUserQuestion` 提问；演示模式按关键词路由（`coder → reviewer → research → writer`）命中时走分派流程，未命中直接回复。
- **指派卡片**：显示「主控 Mike → 调研 / 写作 / 编码 / 评审」，角色状态有 **待接手 / 已接手 / 已完成 / 已取消**（取消分派时标记 `cancelled`，任务回落 `pending` 且 `result = "已取消"`）。
- **工具调用卡片**：按「思考（可折叠）→ 消息 → 工具」的真实发生顺序交错展示；点击工具卡片可展开入参/结果。
- **嵌套回复**：子任务结果以「子任务回复」形式嵌套展示，层级清晰。
- **工具调用（真实模型）**：在修复复检轮、后续追问与追问分派子 Agent 中，真实模型可自主调用 `list_files` / `search_files` / `read_file` / `write_file` / `edit_file` / `run_command`（子 Agent 仅此 6 个会话工具；主控追问另可用 `dispatch_agent` 与 `AskUserQuestion`）；工具卡片实时从「执行中」变为「完成 / 失败」，展开可看入参与结果；`write_file` 的改动会同步刷新代码面板，`run_command` 在会话沙箱容器中真实执行（受终端白名单限制）。

### ③ 页头操作：中断、继续、刷新恢复、导出
- **中断**：协作进行中点停止，顶部显示「已中断」；远端模式下同时调用 `POST /api/sessions/{id}/interrupt` 取消后端运行并立即回收会话状态，可马上继续发送新消息（仅显式停止会取消运行；刷新页面 / 断开流不会中断后台轮次，会自动重连并续听输出；后端重启时自动回收残留 `running` 会话）。
- **继续任务**：本地演示模式下显示「继续任务」，从首个未完成步骤继续，已完成的任务/文件不重复产出。
  - 若连的是远端后端（无续跑语义），按钮会变为 **「重新发起本轮」**，文案与行为一致（发起新一轮，不传续跑参数）。
- **刷新恢复**：刷新页面后会话、消息、任务、文件、步骤与运行记录均从后端快照恢复；若本轮仍在运行，页面会自动重连 AG-UI 事件流并重放 / 续听当前输出，不中断进行中的思考与工具调用。
- **导出会话**：页头「导出会话」→ 可选 **导出为 Markdown** 或 **导出为 JSON**；远端模式下导出前会按需加载当前会话待加载的文件正文（部分加载失败时提示并继续导出）。

### ④ 代码面板：看代码、格式化、预览、运行
- 打开方式：文件面板的 **「在代码面板打开」**、工具卡片的 **「在代码面板查看 →」**，或点击步骤标题。
- 能力清单：
  - 左侧 **目录树**：支持搜索文件、展开/收起目录。
  - **语法高亮**：Rust / TypeScript / JavaScript / JSON / Markdown / HTML / CSS / Python / Shell / SQL / TOML / YAML。
  - **格式化代码**、**自动换行**（长行折行显示）。
  - Markdown 文件支持 **源码 / 预览** 切换。
  - **按需加载正文**：远端会话首屏只取文件元数据（`GET /api/sessions/{id}/files?meta=1`），打开文件时按需加载 `GET /api/files/{id}`；加载中显示占位并禁用依赖正文的编辑 / 格式化 / 复制 / 下载 / 运行，失败可重试。
  - **草稿保护与冲突**：编辑未保存时关闭面板 / 切换或关闭标签 / 从目录树打开其它文件 / 外部切换 / 进入流式或只读 / 站内导航 / 离开页面均会确认；文件被外部更新时显示冲突横幅，可「重新加载最新内容」或确认「仍然保存」；只读 / 流式状态禁用保存按钮与 Ctrl/Cmd+S。
  - **运行当前文件**：自动打开底部终端，命令、输出与退出码摘要追加到终端；流式逐行追加。
  - 右上角 **复制** / **下载** 与行数显示。

### ⑤ 运行与终端
- 底部停靠区有两个页签：**终端** 与 **预览**；运行输出合并入终端，不再有独立「运行输出」页签。
- **运行参数与完整命令**：终端顶部提供「参数 / 完整命令」设置栏——「参数」模式在默认命令后追加参数（如 `data/sales.csv --top 10` → `python3 'scripts/sales_stats.py' data/sales.csv --top 10`），「完整命令」模式切换时预填默认命令、可整体改写；点击「运行」（或回车）按当前设置重新运行目标文件，命令过长（>400 字符）会提示；完整命令为空或运行中禁用。
- 运行结果：终端顶部显示最近一次运行的文件名、「运行成功 · 退出码 0」/「运行失败 · 退出码 N」与「重新运行」；来源标注为 `Podman 容器 · atoms-sbx-…` 或「模拟运行（未检测到 podman / docker）」；终端输出末尾显示运行状态摘要行。
- 运行与终端命令共用白名单校验，被拒绝的命令（如 `curl`、命令替换、`find -exec`、`sed e`、`LD_PRELOAD=...`）返回原因并显示在终端，运行栏更新为「命令被沙箱拒绝」并追加失败摘要，不会回退本地演示。
- 远端运行 / 终端返回 401 / 429 / 503 时提示原因（鉴权失败 / 请求过于频繁 / 服务暂不可用或正在关闭）并收尾，不回退本地模拟；远端流提前结束且未收到 `run_finished` / `terminal_done` 时补发失败终态并保留已输出内容。
- 切换会话时终端未提交输入、历史游标、草稿与运行参数 / 完整命令设置会重置，不串到另一个会话。
- 终端交互（逐个试一遍）：
  - **全屏显示** / **退出全屏**（按 **Esc** 也可退出，顶部有「全屏模式 · 按 Esc 退出」提示）。
  - 输入命令（「终端命令输入」），**↑ / ↓** 调出历史命令与草稿恢复。
  - 按 **Tab 补全** 命令或文件名；下方有 **建议命令条**，点击可直接填入。
  - **清屏**、**执行命令**（或回车执行）。

### ⑥ 项目页 `/projects`
- **新建项目**（占位「例如：AI 多智能体工程」）。
- **搜索会话**（占位「搜索会话标题或 ID」）。
- 会话列表支持 **行内重命名**（Enter 保存 / Esc 取消）。
- **删除** 有确认弹窗（可选「保留会话」/「确认删除」）。
- 项目与会话按 **最近更新倒序** 排列，刷新前后顺序一致。

### ⑦ 连接设置 `/settings`
- 入口：侧栏底部 **齿轮「连接设置」**。
- 页面区块：
  - **当前状态**：当前数据模式（本地演示 / 远端后端）、远端数据同步开关、当前 AG-UI 端点、后端基址、配置来源。
  - **后端连接**：`后端地址` 输入（占位 `http://127.0.0.1:8080`），按钮 **测试连接** / **保存并应用** / **恢复默认**。
  - **访问令牌**：掩码 `API Token` 输入，按钮 **保存令牌** / **清除令牌**。
  - **写文件 / 命令执行审批记录**：按需展开的「写文件 / 命令执行审批记录」审计面板，通过 `GET /api/approvals?status=&limit=` 跨会话列出最近 50 条审批记录（状态筛选 / 手动刷新；展示路径、状态、Agent、决定人与原因），本地演示模式显示先连接后端的提示。
  - **Agent 系统提示词**：主控调度 / 调研 / 写作 / 编码 / 评审 5 个角色各一个文本框（`aria-label` 如「主控调度 系统提示词」，错误时 `aria-invalid` 并关联提示），显示「默认 / 已自定义」状态、有未保存修改提示与逐角色 **保存**（`aria-label="保存 主控调度 系统提示词"`）/ **恢复默认**（`aria-label="恢复默认 主控调度 提示词"`）按钮；保存后提示「Agent 系统提示词已保存」，恢复默认提示「已恢复默认系统提示词」，存在未保存草稿时恢复默认会先确认；加载失败显示原因与 **重新加载**，保存失败显示后端原因。本地演示模式显示先连接后端的提示且不请求接口。
  - 测试成功会显示后端返回的 `llm_mode`、`sandbox_runtime` 等信息；「测试连接」除公开的 `GET /api/health` 外还会携带鉴权头请求受保护的 `GET /api/projects` 验证访问令牌（401 提示「后端已启用访问控制：访问令牌缺失或无效」）；失败会显示原因与 `cargo run` 提示；地址 / 令牌变化或保存 / 重置后丢弃过期测试响应。
- 配置生效优先级：**本地覆盖（浏览器存储） > 后端 `/api/config` > 构建时环境变量 > 本地演示**。保存即生效，恢复默认会提示「已恢复默认配置」。
- Agent 提示词验收（需远端后端）：在「Agent 系统提示词」中把「主控调度」改为新内容 → **保存** → 状态变为「已自定义」；刷新页面后仍保持自定义内容；点击 **恢复默认** → 状态回到「默认」且内容还原内置提示词。真实模型模式下后续模型调用立即使用新提示词（后端测试 `tests/agent_prompts_api.rs` 与 `tests/llm_artifacts.rs::custom_agent_prompts_override_defaults_in_llm_requests` 覆盖）。

### ⑧ 窄视口（887px）
将窗口缩到约 887px 宽：
- 顶部出现 **打开导航** 按钮；
- 页头胶囊组提供 **信息面板切换**（进度 x/5、过程 / 任务 / 文件）；
- 信息面板变为抽屉铺满，时间线让位，无重复标签行，布局可用不重叠。

### ⑨ 次要入口与 404
侧栏的资源、定时任务、邀请、升级、算力额度等为占位入口，点击进入「即将上线」页面；访问未知前端路由（如 `/this/route/does/not/exist`）时在应用壳内显示「页面不存在」404 页并可点击「返回首页」。项目创建 / 会话重命名输入框在中文输入法组合期间按 Enter 不误提交。

---

## 2. 本地对接 Rust 后端

> 后端不随平台托管，需在本机运行（需要 **Rust 1.95+**，edition 2024，依赖 adk-rust 3.1 的 rust-version 要求）。

### 2.1 启动
```bash
cd rust-backend
cp .env.example .env
cargo run
```
- 默认监听 `http://127.0.0.1:8080`。
- 首次启动会自动建库并跑迁移（SQLite，`data/multiagent.db`，迁移 0001–0015）。
- 访问控制（可选）：在 `.env` 设置 `API_TOKEN` 后所有 `/api/*` 需 `Authorization: Bearer <token>`（公开端点见 `rust-backend/docs/API.md`；`GET /api/metrics` 不在公开端点内，需携带令牌）；`RATE_LIMIT_PER_MINUTE`（默认 0）可开启按 IP 限流。
- 并发上限（可选）：`MAX_ACTIVE_RUNS`（默认 0 不限）限制全局活跃协作会话数，超限新会话启动返回 429 `too_many_requests`（同会话重复启动仍 409）；`MAX_CONCURRENT_SANDBOX_TASKS`（默认 0 不限）限制全局在途沙箱后台任务（运行 / 终端 / 预览构建与 Agent `run_command` 共享计数），超限返回 429；服务优雅退出期间新运行 / 终端 / 预览请求优先返回 503 `unavailable`。
- 健康检查与指标：访问 `GET /api/health`，返回 `llm_mode`（mock / llm）、`llm_model`、`sandbox_runtime`、`sandbox_image`、`sandbox_enabled`、`db_ok` 等；`GET /api/metrics`（需令牌）返回 `service`、`version`、`uptime_seconds`、`active_runs`、`max_active_runs`、`active_sandbox_tasks`、`max_concurrent_sandbox_tasks`、`llm_mode`、`sandbox_runtime`、`projects_total`、`sessions_total`、`messages_total`、`files_total`。
- 单服务模式（后端直接托管前端）：在 `app/frontend` 执行 `pnpm run build` 后重启后端，访问 `http://127.0.0.1:8080/` 即可看到前端页面；SPA 路由回退 `index.html`，`/api/*` 保持 API，未知 `/api/*` 仍返回 JSON 404；静态响应带基础安全头与前端 CSP（`img-src` / `connect-src` / `frame-src` 放开 http(s)，不放行 ws/wss），`/api` 带 `Cache-Control: no-store`，`/api` 错误统一为 JSON 信封（含 400 / 401 / 404 / 405 / 413 / 415 / 422 / 429 / 503 等）。`FRONTEND_DIST` 可覆盖构建产物目录（默认 `../app/frontend/dist`）。

### 2.2 让前端连上后端
任选其一：
1. **单服务（推荐）**：执行 `cd app/frontend && pnpm run build` 后直接访问 `http://127.0.0.1:8080/`，后端托管 `dist/` 并在 `AGUI_ENDPOINT` 留空时自动下发同源 `<当前访问地址>/api/ag-ui`，无需额外配置；
2. 前后端分离时打开前端 `/settings`，在「后端地址」填入 `http://127.0.0.1:8080`，点 **测试连接** → **保存并应用**；若后端启用了 `API_TOKEN`，在同一页面填写并保存访问令牌（掩码输入，本地存储键 `atoms.authToken.v1`）；
3. 或启动前端前设置环境变量 `VITE_AGUI_ENDPOINT=http://127.0.0.1:8080/api/ag-ui`（可选 `VITE_API_BASE_URL`）。

> 后端不可用时前端会自动回退本地演示，并在顶部提示「后端不可用，已回退本地演示」。

### 2.3 开启真实 LLM（模型生成计划与产物）
在 `rust-backend/.env` 中设置（也可由启动环境注入，`.env` 不落盘密钥）：
- `LLM_ENABLED=true`
- `LLM_API_KEY=...`
- `LLM_BASE_URL`（OpenAI 兼容地址，不带 `/chat/completions`；默认 `https://api.openai.com/v1`，不同供应商兼容路径以实际为准）
- `LLM_MODEL`（默认 `gpt-4o-mini`；如 `deepseek-v4.1-flash`）
- `LLM_PROVIDER_NAME`（可选，日志 / 错误展示用）

启用后不仅对话文案来自模型，**任务计划与 4 个交付文件**也由模型生成：主控模型输出 JSON 计划决定文件路径与语言（如 Python 需求生成 `scripts/sales_stats.py`），各角色模型直接产出文件正文；工具调用目标与默认运行命令随之适配（`.py` 检查命令为 `python3 -m py_compile '<path>'`）。

> 失败回退：计划 JSON 解析失败回退演示计划、单个文件生成失败写入对应语言注释的占位内容、阶段调用失败回退演示文案，以上均发送非终止 `warning`（前端 toast 轻提示，整轮仍可完成）；仅致命错误才终止会话并回收状态。`/api/health` 的 `llm_mode` 可确认当前是否真实模式。
>
> 工具调用：真实模型在修复复检轮、多轮追问与追问分派子 Agent 中通过 OpenAI function calling 使用 `list_files` / `search_files` / `read_file` / `write_file` / `edit_file` / `run_command` 六个会话工具；主控追问另可用 `dispatch_agent`（每次追问最多分派 3 次，产生任务 + 指派卡片 + 嵌套子 Agent 消息，子 Agent 仅 6 个会话工具且不可再分派）与 `AskUserQuestion`（每次工具循环最多 2 次，评审后决策循环最多 1 次）。最多 256 轮模型调用 / 256 次工具调用；达到任一上限会发送 `warning` 并以 toast「工具调用已终止」提示原因，同时在回复末尾追加终止说明后正常结束；`write_file` 落库并推送文件事件，`run_command` 在会话沙箱容器中执行（受终端白名单、沙箱后台任务上限与退出闸门约束；仅模拟运行时走模拟执行，真实运行时容器准备或执行失败会返回错误），工具结果以 `FunctionResponse` 回传模型。各角色模型请求注入自身历史工作轨迹（`agent_history`，≤4000 字、最近 6 个任务，子 Agent 互不可见）；首轮调研 / 写作 / 编码 / 评审阶段同样通过会话工具写入交付文件（每个任务可规划 1–5 个 `deliverables`，首个为主交付文件；模型未写出计划文件时回退单文件生成与占位内容）；修复复检轮通过工具把修改写回已有产物并追加版本，复检轮可读取 / 运行验证最新文件。
>
> 提问交互：演示模式保留首轮两张固定单问题模板卡片并等待用户选择（最长 60 秒；`demo_delay_ms=0` 的全速演示/测试模式自动按默认选项继续），选中的初版方向会写入规划提示词；第二张卡片选「只记录问题，暂不修复」或「先交付」时跳过修复复检轮。真实模型模式改为主控按需调用 `AskUserQuestion` 发多问题卡片（1–4 题、单选 / 多选 / 自定义，答案提交 `POST /api/messages/{id}/answer` 的 `answers` 数组，规范字段 `selected_option_ids`；每次工具循环最多 2 次，评审后决策循环最多 1 次），评审后在内部工具循环中解析决策 JSON `{"action":"fix"|"skip","note":"..."}`（不创建可见消息、不流式输出，仅按需发布的提问卡片可见；非法 JSON / 失败发 `warning` 并按 `fix` 继续）。同一会话继续发消息走主控结合上下文的追问回复（真实模型可 `dispatch_agent` 分派并产生任务 / 指派卡片 / 子 Agent 消息与产物文件，演示模式按关键词路由分派），不重跑两轮编排的提问 / 拆解流程。
>
> 实测示例：`LLM_MODEL=deepseek-v4.1-flash` 对「用 Python 写 CSV 销售统计脚本」生成 `docs/research.md`、`docs/usage.md`、`scripts/sales_stats.py`、`docs/review.md`，脚本在沙箱中输出各类别汇总与总计。

### 2.4 真实容器沙箱（可选）
在 `rust-backend/.env` 中设置：
- `SANDBOX_ENABLED=true`
- `SANDBOX_RUNTIME=podman` 或 `docker`（`auto` / `none` 亦可，默认 `auto`）
- `SANDBOX_IMAGE=rust:1-bookworm`（默认镜像，需先 `podman pull rust:1-bookworm` 或 `docker pull rust:1-bookworm`；该官方 Rust 镜像同时自带 Python 3.11 与 rustc / cargo，可直接运行 `.py` / `.rs` 产物）
- `SANDBOX_IMAGE_NODE=node:24-bookworm`（前端需求会话镜像，需先 `podman pull node:24-bookworm` 或 `docker pull node:24-bookworm`；会话首条用户消息命中前端关键词时启用，未拉取或启动失败自动回退默认镜像）
- `SANDBOX_NETWORK_ENABLED=false`（默认禁用网络，容器以 `--network none` 启动；设为 `true` 使用运行时默认网络，可出站请求但不发布入站端口；切换后已有容器下次运行自动重建）
- `SANDBOX_NPM_CACHE_DIR=data/npm-cache`（npm 缓存根目录，按会话子目录挂载到容器 `/npm-cache` 并设置 `NPM_CONFIG_CACHE`，留空禁用）
- `SANDBOX_TIMEOUT_MS`（默认 20000）、`SANDBOX_MEMORY`（默认 512m）、`SANDBOX_CPUS`（默认 1）

- 默认运行命令：`.py` → `python3 '<path>'`，`.js/.mjs/.cjs` → `node '<path>'`，`.rs` → 编译运行，`.md` / `.json` 等按类型推导；容器内命令以非登录 shell（`sh -c`）执行，保留镜像 ENV 的 PATH。
- 真实容器集成测试（默认跳过）：`ATOMS_REAL_CONTAINER_TESTS=1 cargo test --test sandbox_api run_python_artifact_in_real_container_when_enabled`（需 PATH 中有 podman / docker，镜像默认取 `rust:1-bookworm`，可用 `SANDBOX_IMAGE` 覆盖；未设置环境变量、运行时不可用或镜像缺失时打印 `skip` 并返回，Cargo 计为通过）。
- 真实后端 Node / 预览 e2e（默认跳过）：`E2E_REAL_BACKEND=1 E2E_BACKEND_URL=http://127.0.0.1:8080 pnpm exec playwright test tests/e2e/react-preview.spec.ts`（需后端运行 + Podman/Docker + Node 镜像；真实模型用例还需 `LLM_ENABLED=true`）。
- 应用预览（路线 A）：`POST /api/sessions/{id}/preview` 构建，`GET /api/sessions/{id}/preview/` 同源 iframe 托管；React 单组件套用内置 Vite 模板，带 `package.json` build 脚本的完整项目按项目自身配置构建（`npm run build` 失败时 Vite 项目回退 `vite build`），静态 `.html` 直接复制托管；预览构建自动为容器启用默认网络、清空 Podman / 系统注入代理（避免失效代理拖满 240 秒）、使用受限重试与请求超时的 npm 参数并使用会话级 `SANDBOX_NPM_CACHE_DIR` 缓存；会话文件同时存在 `.tmp` 与 `.tmp/*` 时跳过冲突文件；构建完成后销毁临时容器；预览响应带 CSP `sandbox`（opaque origin）并注入内存版 localStorage 兜底；预览构建计入沙箱后台任务上限（超限 429 且不残留 `building` 占位，退出期间 503）。

> 启动时未检测到可用容器运行时（或 `SANDBOX_ENABLED=false`）时会自动使用「模拟运行」，界面显示「模拟运行（未检测到 podman / docker）」；已启用真实运行时后容器准备 / 启动或执行失败会显式失败，不会回退模拟。

### 2.5 其他常用变量
- `DEMO_DELAY_MS`（默认 30，演示节奏）、`CORS_ORIGIN`（默认空，仅同源；`*` 仅限本地开发）、`HOST` / `PORT`、`AGUI_ENDPOINT`（默认空）、`MAX_ACTIVE_RUNS`（默认 0 不限）、`MAX_CONCURRENT_SANDBOX_TASKS`（默认 0 不限）。

---

## 3. 测试与验证状态

### 前端（可复核）
| 检查项 | 状态 |
| --- | --- |
| `pnpm run lint` | 通过 |
| `pnpm run typecheck` | 通过 |
| `pnpm run build` | 通过 |
| 单元 + 集成测试（`pnpm run test:unit` / `pnpm run test:integration`） | **55 个文件 698 项全部通过**（含代码面板草稿保护 / 冲突 / 导航确认、文件正文懒加载与 401、大文件与长会话窗口化渲染、IndexedDB 持久化与 localStorage 迁移/回退、Workspace context 拆分、401/429/503 业务拒绝、写队列分类与手动恢复、404 路由、IME、跨会话状态隔离、Agent 系统提示词恢复默认确认等测试；本轮已在本机复跑通过） |
| 端到端测试（`pnpm run test:e2e`，Playwright，默认 6 条 mock 用例） | 通过（6 passed + 4 skipped；`react-preview.spec.ts` 4 项需 `E2E_REAL_BACKEND=1`；首次需 `pnpm exec playwright install chromium`；本轮已在本机复跑通过） |
| 真实后端 Node / 预览 e2e（`E2E_REAL_BACKEND=1 pnpm exec playwright test tests/e2e/react-preview.spec.ts`） | 历史以 mock LLM（`llm_mode=mock`，无 `LLM_API_KEY`）+ Podman + `node:24-slim` 复跑为 **3 passed + 1 skipped**：2048 单组件 fixture、多文件 Vite 项目 fixture 与静态预览隔离 fixture（opaque origin / 模块脚本 / localStorage 兜底 / 父页面隔离）通过；真实模型用例因未启用真实模型跳过（用例已改为适配按需 `AskUserQuestion` 卡片，不再假设固定模板；其历史真实模型结果早于本次流程改造，待启用真实模型后复跑）；2026-12-29 使用本机 Podman + `node:24-slim` 复跑为 3 passed + 1 skipped（真实模型用例跳过） |

### 后端（已编译并实跑）
| 检查项 | 状态 |
| --- | --- |
| `cargo build` / `cargo run` | Rust 1.95.0（CI 固定）与 1.100.1 环境编译通过；MSRV `cargo +1.95.0 check --locked --all-targets` 通过 |
| `cargo fmt --check` / `cargo clippy --locked --all-targets -- -D warnings` | 通过 |
| 单元测试 + 集成测试（`cargo test`，内存 SQLite） | **全部通过：252 单元 + 集成 198 项（`agent_history` 1 + `agent_prompts_api` 5 + `agent_tools` 8 + `agui_stream` 8 + `ask_user` 12 + `attachments_api` 9 + `auth_api` 13 + `auth_login_api` 19 + `context_governance` 5 + `file_versions` 6 + `follow_up_dispatch` 6 + `http_hardening` 7 + `interaction` 8 + `lazy_files` 5 + `llm_artifacts` 22 + `ops_platform` 4 + `parallel_subagents` 4 + `preview_api` 9 + `rest_api` 20 + `runtime_recovery` 1 + `sandbox_api` 11 + `static_frontend` 4 + `workspace_checkpoints` 4 + `write_approval` 7）= 450 项** |
| HTTP 安全头 / CSP / 统一错误信封 | 通过：`tests/http_hardening.rs` 覆盖静态页面 / 资源 / SPA 回退安全头与 CSP、`/api` `no-store` 且无静态 CSP、400 / 405 / 413 / 415 / 422 统一 JSON 信封与 `Allow` 头保留、404 / 409 既有 JSON 不重复包装、与 CORS 共存 |
| 文件元数据模式与懒加载 | 通过：`tests/lazy_files.rs` 覆盖 `?meta=1` / `?meta=true` 大小写不敏感、未知值回退完整模式、缺失会话 404、`GET /api/files/{id}` 完整正文；前端集成测试覆盖打开按需加载 / 重试 / 导出前加载 |
| 运行指标与并发上限 | 通过：`tests/ops_platform.rs` 覆盖 `GET /api/metrics` 字段与鉴权、`MAX_ACTIVE_RUNS=1` 时 429 与同会话 409、`MAX_CONCURRENT_SANDBOX_TASKS=1` 时 terminal / run / preview 429 且预览不残留 `building`；`tests/agent_tools.rs` 覆盖 `run_command` 共享上限 |
| 启动 / 退出回收与后台任务闸门 | 通过：`tests/runtime_recovery.rs` 覆盖残留 `running` 运行记录回收为 `failed`（保留已有字段、补 130 / 当前时间、幂等）；单元 / 集成测试覆盖后台任务闸门关闭优先、等待在途任务与释放唤醒 |
| 前端草稿保护 / 业务拒绝 / Workspace 拆分 | 通过：`codePanel.test.tsx` 覆盖切换 / 关闭 / 外部更新 / 冲突 / 站内导航与 beforeunload 确认及懒加载；`remoteWorkspace.test.tsx` / `remoteSync.test.tsx` / `sandboxClient.test.ts` / `aguiClient.test.ts` 覆盖 401 / 429 / 503 不回退 mock、写队列分类与手动恢复；`workspaceContextSplit.test.tsx` 覆盖 state / actions / remoteStatus 隔离；`notFoundRoute.test.tsx` 覆盖 404 路由 |
| Agent 独立历史 / 追问分派 / AskUserQuestion | 通过：`agent_history` 仅含目标角色轨迹；`follow_up_dispatch` 覆盖消息顺序（主控工作消息 → 指派卡片 → 子 Agent → 主控汇总最后创建）、嵌套 `parent_ref`、子 Agent 工具集仅 6 个、非法角色 / 超限（3 次）错误、取消回收（任务 `pending` + `result="已取消"`、指派卡片 `cancelled`）；`ask_user` 覆盖多问题卡片 `answers`（`selected_option_ids` 与别名）、校验失败 400 不唤醒、旧单问题兼容；`llm_artifacts` 覆盖首轮 `AskUserQuestion` 按需提问 / 不提问无卡片、评审决策 `skip` / `fix` / 非法 JSON 回退与角色历史注入 |
| 前端多问题卡片 | 通过：`chatCards.test.tsx` 覆盖多问题单选 / 多选 / 选项说明 / 自定义 / 提交载荷 / 已回答摘要 / 倒计时过期与旧单问题渲染回归，`remoteData` 透传 `answers` |
| 前端草稿保护与业务拒绝 | 通过：`codePanel.test.tsx` 覆盖草稿切换 / 关闭 / 冲突 / 站内导航 / beforeunload 确认；`remoteWorkspace.test.tsx` / `remoteSync.test.tsx` / `sandboxClient.test.ts` / `aguiClient.test.ts` 覆盖 401 / 429 / 503 不回退 mock、文件版本 401 鉴权提示与写队列分类 / 手动恢复；`workspaceContextSplit.test.tsx` 覆盖 context 拆分隔离；`notFoundRoute.test.tsx` 覆盖 404 路由 |
| 沙箱镜像选择（前端需求 → Node 镜像） | 通过：单元 + 集成测试覆盖前端首条消息选 `node:24-bookworm`、其它需求 / 无消息用默认镜像、后续追问不改变会话镜像；Node 镜像失败自动回退默认镜像 |
| 后端直接托管前端（`pnpm run build` + `cargo run`） | 通过：`GET /` 与 SPA 路由返回前端页面、静态资源 MIME 正确、`/api` 正常、未知 `/api/*` 为 JSON 404、`/api/config` 自动推导同源 `AGUI_ENDPOINT` |
| 真实容器分支（`ATOMS_REAL_CONTAINER_TESTS=1`，Podman + `rust:1-bookworm`） | 历史实机通过：`.py` 产物运行、终端 `python3` / `rustc` / `cargo` 版本检查、删除会话回收容器；本轮未设置 `ATOMS_REAL_CONTAINER_TESTS=1`，分支按预期打印 `skip` 并返回（Cargo 计为通过）；真实容器相关路径另由本机 Podman + 真实后端预览 e2e 覆盖 |
| 应用预览（路线 A） | 通过：单组件模板 / 多文件 Vite 项目（`npm run build` 类型检查失败时回退 `vite build`）/ 静态 HTML 托管；会话级 npm 缓存挂载与保留 `node_modules` 复用（同会话二次构建约 2s）；真实 Podman + Node 镜像构建并在浏览器 e2e 中验证 2048 可交互；删除会话清理宿主沙箱与预览目录 |
| 真实模型联调（OpenAI 兼容 `deepseek-v4.1-flash`） | 通过：模型生成任务计划与 `.py` 产物、无回退 `warning`，并在 Podman 容器内运行成功 |
| 交互式提问与多轮追问（真实模型） | 本轮由 FakeLlm 集成测试覆盖（`llm_artifacts` / `follow_up_dispatch` / `ask_user`）：首轮规划前按需 `AskUserQuestion`（不提问无卡片、逐题答案写入规划方向）；评审后决策 JSON 的 `skip` / `fix` / 非法 JSON 回退，且决策为内部工具循环不创建可见消息 / 不输出原始 JSON；追问 `dispatch_agent` 可创建任务 / 指派卡片 / 子 Agent 消息与产物文件。历史真实模型实测早于本次流程改造（旧固定模板卡片与「跳过修复」固定选项行为已移除） |
| 真实模型工具调用（追问） | 历史实测：模型自主 `list_files → read_file → run_command → write_file` 修改 `scripts/sales_stats.py` 并在沙箱运行验证；命令被白名单拒绝后模型自适应调整；工具卡片与文件事件落库正确。本轮追问 `dispatch_agent` 分派与多问题卡片 `AskUserQuestion` 由 FakeLlm 集成测试覆盖（`follow_up_dispatch` / `llm_artifacts` / `ask_user`） |

### 其他说明
- 前端默认 e2e 基于本地 mock 演示引擎；真实后端 Node / 预览链路另有 `tests/e2e/react-preview.spec.ts`（需 `E2E_REAL_BACKEND=1`，依赖运行中的后端、容器运行时、Node 镜像；真实模型用例还需 `LLM_ENABLED=true`）。
- 真实模型模式每个任务可规划 1–5 个交付文件（首个为主交付文件），首轮通过会话工具写入并可运行验证；修复复检轮通过 `edit_file` / `write_file` 把修改写回已有产物并追加版本；模型调用串行执行，整轮耗时约 2–3 分钟（视模型速度）。
- 复核结论详见 `docs/REVIEW-VERIFY.md`。

---

## 4. 已知限制与后续方向

**已知限制**
1. **工具循环有明确上限与终止信号**：最多 256 轮模型调用 / 256 次工具调用，达到上限会发 `warning`（前端 toast 标题「工具调用已终止」+ 原因）+ 回复内引用块说明，并正常 `message_end` / `session_done`；前端对缺失终止事件的远端流会补发 `error` 收尾；`run_command` 与运行 / 终端 / 预览共享沙箱后台任务上限与退出闸门（超限 / 关闭返回 `ok=false`）。
2. **真实模型模式产物由模型规划与工具写入**：首轮每个任务可规划 1–5 个 `deliverables`（首个为主交付文件，兼容旧单文件 `deliverable`），首轮角色通过会话工具写入文件并自验证（模型未写出时回退单文件生成与占位内容）；修复复检轮与复检、后续追问均可通过工具修改 / 新增文件并运行沙箱命令；追问 `dispatch_agent` 每次最多 3 次、`AskUserQuestion` 每次工具循环最多 2 次（评审后决策循环最多 1 次）；串行模型调用耗时取决于模型速度并消耗 API 额度。
3. **真实 LLM 与真实容器依赖外部环境**：需自备 OpenAI 兼容服务的 Key 与可达的 Base URL；调用失败时按级别回退并发送非终止 `warning`。真实容器测试 / 真实后端 Node / 预览 e2e 需本机安装 podman / docker 并预先拉取镜像（真实模型用例还需 `LLM_ENABLED=true`）；本地环境缺失时相关分支按预期跳过 / 回退，不代表可在无外部环境时完成端到端验证。
4. **沙箱依赖本机容器运行时与镜像**：默认 `rust:1-bookworm` 与前端会话的 `node:24-bookworm` 需提前拉取；Node 镜像不可用时回退默认镜像；启动时未检测到可用运行时（`SANDBOX_ENABLED=false`、`SANDBOX_RUNTIME=none` 或 podman / docker 均不可用）时使用模拟运行，已启用真实运行时后容器准备 / 启动或执行失败会显式失败。
5. **远端数据层与本地存储并存**：连上后端后仍保留浏览器本地存储，切换连接来源时以远端数据水合为准；本地工作区默认使用 IndexedDB（`atoms-workspace`），IndexedDB 不可用或非配额写入失败时回退 `localStorage`（`atoms.multiagent.v1`），首次启用时自动迁移旧快照并在 IndexedDB 保存成功后清理旧键；连接覆盖 / 令牌 / 终端历史仍在 `localStorage`；容量受限时降级裁剪文件版本 / 终端行 / 运行记录。
6. **真实后端浏览器端到端自动化覆盖有限**：默认前端 e2e 仍走本地 mock；Node 沙箱 / React 预览链路已由 `tests/e2e/react-preview.spec.ts`（`E2E_REAL_BACKEND=1`，含真实模型 2048 提示词用例）覆盖，其余真实模型链路仍通过后端集成测试与接口级实测验证。
7. **旧浏览器的浏览器前进 / 后退 history 保护**：代码面板草稿保护已覆盖关闭 / 切换 / 外部更新 / 站内链接与命令式导航 / `beforeunload`，并在支持 Navigation API 的浏览器中拦截前进 / 后退（`navigate` 事件）；不支持 Navigation API 的旧浏览器仍不会在 `popstate` 时触发草稿确认，请先保存或取消编辑再使用浏览器前进 / 后退。
8. **终端命令白名单为演示级防护**：已移除 `sh`/`bash`，仍保留 `node` / `python3` / `rustc` 等运行时，运行与终端共用同一套白名单；命令按 shell 语义解析（引号 / 转义内的 `; | &` 属于参数、重定向不拆分、支持 `VAR=value` 前缀），支持 `env` 嵌套命令校验、仅在同一条命令 `rustc -o /tmp/app` 构建后放行 `/tmp/app`，并拦截命令替换、`find -exec`、`sed e` / `-f`、危险环境变量等绕过方式；依赖容器隔离（默认 `--network none` 无网络、进程与内存限制；`SANDBOX_NETWORK_ENABLED=true` 会开放默认网络出站请求，请按需开启）；面向多人环境建议改为命令模板白名单。
9. **博客 SEO 预渲染页面**为平台模板预留，不参与本应用主流程。
10. **阶段级真实模型失败**发送非终止 `warning`，前端以 toast 轻提示展示（约 6 秒、不持久化到会话记录），不改变会话状态。

**后续方向**
- 前端 e2e 接入真实后端（`FakeLlm` 或受控模型环境），覆盖「发需求 → 生成 `.py` → 运行成功」的浏览器端全链路。
- 阶段级回退提示可在会话记录中留痕（当前仅 toast 轻提示、不持久化）。
- 为演示期的临时方案补齐兼容性（当前 demo 期暂不考虑历史数据兼容）。

---

## 5. 文档入口

| 文档 | 内容 |
| --- | --- |
| `README.md` | 项目总览、目录结构、前后端快速开始、脚本、已知限制 |
| `app/frontend/DESIGN.md` | 前端设计：状态模型、交互契约、远端数据层与回退策略 |
| `rust-backend/README.md` | 后端结构、环境变量、沙箱与真实 LLM 配置 |
| `rust-backend/docs/API.md` | REST 与 AG-UI 事件协议说明 |
| `docs/REVIEW.md` / `docs/REVIEW-VERIFY.md` | 架构评审与实现验证复核报告（当前状态） |
