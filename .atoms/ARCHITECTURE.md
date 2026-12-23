# Architecture Design

## System Overview

1. **前端（`app/frontend/`，React + Vite + TS）**：单页应用，默认内置演示脚本 + `localStorage`（`atoms.multiagent.v1`），经 `MockAgUiEncoder` → `AgUiDecoder` 解码为 UI 事件；配置 `VITE_AGUI_ENDPOINT` 或 `/api/config` 的 `AGUI_ENDPOINT` 后直连后端 SSE。
2. **后端（`rust-backend/`，adk-rust + axum + sqlx/SQLite）**：独立工程，REST CRUD + `POST /api/ag-ui/sessions/{id}/stream`（AG-UI SSE，旧 `GET /api/sessions/{id}/stream` 兼容）+ `/run`、`/terminal`、`/runs`、`/title`、`/api/config`；`LLM_ENABLED=true` 时走 OpenAI 兼容模型，失败回退 `mock.rs`。

## Tech Stack

| Layer | Choice |
|-------|--------|
| Frontend | React 18, Vite 5, TS, Tailwind, shadcn/ui, react-router-dom, lucide-react; 状态 hooks + localStorage |
| Backend | Rust edition 2024 (rust-version 1.95), axum 0.8.9, tokio full, sqlx 0.9.1 (sqlite, runtime-tokio, migrate, chrono, json), tower-http cors/trace, serde, uuid v4, chrono serde, async-stream, futures-util, ag-ui 1.0.0 (axum), adk-rust 3.0.0 (openai) |
| Storage | SQLite（`migrations/0001-0006`） |
| Sandbox | podman/docker CLI 封装（`tokio::process::Command`）+ 模拟回退 |

## Module Design

| Module | Key Files |
|--------|-----------|
| 前端模型/数据/演示 | `src/lib/{types,store,remoteData,connection,demoEngine,agui,aguiClient,sandboxClient,config,highlight,fileTree,formatter,sessionTitle,sessionExport,format}.ts` |
| 前端页面/组件 | `src/pages/{HomePage,SessionPage,ProjectsPage,SettingsPage,ComingSoonPage}.tsx`；`components/{chat,panel,layout,common}/*`（含 CodePanel、FileTree、SandboxDock、RunPanel、TerminalPanel） |
| 连接设置页 | `SettingsPage.tsx` + `lib/connection.ts`（`/api/health` 健康检查）+ `config.ts`（`atoms.connection.v1` 覆盖 / 规范化 / 恢复默认）；`tests/unit/connection.test.ts`、`tests/integration/settingsPage.test.tsx`、`tests/e2e/app.spec.ts` | 前端可配置后端地址并即时切换数据源 |
| 后端入口/基础设施 | `src/{main,lib,config,error,state,db}.rs`、`src/routes/mod.rs` |
| 终端历史与补全 | `app/frontend/src/lib/terminalHistory.ts`；`TerminalPanel` 的 ↑/↓ 历史、Tab 补全与建议条（`tests/unit/terminalHistory.test.ts`、`tests/integration/sandboxPanels.test.tsx`） |
| 远端数据层 | `app/frontend/src/lib/remoteData.ts`（REST 封装 / 探测缓存 / 错误判定）；`workspace.tsx` 的 `hydrate_remote`、`hydrate_session`、`runRemoteWrite`、`refreshSession`；`AppShell` 全局回退提示条；`tests/unit/remoteData.test.ts`、`tests/integration/remoteWorkspace.test.tsx` | 远端模式读写后端并可刷新恢复，失败统一回退本地 |
| 项目页会话管理 | `ProjectsPage.tsx` 的会话搜索、行内重命名（Enter/Esc）、删除确认 `Dialog`；`tests/integration/projectsPage.test.tsx` | 替代原生交互，删除有明确确认 |
| 后端模型/仓储/编排 | `src/{models,repo,orchestrator,mock,agents,title,sandbox,agui}.rs` |
| 后端测试 | `src/*.rs` 内 `#[cfg(test)]`；`tests/{common/mod,rest_api,agui_stream,sandbox_api}.rs` |

## Tech Decisions

