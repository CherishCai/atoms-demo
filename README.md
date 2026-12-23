# Atoms 多智能体工作台

一个「AI Agent 多智能体协作」初版工程：前端为 React 单页应用（`app/frontend/`），后端为独立的 Rust 工程（`rust-backend/`，adk-rust + axum + SQLite）。主控 Agent（Mike）负责理解需求、拆解任务、分派给调研 / 写作 / 编码 / 评审子 Agent 并汇总结果；整个协作过程以流式事件驱动，支持在浏览器内直接演示，也可连接真实后端与真实大模型：任务计划与产物文件由模型按需求生成（如 Python 需求生成 `.py` 脚本、Rust 需求生成 `.rs`），并可在容器沙箱中真实运行。

## 核心能力

- **多智能体对话流**：时间线展示用户消息、主控与子 Agent 回复、嵌套「子任务回复」、活动卡片（已处理步骤折叠）、消息复制 / 重新发送、中断后「继续任务」续跑。
- **项目与会话管理**：项目列表 / 新建 / 切换、会话创建与历史记录、会话标题自动生成（首条消息 ≤10 词直接作标题，>10 词总结，≤24 字符 / ≤9 词）；项目页支持会话搜索、行内重命名（Enter 保存 / Esc 取消）与删除确认弹窗。
- **提问卡片与消息队列**：主控在关键节点发出单选 / 自定义输入的追问卡片，远端后端会等待用户选择（最长 60 秒，倒计时结束按默认选项继续，也可「全部跳过」），用户选择通过 `POST /api/messages/{id}/answer` 回传并影响后续编排（如初版方向、是否立即修复复检）；运行中输入的消息进入队列并在本轮结束后自动发送。
- **多轮追问**：同一会话再次发送消息时，主控结合历史对话与已产出文件直接回复，不重新执行提问 / 拆解 / 分派 / 产物生成流程。
- **运行中断与状态回收**：前端「中断」或离开会话时调用 `POST /api/sessions/{id}/interrupt`，后端取消对应后台运行并立即回收会话状态（流式消息 / 文件 / 待答提问归位），可立刻发送新消息；客户端断开流式连接时后端自动取消；服务启动时自动回收上次进程残留的 `running` 会话，避免「会话正在运行」卡死。模型生成调用可被取消信号立即打断，被中断的旧运行不会继续推进后续阶段；「已中断」提示仅针对最近一轮未完成步骤，若之后已有来自后续轮次的完成回复则自动隐藏。
- **指派卡片与工具调用层级**：主控 → 子 Agent 的指派卡片（待接手 / 已接手 / 已完成），工具调用卡片（思考意图、动作、入参 / 结果展开）。
- **代码面板**：深色代码查看器，含文件目录树（搜索、展开 / 收起）、行号、多语言语法高亮（Rust / TS / JS / JSON / Markdown / HTML / CSS / Python / Shell / SQL / TOML / YAML）、格式化、自动换行、复制 / 下载、Markdown 预览、流式写入自动滚动。
- **运行与终端（容器沙箱）**：对产物执行构建 / 运行，底部停靠区切换「运行输出 / 终端」；运行面板提供「参数 / 完整命令」设置入口（在默认命令后追加参数，如 `data/sales.csv --top 10`，或直接填写整体命令覆盖），支持全屏（Esc 退出）、清屏、命令历史（↑ / ↓）、命令与文件补全（Tab / 点击建议）；后端封装 podman / docker CLI，默认镜像 `rust:1-bookworm` 自带 Python 3 与 Rust 工具链，可直接运行 `.py` / `.rs` 产物，运行时不可用时自动回退模拟运行。
- **真实大模型与动态产物**：设置 `LLM_ENABLED=true` 后通过 adk-rust OpenAI 兼容客户端调用模型；主控模型输出 JSON 任务计划决定 4 个交付文件的路径与语言，各角色模型直接生成文件正文（如 Python 需求产出 `.py`），工具调用目标与默认运行命令随之适配；计划 / 文件 / 阶段失败均分级别回退并发送 `warning`。
- **真实模型 Tools 工具调用**：修复复检轮与多轮追问轮通过 OpenAI Function Calling 向模型提供 `list_files` / `read_file` / `write_file` / `run_command`；模型可读取/修改工作区文件（同步落库并推送代码面板事件）、在会话沙箱容器中执行命令验证（受终端白名单限制，容器不可用时回退模拟执行），工具结果以 `FunctionResponse` 回传模型继续推理；调用过程以真实工具卡片（动作 / 目标 / 入参 / 结果 / 状态）实时展示。
- **会话导出**：把消息、任务、产出文件、过程步骤与运行记录导出为 Markdown 或 JSON。
- **AG-UI 协议数据流**：前后端统一以 AG-UI 1.0 事件交互（标准 `RUN_*` / `TEXT_MESSAGE_*` / `TOOL_CALL_*` / `STEP_*` 事件 + 业务 `CUSTOM` 事件）；前端默认使用本地 mock AG-UI 事件流，配置端点后直连 Rust 后端。
- **远端数据层（REST）**：远端模式下通过 `src/lib/remoteData.ts` 读写 rust-backend 的项目 / 会话 / 消息 / 任务 / 文件 / 步骤 / 运行记录，启动即拉取项目与会话列表，进入会话（或刷新）时恢复完整历史；后端不可用（探测失败、超时、非 2xx）时自动回退本地 mock / `localStorage` 并提示「后端不可用，已回退本地演示」。
- **连接设置页**：侧栏齿轮入口打开 `/settings`（「连接设置」），可查看当前数据模式 / AG-UI 端点 / 远端同步状态，填写后端地址（如 `http://127.0.0.1:8080`）保存为浏览器本地覆盖、「测试连接」调用 `GET {base}/api/health` 展示 `llm_mode` / `sandbox_runtime` 等结果，或一键「恢复默认」回到本地演示。

