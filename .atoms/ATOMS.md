---
last_updated: 2026-12-22T00:00:00Z
status: active
---

# Project Context

## Project Overview

AI Agent 多智能体工程：前端 React + Vite + TypeScript（`app/frontend/`，默认内置演示脚本 + localStorage，经 AG-UI 事件驱动），后端 Rust（adk-rust + axum + sqlx/SQLite，`rust-backend/`，独立工程不被平台托管）。主控 Agent 调度子 Agent 协作，含多智能体对话流、任务/文件面板、过程可视化、提问卡片、代码面板、运行/终端（podman/docker 沙箱 + 模拟回退）、会话标题生成、会话导出（Markdown/JSON）。

## Key Decisions

| Date | Decision | By | Rationale |
|------|----------|-----|-----------|
| 2026-12-20 | 主控 Agent 调度子 Agent；5 角色（主控/调研/写作/编码/评审） | Mike | 流程可控、易演示 |
| 2026-12-20 | 前端 React + Vite + TS；后端 adk-rust + axum + sqlx/SQLite | Mike | 自部署单文件库，接口与前端对齐 |
| 2026-12-20 | 默认演示脚本回复，平台不托管 Rust 后端 | Mike | 稳定可复现，后端仅交付代码与文档 |
| 2026-12-22 | LLM 可切换：`LLM_ENABLED=true` 用 adk-rust `OpenAICompatible`，失败回退演示文案 | Alex | 零依赖可运行，同时保留真实模型接入 |
| 2026-12-22 | AG-UI 独立 SDK `ag-ui 1.0.0`（axum）+ 后端 `AgUiMapper` / 前端 `AgUiDecoder` | Alex | 标准协议对接，业务事件走 CUSTOM |
| 2026-12-22 | 沙箱用 `tokio::process::Command` 封装 podman/docker CLI + 模拟回退 | Alex | 零新依赖，接口稳定 |
| 2026-12-22 | 第一轮收尾：新增 `GET /api/config`、`AgentRole.personName`、会话导出 | Alex | 前后端契约对齐，补齐导出 |
| 2026-12-22 | 第二轮：Rust 后端静态编译审查 + 终端历史/补全增强（待完成） | Mike | 无 cargo 环境人工核对，体验增强选 1 项 |

## Constraints

- 平台不托管 Rust 后端；环境无 cargo/rustc，后端只能静态审查，不得声称已编译
- 不扩展非必要功能；不回退既有能力与测试（vitest 172、e2e 5）
- 不改 `.mgx/config.yaml`、`vite.config.ts` preview 配置；不 `pnpm install`；预览自动 reload
- 临时产物（`test-results/`、`playwright-report/`、`.tmp-*`）用完删除
- 不调用 `ask_human`；`finish_task` 单独一轮；回复不贴沙箱 URL、不暴露内部工具名
