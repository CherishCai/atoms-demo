# Atoms 多智能体工作台

输入一句需求，主控 Agent（Mike）把任务拆解并分派给调研 / 写作 / 编码 / 评审子 Agent，流式产出任务计划、设计文档与可运行代码（如 Python 需求生成 `.py`），在浏览器内直接看代码、调参数，并在容器沙箱里真实运行。支持接入任意 OpenAI 兼容大模型与原生 Tools 调用。

![多智能体协作会话](docs/assets/screenshots/01-collaboration.jpg)

*交互式提问确认方向后，主控拆解 4 个子任务并驱动子 Agent 协作；右侧实时同步过程步骤、任务、文件与协作进度。*

| 模块 | 技术栈 | 位置 |
|------|--------|------|
| 前端 | React 18 + Vite 5 + TypeScript + Tailwind + shadcn/ui | `app/frontend/` |
| 后端 | Rust edition 2024，adk-rust 3.0 + axum 0.8 + sqlx 0.9 / SQLite + AG-UI 1.0 | `rust-backend/` |
| 文档 | 功能详解、验收指南、评审记录、截图 | `docs/` |

## 核心功能

### 1. 多智能体协作与交互式提问

- **主控 + 4 个子 Agent**：主控 Mike 负责理解需求、拆解任务、分派给调研 / 写作 / 编码 / 评审子 Agent 并汇总结果，全程以 AG-UI 事件流实时推送到时间线。
- **提问卡片**：主控在关键节点发出单选 / 自定义输入 / 全部跳过的追问卡片（60 秒倒计时）；远端模式下编排会真实等待用户作答（`POST /api/messages/{id}/answer`），用户选择直接影响初版方向与是否执行修复复检轮。
- **协作可视化**：嵌套子任务回复、活动步骤折叠、指派卡片（待接手 / 已接手 / 已完成）、工具调用卡片与右侧任务 / 文件 / 步骤面板。
- **项目与会话**：项目切换、会话历史、标题自动生成、消息复制 / 重新发送与消息队列等完整能力见 [docs/FEATURES.md](docs/FEATURES.md)。

### 2. 真实大模型：任务计划与动态产物

- 设置 `LLM_ENABLED=true` 后，后端通过 adk-rust 的 `OpenAICompatible` 客户端调用任意 OpenAI 兼容服务（OpenAI、DeepSeek、通义千问、vLLM、Ollama 等）。
- **真·模型生成产物**：主控模型输出 JSON 任务计划，决定 4 个交付文件的路径与语言；各角色模型直接生成完整正文（代码自动剥离 Markdown 围栏）。例如 Python 需求产出 `scripts/sales_stats.py`、`todo_cli.py` 与 `docs/*.md`。
- **联动适配**：工具调用目标与默认运行命令随产物语言切换（`.py` → `python3 ...`，`.rs` → `rustc ...`）。
- **失败分级回退**：计划 / 单文件 / 对话阶段失败分别回退演示计划、注释占位内容与演示文案，并发送 `warning`；仅致命错误发送终止性 `error` 并回收会话状态。

### 3. 真实模型 Tools 工具调用

修复复检轮与多轮追问轮通过 OpenAI 兼容 Function Calling 向模型提供 4 个工具，模型可自主读写工作区文件并在沙箱中执行命令验证：

| 工具 | 作用 |
|------|------|
| `list_files` | 列出工作区文件（路径、语言、大小、摘要） |
| `read_file` | 读取文件内容 |
| `write_file` | 创建或覆盖文件（路径清洗，落库并刷新代码面板） |
| `run_command` | 在会话沙箱容器 `/workspace` 执行命令（终端白名单限制，输出与退出码回传模型） |