| Decision | Choice | Rationale |
|----------|--------|-----------|
| 前端数据层 | 仓储接口 + localStorage | 平台不托管后端，刷新可恢复，形状对齐 API |
| 流式 | 前端不等长分块；后端 SSE 同构事件 | 体验一致，可替换数据源 |
| 真实模型 | `TextBackend::Mock/Llm` 共用编排、SSE 与落库 | 默认零依赖可运行 |
| 数据访问 | sqlx 运行时查询（非编译期宏） | 无需 DATABASE_URL 即可构建（`#[sqlx(json(nullable))]` 需 sqlx `json` feature） |
| AG-UI | `ag-ui 1.0.0` + 后端 `AgUiMapper`（map_stream 补齐终止帧）/ 前端 `AgUiDecoder` | 标准协议，业务事件走 CUSTOM |
| 远端不可用回退 | `aguiClient.runAgUiSession` 与 `sandboxClient.runArtifact` / `runTerminalCommand` 新增 `onFallback`：远端不可达/非 2xx/零事件时回退本地 mock，已输出部分事件后中断则发 `error` 收尾；`AppShell` 全局显示 `backend-fallback-notice` 提示条 + toast；远端 404（本地演示会话）/ 409（会话运行中）属业务错误，经 `onRemoteRejected` toast 提示而不触发「后端不可用」回退 | 保证演示不卡在加载态、不白屏，业务错误不误报 |
| 连接设置 | `localStorage` 键 `atoms.connection.v1` 保存规范化后端基址，优先级：本地覆盖 > `/api/config`（`AGUI_ENDPOINT` / `API_BASE_URL`）> `VITE_*` 环境变量 > 本地 mock；保存/恢复默认后 `resetRemoteState()` 并刷新远端工作区；「测试连接」请求 `GET {base}/api/health` | 无需改环境变量即可切换后端，演示默认零配置 |
| 阶段级失败与状态回收 | 后端阶段级 LLM 失败发非终止 `EngineEvent::Warning`（AG-UI `CUSTOM warning`）并回退演示文案；`AgUiMapper` 终止守卫丢弃 `RUN_FINISHED`/`RUN_ERROR` 之后的事件；致命错误时 `recover_after_failure` 把会话回写 `idle`、进行中任务/步骤回 `pending`、流式消息标 `error` | 避免 `RUN_ERROR` 后继续发事件与 409 死锁 |
| 远端续跑 | 远端模式无续跑语义：`SessionPage` 将「继续任务」切换为「重新发起本轮」，不传 `resume` 直接发起新的一轮 | 文案与行为一致，避免静默整轮重跑 |
| 远端数据层 | REST + `GET /api/health` 探测缓存（base+30s TTL），404/409 静默，其它失败标记降级并回退本地；创建提交本地 id（后端 `id?` 可选字段） | 复用后端既有接口，默认本地 mock 行为不变 |
| 项目页会话管理 | 定时筛选搜索 + 行内重命名（Enter 保存 / Esc 取消）+ Radix `Dialog` 删除确认 | 避免原生 `confirm`，操作可达且可撤销 |
| 沙箱 | CLI 封装 + 模拟回退，`SANDBOX_RUNTIME=auto` 优先 podman | 零新依赖，接口稳定 |

## Data Contract

- `Project/Session/Message/Task/FileArtifact/ProcessStep/Agent` 见 `app/frontend/src/lib/types.ts` 与 `rust-backend/src/models.rs`；`Message.kind`: normal|summary|dispatch|activity|question|assignment，含 `task_ref/run_ref/question/assignment/tools/parent_ref`；`Agent.personName`（后端 `AgentRole.person_name` 序列化为 `personName`）。
- `GET /api/config` → `{ API_BASE_URL, AGUI_ENDPOINT }`；`AGUI_ENDPOINT` 默认空。
- `RunRecord { id, session_id, file_id?, command, status, output, exit_code?, container_id?, runtime, created_at, finished_at? }`；`TerminalLine` 为前端本地状态。
- 运行/终端 SSE：AG-UI `CUSTOM`（`run_started/run_output/run_finished/terminal_output/terminal_done`，value 键 camelCase：`runId/sessionId/exitCode`）。
- AG-UI 映射：`session_status`→RUN_STARTED+CUSTOM；消息→CUSTOM message + TEXT_MESSAGE_*；工具→TOOL_CALL_*；步骤→STEP_*；其余同名 CUSTOM；`session_done`→RUN_FINISHED；`warning`→CUSTOM warning（非终止）；`error`→RUN_ERROR（终止，之后丢弃后续事件）。
- 会话导出（`src/lib/sessionExport.ts`）：Markdown/JSON（`version:1`）；会话标题规则见 `title.rs` / `sessionTitle.ts`（≤24 字符、≤9 词）。

## File Tree Plan

- `app/frontend/`：`src/{lib,components,pages}`、`tests/{unit,integration,e2e}`、`DESIGN.md`、`vitest.config.ts`
- `rust-backend/`：`Cargo.toml`、`src/*`、`src/routes/mod.rs`、`tests/*`、`migrations/0001-0006`、`docs/API.md`、`README.md`、`.env.example`

## Implementation Guide

1. 前端：tokens → 仓储/演示引擎 → 布局 → 首页 → 会话页 → 项目/占位页。
2. 后端：模型 → 迁移 → 仓储 → 编排/AG-UI → 沙箱 → 路由 → 文档。
3. 验证：前端 `lint/typecheck/build` + `vitest` + Playwright e2e；后端无 Rust 工具链仅静态审查。
