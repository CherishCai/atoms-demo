# 架构与一致性评审（只读）

- 评审对象：`/workspace/app/frontend`（React + Vite + TS）、`/workspace/rust-backend`（Rust edition 2024 / axum 0.8 / sqlx 0.9 / adk-rust 3.0 / ag-ui 1.0）、根目录 `README.md`、`.atoms/ARCHITECTURE.md`、`app/frontend/DESIGN.md`、`rust-backend/README.md`、`rust-backend/docs/API.md`
- 评审方式：只读阅读文档与关键实现源码；未修改任何业务代码、未改动 `.atoms/`、未运行任何构建/测试（环境无 cargo/rustc）
- 结论先行：**前端与协议适配层完成度高、文档齐备；后端契约与前端基本对齐，但从未编译过，存在若干「一旦真实运行就会暴露」的 P0 级问题**，主要集中在错误路径、AG-UI 终止语义与沙箱文件路径三处。

---

## 1. 总体评价

| 维度 | 评价 | 说明 |
|---|---|---|
| 文档与实现一致性 | 良好（有 4 处小偏差） | 路由路径、AG-UI 事件名、字段命名（snake_case，仅 `AgentRole.personName` 为 camelCase）、迁移 0001–0006 列与 `models.rs` 逐项对得上；偏差集中在健康检查示例、`repository` 模块名、回退提示条渲染位置描述 |
| 前后端契约完整性 | 基本完整 | REST 19 个端点、AG-UI SSE、运行/终端 SSE、回退逻辑均有前端对应实现；缺口是「中断继续」在远端模式被静默忽略、409 被误当作「后端不可用」 |
| 架构合理性与可维护性 | 良好 | `lib.rs` 拆出 `build_app` 便于测试；`remoteData.ts` 单一数据访问层；`workspace.tsx` 统一归约；`agui.ts` 双向编解码对称。可改进：`SessionPage.tsx` 1038 行偏大、`config.ts` 残留调试日志 |
| 与已确认决策的符合度 | 符合 | 默认本地 mock 且可切远端；Rust 后端独立目录不参与平台构建；demo 期不做兼容；5 个预置角色（主控调度/调研/写作/编码/评审）一致 |
| 用户验收视角 | 可演示、真接后端有风险 | 本地 mock 路径体验完整（多轮协作、提问卡片、指派卡片、工具调用、代码面板+目录树、运行/终端/全屏、导出、会话标题）；远端路径的真实运行链路存在 P0 风险 |

---

## 2. 做得好的点

1. **协议适配层是对称的**：`MockAgUiEncoder`（`src/lib/agui.ts:466`）与后端 `AgUiMapper`（`rust-backend/src/agui.rs:90`）产出同一套事件序列，mock 与远端走同一条「编码 → 解码 → `applyEngineEvent`」通路，切换数据源不需要改任何 UI 组件。
2. **回退设计有层次**：`runAgUiSession`（`src/lib/aguiClient.ts:38`）区分「零事件失败 → 回退 mock」与「已输出部分事件后断流 → 发 `error` 收尾」，不会重复播放演示；`sandboxClient.ts:120` 对终端 400 白名单拒绝不回退，按 stderr + 退出码 1 呈现，语义正确。
3. **数据契约显式收敛**：`remoteData.ts` 把 19 个 REST 接口集中封装，404/409 静默、其余标记降级；创建项目/会话携带本地 `id`，后端 `CreateProject.id` / `CreateSession.id`（`models.rs:213,231`）沿用并返回 409，避免前后端 id 分叉。
4. **会话标题规则两端同口径**：`MAX_DIRECT_WORDS=10 / MAX_TITLE_WORDS=9 / MAX_TITLE_CHARS=24`（`sessionTitle.ts:12-14` 与 `title.rs:20-22`）一致，`session_title` 走 `CUSTOM` 事件，前后端都能回退本地规则并标注 `source`。
5. **后端为可测试性做了结构改造**：`lib.rs` 暴露 `build_app`，`tests/common/mod.rs` 用 `sqlite::memory:` + `tower::ServiceExt::oneshot`，不依赖端口、容器与真实模型；`Config::from_lookup` 让配置测试不污染进程环境变量。
6. **文档密度高且能当运维手册用**：`rust-backend/README.md` 明确写出了 Rust 1.95+、依赖版本表、adk-rust 与 ag-ui 的能力核实结论；根 `README.md` 如实标注「后端未编译、容器未实机」的验证状态。

