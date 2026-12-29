# 优化、精简与功能拓展实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 修复 2026-12-29 静态评审发现的前后端缺陷，精简重复代码，并落地项目规范注入、文件管理、命令审批、用量统计、跨会话搜索、会话分叉、续跑入口、PDF/DOCX 抽取与按角色模型路由等拓展功能。

**Architecture:** 沿用现有 axum + sqlx/SQLite + React 分层：后端在 `repo/` 增查询、`routes/` 增接口、`orchestrator/` 注入上下文与审批；迁移只新增 `0016` 起的文件，不改历史迁移；前端通过 `remoteData.ts` + `lib/workspace.tsx` 统一接入，UI 复用现有对话框与面板。

**Tech Stack:** Rust edition 2024（Rust 1.95，adk-rust 3.1 / axum 0.8 / sqlx 0.9）、React 19 + TypeScript + Vite 8 + Vitest、SQLite。

**Spec:** 本计划（由 2026-12-29 项目评审结论整理，无独立 spec 文件）。

## Global Constraints

- 只新增 `rust-backend/migrations/0016_*.sql` 及以后迁移，不修改 `0001`–`0015`；迁移使用 `CREATE INDEX IF NOT EXISTS` / `ALTER TABLE` 等可重入写法，现有测试用内存库自动执行全部迁移。
- Rust 代码通过 `cargo fmt --check`、`cargo clippy --locked --all-targets -- -D warnings`、`cargo test --locked`；新增依赖必须写入 `Cargo.toml` 与 `Cargo.lock`。
- 前端通过 `pnpm run lint`、`pnpm run typecheck`、`pnpm run build`、`pnpm run test`（或 `pnpm exec vitest run`）。
- 保持现有 REST 字段与行为向后兼容；新增请求字段使用 `#[serde(default)]`；错误统一 `AppError`。
- 不引入无关重构；中文注释与文档保持中文，标识符与路径保持英文；提交按 `fix:` / `feat:` / `refactor:` / `docs:` 前缀并附 `Co-authored-by: Qoder <noreply@qoder.com>`。
- 暂存只按文件名 `git add <file>`，禁止 `git add -A`。
- 涉及安全边界（auth、CSRF、路径校验、CSP、命令白名单）的改动不得放松现有校验。

---

## File Structure

- Backend fixes/cleanup: `rust-backend/src/routes/workspace.rs`、`repo/checkpoints.rs`、`orchestrator/hub.rs`、`orchestrator/run.rs`、`orchestrator/stream.rs`、`sandbox/container.rs`、`agent_tools.rs`、`sandbox/runtime.rs`、`routes/attachments.rs`、`repo/attachments.rs`、`preview.rs`、`migrations/0016_perf_indexes.sql`，以及多个模块的重复截断/引用函数。
- Frontend fixes/cleanup: `lib/sandboxClient.ts`、`pages/session/useSessionRun.ts`、`lib/workspace.tsx`、`lib/remoteData.ts`、`lib/workspace/reducer.ts`、`lib/persistence.ts`、`components/layout/Sidebar.tsx`、`components/panel/CodePanel.tsx`、`components/panel/CheckpointDrawer.tsx`、`components/chat/WriteApprovalDialog.tsx`、`pages/SessionPage.tsx`、`lib/config.ts`。
- Backend features: `migrations/0017_project_instructions.sql`、`0018_llm_usage.sql`、`0019_exec_policy.sql`；`models.rs`、`repo/projects.rs`、`repo/files.rs`、`repo/usage.rs`（新建）、`repo/approvals.rs`、`routes/projects.rs`、`routes/records.rs`、`routes/workspace.rs`、`routes/settings.rs`、`routes/mod.rs`、`orchestrator/*`、`agent_tools.rs`、`attachments.rs`、`config.rs`、`agents.rs`。
- Frontend features: `lib/types.ts`、`lib/remoteData.ts`、`lib/workspace.tsx`、`pages/ProjectsPage.tsx`、`pages/projects/ProjectDialogs.tsx`、`components/panel/CodePanel.tsx`、`components/chat/WriteApprovalDialog.tsx`、`components/chat/Composer.tsx`、`pages/session/*`、`components/layout/Sidebar.tsx`、`pages/SettingsPage.tsx` 及对应测试。

---

### Task 1: 后端缺陷修复与代码精简