- 每次调用以真实工具卡片（动作 / 目标 / 入参 / 结果 / 状态）实时展示，结果以 `FunctionResponse` 回传模型继续推理。
- **上限与终止保证**：单轮最多 **256 轮模型调用 / 256 次工具调用**；达到上限立即停止，发送 `warning`（「工具调用已终止：…」）并在回复末尾追加引用块说明原因，前端以专属 toast 提示，随后正常发出 `message_end` / `session_done`，不会无限循环或让页面一直等待。

![真实模型 Tools 工具调用](docs/assets/screenshots/03-tool-calling.jpg)

*真实模型在追问中依次调用 `list_files` → `run_command` → `read_file`，工具卡片展示入参与真实输出。*

### 4. 多轮追问与上下文续聊

- 同一会话再次发送消息时，主控结合历史对话、已产出文件摘要与任务列表直接流式回复，**不重跑**提问 / 拆解 / 分派 / 产物生成流程，不新增任务、文件与步骤。
- 真实模型可在追问中调用工具修改文件并在沙箱运行验证；被中断的旧轮次「已中断」提示会在后续轮次完成回复后自动隐藏。

![多轮追问与上下文续聊](docs/assets/screenshots/04-follow-up.jpg)

*多轮追问：主控基于既有工作区产物直接确认可运行状态，代码面板展示完整的 `app/`、`docs/`、`rust/`、`scripts/` 目录树。*

### 5. 容器沙箱：代码面板、运行参数与终端

- **代码面板**：目录树搜索、行号、多语言语法高亮（Rust / TS / JS / JSON / Markdown / HTML / CSS / Python / Shell / SQL / TOML / YAML）、格式化、自动换行、复制 / 下载、Markdown 源码 / 预览切换、流式写入自动滚动。
- **运行参数 / 完整命令**：运行面板顶部可切换「参数」模式（在默认命令后追加参数）或「完整命令」模式（整体覆盖默认命令），需要传参的脚本（如 `python3 'scripts/sales_stats.py' data/sales.csv --top 10`）可直接运行。
- **容器沙箱**：后端封装 podman / docker CLI 创建单会话容器，产物挂载 `/workspace`（无网络与资源限制），默认镜像 `rust:1-bookworm` 自带 Python 3.11 与 rustc / cargo；运行时或镜像不可用时自动回退模拟运行。
- **终端**：全屏（Esc 退出）、清屏、命令历史（↑ / ↓）、命令与文件补全（Tab / 点击建议）；命令白名单按 shell 语义解析引号、转义、管道与重定向。

![运行参数与沙箱运行](docs/assets/screenshots/02-run-args-sandbox.jpg)

*运行面板追加参数 `--data a.json record -a 1 -c 餐饮 -d 2024-05-01`，在 Podman 容器内运行 `app/mini_ledger.py` 并退出码 0。*

![沙箱终端全屏](docs/assets/screenshots/05-sandbox-terminal.jpg)

*沙箱终端：在 Podman 容器（`rust:1-bookworm`）内离线编译 Rust cdylib，并由 Python 通过 ctypes 调用完成自测。*

### 6. 可控与可靠

- **中断与状态回收**：前端「中断」、离开会话或断开 SSE 流都会取消后台运行并立即回收会话状态（流式消息 / 文件 / 任务 / 待答提问归位），可马上发送新消息。
- **不残留「会话正在运行」**：后端启动时自动回收上次进程残留的 `running` 会话；运行令牌校验保证被中断的旧运行不会覆盖新运行。
- **流式收尾兜底**：远端流提前结束且未收到 `session_done` / `error` 时，前端补发 `error` 收束运行状态，避免页面一直等待。

> 更多次要能力与细节（项目与会话管理、消息队列、代码面板、终端交互、会话导出、连接设置页、AG-UI / REST 数据层与降级回退、测试覆盖明细、已知限制等）见 [docs/FEATURES.md](docs/FEATURES.md)。

## 快速开始

### 前置要求

- **Rust 1.95+**（`edition = "2024"`，`adk-rust 3.0.0` 要求 `rust-version = "1.95"`）；SQLite 由 `sqlx` 捆绑编译，无需单独安装。
- **Node.js 20+** 与 **pnpm**。
- 可选：**podman** 或 **docker**，并提前拉取镜像 `rust:1-bookworm`（真实容器运行与终端需要）。