---

## 3. 问题清单

### P0（真实接后端前必须修）

#### P0-1 后端从未编译，外部 crate API 仍有编译风险
- **证据**：环境无 `cargo`/`rustc`；`rust-backend/Cargo.toml` 依赖 `ag-ui 1.0`（`Event::custom`、`Event::with_metadata`、`TextMessageStartEvent::new`、`SseResponse::negotiate/stream`）、`adk-rust 3.0`（`OpenAICompatibleConfig::new(...).with_base_url(...)`、`Llm::generate_content`）、`sqlx 0.9`（`#[sqlx(json(nullable))]`）。`README.md` 已如实说明未验证，但代码本身未经过类型检查。
- **影响**：任何一处签名不符都会导致整包编译失败，远端模式完全不可用；`AppState` 持有 `Arc<dyn Llm>` 还依赖 `Llm: Send + Sync`。
- **建议**：在 Rust 1.95+ 机器上先跑 `cargo check`，再 `cargo test`；把「首次编译通过」作为接后端的前置门槛。若 `ag-ui 1.0` 某个工厂方法名不符，只需改 `agui.rs` 的 `map`/`map_stream` 两处，其余模块不受影响。

#### P0-2 `EngineEvent::Error` 被当作「阶段告警」使用，破坏 AG-UI 终止语义
- **证据**：`orchestrator.rs:554-579`（`stream_stage`）在真实模型某阶段失败时先 `emit(EngineEvent::Error { message: "模型调用失败，已回退到演示文案…" })`，随后**继续** `stream_text(...)` 输出回退文案，整轮仍以 `SessionDone` 收尾；`agui.rs:296-301` 把 `EngineEvent::Error` 直接映射为 `Event::run_error(...)`，且 `AgUiMapper` 没有「已终止」标志，之后仍会继续产出 `TEXT_MESSAGE_*`、`STEP_FINISHED` 乃至第二个终止事件 `RUN_FINISHED`。
- **影响**：违反 AG-UI「`RUN_ERROR` 为终止事件、之后不再发任何事件」的规则（`docs/API.md` 自己也这么写）。前端 `AgUiDecoder`（`agui.ts:119-122`）收到 `RUN_ERROR` 会发 `error`，`workspace.tsx:496-505` 立刻把流式消息标 `error`、把会话标 `done`，而后端还在继续推正文 → UI 状态与数据错乱。仅在真实 LLM 模式触发，演示模式不受影响。
- **建议**：把「阶段级回退」改成非终止事件（新增 `EngineEvent::Warning` → `CUSTOM name="warning"`，或复用 `CUSTOM session_status` 附 `warning` 字段）；`EngineEvent::Error` 只保留给 `run_session_events` 的 worker 致命错误（`orchestrator.rs:1022`）。同时在 `AgUiMapper` 增加 `terminated: bool`，`RUN_ERROR`/`RUN_FINISHED` 之后 `map` 直接返回空。

#### P0-3 致命错误后会话状态永久停在 `running`，后续请求全部 409
- **证据**：`orchestrator.rs:611` 进入 `execute_run` 即 `set_session_status(..., "running")`，只有正常走到 `orchestrator.rs:992` 才写回 `done`；`execute_run` 返回 `Err` 时 `orchestrator.rs:1020-1026` 只发 `EngineEvent::Error`，没有任何状态回收。`routes/mod.rs:103,125,164` 三个流式入口都以 `session.status == "running"` 返回 `409 conflict`。
- **影响**：一旦出现数据库错误等致命异常（或进程在运行中被杀），该会话从此无法再发起协作，只能手工改库；前端本地把会话标成 `done`，刷新后远端仍是 `running`。
- **建议**：`run_session_events` 的 worker 在 `execute_run` 返回 `Err` 时补一次 `set_session_status(..., "done")`（或 `idle`）并把 `in_progress` 的步骤/任务回落；更稳妥的是用 `tokio::spawn` 包一层 `finally` 语义。