**Files:**
- Create: `rust-backend/migrations/0016_perf_indexes.sql`
- Modify: `rust-backend/src/routes/workspace.rs`、`repo/checkpoints.rs`、`orchestrator/hub.rs`、`orchestrator/run.rs`、`orchestrator/stream.rs`、`sandbox/container.rs`、`agent_tools.rs`、`sandbox/runtime.rs`、`routes/attachments.rs`、`repo/attachments.rs`、`preview.rs`、`mock.rs`、`title.rs`、`agent_history.rs`、`context_retrieval.rs`、`session_context.rs`、`orchestrator/mod.rs`、`orchestrator/hub.rs`、`approvals.rs`、`repo/approvals.rs`、`preview/build.rs`、`sandbox/command.rs`
- Test: `rust-backend/tests/ops_platform.rs` / `tests/workspace_checkpoints.rs` / 对应单元测试

**Interfaces / Requirements:**
- 快照恢复 TOCTOU：在 `orchestrator` 暴露一个进程内 per-session 异步操作锁（例如 `pub async fn acquire_session_op_lock(session_id: &str) -> tokio::sync::OwnedMutexGuard<()>`，实现可仿 `sandbox/workspace.rs` 的 `Weak<Mutex<()>>` 表）；`run_session_events_with_attachments` 在登记 active run 的循环外获取该锁并保持到登记完成；`routes/workspace.rs::restore_checkpoint` 在整个检查 + `repo::restore_checkpoint` 期间持有同一锁，并在持锁后重新检查 `has_active_run`。新增测试验证持锁顺序下恢复与运行启动互斥（可在单测直接调用锁与 `has_active_run`）。
- 审批审计索引：`0016_perf_indexes.sql` 创建 `idx_write_approvals_status_time ON write_approvals(status, requested_at DESC, rowid DESC)`；`DROP INDEX IF EXISTS idx_file_versions_file;`、`DROP INDEX IF EXISTS idx_session_summaries_session;`。确认 `repo/approvals.rs::list_all_write_approvals` 的 SQL 能使用新索引（`EXPLAIN QUERY PLAN` 可选）。
- 重试 deadline：`orchestrator/stream.rs:222` 附近每次 `attempt` 重新计算 `deadline = Instant::now() + agents::LLM_REQUEST_TIMEOUT`，并补充/调整单测验证首次尝试耗尽大部分时间后第二次仍能获得完整超时窗口。
- 容器标签读取：`sandbox/container.rs` 将 7 次 `container_label` 合并为一次 `inspect --format`（例如用 `{{json .Config.Labels}}` 解析为 `HashMap<String,String>`）或一次带分隔符输出；保持 `ContainerFingerprint` 语义不变，补充单测覆盖解析函数。
- 减少工具/运行全量加载：`repo::list_messages` 的 `has_prior_user` 判断改为 `SELECT EXISTS(SELECT 1 FROM messages WHERE session_id=? AND role='user')`（新增 `repo::session_has_user_message` 或在 `repo/messages.rs` 添加）；`sandbox/runtime.rs` / `agent_tools.rs` 中只为取首条用户消息的查询改为 `LIMIT 1`；`run_command` 在 `Runtime::Simulated` 时不要加载文件正文（检查当前实现顺序）。其余 container 挂载必须的全量读取可保留，但避免重复查询。
- 附件上限 0 语义统一：`ATTACHMENT_MAX_BYTES=0` 表示不限制（与仓储层一致）；路由层 `bytes.len() > 0` 仅在配置 `> 0` 时检查。补充配置 0 上传成功测试（可放 `tests/attachments_api.rs`）。
- 死代码删除：移除 `approvals.rs::pending_count`（若仅测试用则删除或 `#[cfg(test)]`）、`repo/approvals.rs::validate_approval_id`、`repo/attachments.rs::WORKSPACE_UPLOAD_DIR`、`orchestrator/hub.rs` 的 `RunAlreadyActive` 别名与未被使用的 `attach_session_events`（保留 `attach_session_events_with_warmup`）；`preview.rs:177` 的 `finish` 空包装改为直接返回 `status` 并删除函数；清理 `orchestrator/mod.rs` 对应 export。删除前用 `grep -rn` 确认无引用（含 tests）。
- 重复函数收拢：把 7 份截断实现（`orchestrator/mod.rs::clip_text`、`agent_tools.rs::clip_chars`、`agent_history.rs::clip`、`context_retrieval.rs::clip`、`session_context.rs::clip_chars`、`mock.rs::truncate_chars`、`title.rs::truncate_chars`）收拢到一个共享模块（如 `src/text.rs`）并提供参数化 API：`truncate_chars(text, max, ellipsis: bool)` 或按现有语义提供两个函数；保留空白折叠与省略号差异，更新调用点与测试。`sandbox/command.rs::shell_single_quote` 与 `preview/build.rs::shell_quote` 合并（在 `sandbox/command.rs` 设 `pub(crate) fn shell_single_quote` 并在 preview 复用，删除重复函数）。
- `repo/projects.rs` 与 `repo/sessions.rs` 重复删表循环：抽 `delete_session_rows(conn, session_id)` 共享（放在 `repo/mod.rs` 或 `repo/sessions.rs`），两个删除路径复用，保持外键级联与测试一致。