## 目录结构

```
/workspace
├── app/frontend/              # 前端（React 18 + Vite 5 + TypeScript + Tailwind + shadcn/ui）
│   ├── src/
│   │   ├── pages/             # HomePage / SessionPage / ProjectsPage / SettingsPage / ComingSoonPage
│   │   ├── components/        # chat（时间线、消息气泡、卡片、输入栏）、panel（信息面板、代码面板、运行 / 终端停靠区）、layout、common、ui
│   │   └── lib/               # types、store、workspace、remoteData、connection、demoEngine、agui、aguiClient、sandboxClient、config、highlight、fileTree、formatter、sessionTitle、sessionExport、terminalHistory、seed
│   ├── src/blog-routes.tsx、src/pages/blog/、src/components/blog/、src/lib/blog.ts、prerender/  # 平台模板预留（博客 SEO 预渲染，被 vite.config.ts 引用），当前产品未使用
│   ├── tests/                 # unit（纯函数 / 数据层）、integration（组件与页面）、e2e（Playwright）
│   ├── DESIGN.md              # 视觉与交互设计规范
│   └── README.md              # 前端模板说明
├── rust-backend/              # 后端（Rust edition 2024，adk-rust + axum + sqlx/SQLite）
│   ├── src/                   # main、lib、config、state、db、models、repo、mock、orchestrator、planner、agui、title、sandbox、agents、routes、error
│   ├── migrations/            # 0001–0006 SQL 迁移
│   ├── tests/                 # REST / AG-UI / 沙箱 / LLM 产物集成测试（内存 SQLite、FakeLlm；真实容器分支按需启用）
│   ├── docs/API.md            # 接口文档（REST、SSE、AG-UI 映射表、前端对接说明）
│   ├── .env.example           # 环境变量示例
│   └── README.md              # 后端部署与配置说明
└── README.md                  # 本文件
```

## 快速开始

### 前端

```bash
cd app/frontend
pnpm install          # 首次安装依赖
pnpm run dev          # 本地开发（Vite）
```

`package.json` 脚本：