#### P0-4 沙箱写入路径与默认运行命令不一致，真实容器运行必失败
- **证据**：`sandbox.rs:137-150`（`ensure_container`）把产物写到 `host_dir/<sanitized path>`，非 ASCII 字符被替换成 `_`（`docs/调研报告.md` → `docs/_____.md`、`docs/协作方案说明.md` 与 `docs/评审报告.md` 也映射到同一个 `docs/_____.md`，互相覆盖）；而 `routes/mod.rs:535-541` 调用的 `sandbox::default_command_for(&target.path)`（`sandbox.rs:68-81`）取的是**原始文件名**（`调研报告.md`）且命令在 `/workspace` 根目录执行。`rust-backend/src/models.rs` 写入 `/workspace/rust-backend/src/models.rs`，但命令是 `rustc ... 'models.rs'`。
- **影响**：即便 podman/docker 正常，`/run` 也找不到文件（`No such file or directory`），三份中文 Markdown 还会互相覆盖；前端 mock 运行完全正常，所以演示时看不出问题，一接真实容器就暴露。
- **建议**：抽出共享函数 `sandbox_file_name(path) -> String`（如取 basename、非 ASCII 转义为 `_uXXXX_` 或直接用哈希避免碰撞），写入与 `default_command_for` 同时使用；或写入时保持相对目录并在命令前 `cd` 到文件所在目录（`cd 'rust-backend/src' && rustc ... 'models.rs'`）。同时补一条单测断言「写入名 == 命令中的文件名」。

#### P0-5 默认 Rust 运行命令与生成的产物不匹配（产物无 `fn main`）
- **证据**：`sandbox.rs:72` 对 `.rs` 生成 `rustc --crate-type bin -o /tmp/app '<name>' && /tmp/app`；`mock.rs:110-148` 生成的 `rust-backend/src/models.rs` 内容只有 `pub struct Message { ... }` / `pub struct Task { ... }` 与注释，没有 `fn main()`。
- **影响**：真实容器里 `rustc --crate-type bin` 会报 `main function not found in crate`，退出码非 0；这是「编码 Agent 产物可运行」这一卖点在真实后端的唯一路径，却注定失败。
- **建议**：二选一——① 在生成的 `models.rs` 末尾追加一个最小 `fn main() { println!("[ok] models ok"); }`（与前端 mock 输出 `[ok] 运行通过…` 语义对齐）；② `.rs` 默认命令改为 `rustc --crate-type lib --edition 2021 -o /tmp/app.rlib '<name>'`（不依赖 `main`）。方案 ① 演示效果更好。

---

### P1（明显缺陷或体验/文档不一致，建议本轮或下轮修）

#### P1-1 远端模式下「继续任务」被静默忽略，会整轮重跑
- **证据**：`SessionPage.tsx:421-437` 的 `handleResume` 把 `resume: DemoResumeState` 传给 `launchRun`；`aguiClient.ts:99-130` 的 `runRemoteAgUi` 只发送 `messages: [{ role: 'user', content: opts.prompt }]`，完全不使用 `opts.resume`；后端 `/api/ag-ui/sessions/{id}/stream` 也没有续跑语义（`routes/mod.rs:135`）。
- **影响**：远端模式点「继续任务」会重新生成一整套任务/步骤/文件（`run_id` 新生成，`tsk_<runId>_*` 不复用），与本地 mock 的「从首个未完成步骤续跑」行为不一致，用户会看到重复产物。文档已把它列为已知限制，但 UI 没有在远端模式隐藏/禁用该按钮。
- **建议**：最省事的做法是在 `SessionPage` 中当 `aguiSource() === 'remote'` 时把「继续任务」替换为「重新发起本轮」（文案与行为一致）；或把 `resume` 放进 `forwardedProps` 并在后端 `execute_run` 读取已完成步骤跳过。