**Verification:** `cd rust-backend && cargo fmt && cargo clippy --locked --all-targets -- -D warnings && cargo test --locked`。

---

### Task 2: 前端缺陷修复与代码精简

**Files:**
- Create: `app/frontend/src/lib/async.ts`（`createAbortError` / `isAbortError` / `raceWithAbort` / 统一 `apiBaseFromEndpoint` 等）
- Create: `app/frontend/src/hooks/useModalFocus.ts`（或 `src/lib/useModalFocus.ts`）
- Modify: `app/frontend/src/lib/sandboxClient.ts`、`pages/session/useSessionRun.ts`、`lib/workspace.tsx`、`lib/remoteData.ts`、`lib/workspace/reducer.ts`、`lib/persistence.ts`、`components/layout/Sidebar.tsx`、`components/panel/CodePanel.tsx`、`components/panel/CheckpointDrawer.tsx`、`components/chat/WriteApprovalDialog.tsx`、`pages/SessionPage.tsx`、`lib/config.ts`、`pages/SettingsPage.tsx`、`lib/auth.ts`
- Test: `tests/unit/*`、`tests/integration/*` 补充/更新

**Interfaces / Requirements:**
- 取消流终态：`lib/sandboxClient.ts` 在 `runArtifactRemote` / `terminalRemote` 被 `isCancelled(opts)` 中止且此前已发射事件（`emittedAny` / `emittedTerminal`）时，补发取消终态：运行补发 `run_finished`（failed run，含输出说明「运行已取消」与合理 exit_code，如 `130`），终端补发 `terminal_output`（stderr `[cancelled]`）+ `terminal_done`（exit_code 130），避免 `RunRecord` 永远 `running` 与终端行 `open`。补充 `tests/unit/sandboxClient.test.ts` 用例。
- `?new=1` 逻辑：`useSessionRun.ts` 的 `handledNewRef` 改为按 `${sessionId}:${locationSearch}` 记录；切换到新 session 或 search 变化且含 `new=1` 时允许再次触发，URL 归一后不重复启动。补充/更新单测。
- 404 不降级：`lib/workspace.tsx::loadFileContent` 捕获错误后先用 `isRemoteNotFound` / `isRemoteConflict` 分流（只 `throw err`，不 `markBackendDegraded`、不 `notifyRemoteFallback`）；401 保持现有分支；其余错误保持降级。
- `remoteData.ts` 请求头与 JSON 解析：仅当 `init.body !== undefined`（或有 body）时设置 `Content-Type: application/json`；`JSON.parse` 失败包装为 `RemoteError`（带可读 message，不标记可重试网络错误），确保 `isRemoteRetryableError` 不把解析错误当网络重试。更新 `tests/unit/remoteData.test.ts`。
- 弹窗焦点：新建公共 `useModalFocus`（或组件包装）实现初始焦点、Esc 关闭、Tab 焦点陷阱、卸载归还焦点；接入 `WriteApprovalDialog.tsx` 与 `CheckpointDrawer.tsx`（参考 `CodePanel.tsx` / `SandboxDock.tsx` 现有实现），保留现有 `role="dialog" aria-modal="true"` 与 `onClose` 语义（pending 审批不因 Esc 误关闭：Esc 仅在 `onClose` 提供且非 pending 时生效，或对 pending 审批禁用 Esc 关闭）。更新相关集成测试。
- `CodePanel.tsx`：删除 `querySelectorAll('button[aria-label=...]')` 直接改 disabled 的 effect；给 `PanelActions` 传 `contentUnavailable` prop 并在复制/下载按钮上设置 `disabled={contentUnavailable}`；同步 `aria-disabled` 若现有测试断言。保持现有行为测试通过。
- 草稿闪现：`SessionPage.tsx` 的草稿状态按 `draftStorageKey` 隔离（例如将编辑区拆出子组件并 `key={sessionId ?? 'new'}`，或在 effect 外按 key 同步重置），避免同实例切换会话时旧草稿闪现一帧。
- `reducer.ts`：`DELETE_PROJECT`、`HYDRATE_REMOTE`（或涉及 `includes/some` 的分支）改用 `Set` 查表，保持行为一致；补/跑 reducer 单测。
- Sidebar 细粒度订阅：`Sidebar.tsx` 不再订阅整个 `WorkspaceState` 导致每 token 重渲染；在 `lib/workspace.tsx` 提供稳定的基础数据 selector（如 `useWorkspaceProjectsSessions`）或拆分 context，使 Sidebar 只依赖 `projects/sessions/active_project_id/active_session_id`；保留 actions 行为。更新 `tests/unit/workspaceContextSplit.test.tsx` 或新增。
- `persistence.ts`：缓存 IndexedDB 连接，`save` 不再每次 `openDb` + `close`；在 `versionchange` / 打开失败时重置缓存；`localStorage` 回退行为不变。补充单测。
- 重复异步工具：`config.ts` 与 `remoteData.ts` 的 `createAbortError/isAbortError/raceWithAbort` 迁到 `lib/async.ts` 复用；后端基址推导统一导出（`apiBaseFromEndpoint` 类函数），`SettingsPage.tsx` / `lib/auth.ts` / `remoteData.ts` 复用，删除重复约 90 行。保持 `tests/unit/config.test.ts`、`tests/unit/auth.test.tsx` 等价通过。
- `SessionPage.tsx` 稳定回调：将 `useSessionRun` 返回的 `handleAnswerQuestion/handleResume/handleStop` 在 hook 内 `useCallback` 稳定化，删除为稳定引用维护的 ref + wrapper（约 25 行），保持行为。