### 1. 启动后端

```bash
cd rust-backend
cp .env.example .env      # 按需修改 HOST / PORT / 编排模式 / 沙箱配置
cargo run                 # 首次会拉取依赖并编译
```

- 默认监听 `http://127.0.0.1:8080`；健康检查：`curl http://127.0.0.1:8080/api/health`（返回 `llm_mode: "mock" | "llm"`、`sandbox_runtime` 等）。
- 数据库文件默认 `rust-backend/data/multiagent.db`，启动时自动创建并执行迁移（`migrations/0001`–`0006`）。
- 生产构建：`cargo build --release && ./target/release/multiagent-backend`。
- 完整环境变量见 `rust-backend/.env.example` 与 `rust-backend/README.md`。

**接入真实大模型**：在 `rust-backend/.env` 中设置（`rust-backend/.env` 已被 git 忽略，不要把 API Key 提交或写入仓库）：

```dotenv
LLM_ENABLED=true
LLM_API_KEY=你的APIKey
LLM_BASE_URL=https://api.openai.com/v1   # 不带 /chat/completions 后缀
LLM_MODEL=gpt-4o-mini
```

**启用容器沙箱**：安装 podman / docker 并拉取镜像（`podman pull rust:1-bookworm`），`.env` 保持 `SANDBOX_ENABLED=true`、`SANDBOX_RUNTIME=auto` 即可；`SANDBOX_ENABLED=false` 或运行时不可用时自动回退模拟运行。

### 2. 启动前端

```bash
cd app/frontend
pnpm install          # 首次安装依赖
pnpm run dev          # 默认 http://localhost:3000
```

- 默认无需后端：未配置端点时使用内置演示脚本与本地 mock AG-UI 事件流，数据保存在浏览器 `localStorage`。
- 其他脚本：`pnpm run build`（生产构建到 `dist/`）、`pnpm run preview`（本地预览）、`pnpm run lint`、`pnpm run typecheck`、`pnpm run test`、`pnpm run test:e2e`。
- 前端端口相关环境变量：`VITE_PORT`（开发服务器端口，默认 `3000`，已监听 `0.0.0.0`）、`BACKEND_PORT`（Vite `/api` 代理目标端口，默认 `8000`）。

### 3. 连接前后端

任选其一：

1. **后端下发端点（推荐）**：在 `rust-backend/.env` 设置 `AGUI_ENDPOINT=http://127.0.0.1:8080/api/ag-ui`，启动前端后自动通过 `GET /api/config` 获取 AG-UI 端点并切换到远端模式。
2. **页面连接设置**：启动前端后点击侧栏底部齿轮进入 `/settings`（「连接设置」），填写后端地址 `http://127.0.0.1:8080`（无需 `/api` 或 `/ag-ui` 后缀）→「测试连接」→「保存并应用」。地址写入浏览器本地并立即生效；「恢复默认」清除覆盖回到本地演示。
3. **构建期端点**：在 `/api/config` 不可用时，可通过 `VITE_AGUI_ENDPOINT=http://127.0.0.1:8080/api/ag-ui` 指定。

前端连接设置优先级：**本地连接设置覆盖 > `/api/config` 下发的 `AGUI_ENDPOINT`（`/api/config` 不可用时回退 `VITE_AGUI_ENDPOINT`）> 本地 mock**。远端不可用时自动回退本地演示并提示「后端不可用，已回退本地演示」。

### 4. 暴露 80 端口

前端 Vite 默认 `3000`，后端默认 `8080`。如果希望直接通过 `http://<主机>/`（80 端口）访问：

**方式 A：Vite 开发服务器直接监听 80（本地 / 演示最快）**

