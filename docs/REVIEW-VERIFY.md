# 实现与验证复核报告

- 复核日期：2026-12-23
- 复核范围：前后端功能实现、真实模型对接、容器沙箱、自动化测试与文档一致性。
- 说明：本文件为 2026-12-23 的历史复核快照（早于 Agent 独立上下文、追问分派与 `AskUserQuestion` 流程改造）；最新测试数量、e2e 复跑状态与当前能力以 `docs/ACCEPTANCE.md` 为准。

## 1. 结论

- 后端已在 Rust 1.100.1 环境完成编译，`cargo test` 共 151 项全部通过（102 单元 + 8 组集成测试）。
- 真实模型对接已实跑：通过 OpenAI 兼容接口调用 `deepseek-v4.1-flash`，模型生成任务计划与 4 个交付文件（Python 需求生成 `.py`），无回退 `warning`，生成的脚本在 Podman 沙箱容器中运行成功。
- 真实容器沙箱已实机通过：Podman + `rust:1-bookworm` 镜像内 `python3`（3.11.2）、`rustc`（1.100.1）、`cargo`（1.100.1）均可用，`.py` 产物按默认命令 `python3 '<path>'` 执行成功，删除会话可回收容器。
- 前端类型检查通过，`tests/unit` + `tests/integration` 共 25 个文件 304 项全部通过。

## 2. 验证矩阵

| 检查项 | 命令 / 方式 | 结果 |
| --- | --- | --- |
| 后端构建 | `cd rust-backend && cargo build` | 通过（Rust 1.100.1） |
| 后端单元测试 | `cargo test --lib` | 101 项通过 |
| 后端集成测试 | `cargo test`（`agent_tools` / `agui_stream` / `interaction` / `llm_artifacts` / `preview_api` / `rest_api` / `sandbox_api` / `static_frontend`） | 4 + 7 + 5 + 4 + 5 + 12 + 9 + 3 项全部通过 |
| 沙箱镜像选择 | `sandbox::image_for_prompt` 单元测试 + `sandbox_api` 集成测试 | 通过：前端首条用户消息选 `node:24-bookworm`，其余 / 无消息 / 追问保持默认镜像 |
| 沙箱网络开关 | 配置单元测试 + `rest_api` 健康检查断言 + `sandbox::network_mode_label` | 通过：默认 `none`，`SANDBOX_NETWORK_ENABLED=true` 为 `default`，`/api/health` 返回 `sandbox_network_enabled` |
| 后端直接托管前端 | `cd app/frontend && pnpm run build` 后访问后端 `/`、SPA 路由、静态资源、`/api` 与 `/api/config` | 通过：页面与静态资源正常、SPA 回退、未知 API JSON 404、同源 `AGUI_ENDPOINT` 自动推导 |
| 真实容器沙箱 | `ATOMS_REAL_CONTAINER_TESTS=1 cargo test --test sandbox_api run_python_artifact_in_real_container_when_enabled` | 通过（Podman + `rust:1-bookworm`，`.py` 运行、`python3` / `rustc` 检查、容器回收） |
| 真实模型联调 | OpenAI 兼容接口 + `deepseek-v4.1-flash`，两轮 Python 需求 | 通过：生成 `todo_cli.py`、`scripts/sales_stats.py` 与 `docs/*.md`；脚本在容器内输出正确结果；标题 `source=llm`；无 `warning` / `error` |
| 前端类型检查 | `pnpm run typecheck` | 通过 |
| 前端单元 + 集成 | `pnpm exec vitest run tests/unit tests/integration` | 25 个文件 304 项全部通过 |
| 前端 lint / typecheck / build | `pnpm run lint` / `typecheck` / `build` | 通过 |
| 前端默认 e2e | `E2E_BASE_URL=http://127.0.0.1:3000 pnpm exec playwright test tests/e2e` | 6 passed + 3 skipped（2026-12-23 历史快照；当前为 6 passed + 4 skipped，见 `docs/ACCEPTANCE.md`） |
| 真实后端 Node / 预览 e2e | `E2E_REAL_BACKEND=1 pnpm exec playwright test tests/e2e/react-preview.spec.ts` | 2026-12-23 历史记录：2048 单组件、多文件 Vite 项目、真实模型按指定提示词生成并交互预览均通过（早于 `AskUserQuestion` 流程改造）；本轮 mock LLM 复跑状态见 `docs/ACCEPTANCE.md`（3 passed + 1 skipped） |

## 3. 自动化覆盖明细

- `tests/agent_tools.rs`：脚本化 FunctionCall 驱动 4 个工具，校验工具声明、`tool_update` 卡片、文件落库与事件、`FunctionResponse` 回传、错误（命令拒绝 / 文件不存在 / 路径穿越清洗）以及轮数 / 调用次数上限的 `warning` + 正常终止。