**Verification:** `cd app/frontend && pnpm run lint && pnpm run typecheck && pnpm run build && pnpm run test`。

---

### Task 3: 后端功能 A —— 项目规范注入、文件重命名 API、按角色模型路由

**Files:**
- Create: `rust-backend/migrations/0017_project_instructions.sql`
- Modify: `rust-backend/src/models.rs`、`repo/projects.rs`、`routes/projects.rs`、`src/repo/files.rs`、`routes/records.rs`、`src/config.rs`、`agents.rs`、`orchestrator/mod.rs`、`orchestrator/flow.rs`、`orchestrator/stream.rs`、`orchestrator/tools.rs`、`planner.rs`、`routes/mod.rs`
- Test: `rust-backend/tests/rest_api.rs` 或新建 `tests/features_api.rs`、`config.rs`/`agents.rs` 单元测试

**Interfaces / Requirements:**
- 项目规范：迁移 `ALTER TABLE projects ADD COLUMN instructions TEXT NOT NULL DEFAULT '';`。`Project` 与所有 SELECT/INSERT/UPDATE 加分字段；`CreateProject` / `UpdateProject` 加 `#[serde(default)] pub instructions: Option<String>`（`CreateProject` 为空则默认 `""`，`UpdateProject` 为 `None` 表示不变）。保存时 `trim`，限制最大长度 8000 字符（超限 400 `BadRequest`）。新增 `repo::get_project_instructions(pool, session_id) -> Result<String, AppError>`（通过 session.project_id 取）。在真实模型编排中把非空项目规范注入所有 Agent 系统提示词：`RunContext` 增加 `async fn instruction_for(&self, role_id: &str) -> String`（= `agents::resolve_instruction` + `\"\\n\\n【项目规范】\\n{instructions}\"`）；替换 `orchestrator/flow.rs`、`orchestrator/stream.rs`、`orchestrator/tools.rs`、`planner.rs` 中直接调用 `agents::resolve_instruction(&...pool..., ...)` 的位置（保留 title 等非编排调用）。补充集成测试：更新项目 instructions 后创建会话并触发 FakeLlm 捕获请求，断言 system/user 内容包含项目规范。
- 文件重命名：新增 `POST /api/files/{id}/rename`，请求体 `{ "name"?: string, "path"?: string }`（至少一个非空）；校验新路径：去除首尾空白、拒绝空串 / 绝对路径 / 含 `..` 段 / 控制字符 / Windows 盘符，如果只给 name 则保持原目录与扩展名推断；同会话活跃文件路径冲突返回 409；更新 `name`、`path`、`language = language_from_name(new_name)`；不改变 content/版本历史（不改 `updated_at` 不存在）。返回更新后的 `FileArtifact`。在 `routes/mod.rs` 注册。补充集成测试（改名成功、路径校验、冲突 409、404）。
- 按角色模型路由：`Config` 新增可选字段 `llm_role_models: HashMap<String, String>`（或固定字段 `llm_model_research/writer/coder/reviewer/lead`），从环境变量读取：`LLM_MODEL_LEAD`、`LLM_MODEL_RESEARCH`、`LLM_MODEL_WRITER`、`LLM_MODEL_CODER`、`LLM_MODEL_REVIEWER`（空或未设回退 `LLM_MODEL`）；`pub fn model_for_role(&self, role_id: &str) -> String`。在编排中各角色调用模型处使用对应模型：`RunContext` 增加 `fn backend_for_role(&self, role_id: &str) -> TextBackend`（克隆 client，替换 model），替换 `flow.rs`/`stream.rs`/`tools.rs`/`agent_history.rs` 中按角色调用处的 `model` 选择（至少覆盖首轮角色阶段、修复复检、追问与分派子 Agent；标题/规划可保持主模型）。补充 `config.rs` 单测（回退与覆盖）与一个 FakeLlm 集成测试验证不同角色请求使用不同模型名（记录请求中 model 字段）。
- 确认 `agents.rs::build_llm_client` 只构建一个 client 即可（同一 base_url/key 多模型通过请求 model 切换）。