#### P1-2 远端 409/404 被当作「后端不可用」，触发误导性回退
- **证据**：`aguiClient.ts:121-123` 对非 2xx 一律 `throw new Error('AG-UI 请求失败（HTTP ${status}）')`，`aguiClient.ts:55-62` 在零事件时调用 `onFallback` → 页面顶部出现「后端不可用，已回退本地演示」并整轮改用 mock 重放。但 409 的真实含义是「该会话在远端正在运行」，404 是「本地演示会话在远端不存在」。
- **影响**：用户在远端会话正在运行时再次发送（或队列自动续发）会看到「后端不可用」的错误提示，同时本地 mock 又跑一遍，产生重复消息；与 `remoteData.ts` 对 404/409 的静默处理策略也不一致。
- **建议**：`runRemoteAgUi` 把 `response.status` 带入错误对象；`runAgUiSession` 对 409/404 不走 `onFallback`，改为 toast 提示（409：「会话正在运行，请稍候」；404：「远端无此会话，已按本地演示处理」）并直接回退 mock 但不弹「后端不可用」提示条。

#### P1-3 `DESIGN.md` 自相矛盾 + `ARCHITECTURE.md` 列了不存在的模块
- **证据**：`app/frontend/DESIGN.md:75` 写「`SessionPage` 收到回退后显示提示条（`data-testid="backend-fallback-notice"`…）」，而 `DESIGN.md:89` 写「`AppShell` 顶部统一渲染…」；实现是 `AppShell.tsx:78-97`，提示条已从 `SessionPage` 移走。`.atoms/ARCHITECTURE.md:21` 的模块清单包含 `src/lib/repository`，但 `src/lib/repository.ts` 不存在（实际为 `remoteData.ts` + `store.ts`）。
- **影响**：新成员按文档找代码会扑空；两处描述冲突会让人误以为有两个提示条。
- **建议**：`DESIGN.md:75` 改为「`WorkspaceProvider` 记录回退原因，`AppShell` 渲染提示条」；`ARCHITECTURE.md:21` 把 `repository` 换成 `remoteData`。

#### P1-4 `docs/API.md` 的 `/api/health` 示例缺少沙箱字段
- **证据**：`rust-backend/docs/API.md:82` 只列 `{"status","service","llm_enabled","llm_mode","llm_model"}`；实际 `routes/mod.rs:483-495` 还返回 `sandbox_runtime`、`sandbox_image`、`sandbox_enabled`。`rust-backend/README.md` 与根 `README.md` 都已提到这些字段。
- **影响**：按 `API.md` 写客户端会漏掉沙箱状态展示（前端 `remoteData.probeBackendDetailed` 目前只校验 `status === 'ok'`，暂不受影响）。
- **建议**：把三个字段补进 `API.md:82` 的示例与字段说明。

#### P1-5 `config.ts` 残留 10 处调试日志
- **证据**：`src/lib/config.ts:17-46` 的 `loadRuntimeConfig`/`getConfig` 中有 `console.log('🔧 DEBUG: Starting to load runtime config...')` 等；`getConfig()` 每次调用都会打印。
- **影响**：生产控制台噪音大，暴露内部实现；不影响功能。
- **建议**：删除 `console.log`，失败路径保留 `console.warn` 即可。

---

### P2（可后续迭代 / 整洁性）

| 编号 | 问题 | 证据 | 建议 |
|---|---|---|---|
| P2-1 | 会话标题省略号两端不一致（前端 mock 无 `…`，后端回退有 `…`） | `sessionTitle.ts:195` 截断后 `cleanTitle` 去掉了省略号；`title.rs` 的 `localTitle` 保留 `…` | 统一为「不带省略号」，或两端都保留；改后同步断言 |
| P2-2 | `error` 事件不携带 `session_id`，会全局收尾 | `workspace.tsx:496-505` 把**所有** `streaming` 消息标 `error`、**所有** `running` 会话标 `done` | 给 `EngineEvent::Error` 增加可选 `session_id`，归约时只影响该会话（单会话演示期可接受） |
| P2-3 | 终端白名单包含 `sh`/`bash`/`node`/`python`，首词校验形同虚设 | `sandbox.rs:37-41` | 演示期可接受（容器 `--network none`、`--pids-limit`）；若面向多人使用，去掉解释器类命令或改为「命令模板白名单」 |
| P2-4 | 模板遗留文件未在文档出现 | `src/blog-routes.tsx`、`src/pages/blog/*`、`src/pages/AuthCallback.tsx`、`src/lib/api.ts`（仅 `AuthCallback` 引用） | 在根 `README.md` 目录说明中标注，或后续清理 |
| P2-5 | 沙箱超时分支未 `wait` 子进程，管道可能短暂占用 | `sandbox.rs:301-312` | 超时 `kill().await` 后补 `child.wait().await`（可加 2 秒兜底） |
| P2-6 | 远端模式提问卡片 `waitForAnswer` 永不 resolve（后端自动继续） | `SessionPage.tsx:256-259`、`aguiClient.ts:99-130` | 远端模式不传 `waitForAnswer`；`handleStop` 已兜底 resolve，影响仅为 `answerRef` 短暂残留 |
| P2-7 | `features.ts` 仍保留 `settings` 占位条目 | `src/lib/features.ts` | 与「设置升级为连接设置页」那项任务联动，落地后移除占位 |
| P2-8 | 远端数据层「项目更新」未同步 `updated_at` 排序 | `remoteData.ts:updateProject` 后端 `updated_at` 由后端生成，`sync_project` 回填后列表顺序依赖渲染时排序 | 在 `WorkspaceProvider` 或页面侧对 `projects`/`sessions` 按 `updated_at` 排序，避免刷新前后顺序不一致 |