| 脚本 | 说明 |
|------|------|
| `pnpm run dev` | 启动 Vite 开发服务器 |
| `pnpm run build` | 生产构建（输出 `dist/`） |
| `pnpm run lint` | ESLint 检查 `src/` |
| `pnpm run typecheck` | TypeScript 类型检查（`tsc --noEmit`） |
| `pnpm run test` | 运行全部 Vitest 用例（unit + integration） |
| `pnpm run test:unit` | 仅单元测试（`tests/unit`） |
| `pnpm run test:integration` | 仅集成测试（`tests/integration`） |
| `pnpm run test:e2e` | Playwright 端到端测试（`tests/e2e`，首次需 `pnpm exec playwright install chromium`） |

默认无需后端：前端使用内置演示脚本与本地 mock AG-UI 事件流，数据持久化在浏览器 `localStorage`（键 `atoms.multiagent.v1`）。

### 后端

前置要求：**Rust 1.95+**（`edition = "2024"`，`adk-rust 3.0.0` 声明 `rust-version = "1.95"`）。SQLite 由 `sqlx` 的 `sqlite` 特性捆绑编译，无需单独安装。

```bash
cd rust-backend
cp .env.example .env      # 按需修改 HOST / PORT / DATABASE_URL / 编排模式
cargo run                 # 首次会拉取依赖并编译
```

- 服务地址默认 `http://127.0.0.1:8080`，健康检查 `GET /api/health`（返回 `llm_mode: "mock" | "llm"`）。
- 数据库文件默认 `rust-backend/data/multiagent.db`，启动时自动创建并执行迁移（`migrations/0001`–`0006`）。
- 生产构建：`cargo build --release && ./target/release/multiagent-backend`。
- 默认演示模式（`LLM_ENABLED=false`）；要启用真实模型，在 `.env` 中设置 `LLM_ENABLED=true`、`LLM_API_KEY`、`LLM_BASE_URL`、`LLM_MODEL`（见下节「真实 LLM 切换」）。
- 完整环境变量说明见 `rust-backend/.env.example` 与 `rust-backend/README.md`。

## 前后端对接方式

- **默认（本地 mock）**：未配置端点时，`src/lib/aguiClient.ts` 把演示脚本产出的 `EngineEvent` 经 `MockAgUiEncoder` 编码为标准 AG-UI 事件，再由 `AgUiDecoder` 解码回 UI 事件，与直连后端走同一条协议通路。
- **切换远端**：在 `app/frontend/.env`（或构建环境）设置 `VITE_AGUI_ENDPOINT=http://127.0.0.1:8080/api/ag-ui`；或让后端 `GET /api/config` 返回 `AGUI_ENDPOINT`（后端环境变量 `AGUI_ENDPOINT=http://127.0.0.1:8080/api/ag-ui`）。`AGUI_ENDPOINT` 不含 `/sessions/{id}/stream` 后缀。
- **从前端设置页配置（推荐）**：启动前端后点击侧栏底部的齿轮按钮进入「连接设置」（`/settings`），在「后端地址」填写 `http://127.0.0.1:8080`（无需 `/api` 或 `/ag-ui` 后缀）→ 点「测试连接」确认返回 `status: ok` 及 `llm_mode` / `sandbox_runtime` → 点「保存并应用」。地址写入浏览器 `localStorage`（键 `atoms.connection.v1`），优先级为 **本地连接设置覆盖 > `/api/config` 的 `AGUI_ENDPOINT` / `VITE_AGUI_ENDPOINT`（或 `API_BASE_URL`）> 本地演示**；保存后立即按新地址重新拉取项目与会话，无需刷新页面，「恢复默认」清除覆盖即回到本地演示。
- **AG-UI 端点**：`POST {endpoint}/sessions/{id}/stream`，请求体为 `RunAgentInput`，响应为 `text/event-stream`（`data: <单行 JSON>`）。事件映射表、REST 接口、curl 示例见 `rust-backend/docs/API.md`。
- **远端数据层（REST 读写）**：`src/lib/remoteData.ts` 封装 `GET /api/health` 探测（按 base + 30 秒 TTL 缓存）与项目 / 会话 / 消息 / 任务 / 文件 / 步骤 / 运行记录的 REST 读写；后端字段与前端 `types.ts` 一致（snake_case 直传，仅 `AgentRole.personName` 为 camelCase）。远端模式由 `AGUI_ENDPOINT` 自动开启，也可用 `VITE_REMOTE_DATA=1` 显式开启（基址取 `API_BASE_URL`）；`VITE_REMOTE_DATA=0` 强制关闭，默认仍为本地 mock / `localStorage` 行为。启动时拉取 `GET /api/projects` 与 `GET /api/sessions` 写入本地状态，进入会话（或刷新）时并行拉取 `GET /api/sessions/{id}/{messages,tasks,files,steps,runs}` 恢复历史；新建 / 更新 / 删除项目与会话先乐观更新本地再调用对应 REST 接口（创建时提交本地生成的 `id`，后端 `CreateProject.id` / `CreateSession.id` 可选字段沿用该 id）。`user` 消息与 `running` 状态由 AG-UI 流式端点统一落库，前端不重复写入。
- **远端不可用回退**：探测失败、超时或非 2xx 时标记降级（TTL 内不再重复请求远端），所有操作回退本地 mock / `localStorage`，并在页面顶部显示「后端不可用，已回退本地演示」提示条（附失败原因与关闭按钮）及 toast；流式 / 运行 / 终端请求失败时同样回退本地 mock（若远端已输出部分事件后才中断，则以 `error` 事件收尾，不重复播放演示）。
- 前端设计规范（视觉、交互、终端、导出、AG-UI 适配层等）见 `app/frontend/DESIGN.md`。

