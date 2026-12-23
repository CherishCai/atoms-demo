---
last_updated: 2026-12-22T00:00:00Z
---

# Requirements & Progress

## Requirements Overview

- 多智能体对话流、任务/文件面板、流式输出与过程可视化、SQLite/localStorage 持久化
- 项目与会话管理、5 个预置 Agent 角色、主控拆解分派汇总
- 前端模拟数据完整交互 + 可部署 Rust 后端工程（adk-rust/axum，REST + AG-UI SSE + docs）

## User Stories

- 创建/切换项目，在项目内开会话并看到主控拆解→分派→汇总
- 流式查看各 Agent 回复与协作过程，侧边面板查看任务/文件/代码/运行/终端
- 历史会话与消息持久化，可导出 Markdown/JSON；开发者可部署后端接真实模型

## Task Breakdown

| ID | Task | Assignee | Status | Deps |
|----|------|----------|--------|------|
| T1-T3 | 需求梳理、数据契约、前端骨架 | Mike | done |  |
| T4-T7 | 会话管理、对话流、信息面板、演示脚本 | Mike | done | T1 |
| T8-T12 | Rust 后端（配置/存储/编排/SSE/文档） | Mike | done | T2 |
| T13 | 第一轮：静态对接修复（/api/config、personName）+ 会话导出 | Alex | done | T12 |
| T14 | 第二轮：Rust 后端静态编译审查与修复 | Alex | done | T13 |
| T15 | 第二轮：体验增强（终端历史命令 ↑/↓ + 建议/补全） | Alex | done | T13 |
| T16 | 第二轮：全量验证、文档与收尾 | Alex | done | T14,T15 |
| T17 | 第三轮：项目级交付 README、远端不可用回退、最终一致性与清理 | Alex | done | T16 |
| T18 | 第四轮：远端数据层闭环（REST 读写/探测/回退）+ 项目页会话搜索/重命名/删除确认 | Alex | done | T17 |
| T19 | 第五轮：连接设置页（/settings）+ 按评审逐项修复（AG-UI warning/终止守卫/失败状态回收/沙箱路径/远端续跑/404-409 业务错误） | Alex | done | T18 |
| T20 | 第六轮：P2 收尾清理（标题口径统一、error 会话作用域、终端白名单收紧、认证占位清理、超时 wait、远端提问兜底、项目排序）+ 最终全量回归 | Alex | done | T19 |
| T21 | 第七轮：复核 P2-a/b/c 修复（失败回收流式文件归位、warning 事件前端消费、沙箱运行/终端 404/409 业务错误）+ 最终验证 | Alex | done | T20 |

## Progress Log