**Verification:** `cd rust-backend && cargo fmt && cargo clippy --locked --all-targets -- -D warnings && cargo test --locked`。

---

### Task 4: 后端功能 B —— 命令执行前审批、模型用量统计

**Files:**
- Create: `rust-backend/migrations/0018_llm_usage.sql`、`migrations/0019_exec_policy.sql`、`src/repo/usage.rs`（或并入现有 repo 模块）
- Modify: `src/models.rs`、`repo/approvals.rs`（或 `repo/sessions.rs`）、`routes/workspace.rs`、`routes/mod.rs`、`routes/settings.rs`（或 `routes/metrics.rs`）、`orchestrator/approval.rs`、`orchestrator/stream.rs`、`orchestrator/flow.rs`、`orchestrator/tools.rs`、`orchestrator/mod.rs`、`agents.rs`、`agent_tools.rs`、`repo/mod.rs`
- Test: 新建 `rust-backend/tests/command_approval.rs`、`tests/usage_api.rs`（或并入 `write_approval.rs`）

**Interfaces / Requirements:**
- 命令审批策略：迁移 `0019`：`ALTER TABLE sessions ADD COLUMN exec_policy TEXT NOT NULL DEFAULT 'auto';`（仅允许 `auto` | `ask`）。`repo` 提供 `get_exec_policy` / `set_exec_policy`（仿 `get_write_policy`），路由 `GET/PUT /api/sessions/{id}/exec-policy`（请求体 `{policy}`，非法 400）。`RunContext` 在执行工具循环中的 `run_command` 前（`stream.rs` 工具调用分发处，覆盖首轮/复检/追问/子 Agent）检查 `exec_policy`：为 `ask` 时先落库一条 `write_approvals` 待审批记录（复用注册表/事件/等待机制；`tool_name="run_command"`、`change_type="command"`、`path=command`、`old_content=""`、`new_content=command`、`diff` 可填命令摘要，`agent_id` 为发起角色），工具卡片状态切到 `awaiting_approval`，等待批准/拒绝/超时/取消；批准后调用原有 `run_command` 执行，拒绝返回 `ToolResult { ok:false, output: format!("用户拒绝执行命令：{reason}") }` 并记录拒绝。注意 `agent_tools::target_for`/`input_preview` 兼容 command。审批审计查询与前端弹窗根据 `change_type === 'command'` 展示命令而非文件 Diff。补充集成测试：`exec_policy=ask` 时 `run_command` 产生 pending 审批（事件含 `write_approval` 更新），调用 `POST /api/approvals/{id}` 批准后命令执行（模拟沙箱返回输出），拒绝时不执行并返回错误；`auto` 模式保持原行为；运行取消时 pending 审批收束为 cancelled。
- 用量统计：迁移 `0018_llm_usage.sql`：`CREATE TABLE llm_usage (id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE, role TEXT NOT NULL, model TEXT NOT NULL, prompt_tokens INTEGER NOT NULL DEFAULT 0, candidates_tokens INTEGER NOT NULL DEFAULT 0, total_tokens INTEGER NOT NULL DEFAULT 0, cost REAL, created_at TEXT NOT NULL); CREATE INDEX idx_llm_usage_session ON llm_usage(session_id, created_at);`。在消费 `LlmResponse` 流时累计/取最后一次 `usage_metadata`（`adk_core::UsageMetadata` 字段 `prompt_token_count/candidates_token_count/total_token_count/cost`），每次模型调用完成后 `repo::insert_llm_usage(pool, session_id, role, model, usage)` 尽力落库（失败仅 warn，不中断流程）；覆盖 `orchestrator/stream.rs` 的 `stream_llm_with_tools`、阶段流式调用（`stream_stage` 等真实模型分支）以及 `agents.rs::collect_text_with_options` 能找到 role 的调用（至少主编排 + 追问 + 子 Agent 分派；标题/规划可记录 role="title"/"planner"）。新增 `GET /api/sessions/{id}/usage` 返回 `{session_id, prompt_tokens, completion_tokens, total_tokens, cost, calls, by_role: [{role, model, prompt_tokens, completion_tokens, total_tokens, cost, calls}]}`；`GET /api/usage` 返回全局汇总（同结构不含 session_id，或 `sessions` 数组 Top 列表）并受鉴权保护（不加入公开白名单）。`FakeLlm` 测试流可带 `usage_metadata` 验证落库与汇总；无 usage 时记录 0 或跳过调用（明确：仅当 `usage_metadata` 存在时插入）。
- 复用 `repo::insert_write_approval`/`settle_write_approval` 与 `EngineEvent::WriteApprovalUpdate`，避免新增并行的审批状态机；`GET /api/approvals` 审计面板自然包含命令审批。