## 真实 LLM 切换

后端默认使用内置演示编排（`src/mock.rs`，不发起外部请求）。设置以下环境变量即可切换到任意 OpenAI 兼容的 Chat Completions 服务（OpenAI、DeepSeek、通义千问、vLLM、Ollama 等）：

| 变量 | 说明 |
|------|------|
| `LLM_ENABLED=true` | 启用真实模型（adk-rust `OpenAICompatible` 客户端） |
| `LLM_API_KEY` | 服务 API Key（启用时必填） |
| `LLM_BASE_URL` | 接口 Base URL，**不带** `/chat/completions` 后缀（如 `https://api.openai.com/v1`；不同供应商的兼容路径以实际为准） |
| `LLM_MODEL` | 模型名（如 `gpt-4o-mini`、`deepseek-chat` 等）；会话首条消息 >10 词时也用它总结标题 |
| `LLM_PROVIDER_NAME` | 可选，日志与错误信息中的供应商标识 |

真实模型模式下，模型不仅输出对话文案，还负责**任务计划与全部产物文件**（`rust-backend/src/planner.rs`）：

- **任务计划**：主控模型按固定 4 个角色（调研 / 写作 / 编码 / 评审）输出 JSON 计划，决定每个交付文件的路径与语言；路径会做安全清洗（剔除 `..` 与非法字符）。
- **文件正文**：各角色模型按「任务标题 + 描述 + 文件路径 / 摘要 + 前序产出摘要」直接生成完整文件内容（代码文件自动剥离 Markdown 代码块围栏），例如 Python 需求生成 `scripts/sales_stats.py`、`todo_cli.py`，文档类角色生成 `docs/*.md`。
- **联动适配**：工具调用的读 / 写目标同步替换为计划中的实际文件路径，编码检查命令按语言切换（`.py` → `python3 -m py_compile '<path>'`，`.js` → `node --check '<path>'`）。
- **失败回退**：计划 JSON 解析失败回退演示计划并发 `warning`；单个文件生成失败写入对应语言注释的占位内容并发 `warning`；对话阶段失败回退演示文案并发 `warning`；只有致命错误才发送终止性的 `error` 并回收会话状态（流式文件归位为 `done`）。模型生成的长文件按内容长度自适应放大分块（4–48 字/块），避免逐字推送拖慢整轮。
- **多轮追问**：同一会话再次发送消息时，主控把历史对话、已产出文件摘要与任务列表作为上下文交给模型直接回复，不再重跑两轮协作（演示模式返回上下文相关的确定性回复）；真实模型在追问中可调用工具创建 / 修改文件并在沙箱运行命令，追问轮不新增任务 / 步骤。
- **Tools 工具调用**：修复复检轮与多轮追问轮向模型声明 4 个工具并通过 OpenAI 兼容 function calling 交互（最多 256 轮模型调用 / 256 次工具调用）：`list_files` 列出工作区文件；`read_file` 读取文件内容；`write_file` 创建或覆盖文件（清洗路径、禁止 `..` 穿越，落库并推送 `file_created` / `file_update` / `editor_open` 事件）；`run_command` 在会话沙箱容器 `/workspace` 中执行命令（受终端白名单限制，输出与退出码回传模型；容器不可用时回退模拟执行）。每次调用先以 `running` 广播工具卡片、执行后更新为 `done` / `error` 并保存入参、输出与耗时，结果以 `FunctionResponse` 回传模型进入下一轮推理。首轮调研 / 写作 / 编码 / 评审阶段仍保持一次性文本与文件生成流程。
- **工具循环终止保证**：单轮最多 256 轮模型调用、最多执行 256 次工具调用；达到任一上限时立即停止继续调用工具，发送 `warning`（消息以「工具调用已终止：…」开头）并在回复末尾追加引用块说明终止原因（随后仍正常发出 `message_end` / `session_done` 或落入回退文案），不会无限循环；前端收到该 `warning` 时以「工具调用已终止」为标题的 toast 展示原因（12 秒），同时终止说明持久化在回复消息中；若远端流在未收到 `session_done` / `error` 时提前结束，前端会补发带 `session_id` 的 `error` 事件收束运行状态，避免页面一直等待。

