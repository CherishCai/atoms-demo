# 2026-12-30 全面评审整改与下一阶段实施计划

**Goal:** 按 2026-12-30 评审结论，落地阶段 1（正确性/一致性）、阶段 2（精简重构）与阶段 3（能力升级）的整改项，前后端与文档保持同步。

**Architecture:** 沿用 axum + sqlx/SQLite + React 分层；只新增迁移 `0020` 起的文件，不改 `0001`–`0019`；前端继续通过 `remoteData.ts` + `lib/workspace` 统一接入。

## Global Constraints

- Rust 必须通过 `cargo fmt --check`、`cargo clippy --locked --all-targets -- -D warnings`、`cargo test --locked`；前端通过 `pnpm run lint`、`pnpm run typecheck`、`pnpm run build`、`pnpm run test`。
- 只新增 `rust-backend/migrations/0020_*.sql` 及以后迁移，使用可重入写法（`CREATE TABLE IF NOT EXISTS` / `CREATE INDEX IF NOT EXISTS`）。
- 不破坏已有前后端契约与现有测试；行为变化需有对应测试。
- 文档（README / FEATURES / ACCEPTANCE / API / .env.example）与实现同步，由主控统一更新。

## Task 划分（并行执行，文件所有权互不重叠）

- **Task A1 后端状态机与一致性**：会话 PATCH 状态约束、删除/中断 op lock、删除项目竞态、分叉残留引用、create_file 路径规范化。拥有 `routes/projects.rs`、`routes/collab.rs`、`routes/records.rs`、`repo/sessions.rs`、`repo/projects.rs`、`repo/files.rs` 及对应测试。
- **Task A2 后端安全加固与去重**：PDF/DOCX 抽取资源上限与阻塞隔离、`truncate_chars` 去重、预览容器网络告警与容器加固参数。拥有 `attachments.rs`、`text.rs`、`sandbox/container.rs`、`preview/build.rs`、`main.rs` 及对应测试。
- **Task A3 后端编排重构与运行日志**：拆分 `execute_run` / `stream_llm_with_tools`、持久化运行事件日志与启动恢复、待审批/待提问收束。拥有 `orchestrator/*`、`approvals.rs`、`questions.rs`、`migrations/0020_*.sql` 及新增测试。
- **Task A4 后端检索、用量与评测**：搜索升级 FTS5（迁移 `0021`）、用量预算阈值与预算状态观测（迁移 `0022`；告警推送 / 导出列为后续方向）、可重复评测回放测试。拥有 `repo/search.rs`、`repo/usage.rs`、`routes/usage.rs`、`routes/metrics.rs`、`config.rs`、`models.rs`、新测试文件。
- **Task F1 前端修复与精简**：统一远端失败处理策略、`useSessionRun` 竞态、`SessionPage` 拆 hook、`useModalFocus` / `useRemoteQuery` 复用、workspace 持久化与流式更新性能。拥有 `lib/workspace.tsx`、`lib/workspace/{reducer,events,fileActions,fileVersions,checkpoints,fork,helpers}.ts`、`pages/SessionPage.tsx`、`pages/session/*`、`hooks/*`、`components/panel/CodePanel.tsx`、相关组件与测试。
- **Task F2 前端体验扩展**：本地演示模式全局搜索、写队列持久化与多标签页同步、导出增强、命令面板与快捷键。拥有 `components/layout/*`、`lib/sessionExport.ts`、`lib/workspace/remoteSync.ts`、新增 lib/组件与测试。