1. 后端 `.env` 保持 `PORT=8080`，并把 `AGUI_ENDPOINT` 配成**浏览器访问前端时使用的地址** + `/api/ag-ui`，例如：
   - 本机访问：`AGUI_ENDPOINT=http://localhost/api/ag-ui`
   - 局域网访问：`AGUI_ENDPOINT=http://192.168.1.10/api/ag-ui`
2. 启动前端（绑定 1024 以下端口需要 root 权限）：

```bash
cd app/frontend
sudo env PATH="$PATH" VITE_PORT=80 BACKEND_PORT=8080 pnpm dev
```

3. 浏览器访问 `http://<主机>/`：Vite 监听 `0.0.0.0:80`，并把 `/api`（含 `/api/ag-ui` SSE）代理到 `127.0.0.1:8080`，同源访问无需额外 CORS 配置。
   `AGUI_ENDPOINT` 必须与浏览器地址栏的主机一致，否则前端会请求到别的主机或端口。

**方式 B：构建产物 + nginx 反向代理（推荐，稳定且无需 root 运行前端）**

```bash
cd app/frontend
pnpm run build            # 产物输出到 app/frontend/dist
```

后端 `.env` 建议：`HOST=127.0.0.1`、`PORT=8080`、`AGUI_ENDPOINT=http://<浏览器访问地址>/api/ag-ui`（例如 `http://localhost/api/ag-ui`）。

nginx 站点配置（80 端口，静态托管 `dist/` 并反代 `/api/` 到后端）：

```nginx
server {
    listen 80;
    server_name _;

    root /path/to/atoms-demo/app/frontend/dist;
    index index.html;

    location /api/ {
        proxy_pass http://127.0.0.1:8080;   # 末尾不加斜杠，保留 /api 前缀
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_buffering off;                # SSE 流式输出需要关闭缓冲
        proxy_read_timeout 3600s;
    }

    location / {
        try_files $uri $uri/ /index.html;   # SPA 路由回退
    }
}
```

`sudo nginx -t && sudo nginx -s reload` 后访问 `http://<主机>/`。

> 说明：后端自身也可通过 `PORT=80` 直接监听 80（需要 root），但前端页面仍需单独端口或反代，通常不推荐。若要让其它机器直接访问后端 `8080`，将后端 `.env` 的 `HOST` 改为 `0.0.0.0` 并按需收紧 `CORS_ORIGIN`（默认 `*`）；当前无鉴权，公网暴露前请加访问控制。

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
```

**当前验证状态（2026-12-23）**

- 后端：`cargo test` **127 项全部通过**（87 单元 + `agent_tools` 4 + `agui_stream` 7 + `interaction` 5 + `llm_artifacts` 4 + `rest_api` 12 + `sandbox_api` 8）；真实容器分支（Podman + `rust:1-bookworm`）实机通过。
- 前端：`lint` / `typecheck` / `build` 通过；Vitest 单元 + 集成 **22 个文件 260 项全部通过**；Playwright e2e **6/6** 通过（本地 mock 演示引擎）。
- 真实模型联调：OpenAI 兼容接口 `deepseek-v4.1-flash` 实测生成任务计划与 4 个交付文件（含 Python 脚本），脚本在 Podman 容器内运行成功；交互式提问、多轮追问与真实工具调用（`list_files` / `read_file` / `run_command` / `write_file`）均已实测。

更详细的测试覆盖与验收步骤见 [docs/FEATURES.md](docs/FEATURES.md) 与 [docs/ACCEPTANCE.md](docs/ACCEPTANCE.md)。

## 目录结构

```
atoms-demo/
├── app/frontend/     # React 前端（src/、tests/、DESIGN.md、README.md）
├── rust-backend/     # Rust 后端（src/、migrations/、tests/、docs/API.md、README.md）
├── docs/             # 功能详解、验收指南、评审记录、assets/screenshots 截图
└── README.md         # 本文件
```

完整目录说明见 [docs/FEATURES.md](docs/FEATURES.md) 第 11 节。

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