**Verification:** `cd rust-backend && cargo fmt && cargo clippy --locked --all-targets -- -D warnings && cargo test --locked`。

---

### Task 5: 后端功能 C —— 跨会话搜索、会话分叉、续跑上下文、PDF/DOCX 文本抽取

**Files:**
- Modify: `rust-backend/Cargo.toml`、`Cargo.lock`、`src/models.rs`、`repo/messages.rs`（或新建 `repo/search.rs`）、`repo/sessions.rs`、`repo/files.rs`、`routes/projects.rs`、`routes/collab.rs`、`routes/mod.rs`、`routes/records.rs`、`attachments.rs`、`repo/attachments.rs`、`orchestrator/flow.rs`、`orchestrator/stream.rs`
- Test: 新建 `rust-backend/tests/search_api.rs`、`tests/fork_api.rs`、`tests/attachment_extract.rs`，更新 `tests/follow_up_dispatch.rs` / `tests/interaction.rs` 如涉及

**Interfaces / Requirements:**
- 跨会话搜索：新增 `GET /api/search?q=<keyword>&limit=<1..=50>`（q 去除空白后为空返回 400；`limit` 默认 10，clamp 1..50）。参数化查询（`LIKE` 转义 `%`/`_`，带 ESCAPE 子句）在 `messages.content` 与 `file_artifacts.content` 中匹配（大小写不敏感可接受 SQLite 默认行为），关联 `sessions.title` / `projects`；返回 `{ query, messages: [{ session_id, session_title, message_id, role, snippet, created_at }], files: [{ session_id, session_title, file_id, path, snippet }] }`，snippet 为命中上下文（前后约 60 字符，命中词高亮可选）。受鉴权保护。补充集成测试（命中消息/文件、limit、空查询 400、特殊字符 `%` 不误匹配）。
- 会话分叉：新增 `POST /api/sessions/{id}/fork`，请求体可选 `{ "up_to_message_id"?: string, "from_checkpoint_id"?: string }`（均可选；无参数复制当前状态）。行为：校验源会话（404）；目标项目不变；新建会话 `title = "{原标题} (副本)"`（过长截断，沿用 title 规则或简单截断到 200 字符）、`status = "idle"`；复制消息（若给 `up_to_message_id` 则仅复制 seq 小于等于该消息 seq；保留 seq 顺序但重建 id；`parent_ref`/`task_ref` 映到新 id，`run_ref` 可保留或置空；消息的附件关联可跳过），复制任务与步骤（重建 id，映射 task_ref），复制活跃文件（`deleted_at IS NULL`；重建 id；保留 path/content/size/language/summary；如给 `from_checkpoint_id` 则用该快照文件的 path/name/language/summary/content 生成目标文件，忽略当前文件），并为每个文件追加初始 `fork` 版本记录（`append_file_version_on`）。事务内完成，返回新 `Session`（同时写入一条会话摘要/事件可选）。补充集成测试（基础分叉复制消息/文件/版本、按消息截断、按快照文件恢复、404）。
- 续跑上下文：在 `orchestrator/flow.rs::build_follow_up_history` 中明确列出未完成任务（`status != 'done'` 的任务标题与状态），并提示模型优先继续完成未完成项；不改变现有首轮流程。补充/更新 `tests/follow_up_dispatch.rs` 或 `tests/interaction.rs` 断言追问上下文包含未完成任务说明。
- 文档抽取：在 `Cargo.toml` 添加 `zip`（建议兼容版本，如 `zip = "2"` 或缓存可用版本）与 `pdf-extract`（`0.12`），确保 `cargo build --locked` 成功（提交更新后的 `Cargo.lock`）。在 `attachments.rs` 增加 `extract_text_from_attachment(filename, mime, bytes) -> Option<String>`：`.docx` / DOCX MIME 用 zip 读取 `word/document.xml`，剥离 XML 标签并将 `</w:p>` 转为换行、解码基本实体（`&amp;`/`&lt;`/`&gt;`/`&quot;`/`&#...;`），限制输出到 `MATERIALIZE_MAX_CHARS`；`.pdf` / `application/pdf` 用 `pdf_extract::extract_text_from_mem`（确认实际 API；失败返回 None 并 warn，不阻塞上传），限制长度。物化逻辑（`repo/attachments.rs` 调用 `text_content_for_workspace` 附近）对成功抽取的 PDF/DOCX 写入工作区 `uploads/<安全唯一名>.extracted.txt`（或保留原名加 `.txt` 后缀），使 `list_files`/`read_file` 对 Agent 可见，并在 `AttachmentMeta` 已有 `workspace_path` 体现；未抽取成功保持仅二进制存储。补充单元测试（最小 DOCX zip fixture；文本型 PDF fixture 或跳过 PDF 解析集成断言，至少验证 docx 抽取与上传物化、超长截断）。
  - 若 `pdf-extract` 引入编译问题（依赖链缺系统库等），允许改用轻量纯 Rust 方案或暂时仅对 DOCX 做抽取并在报告中说明与 Ledger 记录 ruling；优先保证 `cargo test --locked` 通过。

