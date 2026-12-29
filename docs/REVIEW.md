# 架构与一致性评审

> 说明：本文件为历史评审快照（早于 Agent 独立上下文、追问分派与 `AskUserQuestion` 流程改造）；最新测试数量、e2e 复跑状态与当前能力以 `docs/ACCEPTANCE.md` 为准。

- 评审对象：`app/frontend`（React 19 + Vite 7 + TS）、`rust-backend`（Rust edition 2024 / axum 0.8 / sqlx 0.9 / adk-rust 3.1 / ag-ui 1.0）、根目录 `README.md`、`docs/FEATURES.md`、`docs/ACCEPTANCE.md`、`app/frontend/DESIGN.md`、`rust-backend/README.md`、`rust-backend/docs/API.md`
- 结论：前后端契约一致；后端已完成编译与全量测试；真实 Podman 容器与真实 OpenAI 兼容大模型（模型生成 `.py` 产物并在容器内运行）均已联调通过；后端可直接托管前端构建产物（单服务）并自动推导同源 AG-UI 端点。

## 1. 总体评价

| 维度 | 评价 | 说明 |
|---|---|---|
| 文档与实现一致性 | 一致 | 路由路径、AG-UI 事件名、字段命名（snake_case，仅 `AgentRole.personName` 为 camelCase）、迁移 0001–0009 与 `models.rs` 逐项对应；默认沙箱镜像、默认运行命令、真实模型能力、前端静态托管（`FRONTEND_DIST` / 同源端点推导）均已同步到文档 |
| 前后端契约完整性 | 完整 | REST / SSE 端点、AG-UI SSE、运行 / 终端 SSE、沙箱客户端与回退逻辑均有对应实现；`tests/rest_api.rs`、`tests/agui_stream.rs`、`tests/sandbox_api.rs`、`tests/static_frontend.rs` 覆盖 |
| 架构合理性与可维护性 | 良好 | `lib.rs` 暴露 `build_app` 便于集成测试，并在托管前端时挂载 `ServeDir`（SPA 回退、API 兜底优先）；`remoteData.ts` 单一数据访问层；`workspace.tsx` 统一归约；`agui.ts` 编解码对称；模型计划与产物生成集中在 `planner.rs` |
| 真实链路可用性 | 可用 | `cargo test` 151 项全过；Podman + `rust:1-bookworm` 真实容器运行 `.py` 成功；OpenAI 兼容 `deepseek-v4.1-flash` 端到端生成计划与产物并运行；`pnpm run build` 后单服务托管页面与 API 实测通过；前端需求会话选 Node 镜像、沙箱网络开关与路线 A 静态预览（真实 Podman 构建 + 浏览器 iframe 交互验证）已测试 |

## 2. 关键链路现状

