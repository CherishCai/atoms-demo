# 评审复核报告（REVIEW-VERIFY）

> 复核对象：`docs/REVIEW.md`（P0-1 ~ P2-8）的修复落实情况
> 复核方式：只读复核，未修改 `docs/REVIEW.md`、未修改任何业务代码；本文件为新建文件
> 复核日期：2026-12-22

## 1. 复核结论摘要

| 类别 | 数量 | 已修复 | 部分修复 | 未修复 |
| --- | --- | --- | --- | --- |
| P0 | 5 | 4 | 0 | 1（P0-1，环境限制） |
| P1 | 5 | 5 | 0 | 0 |
| P2 | 8 | 7 | 1（P2-4，合理保留） | 0 |

**结论**：
- **前端演示路径（本地 mock + localStorage）可交付验收**，无遗留 P0/P1 问题。
- **唯一阻塞项：P0-1「Rust 后端从未编译」**。当前环境无 `cargo` / `rustc`，本轮仍无法编译或运行 `cargo test`，只能静态核对；后端相关结论均为「静态核对通过，待 Rust 1.95+ 环境编译验证」。
- 本轮新发现 3 个低优先级问题（P2-a / P2-b / P2-c），均不影响前端验收。

## 2. P0 逐条复核

### P0-1 后端从未编译 —— **未修复（环境限制）**
- 证据：环境无 `cargo`/`rustc`；`rust-backend/Cargo.toml`（edition 2024，adk-rust 3.0 要求 Rust 1.95+）。
- 说明：非代码问题，是构建环境限制。本轮仅做静态核对，不能声称后端已编译通过。
- 需在 Rust 1.95+ 环境执行：`cd rust-backend && cargo check && cargo test`。

### P0-2 阶段级 LLM 失败误用 `Error`、破坏 AG-UI 终止语义 —— **已修复**
- 证据：
  - `rust-backend/src/orchestrator.rs:572` 阶段失败发 `EngineEvent::Warning { message }` 后回退演示文案，整轮继续。
  - `rust-backend/src/models.rs:168` 新增 `Warning { message }` 变体；`:201` `event_name` 返回 `warning`。
  - `rust-backend/src/agui.rs:59` `CUSTOM_WARNING = "warning"`；`:306-308` 映射为 `CUSTOM warning`（非终止）。
  - `rust-backend/src/agui.rs:82` `terminated: bool`；`:95` 初始化；`:153` 守卫 `if self.terminated { return Vec::new(); }`；`:304`（SessionDone）与 `:315`（Error）置 `true`。
  - 单测：`agui.rs:1111`、`:1052`、`:1129`、`:1153`。
  - 文档：`rust-backend/docs/API.md:188,223,404`。
- 备注：仅致命错误发终止性 `error`，符合原评审建议。

### P0-3 致命错误后会话状态卡死 —— **已修复**
- 证据：
  - `rust-backend/src/orchestrator.rs:1006` 新增 `pub async fn recover_after_failure(pool, session_id)`：会话 → `idle`、`in_progress` 任务 → `pending`（`repo::update_task`）、`in_progress` 步骤 → `pending`（`repo::update_step_status`，`repo.rs:818`）、`streaming` 消息 → `error`（`repo::finish_message`）。
  - `orchestrator.rs:1082` 调用；`:1084` 发 `Error { session_id: Some(worker_session.clone()) }`。
  - 集成测试：`rust-backend/tests/agui_stream.rs:478`（引入）、`:570`（调用）。
- 备注：`file_artifacts` 的 `streaming` 状态未在回收中处理，见「新发现问题 P2-a」。

