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

- `src/pages/`：首页、项目、会话、连接设置、占位页（路由懒加载）
- `src/components/`：`chat/` 时间线与卡片、`panel/` 代码/运行/终端/预览、`layout/` 外壳与侧栏、`ui/` 仍在使用的 shadcn 基础组件
- `src/lib/`：类型、状态与工作区（`workspace.tsx`、`store.ts`）、AG-UI 编解码与客户端、远端数据层、演示引擎、代码高亮/格式化、导出等
- 附件上传：`src/lib/attachments.ts`（远端 multipart 上传 / 删除 / 带认证头 blob 下载与本地元数据）、`src/components/chat/AttachmentChips.tsx`（待发送 chips 与消息附件 chips）；页面接入见 `HomePage.tsx` / `SessionPage.tsx`，发送附件 id 见 `aguiClient.ts`（`forwardedProps.attachmentIds`）。
- `tests/`：unit / integration / e2e
- `DESIGN.md`：视觉与交互设计规范

## 对接后端

前端连接优先级：页面连接设置（`/settings`，`localStorage`）> `/api/config` 下发的 `AGUI_ENDPOINT` > 构建期 `VITE_AGUI_ENDPOINT` > 本地 mock。详见根目录 [README.md](../../README.md)。