- 2026-12-21 T1-T12 全部完成：前端 React 应用（项目/会话、对话流、活动卡、提问卡、队列、指派卡、工具卡、代码面板+目录树+高亮+格式化、运行/终端停靠区+全屏、窄视口布局），rust-backend（迁移 0001-0006、模型/仓储/编排/mock/agui/沙箱/路由/单测+集成测试），均有 lint/build 或无工具链静态核对记录。
- 2026-12-22 全量验收（第一轮）：新增 `GET /api/config`、`AgentRole.personName`、会话导出；前端 vitest 16 文件 172/172、Playwright e2e 5/5、lint/typecheck/build 通过；后端无 cargo 仅静态核对。
- 2026-12-22 第二轮完成（静态审查 + 终端历史/补全）：rust-backend 逐文件人工核对，修复 `Cargo.toml` sqlx 补 `json` feature（`#[sqlx(json(nullable))]` 需要）、`agui.rs` `state.role.clone()`；括号配平脚本全 19 个 .rs 通过；ag-ui 1.0 / adk-rust 3.0 外部 API 签名、sqlx 0.9 `json(nullable)` 属性语法、`Llm` trait Send+Sync 等列为存疑点（无 cargo 无法编译）。前端新增 `src/lib/terminalHistory.ts`（`historyFromLines/stepHistory/suggestCommands/completeCommand`），`TerminalPanel` 支持 ↑/↓ 历史与草稿恢复、Tab 补全、建议条点击填入（`data-testid="terminal-suggestions"`，busy 隐藏），`SandboxDock`/`SessionPage` 传入会话文件名；新增 `tests/unit/terminalHistory.test.ts` 与集成/e2e 用例，DESIGN.md、README 同步。验证：lint/typecheck/build 通过，vitest 17 文件 184/184，Playwright 5/5，临时产物已清理。
- 2026-12-22 第三轮收尾完成（交付整理 + 远端不可用回退）：新增根目录 `/workspace/README.md`（核心能力、目录结构、前后端快速开始与脚本、AG-UI 对接与切换、真实 LLM 变量、沙箱前置要求、测试与验证状态、已知限制与扩展方向、文档入口）。前端实现远端后端不可用回退：`aguiClient.runAgUiSession` 新增 `onFallback`，远端不可达 / 非 2xx / 无流 / 零事件时回调并自动走本地 mock（已输出部分事件后中断则发 `error` 收尾）；`sandboxClient.runArtifact` / `runTerminalCommand` 同样支持 `onFallback` 并回退 mock（HTTP 400 白名单拒绝不回退）；`SessionPage` 显示提示条 `data-testid="backend-fallback-notice"`（`role="status"`，文案「后端不可用，已回退本地演示」+ 原因 +「知道了」）并 toast。新增单测（aguiClient 6 条、sandboxClient 5 条）与集成用例 1 条，DESIGN.md 补「远端不可用回退」。验证：lint/typecheck/build 通过，vitest 17 文件 196/196，Playwright 5/5，临时产物已清理；后端无 cargo 未编译。
- 2026-12-22 第四轮完成（远端数据层 + 项目管理体验）：新增 `src/lib/remoteData.ts`（`/api/health` 探测与 base+30s TTL 缓存、项目/会话/消息/任务/文件/步骤/运行记录 REST 封装、`RemoteError` 与 404/409 判定、`VITE_REMOTE_DATA=0/1` 开关）；`workspace.tsx` 新增 `hydrate_remote`/`hydrate_session` 归约、串行写队列 `runRemoteWrite`、`refreshSession`/`refreshRemoteWorkspace`/`waitForRemoteWrites`/`updateSession`/`notifyRemoteFallback`，启动水合与进入会话恢复五类数据，写操作乐观更新并提交本地 id（后端 `CreateProject.id`/`CreateSession.id` 可选字段与 409 冲突，`docs/API.md` 同步）；`addUserMessage` 不再重复 POST 消息或提前 PATCH status（由 AG-UI 流式端点落库）；回退提示条移入 `AppShell` 全局渲染；`ProjectsPage` 新增会话搜索、行内重命名（Enter/Esc）与删除确认 `Dialog`。新增单测 `remoteData.test.ts`(14)、集成 `remoteWorkspace.test.tsx`(6)/`projectsPage.test.tsx`(4)。验证：lint/typecheck/build 通过，vitest 20 文件 220/220，Playwright 5/5，临时产物已清理；后端无 cargo 仅静态核对与括号配平检查。
- 2026-12-22 第五轮完成（连接设置页 + 评审修复）：新增 `/settings`（兼容 `/coming-soon/settings`）连接设置页（`SettingsPage.tsx`、`lib/connection.ts`：`/api/health` 测试连接、`atoms.connection.v1` 本地覆盖优先于 `/api/config` 与 `VITE_*`、保存/恢复默认即时刷新），侧栏齿轮入口改为跳转 `/settings` 并移除 `COMING_SOON.settings`；新增单测 `connection.test.ts`(11)、集成 `settingsPage.test.tsx`(6)、e2e 1 条。按评审逐项修复：后端阶段级 LLM 失败改发非终止 `EngineEvent::Warning`（AG-UI `CUSTOM warning`）、`AgUiMapper` 加终止守卫丢弃 `RUN_FINISHED`/`RUN_ERROR` 后事件、致命错误走 `recover_after_failure` 回收会话 `idle` 并回落任务/步骤/流式消息；沙箱写入保留中文与原始相对路径（新增 `sandbox_rel_path`）、默认命令改用完整相对路径并与前端 `defaultRunCommand` 对齐；mock 与演示 `.rs` 产物去掉外部 crate 依赖并加 `fn main()` 可独立编译运行；前端 `RemoteHttpError` 区分 404/409 业务错误（`onRemoteRejected` toast，不回退提示条）、远端模式「继续任务」改为「重新发起本轮」；清理 `config.ts` 调试日志。同步更新 `DESIGN.md`、根 `README.md`、`rust-backend/README.md`、`docs/API.md` 与 `.atoms/ARCHITECTURE.md`。验证：lint/typecheck/build 通过，vitest 22 文件 239/239，Playwright 6/6，临时产物已清理；后端无 cargo 仅静态核对与括号配平检查（未编译）。
- 2026-12-22 第六轮完成（评审 P2 收尾清理 + 最终全量回归）：P2-1 会话标题省略号前后端统一为**不带省略号**（`title.rs` `local_title`、`sessionTitle.ts` `localTitle` 直接按上限截断，同步测试与 `docs/API.md`、`rust-backend/README.md`、`DESIGN.md`；截断示例现为「Rust React 多智能体协作工」）；P2-2 `EngineEvent::Error` 增加 `#[serde(default)] session_id: Option<String>`（`orchestrator.rs` 传当前会话、`agui.rs` 匹配与测试同步），前端 `types.ts` 加可选 `session_id`，`AgUiDecoder` 解码 `RUN_ERROR` 时补 `ctx.sessionId`，mock / 沙箱 / 连接错误也带 `sessionId`；`workspace.tsx` 的 `error` 归约按 `session_id` 只收尾出错会话（流式消息→error、等待提问→skipped、流式文件→done、进行中任务/步骤→pending、running 会话→done），缺省时保持全局收尾，新增工作区单测 1 条；P2-3 终端白名单移除 `sh`/`bash`（保留 `node`/`python` 等运行时），测试改用 `cargo build --fail`，并在 `sandbox.rs` 注释与文档说明「首词过滤 + 黑名单 + 容器隔离」多层防护与多人环境的命令模板建议；P2-4 删除认证占位（`AuthCallback.tsx`、`AuthError.tsx`、`lib/api.ts` 及 `/auth/callback`、`/auth/error` 路由），博客 SEO 预渲染相关（`blog-routes.tsx`、`pages/blog`、`components/blog`、`lib/blog.ts`、`prerender/`）因被 `vite.config.ts` 引用且有 `prerender/blog.test.js` 依赖而保留，并在根 `README.md` 目录说明标注为平台模板预留；P2-5 `sandbox.rs` `exec_stream` 的 `Ok(Err)` 与超时分支在 `kill` 后补 2 秒兜底 `wait` 回收子进程；P2-6 `waitForAnswer` 注释明确仅本地 mock 使用，`SessionPage.launchRun` 的 `finally` 对未答提问 `resolve({ skip: true })` 兜底；P2-7 已于第五轮完成；P2-8 `workspace.tsx` 新增 `sortProjects`，在 `create_project`/`update_project`/`sync_project`/`hydrate_remote` 后按 `updated_at` 降序保持「最近更新在前」（与后端 `list_projects` 一致），新增工作区排序单测 1 条。验证：`pnpm run lint`、`pnpm run typecheck`、`pnpm run build` 通过，vitest 22 文件 **241/241** 通过，Playwright **6/6** 通过；后端无 cargo 未编译，仅静态核对（`EngineEvent::Error` 所有构造/匹配点已更新）与 8 个改动 .rs 文件括号配平通过；临时产物已清理。剩余已知限制：后端未编译、容器真实分支未实机运行、远端联调基于 mock、终端白名单为演示级防护、博客预渲染为平台模板预留。
- 2026-12-22 验收复核与验收指南：新增 `/workspace/docs/REVIEW-VERIFY.md`（逐条复核 P0-1~P2-8：P0-2/3/4/5、P1-1~5 已修复，P2 全部已修复/合理保留，唯一未修复为 P0-1 后端未编译即环境限制，结论「前端演示路径可交付验收」；新发现 P2-a 失败回收未归位 streaming 文件产物、P2-b 前端未解码 `CUSTOM warning`、P2-c 运行/终端接口 404/409 仍按普通错误回退）；新增 `/workspace/docs/ACCEPTANCE.md`（5 分钟快速体验路径、本地对接 Rust 后端、测试与验证状态、已知限制与后续方向、文档入口）。复核只读：未改 `docs/REVIEW.md` 与业务代码；本轮复核实跑 vitest 22 文件 241/241，未重跑 lint/typecheck/build/e2e，后端仍无 cargo 未编译。
- 2026-12-22 第七轮完成（复核 P2-a/b/c 修复 + 最终验证）：P2-a `orchestrator.rs` `recover_after_failure` 在回收会话/任务/步骤/消息后新增 `repo::list_files` 遍历，把 `status == "streaming"` 的 `file_artifacts` 经 `repo::update_file_content(..., "done")` 归位为 `done`（保留已落库内容与大小），`tests/agui_stream.rs` 的 `recover_after_failure_resets_running_session_and_children` 新增 `fil_recover_1`(streaming)/`fil_recover_2`(done) 断言归位与未受影响；P2-b 前端补齐 `CUSTOM warning` 解码链路：`types.ts` 新增 `EngineEvent` 的 `{type:'warning', message, session_id?}`，`agui.ts` `AGUI_CUSTOM.warning` + `AgUiDecoder.pushCustom` 分支 + `MockAgUiEncoder` 编码分支，`workspace.tsx` `applyEngineEvent`（hook）收到 warning 时 toast「部分阶段已回退演示文案」+ 原因、归约 `case 'warning': return state` 不改任何状态；P2-c `sandboxClient.ts` 运行/终端接口非 2xx 改抛 `RemoteHttpError`，`RunArtifactOptions`/`TerminalOptions` 新增 `onRemoteRejected`，404（「远端无此会话，已按本地演示处理」）/409（「会话正在运行，请稍候」）按业务错误 toast 提示且不触发 `onFallback`（404 继续 mock 流 / mock 终端，409 直接结束），其余错误保持原回退逻辑；`SessionPage.tsx` 的 `runFile` / `handleTerminalSubmit` 补 `onRemoteRejected` toast，与 `launchRun` 一致。新增测试：`agui.test.ts` warning 解码/编码 2 条 + CUSTOM 映射表加 warning，`workspace.test.tsx` warning 不改状态 1 条，`sandboxClient.test.ts` 运行/终端 404/409 共 4 条。文档同步 `DESIGN.md`（AG-UI warning/业务错误/远端对接）、`rust-backend/docs/API.md`（回收含流式文件、warning 前端提示）、`docs/ACCEPTANCE.md`（247 条、warning 已知限制与后续方向）、根 `README.md`、`rust-backend/README.md`。验证：`pnpm run lint`、`pnpm run typecheck`、`pnpm run build` 通过，vitest 22 文件 **247/247** 通过，Playwright **6/6** 通过；后端无 cargo 未编译，仅静态核对与改动 .rs 括号配平检查；临时产物已清理；未修改 `docs/REVIEW.md` 与 `docs/REVIEW-VERIFY.md`。
