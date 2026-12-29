# Atoms 多智能体工作台前端

React 19 + Vite 8 + TypeScript + Tailwind 4 + React Router 7 + shadcn/ui 前端，支持本地演示（内置 mock AG-UI + `localStorage`）与远端 Rust 后端两种数据源。

## 常用命令

```bash
pnpm install
pnpm run dev          # http://127.0.0.1:3000
pnpm run build        # 产出 dist/，可由后端直接托管
pnpm run preview
pnpm run lint
pnpm run typecheck
pnpm run test         # vitest 单元 + 集成
pnpm run test:e2e     # Playwright 默认 mock 用例
```

## 目录

- `src/pages/`：首页、项目（含项目规范创建 / 编辑弹窗）、会话（`session/` 子组件含继续协作提示词 `continuePrompt.ts`）、连接设置、占位页（路由懒加载）
- `src/components/`：`chat/` 时间线与卡片（含 `WriteApprovalDialog` 写文件 / 命令执行审批对话框）、`panel/` 代码（含 `code/FileDialogs.tsx` 新建 / 重命名 / 删除文件）/运行/终端/预览、`layout/` 外壳与侧栏（含全局搜索弹层 `SearchDialog.tsx`）、`settings/`（`UsageSection.tsx` 模型用量统计、`ApprovalAuditSection.tsx` 审批审计等）、`ui/` 仍在使用的 shadcn 基础组件
- `src/lib/`：类型、状态与工作区（`workspace.tsx`、`store.ts`、`workspace/` 含文件管理 `fileActions.ts` / 会话分叉 `fork.ts` / 快照等）、AG-UI 编解码与客户端、远端数据层（`remoteData.ts` 覆盖项目规范、文件重命名、分叉、用量、命令执行策略、搜索）、演示引擎、代码高亮/格式化、导出等
- 附件上传：`src/lib/attachments.ts`（远端 multipart 上传 / 删除 / 带认证头 blob 下载与本地元数据）、`src/components/chat/AttachmentChips.tsx`（待发送 chips 与消息附件 chips）；页面接入见 `HomePage.tsx` / `SessionPage.tsx`，发送附件 id 见 `aguiClient.ts`（`forwardedProps.attachmentIds`）。
- 新增界面能力：
  - **项目规范**：创建 / 编辑项目可填写规范（最多 8000 字），项目页展示规范摘要与「编辑规范」入口。
  - **代码面板文件管理**：目录树新建 / 重命名 / 删除文件（确认弹窗、未保存草稿离开确认、流式文件禁用）。
  - **模型用量**：会话页头用量 chip（总 token / 费用）；设置页「模型用量统计」（全局汇总、按角色 / 模型明细、会话 Top）。
  - **命令执行审批**：输入框底部「命令执行审批」策略切换（`auto` / `ask`）、审批对话框命令代码块展示、审批审计面板区分命令类型。
  - **全局搜索**：侧栏搜索入口与弹层，跨会话检索消息 / 文件命中并跳转会话。
  - **会话分叉与继续协作**：页头「分叉」/ 快照抽屉按快照分叉并跳转新会话；存在未完成任务或步骤且非运行时页头显示「继续协作」，发送列出未完成任务的追问。
- `tests/`：unit / integration / e2e
- `DESIGN.md`：视觉与交互设计规范

## 对接后端

前端连接优先级：页面连接设置（`/settings`，`localStorage`）> `/api/config` 下发的 `AGUI_ENDPOINT` > 构建期 `VITE_AGUI_ENDPOINT` > 本地 mock。详见根目录 [README.md](../../README.md)。

新增能力中，项目规范、模型用量、命令执行审批、全局搜索与按快照分叉依赖远端后端接口；本地 mock 模式支持项目规范保存 / 展示、代码面板文件管理本地新建 / 重命名 / 删除、普通会话分叉（不支持按快照）与继续协作（按追问提示词发送）。

## 验证状态

`pnpm run lint`、`pnpm run typecheck`、`pnpm run build`、`pnpm run test` 全量通过：Vitest 单元 + 集成 **63 个文件 761 项全部通过**（2026-12-29 全量运行）。
