# Atoms 多智能体工作台

一个「AI Agent 多智能体协作」初版工程：前端为 React 单页应用（`app/frontend/`），后端为独立的 Rust 工程（`rust-backend/`，adk-rust + axum + SQLite）。主控 Agent（Mike）负责理解需求、拆解任务、分派给调研 / 写作 / 编码 / 评审子 Agent 并汇总结果；整个协作过程以流式事件驱动，支持在浏览器内直接演示，也可连接真实后端与真实大模型。

## 核心能力

- **多智能体对话流**：时间线展示用户消息、主控与子 Agent 回复、嵌套「子任务回复」、活动卡片（已处理步骤折叠）、消息复制 / 重新发送、中断后「继续任务」续跑。
- **项目与会话管理**：项目列表 / 新建 / 切换、会话创建与历史记录、会话标题自动生成（首条消息 ≤10 词直接作标题，>10 词总结，≤24 字符 / ≤9 词）；项目页支持会话搜索、行内重命名（Enter 保存 / Esc 取消）与删除确认弹窗。
- **提问卡片与消息队列**：主控在关键节点发出单选 / 自定义输入的追问卡片（倒计时自动继续、「全部跳过」），运行中输入的消息进入队列并在本轮结束后自动发送。
- **指派卡片与工具调用层级**：主控 → 子 Agent 的指派卡片（待接手 / 已接手 / 已完成），工具调用卡片（思考意图、动作、入参 / 结果展开）。
- **代码面板**：深色代码查看器，含文件目录树（搜索、展开 / 收起）、行号、多语言语法高亮（Rust / TS / JS / JSON / Markdown / HTML / CSS / Python / Shell / SQL / TOML / YAML）、格式化、自动换行、复制 / 下载、Markdown 预览、流式写入自动滚动。
- **运行与终端（容器沙箱）**：对产物执行构建 / 运行，底部停靠区切换「运行输出 / 终端」，支持全屏（Esc 退出）、清屏、命令历史（↑ / ↓）、命令与文件补全（Tab / 点击建议）；后端封装 podman / docker CLI，不可用时自动回退模拟运行。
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
│   ├── src/                   # main、lib、config、state、db、models、repo、mock、orchestrator、agui、title、sandbox、agents、routes、error
│   ├── migrations/            # 0001–0006 SQL 迁移
│   ├── tests/                 # REST / AG-UI / 沙箱集成测试（内存 SQLite）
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

后端默认使用内置演示编排（`src/mock.rs`，不发起外部请求）。设置以下环境变量即可切换到任意 OpenAI 兼容的 Chat Completions 服务（OpenAI、DeepSeek、通义、vLLM、Ollama 等）：

| 变量 | 说明 |
|------|------|
| `LLM_ENABLED=true` | 启用真实模型（adk-rust `OpenAICompatible` 客户端） |
| `LLM_API_KEY` | 服务 API Key（启用时必填） |
| `LLM_BASE_URL` | 接口 Base URL，不带 `/chat/completions`（如 `https://api.openai.com/v1`） |
| `LLM_MODEL` | 模型名（如 `gpt-4o-mini`、`deepseek-chat`）；会话首条消息 >10 词时也用它总结标题 |

演示与真实模式共用同一套编排流程、SSE / AG-UI 事件与落库逻辑；单个阶段调用失败时发送非终止的 `warning` 事件（前端以 toast 轻提示展示）并回退该阶段的演示文案，整轮协作仍可完成（致命错误才发送终止性的 `error` 并回收会话状态，含流式文件归位为 `done`）。

## 沙箱运行前置要求

「运行」与「终端」默认走容器沙箱：后端用 `tokio::process::Command` 封装 **podman** 或 **docker** CLI，为每个会话创建隔离容器并把产物目录挂载到容器内 `/workspace`。

- 需本机已安装 `podman` 或 `docker`，并提前拉取镜像（默认 `rust:latest`：`podman pull rust:latest`）。
- `SANDBOX_ENABLED=false` 或运行时均不可用（`SANDBOX_RUNTIME=none` / 未检测到）时，自动回退「模拟运行 / mock 终端」，接口与事件行为一致。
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
```

- 单元测试内嵌于 `src/*.rs` 的 `#[cfg(test)]` 模块（配置、沙箱命令校验、标题规则、mock 文案、AG-UI 映射等）；集成测试位于 `tests/rest_api.rs`、`tests/agui_stream.rs`、`tests/sandbox_api.rs`（内存 SQLite、`demo_delay_ms=0`、模拟沙箱运行时）。

**当前验证状态（截至收尾轮）**

- 前端：`pnpm run lint`、`pnpm run typecheck`、`pnpm run build` 通过；`pnpm exec vitest run tests/unit tests/integration` 22 个文件 247/247 通过；`pnpm exec playwright test tests/e2e` 6/6 通过。
- 后端：**当前构建环境没有 Rust 工具链（无 `cargo` / `rustc`），后端代码未实际编译、`cargo test` 未运行**；已逐文件人工静态审查并修复可确定的问题（如 `sqlx` 启用 `json` feature），本轮新增/修改的后端代码（阶段级失败改为非终止 `warning`、`AgUiMapper` 终止守卫、`recover_after_failure` 会话状态回收与流式文件状态归位、沙箱路径保留中文与完整相对路径默认命令、mock `.rs` 产物可独立编译运行）仅做静态核对与括号配平检查；外部 crate（`ag-ui 1.0`、`adk-rust 3.0`、`sqlx 0.9` 的 `#[sqlx(json(nullable))]`）的方法签名与属性语法仍需在有 Rust 环境时以 `cargo build` / `cargo test` 复核。

## 已知限制

- **后端未编译验证**：因环境无 Rust 工具链，`rust-backend` 仅完成静态审查，未实际 `cargo build` / `cargo test`；首次在有工具链的机器上构建时可能需要按实际 crate API 微调。
- **容器真实分支未实机运行**：沙箱的 podman / docker 容器创建、产物挂载与容器内执行路径已实现，但当前环境无容器运行时，仅验证了模拟回退路径。
- **前端本地缓存与远端数据并存**：远端模式下项目 / 会话列表、会话历史在主进程启动与进入会话时从后端恢复，同时仍写入 `localStorage` 作为离线缓存；`user` 消息与运行态由 AG-UI 流式端点统一落库，前端不重复写入；后端不可用时整条链路回退本地 mock / `localStorage`。
- **远端端到端未实机联调**：远端数据层的单元 / 集成测试基于内存 REST mock 后端，当前环境未启动真实 rust-backend 进行浏览器端到端联调。
- **演示阶段不做兼容性**：`edition = "2024"`、依赖均为最新稳定版，不承诺旧版本工具链兼容。

## 后续可扩展方向

- 在有 Rust 工具链的环境完成 `cargo build` / `cargo test`，并用真实后端跑通远端数据层与流式协作的浏览器端到端联调。
- 引入 `bollard` 等 Rust 原生 Docker API 替换 `sandbox.rs` 中的 CLI 调用，路由与事件协议无需改动。
- 为 `ag-ui` / `adk-rust` 依赖补充编译期契约测试，接入 CI 执行 `cargo test`。
- 更多 Agent 角色与可配置的编排流程、真实模型的多模型路由。

## 文档入口

- 前端设计规范：`app/frontend/DESIGN.md`
- 前端模板与命令：`app/frontend/README.md`
- 后端部署与配置：`rust-backend/README.md`
- 接口文档（REST / SSE / AG-UI 映射）：`rust-backend/docs/API.md`
- 环境变量示例：`rust-backend/.env.example`