已用 OpenAI 兼容接口（`deepseek-v4.1-flash`）实测：Python 需求生成 `todo_cli.py` / `scripts/sales_stats.py` 与调研 / 方案 / 评审文档，`/api/health` 返回 `llm_mode: "llm"`，全程无回退 `warning`，生成的 Python 脚本在 Podman 沙箱容器中运行通过（见「测试说明与当前验证状态」）。

## 沙箱运行前置要求

「运行」与「终端」默认走容器沙箱：后端用 `tokio::process::Command` 封装 **podman** 或 **docker** CLI，为每个会话创建隔离容器并把产物目录挂载到容器内 `/workspace`。

- 需本机已安装 `podman` 或 `docker`，并提前拉取镜像（默认 `rust:1-bookworm`：`podman pull rust:1-bookworm`，官方 Rust 镜像同时自带 Python 3.11 与 rustc/cargo，可直接运行 `.py` / `.rs` 产物）。
- 默认运行命令按文件类型推导：`.py` → `python3 '<path>'`、`.js/.mjs/.cjs` → `node '<path>'`、`.rs` → `rustc --crate-type bin -o /tmp/app '<path>' && /tmp/app`、`.md` → `wc -l && head`、`.json` → `cat | head`，其他 → `ls -la && head`；容器内命令以非登录 shell（`sh -c`）执行，保留镜像 ENV 的 PATH（如 rust 镜像的 `/usr/local/cargo/bin`）。
- `SANDBOX_ENABLED=false` 或运行时均不可用（`SANDBOX_RUNTIME=none` / 未检测到）时，自动回退「模拟运行 / mock 终端」，接口与事件行为一致。真实容器集成测试默认跳过，设置 `ATOMS_REAL_CONTAINER_TESTS=1` 后启用。
- 终端命令白名单按 shell 语义解析：`;` / `&&` / `||` / `|` / `&`（后台）与换行才作为命令分隔符，引号与反斜杠转义内的字符（如 `grep "a\|b"`）属于参数，`2>&1` / `&>` 重定向不拆分，支持 `VAR=value` 命令前缀。
- 主要环境变量：`SANDBOX_ENABLED`（默认 `true`）、`SANDBOX_RUNTIME`（`auto` 优先 podman 回退 docker / `podman` / `docker` / `none`）、`SANDBOX_IMAGE`、`SANDBOX_TIMEOUT_MS`、`SANDBOX_MEMORY`、`SANDBOX_CPUS`、`SANDBOX_WORKDIR`。详见 `rust-backend/.env.example`。