- `tests/interaction.rs`：中断接口取消等待中的运行并立即重置状态、启动时回收残留 `running` 会话；交互式提问等待 / 回答（选非默认选项、跳过修复复检轮）、回答接口校验错误，以及同一会话的多轮追问（不重跑提问 / 拆解 / 分派 / 产物生成，不新增任务 / 文件 / 步骤）。

- `tests/llm_artifacts.rs`（FakeLlm 注入，内存 SQLite + 模拟沙箱）：
  - 多轮追问携带历史对话、已产出文件与最新消息上下文；
  - 模型计划生成 Python 产物：断言文件路径与语言来自模型、正文与大小落库、事件含 `file_created` / `file_update`、任务标题来自计划、工具目标与 `python3 -m py_compile 'scripts/todo.py'` 同步替换、不残留 `models.rs` / `cargo check`、标题 `source=llm`；
  - 计划 JSON 非法：回退演示计划并发 `warning`；
  - 文件生成失败：写入 `#` 注释占位内容并发 `warning`。
- `tests/preview_api.rs`：静态 HTML 预览构建 / 入口重定向 / MIME / SPA 回退 / 路径穿越防护 / 重建与清理；模拟运行时 React 单组件与完整项目给出明确失败提示；删除会话清理宿主机沙箱目录。
- `tests/sandbox_api.rs`：
  - `.py` 文件语言推断为 `python`，模拟运行时 `run_started` 命令为 `python3 'scripts/todo.py'` 且运行记录一致；
  - 真实容器分支（默认跳过，`ATOMS_REAL_CONTAINER_TESTS=1` 启用）：真实执行 Python 产物并校验 `rustc` / `python3` 均可用。
- `src/planner.rs` 单元测试：计划 JSON 解析与角色补全、路径清洗、代码块围栏剥离、占位内容注释语法、纯前端 / React 需求交付路径纠正；`src/preview.rs` 单元测试：预览方案识别（项目 / 组件 / 静态）、URL 编码、路径穿越拒绝、Vite 项目检测。
- `src/sandbox.rs` 单元测试：`.py` / `.js` 默认命令推导、会话级 npm 缓存目录解析；`tests/rest_api.rs`、`tests/agui_stream.rs`、`tests/sandbox_api.rs` 覆盖 REST、AG-UI 事件顺序与回退、清理、错误分支。
- 前端 `tests/unit/aguiClient.test.ts`：新增远端流提前结束且未收到 `session_done` / `error` 时补发 `error` 收尾的用例，避免页面一直等待。
- 前端 `tests/unit/sandboxClient.test.ts`：`defaultRunCommand` 覆盖 `.py` → `python3 '<path>'`、`.js/.mjs` → `node '<path>'` 与路径穿越清理，`composeRunCommand` 覆盖追加参数与完整命令覆盖。
- 前端 `tests/integration/sandboxPanels.test.tsx` / `sessionPage.test.tsx`：终端合并运行输出与状态 / 重跑、参数 / 完整命令控件切换、空命令校验、运行中禁用，以及「追加参数运行 / 完整命令覆盖运行」全流程；`tests/unit/workspace.test.tsx` / `sandboxClient.test.ts` 覆盖运行输出写入终端记录与运行命令 400 拒绝。

## 4. 当前限制

- 真实模型模式首轮固定 4 个交付文件（调研 / 写作 / 编码 / 评审各 1 个），首轮生成阶段不调用工具；修复复检轮与后续追问可通过工具修改 / 新增文件并在沙箱执行命令；模型调用串行执行，整轮耗时取决于模型速度（实测约 2–3 分钟）并消耗 API 额度。
- 真实 LLM 依赖外部 OpenAI 兼容服务；失败时按级别回退演示计划 / 占位内容 / 演示文案并发送非终止 `warning`。
- 前端默认自动化 e2e 仍覆盖本地演示引擎；真实后端 Node / 预览链路已通过 `tests/e2e/react-preview.spec.ts`（`E2E_REAL_BACKEND=1`）覆盖，其余真实模型链路仍通过后端集成测试与接口级实测验证。
- 沙箱为演示级隔离（单会话单容器、命令级白名单、无交互式 PTY）；启动时未检测到可用运行时使用模拟运行（已启用真实运行时后容器准备 / 执行失败显式失败）。

## 5. 后续方向

- 前端 e2e 接入真实后端（`FakeLlm` 或受控模型环境），覆盖「发需求 → 生成 `.py` → 运行成功」的浏览器端全链路。
- 真实模型支持每个 Agent 多文件产物，并在修复复检轮自动回写产物文件。
- 阶段级回退提示持久化（当前仅前端 toast 轻提示）。
- 接入 CI 执行后端与前端测试。（已完成，见 `.github/workflows/ci.yml`）