**Verification:** `cd rust-backend && cargo fmt && cargo clippy --locked --all-targets -- -D warnings && cargo test --locked`。

---

### Task 6: 前端功能 —— 项目规范编辑、代码面板文件管理、用量、命令审批、搜索、分叉与续跑入口

**Files:**
- Modify: `app/frontend/src/lib/types.ts`、`lib/remoteData.ts`、`lib/workspace.tsx`、`lib/workspace/reducer.ts`（按需）、`pages/ProjectsPage.tsx`、`pages/projects/ProjectDialogs.tsx`、`components/panel/CodePanel.tsx`、`pages/SessionPage.tsx`、`pages/session/SessionHeader.tsx`、`pages/session/useSessionRun.ts`、`pages/session/useSandboxActions.ts`、`components/chat/WriteApprovalDialog.tsx`、`components/chat/Composer.tsx`、`components/panel/CheckpointDrawer.tsx`、`components/layout/Sidebar.tsx`、`pages/SettingsPage.tsx`
- Test: `tests/integration/*`、`tests/unit/*` 新增/更新

**Interfaces / Requirements:**
- 类型与数据层：`Project` 加 `instructions: string`；`CreateProjectInput` / 更新接口支持 instructions。`remoteData.ts` 新增 `renameFile(fileId, {name?, path?})`、`forkSession(sessionId, opts?)`、`getSessionUsage(sessionId)`、`getGlobalUsage()`、`getExecPolicy`/`setExecPolicy`、`searchWorkspace(q, limit?)`。`WorkspaceActions`（`lib/workspace.tsx`）新增对应 actions：更新项目说明、创建/重命名/删除文件（本地与远端同步；mock 路径同步本地 reducer 与持久化）、分叉会话（远端成功后加入 sessions 并切换 active）、更新 execPolicy 状态；保持现有 401/429/503 不回退 mock 语义。
- 项目规范：`ProjectDialogs.tsx` 的创建项目弹窗增加「项目规范（可选）」多行输入；`ProjectsPage.tsx` 增加编辑项目说明/规范入口（复用弹窗或内联编辑），提交后调用更新接口并 toast；项目详情展示规范摘要。
- 代码面板文件管理：`CodePanel.tsx` 增「新建文件」「重命名」「删除」操作（文件树标题或文件项菜单；新建弹窗输入 path + 可选初始内容；重命名弹窗输入 path/name；删除需确认）；父级（SessionPage / CodePanel 调用方）接入 `workspace` actions；编辑/流式/草稿状态时按现有保护策略处理（有未保存草稿时先确认或禁用）；本地 mock 与远端均可用。补充集成测试（新建/重命名/删除后树与状态更新）。
- 用量展示：会话页头或信息面板展示简短用量（如「用量 1.2k tokens」/费用），设置页新增「模型用量统计」区块展示全局汇总与按角色明细（失败静默，不阻塞页面）；调用 `getSessionUsage` / `getGlobalUsage`。补充单测/集成测试。
- 命令审批：在 Composer 底部策略栏增加「命令执行审批」切换（与写文件审批并列，`auto`/`ask`），读写 `/api/sessions/{id}/exec-policy`；`WriteApprovalDialog.tsx` 针对 `approval.change_type === 'command'` 渲染「命令执行审批」标题、命令代码块代替 Diff、拒绝/批准流程一致；审批审计面板显示命令类型。更新类型 `WriteApproval` 无须新增字段（沿用 change_type/path/new_content）。补充测试。
- 全局搜索：在 `Sidebar.tsx` 增加搜索入口（输入框或按钮 + 弹层），调用 `searchWorkspace`，展示消息与文件结果（会话标题 + 角色/路径 + snippet），点击跳转 `/sessions/{id}`（必要时 `setActiveSession`），包含加载/空态/错误态，不阻塞主界面。补充测试。
- 会话分叉：在 `SessionHeader.tsx` 操作区/下拉菜单增加「分叉会话」，调用 `forkSession`，成功后 toast 并导航到新会话；支持从 `CheckpointDrawer.tsx` 对指定快照分叉（可选参数 `from_checkpoint_id`，若实现成本高则仅在 header 提供当前状态分叉并说明）。补充测试。
- 继续协作：会话为「已中断」（未完成步骤或存在 pending/in_progress 任务且非 running）时，在会话页提供「继续协作」入口（SessionHeader 或 Composer 上方提示条）；点击后以现有追问发送流程提交提示词，列出未完成任务（从 state.tasks 过滤）并请求结合当前工作区产物继续完成；不引入新的后端运行接口。补充测试（按钮显示条件、点击触发消息/运行）。