## 测试说明与当前验证状态

**前端（三层测试）**

```bash
cd app/frontend
pnpm run lint && pnpm run typecheck && pnpm run build
pnpm exec vitest run tests/unit tests/integration
pnpm exec playwright test tests/e2e
```

- 单元测试（`tests/unit`）：格式化、高亮、文件树、标题规则、导出、终端历史 / 补全、AG-UI 编解码与客户端（含远端不可用回退与 404/409 业务错误处理）、沙箱客户端、演示引擎、工作区归约、远端数据层（`remoteData`：开关 / 基址 / 探测缓存 / 字段映射 / 错误判定）、连接设置（地址规范化 / 健康检查解析）。
- 集成测试（`tests/integration`）：代码面板、运行 / 终端面板、聊天卡片、会话页（含导出、窄视口与回退提示）、远端工作区（启动水合 / 写同步 / 刷新恢复 / 回退）、项目页会话管理（搜索 / 行内重命名 / 删除确认）、连接设置页（状态展示 / 地址校验 / 测试连接 / 保存与恢复默认）。
- 端到端测试（`tests/e2e`）：样例会话全流程、首页发送需求全流程、会话标题、会话导出、窄视口布局、连接设置页。

**后端**

```bash
cd rust-backend
cargo test

# 可选：真实容器分支（需要 podman/docker 与镜像，Linux / macOS 均可）
ATOMS_REAL_CONTAINER_TESTS=1 cargo test --test sandbox_api \
  run_python_artifact_in_real_container_when_enabled -- --nocapture
```

- 单元测试内嵌于 `src/*.rs` 的 `#[cfg(test)]` 模块（配置、沙箱命令校验、标题规则、mock 文案、planner 解析 / 清洗、AG-UI 映射等）；集成测试位于 `tests/rest_api.rs`、`tests/agui_stream.rs`、`tests/llm_artifacts.rs`、`tests/sandbox_api.rs`（内存 SQLite、`demo_delay_ms=0`、模拟沙箱运行时）。`tests/llm_artifacts.rs` 注入实现 `Llm` trait 的 `FakeLlm`，覆盖模型计划生成 Python 产物、工具路径 / 命令替换以及计划失败、文件生成失败两条回退路径。

**当前验证状态（2026-12-23 更新）**

- 前端：`pnpm run typecheck` 通过；`pnpm exec vitest run tests/unit tests/integration` 22 个文件 260/260 通过（含运行参数 / 完整命令组合、RunPanel 控件、沙箱客户端 `.py` / `.js` 默认命令、远端提问回答接口、远端流缺失终止事件补发 error 用例）；`pnpm run lint`、`pnpm run build`、Playwright e2e 6/6 沿用此前验证记录。
- 后端：Rust 1.100.1 环境 `cargo build` 通过；`cargo test` 全部通过：87 个单元测试 + `agent_tools` 4 + `agui_stream` 7 + `interaction` 5 + `llm_artifacts` 4 + `rest_api` 12 + `sandbox_api` 8（共 127 项）。`agent_tools` 用脚本化 FunctionCall 覆盖 4 个工具的执行、错误回传、路径清洗与轮数 / 次数上限终止；`interaction` 覆盖交互式提问等待 / 回答、用户选择生效与跳过修复轮；`llm_artifacts` 覆盖模型计划、Python 产物、失败回退与多轮追问上下文注入。真实容器分支（`ATOMS_REAL_CONTAINER_TESTS=1`，Podman + `rust:1-bookworm`）实机通过：`.py` 产物运行成功，容器内 `python3 --version` / `rustc --version` / `cargo --version` 均正常，删除会话可回收容器。
- 真实模型联调：以 OpenAI 兼容接口 `deepseek-v4.1-flash` 实测两轮 Python 需求（待办 CLI、CSV 销售统计），模型生成任务计划与 4 个交付文件、全程无回退 `warning`；生成的 `scripts/sales_stats.py` 在 Podman 容器内执行输出正确结果。另实测交互式提问（等待作答、选择写入规划方向、选择跳过修复复检轮）与多轮追问（仅主控流式回复，任务 / 文件不变）均通过；追问中真实工具调用实测通过：模型自主 `list_files → read_file → run_command → write_file` 修改 `scripts/sales_stats.py` 并在沙箱运行验证（命令白名单拒绝 `cd` 后模型自适应改用纯命令）。