---

## 4. 契约核对明细（已逐项比对，结论：一致）

| 契约面 | 前端位置 | 后端位置 | 结论 |
|---|---|---|---|
| REST 路径（projects/sessions/messages/tasks/files/steps/runs/run/terminal/title/config/health/agents） | `remoteData.ts`、`sandboxClient.ts`、`config.ts` | `routes/mod.rs:28-76` | ✅ 一致 |
| 实体字段（snake_case；`AgentRole.personName` 例外） | `types.ts` | `models.rs` + `migrations/0001-0006` | ✅ 一致（迁移列与 `Message`/`FileArtifact`/`RunRecord` 字段一一对应） |
| `EngineEvent` 21 个变体与 `event_name` | `types.ts:205-232` | `models.rs:113-190` | ✅ 一致 |
| AG-UI `CUSTOM` 名称与 `value` 键（camelCase：`messageId`/`fileId`/`sessionId`/`runId`/`exitCode`） | `agui.ts:37-56` | `agui.rs:22-50` | ✅ 一致 |
| 运行/终端 SSE 帧（无 `event:` 行的 `CUSTOM`） | `agui.ts` 解码 + `sandboxClient.ts` | `routes/mod.rs:503-509`（`agui_custom`） | ✅ 一致 |
| `RunAgentInput` 请求体 | `aguiClient.ts:113-119` | `routes/mod.rs:135-197` | ✅ 一致（`threadId`/`runId`/`messages`） |
| 会话标题常量与来源枚举 | `sessionTitle.ts:12-14`、`agui.ts` | `title.rs:20-22` | ✅ 一致（省略号表现见 P2-1） |
| 默认运行命令推导 | `sandboxClient.ts:41-48` | `sandbox.rs:68-81` | ✅ 文本一致（但路径/文件名语义有 P0-4 缺陷） |
| `.env.example` 与 `config.rs` 默认值 | — | `config.rs:60-97` / `.env.example` | ✅ 一致 |
| `/api/config` 返回结构 | `config.ts:76-82` | `routes/mod.rs:470-481` | ✅ 一致 |

---

## 5. 建议的后续优先级

1. **P0 全部**：在有 Rust 工具链的环境 `cargo check` → 修 P0-2/P0-3/P0-4/P0-5 → `cargo test`；这是「远端可运行」的唯一硬门槛，也决定用户醒来后能否真的连上后端。
2. **P1-1 / P1-2**：远端模式的行为一致性（继续任务、409/404），避免演示时出现「重复产物」「误报后端不可用」。
3. **P1-3 / P1-4 / P1-5**：文档三处偏差 + 调试日志清理，成本极低。
4. **P2**：按需；P2-1（标题省略号）、P2-2（error 作用域）建议与下一次改动顺带处理。
5. 真实容器链路（podman/docker）建议做一次端到端验收：拉取 `rust:latest` → 新建会话 → 运行 `models.rs` → 终端 `ls` / `cat`，用真实输出替换当前的模拟分支验证。

---

*本评审为只读评审：未修改任何源码，未改动 `.atoms/` 下文件，未执行构建或测试。*