**Verification:** `cd app/frontend && pnpm run lint && pnpm run typecheck && pnpm run build && pnpm run test`。

---

### Task 7: 文档同步与全量验证

**Files:**
- Modify: `README.md`、`docs/FEATURES.md`（含删除过时的第 15 节已完成条目并补充新功能说明）、`rust-backend/docs/API.md`、`rust-backend/README.md`、`rust-backend/.env.example`、`app/frontend/README.md`（如涉及环境变量/接口）
- Test: 全量后端与前端测试

**Interfaces / Requirements:**
- 同步新增环境变量（`LLM_MODEL_LEAD/RESEARCH/WRITER/CODER/REVIEWER`）、新接口（`/api/files/{id}/rename`、`/api/sessions/{id}/exec-policy`、`/api/sessions/{id}/usage`、`/api/usage`、`/api/search`、`/api/sessions/{id}/fork`）、新迁移 `0016`–`0019`、项目 `instructions` 字段、命令审批 `command` 类型、文件抽取行为（PDF/DOCX 物化为 `.extracted.txt`）、分叉/续跑前端入口。
- 修正 `docs/FEATURES.md` 第 15 节中已完成的「每 Agent 多文件产物」「真实后端 e2e」等过时扩展项。
- 更新测试数量描述（以实际运行结果为准）。

**Verification:** 运行 `make check` 等价命令（后端 fmt/clippy/test；前端 install/lint/typecheck/build/test）并全部通过；`git status` 干净。