### P0-4 沙箱中文路径 / 默认命令路径不一致 —— **已修复**
- 证据：
  - `rust-backend/src/sandbox.rs:74` `pub fn sandbox_rel_path(path: &str) -> String`（`\` → `/`、剔除空段与 `.`/`..`、空结果回退 `artifact.txt`）。
  - `sandbox.rs:161` `ensure_container` 按 `rel` 写入 `{host_dir}/{rel}`。
  - `sandbox.rs:91` `default_command_for` 使用 `sandbox_rel_path` 的完整相对路径。
  - 单测：`sandbox.rs:532`（中文保留、`../../etc/passwd` → `etc/passwd`、`a/./b/../c.txt` → `a/b/c.txt`）、`:508`。
  - 前端对齐：`app/frontend/src/lib/sandboxClient.ts:37-46` `sandboxRelPath`、`:49-56` `defaultRunCommand`。

### P0-5 默认 Rust 产物无 `fn main` 不可运行 —— **已修复**
- 证据：
  - `rust-backend/src/mock.rs:111` `code_content` 已含 `fn main() { let task = Task { ... }; println!("models ok: {} {}", task.id, task.title); }`，无外部 crate 依赖。
  - `app/frontend/src/lib/demoEngine.ts:183`、`app/frontend/src/lib/seed.ts:217` 均含 `fn main() {`。
  - 默认命令仍为 `rustc --crate-type bin -o /tmp/app '<rel>' && /tmp/app`。
- 备注：未实机执行 `rustc`（无 Rust 工具链），静态判断可编译。

## 3. P1 逐条复核

| 编号 | 状态 | 证据 | 备注 |
| --- | --- | --- | --- |
| P1-1 远端模式「继续任务」被静默忽略 | **已修复（改为重新发起本轮）** | `SessionPage.tsx:428-448` `handleResume`：`aguiSource() === 'remote'` 时直接 `launchRun(...)` 不带 `resume`（`:431` 注释）；`:965-966` 文案「本轮协作已中断…」；`:974` 按钮「重新发起本轮」；`DESIGN.md:47` 同步 | 文案与行为一致 |
| P1-2 远端 404/409 被当成后端不可用 | **已修复（AG-UI 路径）** | `aguiClient.ts:30-38` `RemoteHttpError(status)`、`:152` 抛出；`:70-93`：404 → `onRemoteRejected(404, '远端无此会话，已按本地演示处理')` 后走本地 mock；409 → `onRemoteRejected(409, '会话正在运行，请稍候')` 并发 `error{session_id}`，不重放；其他错误 → `onFallback`；单测 `aguiClient.test.ts:274`（409）、`:288`（404） | 运行/终端接口仍有同类差异，见 P2-c |
| P1-3 `DESIGN.md` 自相矛盾 + `ARCHITECTURE.md` 列不存在的模块 | **已修复** | `DESIGN.md:75` 写明「提示条已提升到 AppShell 顶部全局渲染（见「远端数据层」一节）」，与 `:92` 一致；`.atoms/ARCHITECTURE.md` 已无 `repository` 残留 | — |
| P1-4 `docs/API.md` 的 `/api/health` 示例缺沙箱字段 | **已修复** | `rust-backend/docs/API.md:82` 已含 `sandbox_runtime` / `sandbox_image` / `sandbox_enabled` | — |
| P1-5 `config.ts` 残留调试日志 | **已修复** | `app/frontend/src/lib/config.ts` 中 `console.log` 计数为 0 | — |

## 4. P2 逐条复核

| 编号 | 状态 | 证据 | 备注 |
| --- | --- | --- | --- |
| P2-1 标题省略号两端不一致 | **已修复** | `rust-backend/src/title.rs`、`app/frontend/src/lib/sessionTitle.ts` 均无 `…`（统一不带省略号）；`API.md:203` 示例为「Rust React 多智能体协作工」 | — |
| P2-2 `error` 事件缺 `session_id`，全局收尾 | **已修复** | `models.rs:170-174` `Error { message, #[serde(default)] session_id: Option<String> }`；`agui.rs:310` 透传；前端 `agui.ts:119-124` 解码 `RUN_ERROR` 时补 `ctx.sessionId`；`workspace.tsx:505-536` 按 `session_id` 只收尾该会话（streaming 文件→done、streaming 消息→error、等待提问→skipped、running 会话→done、进行中任务/步骤→pending），缺省仍全局收尾；`API.md:222,403` 同步 | — |
| P2-3 终端白名单含 `sh`/`bash` | **已修复** | `sandbox.rs:36-45` 已移除 `sh`/`bash`（仍含 `node`/`npm`/`pnpm`/`python`/`python3`/`go`/`sqlite3`/`git`），注释说明「首词过滤 + 黑名单 + 容器隔离」多层防护并给出多人环境建议 | 演示级防护，文档已说明 |
| P2-4 模板遗留文件 | **部分修复（合理保留）** | `AuthCallback.tsx`、`AuthError.tsx`、`lib/api.ts` 已删除；`App.tsx` 路由仅 `/`、`/projects`、`/sessions/:sessionId`、`/settings`、`/coming-soon/settings`、`/coming-soon/:feature`；博客 SEO 预渲染（被 `vite.config.ts` 与 `prerender/blog.test.js` 引用）保留，并在根 `README.md` 标注为平台模板预留 | 保留理由成立 |
| P2-5 沙箱超时分支未 `wait` 子进程 | **已修复** | `sandbox.rs:291,297` 在 `kill` 后补 `tokio::time::timeout(Duration::from_secs(2), child.wait())` | — |
| P2-6 远端模式 `waitForAnswer` 永不 resolve | **已修复** | `SessionPage.tsx:275-278` `finally` 中 `resolve({ skip: true })`；`:453-455` 停止时同样兜底 | — |
| P2-7 `features.ts` 保留 `settings` 占位 | **已修复** | `features.ts` 已移除 `settings` 占位（`/settings` 为正式页，`/coming-soon/settings` 兼容跳转） | — |
| P2-8 项目更新后排序不同步 | **已修复** | `workspace.tsx:145` `sortProjects`，用于 `:154`/`:160`/`:169`/`:222`，按 `updated_at` 降序，与后端 `repo.rs` 的 `ORDER BY updated_at DESC` 一致 | — |

## 5. 新发现问题（本轮复核引入的观察，按优先级）

> 均为 P2 级，不影响前端验收，也不阻塞交付。

### P2-a `recover_after_failure` 未归位 `streaming` 状态的文件产物
- 位置：`rust-backend/src/orchestrator.rs:1006-1080`
- 现象：致命错误回收只处理了会话、任务、步骤、消息，未处理 `file_artifacts.status = 'streaming'`。远端模式下出错后刷新，`hydrate_session` 会从 REST 取回 `streaming` 文件，UI 可能长期显示「正在生成…」。
- 影响：低。本地 mock 路径下前端 `error` 归约已把 streaming 文件置 `done`，无感。
- 建议：在 `recover_after_failure` 中补一条 `UPDATE file_artifacts SET status = 'done' WHERE session_id = ? AND status = 'streaming'`（或对应 `repo` 函数）。

### P2-b 前端未解码后端新增的非终止 `CUSTOM warning` 事件
- 位置：`app/frontend/src/lib/agui.ts`（`AgUiDecoder`）、`app/frontend/src/lib/types.ts`
- 现象：后端阶段级回退现在发 `CUSTOM warning`，前端 `AgUiDecoder` 无对应分支、`types.ts` 无 `warning` 变体，事件被容忍忽略，用户无法感知「该阶段真实模型失败、已回退演示文案」。
- 影响：低（仅远端 + 真实 LLM 开启且阶段失败时）。
- 建议：可选增加 toast/提示条；或在 `DESIGN.md` 说明该事件当前仅记录不展示。

### P2-c 运行/终端接口的 404/409 仍按普通错误处理
- 位置：`app/frontend/src/lib/sandboxClient.ts:174-176`（`runArtifactRemote` 非 2xx 抛普通 `Error`）、`:341-343`（`terminalRemote` 非 2xx 抛普通 `Error`）
- 现象：与 AG-UI 路径已区分的 404/409 业务错误不一致，会被当作「后端不可用」触发回退提示条。仅在远端会话不存在/冲突时出现。
- 影响：低。
- 建议：后续可复用 `RemoteHttpError` 语义，404/409 走 `onRemoteRejected` 而非 `onFallback`。

## 6. 复核方式与限制

- 实跑：`cd app/frontend && pnpm exec vitest run tests/unit tests/integration` → **22 个文件 / 241 条用例全部通过**。
- 未重跑：`pnpm run lint`、`pnpm run typecheck`、`pnpm run build`、Playwright e2e（沿用第六轮报告：lint/typecheck/build 通过、e2e 6/6）。
- 后端：环境无 `cargo`/`rustc`，**未编译、未运行 `cargo test`**；后端相关结论均为静态核对（行号定位 + 构造/匹配点一致性检查）。
- 未执行：真实容器（podman/docker）实机运行、真实 LLM 联调。

## 7. 最终结论

- **前端演示路径可交付验收**：P0-2 ~ P0-5、P1 全部、P2 全部（含 P2-4 合理保留）已确认到位，未发现新的 P0/P1 问题。
- **后端链路存在唯一阻塞项 P0-1**：需在 Rust 1.95+ 环境执行 `cd rust-backend && cargo check && cargo test` 后方可确认远端链路可运行；在此之前不应对外宣称后端已编译通过。
- 建议后续顺带处理：P2-a（一行 SQL 级修复）、P2-b、P2-c。