## 已知限制

- **真实模型模式的产物形态固定**：固定 4 个交付文件（调研 / 写作 / 编码 / 评审各 1 个）；第二轮的「修复复检」只产生对话与工具调用记录，不重写产物文件；各阶段与文件串行调用模型，整轮耗时取决于模型速度（实测约 2–3 分钟）并消耗 API 额度。
- **真实 LLM 依赖外部服务**：需自备 OpenAI 兼容服务的 Key 与可达的 Base URL；模型输出的长度与质量受模型本身与提示词约束，失败时按级别回退演示计划 / 占位内容 / 演示文案并发送 `warning`。
- **自动化前端 e2e 仍走本地 mock**：真实后端 / 真实模型链路通过后端集成测试与接口级实测验证，尚未接入浏览器自动化 e2e。
- **工具调用范围**：真实工具（function calling）仅在修复复检轮与多轮追问轮启用；首轮调研 / 写作 / 编码 / 评审仍按规划 + 一次性文件生成流程，不调用沙箱工具。
- **工具执行限制**：`run_command` 受终端白名单限制（不含 `sh` / `bash`、`cd` 等），模型可能需要自行调整命令；沙箱运行时不可用时自动回退模拟执行。
- **前端本地缓存与远端数据并存**：远端模式下项目 / 会话列表、会话历史在主进程启动与进入会话时从后端恢复，同时仍写入 `localStorage` 作为离线缓存；`user` 消息与运行态由 AG-UI 流式端点统一落库，前端不重复写入；后端不可用时整条链路回退本地 mock / `localStorage`。
- **沙箱为演示级隔离**：单会话单容器、无交互式 PTY、命令级白名单，生产使用前需按需加固。
- **演示阶段不做兼容性**：`edition = "2024"`、依赖均为最新稳定版，不承诺旧版本工具链兼容。

## 后续可扩展方向

- 前端 e2e 接入真实后端（可用 `FakeLlm` 或受控模型环境），覆盖「发需求 → 模型生成 `.py` → 在容器内运行成功」的浏览器端全链路。
- 真实模型支持每个 Agent 多文件产物，并在修复复检轮自动回写 / 更新产物文件。
- 引入 `bollard` 等 Rust 原生 Docker API 替换 `sandbox.rs` 中的 CLI 调用，路由与事件协议无需改动。
- 为 `ag-ui` / `adk-rust` 依赖补充编译期契约测试，接入 CI 执行 `cargo test`。
- 更多 Agent 角色与可配置的编排流程、真实模型的多模型路由。

## 文档入口

- 前端设计规范：`app/frontend/DESIGN.md`
- 前端模板与命令：`app/frontend/README.md`
- 后端部署与配置：`rust-backend/README.md`
- 接口文档（REST / SSE / AG-UI 映射）：`rust-backend/docs/API.md`
- 验收指南与当前验证状态：`docs/ACCEPTANCE.md`
- 架构评审与验证复核：`docs/REVIEW.md`、`docs/REVIEW-VERIFY.md`
- 环境变量示例：`rust-backend/.env.example`