1. **AG-UI 协议与回退语义**：阶段级模型失败发送非终止 `CUSTOM warning` 并回退演示文案；仅致命错误发送终止性 `error`（`AgUiMapper` 带终止守卫），并回收会话状态、任务 / 步骤、流式消息与流式文件状态。
2. **真实模型任务计划与产物（`src/planner.rs`）**：主控模型按固定 4 个角色（调研 / 写作 / 编码 / 评审）输出 JSON 计划决定交付文件路径与语言（路径清洗去除 `..` 与非法字符）；各角色模型直接生成完整文件正文（代码文件剥离外层围栏）；工具调用的读写目标与检查命令随计划替换（`.py` → `python3 -m py_compile '<path>'`，`.js` → `node --check '<path>'`）。计划解析失败回退演示计划，文件生成失败写入对应语言注释的占位内容，均发送 `warning`。
3. **真实模型工具调用**：修复复检轮与多轮追问轮通过 OpenAI function calling 提供 `list_files` / `read_file` / `write_file` / `run_command`（`src/agent_tools.rs`）；工具调用以真实 `tool_update` 卡片展示，写文件同步代码面板，命令在会话沙箱执行（白名单限制；仅模拟运行时走模拟执行，真实运行时容器故障显式失败），结果以 `FunctionResponse` 回传模型（最多 256 轮模型调用 / 256 次工具调用；达到上限发送 `warning`，前端以「工具调用已终止」toast 展示原因并在回复内追加引用说明，随后正常 `message_end` / `session_done`；前端对缺失终止事件的远端流补发 `error` 收尾）。
4. **中断与状态回收**：`POST /api/sessions/{id}/interrupt` 取消后台运行并立即回收会话状态；SSE 连接断开只结束订阅不取消 worker，EventHub 保留本轮事件历史，`GET /api/ag-ui/sessions/{id}/stream` 重连后重放并续听输出；服务启动时 `recover_stale_running_sessions` 回收上次进程残留的 `running` 会话，避免「会话正在运行」卡死。
5. **交互式提问与多轮追问**：首轮 `kind=question` 卡片等待 `POST /api/messages/{id}/answer`（最长 60 秒，超时 / 跳过按默认选项继续），用户选择影响规划方向与是否执行修复复检轮；同一会话再次发送消息走上下文追问回复，不重跑两轮编排。
6. **容器沙箱（`src/sandbox.rs`）**：默认镜像 `rust:1-bookworm`（自带 Python 3.11、rustc、cargo）；按会话首条用户消息识别前端需求（与演示编排共用前端关键词），前端会话改用 `SANDBOX_IMAGE_NODE`（默认 `node:24-bookworm`），其余使用默认镜像；容器带 `atoms.image` 与 `atoms.network` 标签，镜像或网络模式不一致时自动重建，Node 镜像不可用时回退默认镜像；默认 `--network none` 禁网，`SANDBOX_NETWORK_ENABLED=true` 可选使用运行时默认网络（`/api/health` 返回 `sandbox_network_enabled`）；默认运行命令覆盖 `.py`（`python3 '<path>'`）、`.js/.mjs/.cjs`（`node '<path>'`）、`.rs`（`rustc` 编译运行）、`.md`、`.json` 等；容器内命令以非登录 shell（`sh -c`）执行，保留镜像 ENV 的 PATH（如 `/usr/local/cargo/bin`）；产物挂载目录解析为宿主机绝对路径，兼容中文与空格文件名并剔除路径穿越；启动时未检测到可用运行时使用模拟运行（已启用真实运行时后容器故障显式失败）。
7. **数据契约与前端远端层**：`remoteData.ts` 封装 REST 读写与健康探测，项目 / 会话创建沿用本地生成的 `id`；会话标题规则前后端同口径（≤10 词直接取首条消息，>10 词模型总结，≤9 词 / ≤24 字符，失败回退本地规则）；连接设置页支持覆盖后端地址并即时重连。
8. **后端直接托管前端（`src/lib.rs` / `src/config.rs` / `src/routes/mod.rs`）**：`FRONTEND_DIST`（默认 `../app/frontend/dist`）存在 `index.html` 时，`build_app` 通过 `ServeDir` 托管静态资源并回退 `index.html`（SPA 路由）；`/api` 路由与未知 `/api/*`、`/api`、`/api/` 的 JSON 404 兜底不受影响；找不到产物时 `GET /` 仍返回服务信息 JSON。`AGUI_ENDPOINT` 显式配置优先；留空且托管前端时，`/api/config` 按 `X-Forwarded-Host` / `Host` 与 `X-Forwarded-Proto` 自动推导同源 `<origin>/api/ag-ui`。
9. **测试体系**：后端单元测试内嵌于 `src/*.rs`，集成测试位于 `tests/rest_api.rs`、`tests/agui_stream.rs`、`tests/llm_artifacts.rs`（FakeLlm 注入）、`tests/sandbox_api.rs`（含 `ATOMS_REAL_CONTAINER_TESTS=1` 启用的真实容器分支）、`tests/interaction.rs`、`tests/agent_tools.rs`、`tests/static_frontend.rs`（临时 `dist` 目录验证静态托管与端点推导）与 `tests/preview_api.rs`（静态预览托管 / 路径穿越 / 清理 / 模拟运行时提示）；前端有单元 / 集成（Vitest，23 文件 268 项）、基于本地演示引擎的 Playwright 默认 e2e（6/6）与真实后端 Node / 预览 e2e（`tests/e2e/react-preview.spec.ts`，`E2E_REAL_BACKEND=1`；本节为历史记录，当时全部通过，早于 `AskUserQuestion` 流程改造，最新复跑状态见 `docs/ACCEPTANCE.md`，最近一轮 mock LLM 下为 2 passed + 1 skipped）。

## 3. 当前边界与已知限制

- 真实模型模式首轮固定 4 个交付文件（每个角色 1 个），首轮生成阶段不调用工具；修复复检轮与后续追问可通过工具修改 / 新增文件并在沙箱执行命令；各阶段与文件串行调用模型，耗时取决于模型速度并消耗 API 额度。
- 真实模型依赖外部 OpenAI 兼容服务（需自备 Key 与可达的 Base URL）；模型输出长度与质量受模型与提示词约束。
- 前端默认 Playwright e2e 仍基于本地 mock 演示引擎；真实后端 Node / React 预览链路已由 `tests/e2e/react-preview.spec.ts`（`E2E_REAL_BACKEND=1`）覆盖（历史全部通过，早于 `AskUserQuestion` 流程改造；最新复跑状态见 `docs/ACCEPTANCE.md`），其余真实模型链路通过后端集成测试与接口级实测验证。
- 沙箱为演示级隔离：单会话单容器、命令级白名单、无交互式 PTY；多人共享环境需改用命令模板白名单并加固运行时隔离。
- 后端静态托管读取构建产物目录：前端代码改动后需重新 `pnpm run build` 才会生效；未构建时后端仍只提供 API 与 JSON 服务信息。
- 无用户体系与鉴权（单一工作空间）；演示期不做历史数据兼容。（历史快照；当前已实现可选管理员登录与 `API_TOKEN` 访问令牌，见 `README.md` 与 `docs/FEATURES.md` 第 10 节）

## 4. 后续方向

- 前端 e2e 接入真实后端（`FakeLlm` 或受控模型环境），覆盖「发需求 → 生成 `.py` → 运行成功」的浏览器端全链路。
- 真实模型支持每个 Agent 多文件产物，并在修复复检轮自动回写产物文件。
- 引入 `bollard` 等 Rust 原生 Docker API 替换 CLI 调用，路由与事件协议保持不变。
- 接入 CI 执行 `cargo test` 与前端测试。（已完成，见 `.github/workflows/ci.yml`）
