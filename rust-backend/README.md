# multiagent-backend

「AI Agent 多智能体工作台」的 Rust 后端：**adk-rust + axum + SQLite（sqlx）**。
提供项目 / 会话 / 消息 / 任务 / 文件 / 过程步骤的 REST CRUD，以及 SSE 流式多智能体协作接口。
数据模型与前端 `app/frontend/src/lib/types.ts` 一一对应，前端可平滑切换到本后端。
另支持：项目规范（`projects.instructions`）注入、文件重命名、按角色模型路由（`LLM_MODEL_<ROLE>`）、Agent 写文件 / 命令执行前审批（ask 模式）、模型用量统计与预算阈值（`llm_usage`）、跨会话搜索（`GET /api/search`，FTS5 trigram 索引）、会话分叉（`POST /api/sessions/{id}/fork`）、运行事件日志与启动恢复（`run_events`）以及 PDF / DOCX 附件文本抽取物化（`uploads/<原名>.extracted.txt`）。

默认使用**内置演示编排**（不发起任何外部请求）；设置 `LLM_ENABLED=true` 后，通过 **adk-rust 的 OpenAI 兼容 Chat Completions 客户端**调用真实大模型，两种模式共用同一套编排流程、SSE 协议与落库逻辑。

## 版本要求

| 项目 | 要求 |
|------|------|
| Rust | **1.95+**（`edition = "2024"` 本身要求 1.85+，但 `adk-rust 3.1.0` 声明 `rust-version = "1.95"`，因此整体以 1.95 为准）；未安装可用 `rustup update stable` |
| SQLite | 无需单独安装，`sqlx` 的 `sqlite` 特性默认捆绑编译 SQLite |
| 网络 | 仅真实模型模式需要访问 `LLM_BASE_URL` |

## 依赖版本（最新稳定版，2026-12 核对 crates.io）

| 依赖 | `Cargo.toml` 约束 | 选用版本 | 说明 |
|------|------------------|----------|------|
| `adk-rust` | `3.1.0`，`features = ["openai"]` | 3.1.0 | 启用 `openai` 特性使用 `OpenAICompatible` 客户端 |
| `axum` | `0.8` | 0.8.9 | 路由路径参数改为 `/{id}` 语法（axum 0.8 起不再使用 `:id`） |
| `sqlx` | `0.9` | 0.9.1 | `runtime-tokio` + `sqlite`（含 bundled）+ `migrate` + `chrono` + `json`（`Message` 的 `question/assignment/tools` 使用 `#[sqlx(json(nullable))]`） |
| `tokio` | `1` | 1.55.0 | `features = ["macros", "rt-multi-thread", "sync", "time", "io-util", "fs", "process", "net", "signal"]`（按需启用，不再使用 `full`） |
| `tower-http` | `0.7` | 0.7.1 | `cors`、`trace` |
| `serde` | `1` | 1.0.230 | `derive` |
| `serde_json` | `1` | 1.0.157 | |
| `uuid` | `1` | 1.29.3 | `v4` |
| `chrono` | `0.4` | 0.4.46 | `serde` |
| `async-stream` | `0.3` | 0.3.6 | SSE 事件流 |
| `futures-util` | `0.3` | 0.3.34 | 流遍历 |
| `ag-ui` | `1.0`，`features = ["axum"]` | 1.0.0 | AG-UI 1.0 协议 SDK（`ag_ui::Event`、`SseFormatter`、`ag_ui::axum::SseResponse`，自带 axum 0.8 集成）；`adk-rust 3.1.0` 无 AG-UI 能力，故协议层使用此独立 crate |
| `dotenvy` | `0.15` | 0.15.7 | 读取 `.env` |
| `tracing` | `0.1` | 0.1.45 | |
| `tracing-subscriber` | `0.3` | 0.3.24 | `env-filter` |

> 说明：项目使用 `edition = "2024"`。当前演示阶段不做旧版兼容，依赖均为最新稳定版；若本地 `cargo` 版本低于 1.95，请先升级工具链。

## 目录结构

```
rust-backend/
├── Cargo.toml
├── .env.example
├── migrations/
│   ├── 0001_init.sql              # 表结构 + 索引
│   ├── 0002_message_run_ref.sql   # messages.run_ref
│   ├── 0003_message_question.sql  # messages.question（提问卡片 JSON）
│   ├── 0004_message_nested.sql    # messages.assignment / tools / parent_ref（指派卡片、工具调用、嵌套回复）
│   ├── 0005_file_streaming.sql    # file_artifacts.agent_id / status（文件流式产出）
│   ├── 0006_run_records.sql       # run_records（沙箱运行记录：命令、状态、输出、退出码、容器 id）
│   ├── 0007_message_segments.sql  # messages.segments（思考 / 消息 / 工具的有序过程分段）
│   ├── 0008_message_seq_unique.sql # messages(session_id, seq) 唯一索引
│   ├── 0009_file_versions.sql     # file_versions（文件版本快照与回滚）
│   ├── 0010_indexes.sql           # file_versions / run_records / file_artifacts 补充索引
│   ├── 0011_agent_prompts.sql     # agent_prompts（平台系统配置：Agent 系统提示词覆盖）
│   ├── 0012_workspace_checkpoints.sql # workspace_checkpoints / checkpoint 文件快照与写文件审批策略
│   ├── 0013_attachments.sql       # attachments（会话附件：SQLite BLOB 字节、消息关联与工作区物化路径）
│   ├── 0014_session_summaries.sql # session_summaries（长会话滚动上下文摘要与 covered 游标）
│   ├── 0015_auth_sessions.sql     # auth_sessions（单管理员登录会话哈希、CSRF 令牌与凭据指纹）
│   ├── 0016_perf_indexes.sql      # write_approvals(status, requested_at DESC) 索引与冗余索引清理
│   ├── 0017_project_instructions.sql # projects.instructions（项目规范，默认空串）
│   ├── 0018_llm_usage.sql         # llm_usage（每次真实模型调用的 token / 费用统计）
│   ├── 0019_exec_policy.sql       # sessions.exec_policy（命令执行审批策略 auto | ask）
│   ├── 0020_run_journal.sql       # run_events（每会话运行事件日志，供断线 / 重启重放）
│   ├── 0021_search_fts.sql        # messages_fts / file_artifacts_fts（FTS5 trigram 全文索引）
│   ├── 0022_usage_budget.sql      # llm_usage(session_id, role, model) 会话用量聚合索引
│   └── 0023_search_fts_final_only.sql # FTS 索引仅同步终态行（避免流式进度写入放大）
├── docs/API.md                    # 接口清单与 curl 示例
└── src/
    ├── main.rs                    # 入口：配置、CORS、路由、优雅退出（取消活跃运行、关闭沙箱任务闸门、回收残留运行记录、30 秒看门狗）、模式切换、沙箱运行时检测
    ├── config.rs                  # 环境变量配置（含 MAX_ACTIVE_RUNS / MAX_CONCURRENT_SANDBOX_TASKS / MAX_PARALLEL_SUBAGENTS 并发配置）
    ├── state.rs                   # AppState（连接池 + 配置 + 可选 LLM 客户端 + 沙箱运行时 + 启动时间）
    ├── db.rs                      # 连接池与迁移
    ├── models.rs                  # 实体、请求体、SSE 事件（EngineEvent）；含项目规范、分叉 / 重命名请求、审批 / 命令策略、用量 / 搜索响应模型
    ├── repo.rs                    # SQL 读写入口（repo/*：files 重命名、projects 规范、search 跨会话搜索、sessions 分叉、usage 用量、approvals 策略与审批、attachments 附件物化 / 抽取、messages / tasks / steps / runs / checkpoints / agent_prompts 等）
    ├── mock.rs                    # 演示编排文案生成（根据用户输入动态生成）
    ├── orchestrator/              # 编排模块：mod.rs（上下文 / 角色模型路由 / 项目规范注入）/ flow.rs（两轮主流程）/ flow_stages.rs（追问历史与收尾）/ ask.rs（澄清与评审决策）/ stream.rs（流式与工具循环）/ stream_tools.rs（工具卡片与工具调用循环）/ tools.rs（会话工具分发）/ approval.rs（写文件与命令执行审批）/ context.rs / hub.rs（事件中心、16 MiB 事件预算与活动运行）/ run.rs（恢复与运行入口，含全局活跃会话上限）
    ├── planner.rs                 # 真实模型：生成任务计划（JSON）与交付文件正文（注入角色历史）、路径清洗、代码块剥离、失败占位、用量上报
    ├── agent_tools.rs             # 真实模型工具：6 个会话工具（list_files / search_files / read_file / write_file / edit_file / run_command）+ 主控专属 dispatch_agent / AskUserQuestion 声明与执行
    ├── agent_history.rs           # 按角色重建历史工作轨迹（任务 / 回复 / 工具 / 文件，4000 字与最近 6 任务预算），供各角色模型调用注入
    ├── ask_user.rs                # AskUserQuestion 多问题卡片载荷构建、逐题应答校验与模型文本格式化 / 追问历史摘要
    ├── session_context.rs         # 长会话滚动摘要（对话 / 角色作用域，模型失败回退本地摘要）与模型用量上下文
    ├── context_retrieval.rs       # 工作区文件按相关性 Top-K 检索与摘录预算
    ├── attachments.rs             # 附件文件名 / MIME 清洗、文本判定、DOCX（word/document.xml）与 PDF（pdf-extract）文本抽取、唯一上传路径与下载响应头
    ├── approvals.rs               # 审批等待注册表（oneshot 通道，写文件与命令执行审批共用）
    ├── questions.rs               # 进行中提问卡片的应答注册表（oneshot 通道，按消息 id 唤醒等待方，支持单问题选项与多问题 answers）
    ├── agui.rs                    # AG-UI 协议适配层：EngineEvent → ag_ui::Event 映射（AgUiMapper）与事件流转换（agui/mapper.rs、constants.rs）
    ├── title.rs                   # 会话标题规则：≤10 词直接取首条消息，>10 词调用模型总结（20 秒超时、单次尝试，失败回退本地规则），≤9 词 / ≤24 字符，记录用量
    ├── sandbox.rs                 # 容器沙箱：podman / docker CLI 管理会话容器、流式执行、终端白名单校验、模拟回退（sandbox/ 拆分 command / container / exec / runtime / workspace）
    ├── preview.rs                 # 应用预览（路线 A）：产物识别、Vite / React 构建、静态托管（preview/ 拆分 assets / build / plan）
    ├── safe_fs.rs                 # 宿主机目录 / 文件安全读写（目录 fd + openat + O_NOFOLLOW）
    ├── agents.rs                  # 5 个 Agent 角色 + adk-rust OpenAI 兼容客户端构建、用量收集（UsageTracker / UsageContext）
    ├── auth.rs                    # 可选管理员登录（Argon2id、会话 Cookie、CSRF）/ API_TOKEN 鉴权与按 IP 固定窗口限流（JSON 错误信封）
    ├── http_guard.rs              # 响应安全头 / 前端 CSP / /api no-store / 统一 JSON 错误信封改写
    ├── routes/mod.rs              # REST + SSE 路由（含 AG-UI 端点、运行 / 终端接口、文件重命名、会话分叉 / 命令策略 / 用量 / 搜索；routes/metrics.rs、routes/usage.rs）
    └── error.rs                   # 统一错误响应（含 429 too_many_requests / 503 unavailable）
```

## 启动方式

```bash
cd rust-backend
cp .env.example .env          # 按需修改 HOST / PORT / FRONTEND_DIST / 编排模式
cargo run                     # 首次会拉取依赖并编译
```

启动后：

- 服务地址：`http://127.0.0.1:8080`
- 健康检查：`curl http://127.0.0.1:8080/api/health`（返回 `llm_mode: "mock" | "llm"`）
- 数据库文件：`rust-backend/data/multiagent.db`（自动创建并执行迁移）
- **直接托管前端**：先在 `app/frontend` 执行 `pnpm run build`，后端检测到 `FRONTEND_DIST`（默认 `../app/frontend/dist`）下存在 `index.html` 后，`GET /` 直接返回前端页面、SPA 路由回退 `index.html`、静态资源带 MIME 类型、`/api/*` 保持 REST/SSE，未知 `/api/*` 仍返回统一 JSON 404；找不到 `index.html` 时 `GET /` 退回服务信息 JSON。托管前端且 `AGUI_ENDPOINT` 留空时，`/api/config` 会按请求 `Host` / `X-Forwarded-Host` / `X-Forwarded-Proto` 自动推导同源 `<origin>/api/ag-ui`，公网反代无需额外配置。
- 单服务部署：构建 `dist/` 后用 Caddy / nginx / Cloudflare Tunnel 把 80/443 全部转发到 `127.0.0.1:8080` 即可，详见根目录 `README.md` 的「暴露 80 端口与公网部署」。

生产构建：

```bash
cargo build --release
./target/release/multiagent-backend
```

## 测试

```bash
cargo test                                    # 298 单元 + 33 组集成测试（257 项，合计 555 项；内存 SQLite、FakeLlm、模拟沙箱）
# 可选：真实容器分支（需要 podman/docker 与 SANDBOX_IMAGE，默认 rust:1-bookworm；
# 未设置 ATOMS_REAL_CONTAINER_TESTS=1、运行时不可用或镜像缺失时打印 skip 并返回）
ATOMS_REAL_CONTAINER_TESTS=1 cargo test --test sandbox_api \
  run_python_artifact_in_real_container_when_enabled -- --nocapture
```

- `tests/agent_history.rs`：`agent_history` 仅包含目标角色自身的任务、回复与产出文件，不串入其它角色内容。
- `tests/attachment_extract.rs`：DOCX（`word/document.xml` 剥标签 / 段落换行 / 解码实体）与 PDF 文本抽取物化为 `uploads/<原名>.extracted.txt`（列表、版本、Agent 工具可见与删除回收），重名唯一路径（`-2` 等），非法 / 缺失 / 空文件保持仅二进制且不阻塞上传。
- `tests/command_approval.rs`：`exec_policy` 默认 `auto`、校验与按会话持久化；`ask` 下 `run_command` 等待审批、批准后执行模拟沙箱命令、拒绝不执行且模型收到原因、超时 `expired` / 中断 `cancelled` 收束、`auto` 不产生审批记录、`dispatch_agent` 子 Agent 命令同样受审批且记录 `agent_id`。
- `tests/features_api.rs`：项目规范 `instructions` 持久化（trim / 更新 / 清空 / 8000 字符上限 / 400）、规范注入模型系统提示词（含 `【项目规范】`）、`POST /api/files/{id}/rename` 更新元数据保持正文与版本 / 非法参数与路径 / 409 冲突 / 404，以及按角色模型路由（各角色请求使用对应 `LLM_MODEL_*`，规划保持主模型，澄清 / 决策 / 汇总使用 lead）。
- `tests/fork_api.rs`：分叉复制消息 / 任务 / 步骤 / 文件与 `fork` 初始版本、按 `up_to_message_id` 截断并映射 `parent_ref` / `task_ref`、按 `from_checkpoint_id` 使用快照文件忽略当前文件、源会话缺失 404 与超长标题截断。
- `tests/search_api.rs`：跨会话搜索同时命中消息与文件正文并返回会话标题 / 上下文片段、`limit` 默认值与范围收敛、空查询 400 与 `%` / `_` / `\` 通配符按字面量转义、启用令牌时需鉴权。
- `tests/usage_api.rs`：`usage_metadata` 按调用落库并汇总会话 / 全局用量（token、费用、`by_role`、会话 Top）、无 `usage_metadata` 不落库且汇总为零、用量与命令策略接口启用令牌时需鉴权。
- `tests/agent_tools.rs`：脚本化 FunctionCall 驱动 `list_files` / `read_file` / `write_file` / `edit_file` / `run_command`，断言工具声明（主控追问声明含 8 个工具、子 Agent 仅 6 个会话工具）、执行结果、`tool_update` 卡片、文件落库 / 事件、`FunctionResponse` 回传、错误结果（白名单拒绝、文件不存在、路径穿越清洗）、达到工具轮数 / 调用次数上限时的 `warning` + 正常终止，以及 `run_command` 受沙箱后台任务上限限制（超限返回 `ok=false`）；`search_files` 的相关度排序、匹配行上限与缺参错误由 `src/agent_tools.rs` 单元测试覆盖。
- `tests/ask_user.rs`：多问题卡片应答接口（`answers` 规范字段 `selected_option_ids` 与 camelCase 别名、非法载荷返回 400 不唤醒、`skip` / `expired` 与旧单问题字段兼容、未知消息 404）。
- `tests/follow_up_dispatch.rs`：追问 `dispatch_agent` 分派（任务 / 指派卡片 / 嵌套子 Agent 消息 / `FunctionResponse` 回填、非法角色与分派上限 3 次的错误结果、子 Agent 不可再次分派、消息按时间线排序含主控汇总消息最后创建、取消分派时不把任务与指派标记为完成而是 `pending` + `cancelled`）。
- `tests/interaction.rs`：演示模式交互式提问等待与回答（`POST /api/messages/{id}/answer`）、首轮两张固定模板卡片、用户选择影响编排（初版方向 / 跳过修复复检轮），以及同一会话再次发送消息走上下文追问回复（未命中关键词直接回复、命中关键词分派子 Agent 各一例）。
- `tests/llm_artifacts.rs`：注入实现 `Llm` trait 的 `FakeLlm`，覆盖「模型生成任务计划 → 生成 Python 产物 → 事件 / 落库 / 工具调用适配」、计划解析失败、文件生成失败两条回退路径、各角色请求按自身历史注入（不含其它角色内容）、真实模型首轮 `AskUserQuestion` 澄清（提问 / 不提问无卡片 / 拒绝未声明工具调用）、评审后决策 JSON 的 `skip` / `fix` / 非法 JSON 回退（决策为内部工具循环，不创建可见消息 / 不输出原始 JSON，评审后最多 1 次提问），以及多轮追问的上下文注入与评审后决策用量记录等。
- `tests/sandbox_api.rs`：`.py` 默认命令与模拟运行；前端需求会话按首条用户消息选择 `SANDBOX_IMAGE_NODE`（其余与无消息会话使用默认镜像）；真实容器分支默认跳过，设置 `ATOMS_REAL_CONTAINER_TESTS=1` 后启用，断言 Podman/Docker 容器内 `.py` 运行成功及 `python3` / `rustc` 可用。
- `tests/static_frontend.rs`：使用临时 `dist` 目录验证后端静态托管（根路径 / 静态资源 MIME / SPA 回退 / `/api` 正常与未知 API JSON 404）、`/api/config` 同源 AG-UI 端点推导（`Host` / `X-Forwarded-Host` / `X-Forwarded-Proto`）、显式 `AGUI_ENDPOINT` 优先与未托管前端时的 mock 默认。
- `tests/http_hardening.rs`：验证静态响应安全头与前端 CSP、`/api` `Cache-Control: no-store` 且无静态 CSP、未知 API 404、405（保留 `Allow`）、畸形 JSON 400、缺少字段 422、415、413 与既有 JSON 错误均保持统一 `{"error":{"code","message"}}` 信封，并与 CORS 共存。
- `tests/lazy_files.rs`：验证 `GET /api/sessions/{id}/files?meta=1` / `meta=true`（大小写不敏感）仅返回元数据且 `content` 为空、未知 / 缺失 `meta` 回退完整模式、缺失会话 404，以及 `GET /api/files/{id}` 仍返回完整正文。
- `tests/ops_platform.rs`：验证 `GET /api/metrics` 字段与实时计数、受 `API_TOKEN` 保护、`MAX_ACTIVE_RUNS=1` 时不同会话 429 / 同会话 409 优先、`MAX_CONCURRENT_SANDBOX_TASKS=1` 时终端 / 运行 / 预览 429 且预览不残留 `building` 占位。
- `tests/parallel_subagents.rs`：验证首轮子 Agent 有界并行（确定性在途计数）、`MAX_PARALLEL_SUBAGENTS` 上限与串行回退、并行流式事件生命周期与稳定排序、取消不写完成态，以及多连接并发事务下消息 seq 唯一。
- `tests/runtime_recovery.rs`：验证 `fail_stale_running_runs` 只回收 `running` 记录为 `failed`，保留已有 `exit_code` / `finished_at`，缺失时补 130 / 当前时间，并保持幂等。
- `tests/run_journal.rs`：验证运行事件按会话与绝对序号落库、中断后 attach 重放最近一轮（含游标预热与旧 run 过滤）、重放完成后再次 attach 返回 204 且 `run_events` 保留、启动恢复隔离最新 run 与收束审批 / 提问。
- `tests/eval_replay.rs`：验证确定性评测回放基线（脚本化模型计划 / 交付文件 / 工具调用 / 评审决策 / 用量汇总与可重复性）。
- `tests/session_lifecycle.rs`：验证会话 PATCH 仅更新标题、删除会话 / 项目等待会话与项目操作锁、中断兜底回收持锁及 `done` / `idle` 状态保护。
- 其余集成测试文件（`agent_prompts_api` / `agui_stream` / `attachments_api` / `auth_api` / `auth_login_api` / `context_governance` / `file_versions` / `preview_api` / `rest_api` / `workspace_checkpoints` / `write_approval`）见 `tests/` 目录；测试总数与分组以 `cargo test` 输出及根目录 README 为准。

## 配置项（.env）

| 变量 | 默认值 | 说明 |
|------|--------|------|
| `HOST` | `127.0.0.1` | 监听地址 |
| `PORT` | `8080` | 监听端口 |
| `DATABASE_URL` | `sqlite://data/multiagent.db` | SQLite 位置；可用 `sqlite::memory:` 做临时演示 |
| `CORS_ORIGIN` | 空 | 允许的前端来源，多个用逗号分隔；留空仅同源访问，`*` 仅建议本地开发 |
| `API_TOKEN` | 空 | 可选访问令牌；留空关闭鉴权，设置后除公开端点（`GET /api/health`、`GET /api/health/live`、`GET /api/config`、`/api/auth/{login,session,logout}`、`OPTIONS` 预检及预览 iframe 只读静态资源 `GET /api/sessions/{id}/preview/...`）外所有 `/api/*` 需 `Authorization: Bearer <token>` |
| `AUTH_ENABLED` | `false` | 是否启用单管理员登录认证；`true` 时 `/api/*` 需管理员会话 Cookie（公开端点除外），可与 `API_TOKEN` 同时使用 |
| `ADMIN_USERNAME` | `admin` | 管理员用户名（1..=64 字符，不能含空白或控制字符） |
| `ADMIN_PASSWORD` | 空 | 管理员明文密码（`AUTH_ENABLED=true` 时必填，或改用 `ADMIN_PASSWORD_HASH`；至少 12 字符、含至少 3 类字符且不能等于用户名；启动时以 Argon2id 哈希并仅保存在内存） |
| `ADMIN_PASSWORD_HASH` | 空 | 管理员密码的 Argon2id PHC 哈希（优先级高于 `ADMIN_PASSWORD`，必须为 `$argon2id$` 开头） |
| `AUTH_SESSION_TTL_HOURS` | `12` | 登录会话绝对有效期（小时，范围 `1..=168`） |
| `AUTH_COOKIE_SECURE` | 空（auto） | 会话 Cookie 是否强制 `Secure`：`true` / `false`；留空按请求是否 HTTPS 自动判定 |
| `RATE_LIMIT_PER_MINUTE` | `0` | 每个客户端 IP 每分钟允许的 `/api/*` 请求数；`0` 不限制，超限返回 429 `rate_limited`；内存固定窗口，最多跟踪 4096 个客户端键 |
| `TRUSTED_PROXIES` | 空 | 逗号分隔的可信反向代理 IP 或 IPv4 CIDR（如 `127.0.0.1,10.0.0.0/8`）；默认不信任任何代理，仅直接 peer 命中列表时才从右向左解析 `X-Forwarded-For` 作为客户端限流键 |
| `MAX_ACTIVE_RUNS` | `0` | 全局同时活跃的协作会话数上限；`0` 不限制，非法值按 `0`；超限时新会话启动返回 429 `too_many_requests`「当前活跃协作会话数已达上限，请稍后重试」（同一会话已有运行仍返回 409，服务优雅退出期间优先返回 503 `unavailable`）；可通过 `GET /api/metrics` 观测 |
| `MAX_CONCURRENT_SANDBOX_TASKS` | `0` | 全局同时运行中的沙箱后台任务数上限（运行 / 终端 / 预览构建与 Agent `run_command` 共享同一计数）；`0` 不限制，非法值按 `0`；超限返回 429 `too_many_requests`「沙箱后台任务数已达上限，请稍后重试」（预览拒绝不残留 `building` 占位，`run_command` 返回 `ok=false`；服务优雅退出期间优先返回 503 / 工具返回 `ok=false`）；可通过 `GET /api/metrics` 观测 |
| `MAX_PARALLEL_SUBAGENTS` | `4` | 首轮子 Agent 并行最大并发数（`1..=8`）；`1` 串行，`0` / 非法值回退 `4`，超过 `8` 按 `8` 处理；无交付或与更早任务共享交付路径的任务保留顺序执行；评审 / 修复复检 / 汇总仍顺序执行 |
| `ATTACHMENT_MAX_BYTES` | `10485760` | 单附件大小上限（字节，默认 10 MiB）；`0` 表示不限制（受请求体硬上限 256 MiB 约束）；超限返回 413 `payload_too_large` |
| `ATTACHMENT_MAX_PER_SESSION` | `20` | 单会话附件数量上限；超限返回 400 `attachment_limit_exceeded` |
| `ATTACHMENT_MAX_TOTAL_BYTES` | `52428800` | 单会话全部附件总大小上限（字节，默认 50 MiB）；超限返回 413 `payload_too_large` |
| `DEMO_DELAY_MS` | `30` | 流式分块基准间隔（毫秒），演示与真实模型共用；`0` 为瞬时 |
| `LLM_ENABLED` | `false` | `false`：内置演示编排；`true`：调用真实模型（OpenAI 兼容接口） |
| `LLM_API_KEY` | 空 | 真实模型 API Key（`LLM_ENABLED=true` 时必填） |
| `LLM_BASE_URL` | `https://api.openai.com/v1` | OpenAI 兼容接口 Base URL（不带 `/chat/completions`） |
| `LLM_MODEL` | `gpt-4o-mini` | 传给接口的模型名；会话首条消息超过 10 个词时也用它总结会话标题；任务规划与会话标题使用该模型 |
| `LLM_MODEL_LEAD` / `LLM_MODEL_RESEARCH` / `LLM_MODEL_WRITER` / `LLM_MODEL_CODER` / `LLM_MODEL_REVIEWER` | 空 | 可选，按角色覆盖模型名（trim 后非空生效）；留空 / 未设置回退 `LLM_MODEL`。澄清 / 评审后决策 / 汇总 / 追问主控 / 对话摘要使用 `lead`，首轮各阶段、交付文件生成、修复复检与角色历史摘要使用对应角色模型 |
| `LLM_PROVIDER_NAME` | `openai-compatible` | 供应商显示名（日志/错误信息） |
| `LLM_BUDGET_TOKENS` | `0` | 全局模型用量 token 预算上限；`0` 不启用；启用后达到 / 超过阈值时新运行启动返回 429 `too_many_requests` |
| `LLM_BUDGET_COST_USD` | `0` | 全局模型用量费用预算上限（与 `llm_usage.cost` 同单位）；`0` 不启用；任一启用维度超限即熔断新运行 |
| `WRITE_APPROVAL_TIMEOUT_MS` | `300000` | ask 模式写文件 / 命令执行审批等待用户决定的最长时间（毫秒），超时置 `expired` 并跳过写入 / 执行 |
| `SANDBOX_ENABLED` | `true` | 是否启用容器沙箱；`false` 时运行 / 终端直接走模拟模式 |
| `SANDBOX_RUNTIME` | `auto` | `auto`（优先 podman，回退 docker）/ `podman` / `docker` / `none` |
| `SANDBOX_IMAGE` | `rust:1-bookworm` | 默认沙箱镜像（官方 Rust 镜像，已自带 `python3` 与 `rustc`/`cargo`，需提前拉取，如 `podman pull rust:1-bookworm`；可改为任意含所需工具链的镜像） |
| `SANDBOX_IMAGE_NODE` | `node:24-bookworm` | 前端需求会话使用的 Node 镜像（按会话首条用户消息关键词识别前端需求，需提前拉取，如 `podman pull node:24-bookworm`）；镜像不可用或启动失败时自动回退 `SANDBOX_IMAGE` |
| `SANDBOX_NETWORK_ENABLED` | `false` | 是否允许沙箱容器访问网络：`false` 以 `--network none` 启动；`true` 使用容器运行时默认网络（可出站请求，不发布入站端口）；网络模式记入 `atoms.network` 标签，切换后已有容器下次运行自动重建 |
| `SANDBOX_TIMEOUT_MS` | `20000` | 单条命令超时（毫秒），超时终止并返回退出码 124 |
| `SANDBOX_MEMORY` | `512m` | 容器内存限制 |
| `SANDBOX_CPUS` | `1` | 容器 CPU 限制 |
| `SANDBOX_WORKDIR` | `data/sandboxes` | 会话产物挂载目录（每会话一个子目录，挂载到容器 `/workspace`） |
| `SANDBOX_NPM_CACHE_DIR` | `data/npm-cache` | npm 缓存根目录（按会话子目录挂载到容器 `/npm-cache` 并设置 `NPM_CONFIG_CACHE`；留空禁用） |
| `SANDBOX_READ_ONLY_ROOT` | `true` | 容器是否使用只读根文件系统（`--read-only`）；开启时额外挂载 `tmpfs /tmp` 并设置 `HOME=/tmp`、`CARGO_HOME=/tmp/cargo` |
| `SANDBOX_TMPFS_SIZE` | `64m` | 只读根模式下 `/tmp` tmpfs 大小上限 |
| `SANDBOX_DISK_LIMIT_MB` | `512` | 真实运行时单会话工作区体积上限（MB），超限时拒绝执行命令；`0` 关闭（预览构建路径目前不在该检查内） |
| `SANDBOX_PREVIEW_NETWORK` | 空 | 预览/联网容器使用的 `--network` 值；留空使用运行时默认网络，可设为 `none` 或预创建的专用网络名（需真实容器验证） |
| `SANDBOX_NPM_IGNORE_SCRIPTS` | `true` | 默认给预览 `npm install` 追加 `--ignore-scripts` 禁用依赖生命周期脚本；项目依赖原生二进制安装后脚本时可显式设为 `false` |
| `FRONTEND_DIST` | `../app/frontend/dist` | 前端构建产物目录（`pnpm run build` 的 `dist/`）；存在 `index.html` 时由后端直接托管页面与 SPA 路由（默认值从仓库根目录启动时也兼容 `app/frontend/dist`） |
| `AGUI_ENDPOINT` | 空 | `GET /api/config` 下发给前端的 AG-UI 端点。留空且后端托管前端时，按请求 `Host` / `X-Forwarded-Host` / `X-Forwarded-Proto` 自动推导同源 `<origin>/api/ag-ui`，公网反代无需配置；未托管前端时留空表示前端使用本地 mock。显式设置（直连后端 `http://127.0.0.1:8080/api/ag-ui`，或 Vite / nginx 代理 `http://<访问地址>/api/ag-ui`）时始终优先 |
| `CONTEXT_SUMMARY_TRIGGER_CHARS` | `6000` | 历史内容超过该字符数时触发滚动摘要压缩（非法值回退默认） |
| `CONTEXT_SUMMARY_MAX_CHARS` | `1200` | 会话 / 角色滚动摘要的最大字符数 |
| `CONTEXT_RECENT_DIALOG_LIMIT` | `12` | 追问上下文保留的最近对话条数（摘要覆盖其余较早内容） |
| `CONTEXT_RECENT_TASK_LIMIT` | `6` | 角色历史保留的最近任务数 |
| `CONTEXT_FILE_TOP_K` | `4` | 追问 / 修复提示词按相关性注入的文件数量上限 |
| `CONTEXT_FILE_EXCERPT_CHARS` | `500` | 单文件正文摘录与总预算控制使用的字符预算 |
| `RUST_LOG` | `multiagent_backend=info,tower_http=info` | 日志级别（与 `.env.example` 一致） |

## 扩展能力接口概览

- **项目规范**：`POST /api/projects` / `PATCH /api/projects/{id}` 支持 `instructions`（trim，最多 8000 字符）；真实模型编排把非空规范追加为各角色系统提示词的 `【项目规范】` 段。
- **文件重命名**：`POST /api/files/{id}/rename`，请求体 `{name?, path?}`（至少一个），仅更新 `name` / `path` / `language`，不改正文与版本历史；同会话活跃路径冲突 409，非法路径 400，不存在 / 软删除 404。
- **命令执行审批**：`GET/PUT /api/sessions/{id}/exec-policy`（`auto` 默认 | `ask`）；`ask` 下模型 `run_command` 先经终端白名单校验再落库 `pending` 审批记录（`change_type=command`、`path=command`、`diff=执行命令：<命令>`），复用 `POST /api/approvals/{id}`、`write_approval_update` 事件与 `WRITE_APPROVAL_TIMEOUT_MS`；批准后执行原沙箱 `run_command`，拒绝 / 超时返回失败原因给模型，取消 / 关闭收束为 `cancelled`。
- **模型用量统计**：`GET /api/sessions/{id}/usage` 与 `GET /api/usage`，返回 token（`prompt_tokens` / `completion_tokens` / `total_tokens`）、`cost`、`calls`、按 `role, model` 分组的 `by_role`，全局另含会话 Top（最多 20 条）与 `budget` 预算状态（`LLM_BUDGET_TOKENS` / `LLM_BUDGET_COST_USD`，默认关闭；仅真实模型模式检查，由编排运行启动入口统一校验，超限时新运行返回 429）；仅在模型返回 `usage_metadata` 时落库 `llm_usage`（迁移 `0018`），随会话级联删除，接口受鉴权保护。
- **跨会话搜索**：`GET /api/search?q=&limit=`，优先使用 SQLite FTS5 trigram 全文索引（迁移 `0021` 建索引 + 迁移 `0023` 仅终态行入索引，消息与未删除文件正文在离开 `streaming` 后写入并同步；FTS 与 LIKE 均排除 `streaming` 行），查询短于 3 个字符或 FTS 不可用时回退参数化 `LIKE`（转义 `%` / `_` / `\`），返回会话标题与命中片段；`q` 空 400，`limit` 默认 10 clamp 1..=50，鉴权保护。
- **会话分叉**：`POST /api/sessions/{id}/fork`（请求体可选 `{up_to_message_id?, from_checkpoint_id?}`）→ 201 副本 `Session`（标题追加 ` (副本)`、`status=idle`）；事务内复制消息 / 任务 / 步骤 / 文件（或快照文件）并重建 id、映射引用（消息 `run_ref` 置空、`assignment.task_ref` 按新任务重映射、waiting 提问补齐 `answers: []`）、追加 `fork` 初始版本；不复制附件关联、运行记录、摘要、快照、预览与审批策略；源会话 / 快照缺失 404，消息不属于源会话 400。
- **附件文本抽取**：上传的 DOCX（读取 `word/document.xml`）/ PDF（`pdf-extract` 文本层）抽取文本并物化为 `uploads/<原名>.extracted.txt`（在 blocking 线程池异步执行，10 秒超时、PDF 输入上限 32 MiB；截断 500000 字符，写入 `file_artifacts` 与 `upload` 版本），失败 / 超时 / 超限仅告警按二进制处理；扫描版 PDF 无文本层保持仅二进制；删除未修改附件时回收抽取副本。

## 运行指标、并发保护与 HTTP 加固

- **运行指标**：`GET /api/metrics`（受 `API_TOKEN` 鉴权保护，不在公开端点白名单）返回 `service`、`version`、`uptime_seconds`、`active_runs`、`max_active_runs`、`active_sandbox_tasks`、`max_concurrent_sandbox_tasks`、`llm_mode`（`llm` / `mock`）、`sandbox_runtime`、基础计数 `projects_total` / `sessions_total` / `messages_total` / `files_total` 与用量预算状态字段 `budget_*`。
- **运行事件日志与启动恢复**：事件广播路径按会话 / 绝对序号持久化最近一轮 `EngineEvent` 到 `run_events`（迁移 `0020`，每会话最多 2000 条且近似体积上限 16 MiB；有界写入队列 2048，满时丢弃非终止事件并限频告警、终止事件不丢），进程重启后 `GET /api/ag-ui/sessions/{id}/stream` 可重放最近一轮未正常终止的事件，重放完成后清理该会话重放目标（仅当仍指向同一 `run_id`，保留 `run_events` 供排查与新 run reset 清理），无活动运行再次 attach 返回 204；启动恢复同时收束残留 `pending` 审批（`cancelled`）与 `waiting` 提问（`skipped` + `answers: []`），`PATCH /api/sessions/{id}` 不再允许客户端改写运行 `status`（携带非空 status 返回 400）。
- **首轮子 Agent 并行执行**：首轮执行阶段互不依赖且交付路径不冲突的任务按 `MAX_PARALLEL_SUBAGENTS`（默认 4，范围 1..=8，1 为串行）有界并行执行（演示与真实模型模式均生效）；消息按计划顺序预创建保证 seq 与最终排序稳定，文件按计划顺序预创建后并行流式写入，并行写文件工具经会话内写锁串行且 SQLite 消息 seq / 文件版本事务使用 `BEGIN IMMEDIATE` 避免唯一冲突；事件可交错但按 `message_id` 自洽，取消时并行任务立即停止且不标记 `done`；评审 / 修复复检 / 汇总仍按阶段顺序执行。
- **并发上限与退出拒绝**：`MAX_ACTIVE_RUNS`（默认 0 不限）在启动 active run 的临界区内原子判定，超限时 AG-UI 与旧版 SSE 启动返回 429 `too_many_requests`，同会话已有运行仍返回 409 `conflict`；`MAX_CONCURRENT_SANDBOX_TASKS`（默认 0 不限）对运行 / 终端 / 预览构建与 Agent `run_command` 共享在途计数，超限返回 429（`run_command` 返回 `ok=false`）。服务进入优雅退出后关闭后台任务闸门，退出等待期间新协作运行 / 运行 / 终端 / 预览构建请求优先返回 503 `unavailable`；退出时取消活跃协作、等待在途后台任务收尾（超时后把残留 `running` 运行记录标记 `failed`），30 秒硬超时看门狗强制退出。启动时也会把残留 `running` 运行记录标记 `failed`（保留已有 `exit_code` / `finished_at`，缺失时补 130 / 当前时间）。
- **HTTP 响应加固**：所有响应附 `X-Content-Type-Options: nosniff` 与 `Referrer-Policy: strict-origin-when-cross-origin`；非 `/api` 响应在尚未设置 CSP 时附加前端 CSP：`default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: http: https:; font-src 'self' data:; connect-src 'self' http: https:; frame-src 'self' http: https:; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'self'`（`img` 允许 Markdown 外链图片、`connect` 允许连接任意配置后端、`frame` 允许跨源预览 iframe，不放行 `ws` / `wss`；预览路由自带 CSP `sandbox` 保持不变）；`/api` 响应附 `Cache-Control: no-store` 且不附加静态 CSP；`/api` 下非 JSON 的 400 / 404 / 405 / 413 / 415 / 422 响应统一改写为 `{"error":{"code","message"}}`（保留状态码与 `Allow` / CORS 等响应头，错误体读取上限 64 KiB），401 / 429 / 503 由错误层直接返回同一信封。

## 多智能体编排

两种模式的编排流程、SSE 事件与数据库写入完全一致，区别只在于「每个阶段的文本从哪里来」：

- **演示模式**（默认）：`src/mock.rs` 依据用户输入动态生成任务计划、调研结论、文档内容、代码契约、评审意见与汇总（关键词识别前端/后端/文档/数据类需求，并嵌入需求原文摘录），文案不写死；
- **真实模型模式**：`src/orchestrator/`（`mod.rs` / `flow.rs` / `ask.rs` / `stream.rs` / `tools.rs` / `approval.rs` / `context.rs` / `hub.rs` / `run.rs`）把每个阶段的系统提示词（`src/agents.rs` 中的 5 个角色，解析时若所属项目规范非空则追加 `\n\n【项目规范】\n{instructions}`）+ 用户需求 + 前序产出摘要发给 adk-rust 客户端，按模型流式增量推送；角色模型按 `LLM_MODEL_LEAD/RESEARCH/WRITER/CODER/REVIEWER` 路由（任务规划与会话标题保持主模型，澄清 / 评审后决策 / 汇总 / 追问主控 / 对话摘要使用 lead 模型，首轮各阶段 / 交付文件生成 / 修复复检 / 角色历史摘要使用对应角色模型），真实模型调用返回 `usage_metadata` 时逐次记录 `llm_usage`；各角色模型请求还会注入该角色自身的历史工作轨迹（`src/agent_history.rs`：任务说明、该角色回复、工具调用摘要、产出文件清单与原始需求，总长上限 4000 字、最多最近 6 个任务，子 Agent 之间只看自己的轨迹）；任务计划与 4 个交付文件（调研报告 / 方案文档 / 编码产物 / 评审报告）也由模型生成（`src/planner.rs`：主控模型输出 JSON 计划决定文件路径与语言，首轮各角色模型通过会话工具写入交付文件，未写出时回退单文件生成与占位内容），计划解析失败或单个文件生成失败时分别回退演示计划 / 占位内容并发送 `warning`；首轮两处固定提问卡片改为主控按需调用 `AskUserQuestion` 工具发多问题卡片（信息足够时不提问、不产生卡片；演示模式保留两张固定模板卡片不变）；追问阶段主控可通过 `dispatch_agent` 按需分派子 Agent（每次追问最多 3 次），子 Agent 具备 6 个会话工具（`list_files` / `search_files` / `read_file` / `write_file` / `edit_file` / `run_command`）；写文件审批（`write-policy=ask`）与命令执行审批（`exec-policy=ask`）分别拦截 `write_file` / `edit_file` 与 `run_command`（均覆盖首轮、修复复检、追问主控与分派子 Agent）；单个阶段失败会发送非终止的 `warning` 事件（前端以 toast 轻提示展示）并回退到该阶段的演示文案，保证整轮协作仍能完成（只有致命错误才发送终止性的 `error`，并回收会话状态为 `idle`、进行中任务/步骤回落 `pending`、流式消息标记 `error`、流式文件归位 `done`）。

流式输出按大小不等的分块（2–6 字）推送，分块间隔在 `DEMO_DELAY_MS` 基础上上下浮动，阶段之间带短暂停顿，更接近真实协作节奏；真实模型生成的产物文件通常较长，`stream_file` 按内容长度自适应放大分块（4–48 字/块），避免逐字推送拖慢整轮。

一次协作的 SSE 事件顺序（两轮协作）：

1. `session_status`（running）
2. `message_start`（用户消息）
3. 提问卡片：`message_start`（`kind=question`，`question` 字段为 Clarification JSON）→ `message_end` → 等待 `POST /api/messages/{id}/answer`（最长 60 秒；超时 / 跳过按默认选项继续；`DEMO_DELAY_MS=0` 全速模式立即按默认选项继续）→ `question_update`（演示模式固定发出该模板卡片；真实模型模式由主控在规划前按需调用 `AskUserQuestion`，信息明确时不产生卡片，先运行只声明 `AskUserQuestion` 的澄清工具循环）
4. `message_start(activity)`（主控活动卡片，`run_ref` 关联本轮步骤）→ `step_update` × 5（过程步骤初始化）
5. 主控拆解：`message_start` → 多个 `message_delta` → `message_end`；`task_update` × 4（pending）
6. 分派：主控 `dispatch` 消息（`@调研 @写作 @编码 @评审` 提及）→ 3 张指派卡片 `message_start(kind=assignment)` + `message_end` + `assignment_update(pending→accepted)`；`step_update`
7. 子 Agent 执行：任务 `in_progress` → 子 Agent 消息 `message_start`（`parent_ref` 指向对应指派卡片）→ 每个工具调用 `tool_update(running→done)` → 子 Agent 消息流 → 任务 `done` + `result` → `assignment_update(done)` → 文件流：`file_created(status=streaming)` → `editor_open` → `file_delta` × N → `file_update(status=done)`（调研 Agent 产出 `docs/调研报告.md`、写作 Agent 产出 `docs/协作方案说明.md`、编码 Agent 产出 `rust-backend/src/models.rs`）
8. 评审：评审指派卡片（`kind=assignment`）→ 评审消息 `message_start`（`parent_ref`）→ `tool_update` × 3 → 评审消息流 → 评审报告文件流（`docs/评审报告.md`）
9. 追问确认：第二张提问卡片 `message_start(kind=question)` → `message_end` → 等待回答 → `question_update`（演示模式固定模板：选择 `opt_note` / `opt_ship` 时跳过修复复检轮，跳过 / 超时按默认「立即修复并复检」继续；真实模型模式由主控按需调用 `AskUserQuestion`，并在内部工具循环中解析决策 JSON `{"action":"fix"|"skip","note":"..."}`（不创建可见消息 / 不流式输出，仅按需发布的提问卡片可见），非法 JSON / 调用失败发 `warning` 并按 `fix` 继续）
10. 修复复检（第二轮）：任务「修复评审问题并复检」→ 编码指派卡片 → 修复消息（`parent_ref`）+ `tool_update`（`update_file`、`run_tests`）→ 评审复检指派卡片 → 复检消息（`parent_ref`）+ `tool_update`（`run_lint`）
11. 汇总：主控 `summary` 消息流（提及两轮协作与修复复检）
12. `session_done`

所有事件对应的数据都会同步写入 SQLite；中途断开时已生成内容仍会保留。

### 交互式提问与多轮追问

- **提问卡片等待应答**：编排发布 `kind=question` 卡片后按消息 id 在 `src/questions.rs` 注册 oneshot 通道并等待用户作答（最长 60 秒；`DEMO_DELAY_MS=0` 的全速演示 / 测试模式跳过等待，直接按默认选项继续）。前端通过 `POST /api/messages/{id}/answer` 提交 `{option_id}` / `{custom_text}` / `{skip:true}` / `{expired:true}` / `{answers:[...]}`，编排器广播 `question_update`（`status: answered / skipped / expired`）后继续。
- **多问题卡片（`AskUserQuestion`）**：真实模型模式下，主控在首轮规划前、评审后（以及追问阶段）可调用 `AskUserQuestion`（1–4 个问题，每题 2–4 个选项，支持 `multiSelect` 与「其他」自定义输入；每次工具循环最多 2 次，评审后决策循环最多 1 次）发布多问题卡片：`question` 载荷为 `{questions:[{id,prompt,header,multi_select,options:[{id,label,description}]}], allow_custom, status, auto_continue_at}`，题 id 为 `q1..`、选项 id 为每题内 `opt_1..`；应答提交 `answers:[{question_id, selected_option_ids, custom_text?}]`，逐题校验（每题必答、选项 id 存在、单选最多一个、未选选项需填自定义文本，非法返回 400 且不唤醒），之后写入 `answers` 并广播 `question_update`；跳过时 `answers` 为空数组；60 秒超时置 `status: expired` 且多问题卡片 `answers` 为空数组（默认按每题第一个选项继续仅体现在回填模型的「超时默认：<第一个选项 label>」文本与前端「已自动继续（默认选项）」摘要，旧单问题卡片只置 `status`）；仅 `DEMO_DELAY_MS=0` 全速模式写入每题第一个选项的 `answers` 并标记 `answered`。`AskUserQuestion` 调用不生成工具卡片，只产生提问卡片。
- **演示模式保留固定模板**：`LLM_ENABLED=false` 时仍由 `mock::build_question` / `mock::build_follow_up_question` 发出两张单问题固定模板卡片（旧单问题字段 `prompt` / `options` / `selected_option_id` 继续兼容）。
- **选择生效**：第一张提问选中的初版方向会写入规划提示词与主控拆解文案；第二张追问选择「只记录问题，暂不修复」（`opt_note`）或「先交付，下一轮再修」（`opt_ship`）时跳过修复复检轮（不创建第 5 个任务、不产生修复 / 复检消息）；跳过或超时按默认选项继续。
- **多轮追问**：会话已有用户消息时，新的流式请求不再重跑提问 / 拆解 / 分派 / 产物生成，而是把历史对话（含提问卡片问答摘要）、已产出文件摘要与内容片段、任务列表作为上下文交给主控；真实模型模式下主控可使用 6 个会话工具 + `dispatch_agent`（每次追问最多分派 3 次）+ `AskUserQuestion`（每次最多 2 次），简单问题直接回复，需要子 Agent 处理时按需分派；演示模式按关键词路由（优先级 `coder → reviewer → research → writer`）命中时走「主控分派说明（`kind=dispatch`）→ 任务 + 指派卡片 + 子 Agent 嵌套消息 → 主控汇总消息」流程，未命中返回确定性上下文回复。追问轮不新增步骤，子 Agent 分派会新增对应任务与文件，不改写其它已有产物文件。
- **追问分派 `dispatch_agent`**：仅主控追问请求声明该工具；执行时创建 `Task`（`in_progress`）并广播 `task_update`、发 `assignment` 卡片（`pending → accepted`）、创建 `parent_ref` 指向指派卡片的子 Agent 嵌套消息，子 Agent 仅获得 6 个会话工具（再次分派返回错误结果），完成后任务 `done` + `assignment_update(done)` 并把结果裁剪到 4000 字以 `FunctionResponse` 回填主控。发生分派时，主控最终答复写入最后新建的 `kind=normal` 汇总消息（排在子 Agent 消息之后）；未发生分派时保持单条主控消息。追问分派被取消时子 Agent 消息以 `error` 收尾、任务回落 `pending`（`result = "已取消"`）、指派卡片标记为 `cancelled`（不标记 `done`）。

### 真实模型工具调用（Function Calling）

真实模型模式通过 adk-rust 的 OpenAI 兼容 function calling（`LlmRequest.tools`）提供 6 个会话工具；主控在追问阶段另可调用 `dispatch_agent`（最多 3 次）与 `AskUserQuestion`（每次工具循环最多 2 次，评审后决策循环最多 1 次），首轮澄清与评审后决策只声明 `AskUserQuestion`（声明与执行见 `src/agent_tools.rs`、`src/ask_user.rs`）。工具执行受本次请求声明的工具集约束：未声明的工具调用（包括子 Agent 尝试分派或提问、澄清阶段越权调用会话工具）只返回错误 `FunctionResponse`，不执行也不生成工具卡片；已声明工具参数非法时仍可能生成一张 `error` 状态的工具卡片（不建任务 / 不发指派卡片）。

| 工具 | 作用 | 说明 |
|------|------|------|
| `list_files` | 列出工作区文件（路径 / 语言 / 大小 / 摘要） | 读取 `file_artifacts` |
| `search_files` | 在工作区文件内容中检索关键字 | 普通子串匹配（大小写不敏感），按 `context_retrieval` 相关度排序返回 `path:行号: 内容`，默认最多 20 行（`max_results` 范围 1–50） |
| `read_file` | 读取文件当前内容 | 按路径匹配，不存在时返回可用文件列表 |
| `write_file` | 创建或覆盖文件 | 路径清洗（去除 `..` / 非法字符），落库并推送 `file_created` / `file_update` / `editor_open` 事件到代码面板；单文件上限 50 万字符 |
| `edit_file` | 对已有文件精确片段替换 | `old_string` / `new_string` 默认要求唯一匹配（否则报错提示补充上下文或 `replace_all=true`），版本化落库并推送 `file_update` 事件；单文件上限 50 万字符 |
| `run_command` | 在会话沙箱容器 `/workspace` 执行命令 | 复用 `validate_terminal_command` 白名单与 `ensure_container` / `exec_stream`；返回输出与退出码，仅模拟运行时走模拟执行，真实运行时容器准备或执行失败返回 `ok=false` 与错误说明 |
| `dispatch_agent` | （仅主控追问）分派子 Agent 处理追问任务 | 参数 `agent`（research / writer / coder / reviewer）+ `title` + `description`；建任务 + 指派卡片 + 嵌套子 Agent 消息，子 Agent 仅用 6 个会话工具并注入自身历史；结果回填主控；每次追问最多 3 次，非法角色 / 参数 / 超限返回错误结果 |
| `AskUserQuestion` | （仅主控）发多问题提问卡片 | 1–4 题、每题 2–4 个非空选项，支持 `multiSelect` 与自定义输入；发布 `kind=question` 多问题卡片并等待 `POST /api/messages/{id}/answer`，逐题答案格式化后回填模型；不渲染工具卡片；每次工具循环最多 2 次（评审后决策循环最多 1 次） |

- **工具集划分**：子 Agent（首轮各角色、修复轮 coder、追问分派子 Agent）仅声明 6 个会话工具；主控追问声明 8 个工具（6 会话 + `dispatch_agent` + `AskUserQuestion`）；首轮规划前澄清与评审后决策只声明 `AskUserQuestion`。
- **各角色独立历史**：`src/agent_history.rs` 在阶段文本、交付文件生成、编码修复与追问分派子 Agent 的模型提示词中注入该角色自身的工作轨迹（原始需求 ≤600 字、最近 6 个指派任务及说明、该角色回复 ≤600 字 / 条、工具调用摘要 `name → target（status）`、产出文件路径与摘要；总长 ≤4000 字，超出省略更早任务并标注「（更早的工作记录已省略）」）；无历史不注入空段。主控追问仍使用会话级历史（历史对话含提问卡片摘要、已产出文件、任务列表，≤6000 字）。
- 工具调用循环（`stream_llm_with_tools`，最多 256 轮模型调用、最多执行 256 次工具调用）：模型返回 `Part::FunctionCall` 后写回 `role = "model"` 的助手消息，逐个执行工具并把 `role = "function"` 的 `FunctionResponse`（`{ok, output}`）加入对话，继续调用模型直到不再请求工具；最终文本流式输出并落库。追问主控调用按轮缓冲文本：发起工具调用的轮次文本写入开场主控工作消息，最终无工具轮在发生过分派时写入新建的主控汇总消息，保证「主控工作消息 → 指派卡片 → 子 Agent 嵌套消息 → 主控汇总消息」的时间线顺序。
- **终止保证**：达到 256 轮或 256 次上限时立即停止继续调用工具（不再发起下一次模型调用），发送 `warning`（`工具调用已终止：已达到最大工具调用轮数（256 轮）/ 已达到工具调用次数上限（256 次），已停止继续调用工具，已输出当前结果`），并在消息末尾追加引用块说明终止原因，随后正常发出 `message_end` 并继续后续阶段 / `session_done`；流中断或模型空响应则走已有回退文案（同样以 `message_end` + `session_done` 收尾），不会无限循环。
- 每次工具调用先广播 `tool_update(status=running)` 卡片，执行后更新为 `done` / `error`，保存入参、输出、起止时间到消息 `tools` 字段；模型给出的未知工具或非法参数返回错误结果而不中断循环。
- 工具失败（命令被白名单拒绝、文件不存在等）会以 `ok=false` 回传给模型，由模型自行调整；`write_file` 修改的产物可直接被后续 `run_command` 使用（`ensure_container` 会把最新文件同步到宿主挂载目录）。
- 首轮调研 / 写作 / 编码 / 评审阶段通过会话工具循环写入交付文件（任务计划支持每个任务 1–5 个 `deliverables`，兼容旧单文件格式；模型未写出计划文件时回退单文件生成与占位内容）；修复复检轮把修改写回已有产物并记录版本，复检轮同样可使用会话工具读取 / 验证最新文件；规划前澄清与评审后决策运行只含 `AskUserQuestion` 的短工具循环（澄清最多 2 次提问 / 评审最多 1 次提问，未提问不产生卡片）；评审后决策不创建可见消息、不流式输出决策 JSON（仅按需发布的提问卡片可见，避免原始 JSON 进入时间线 / 导出 / 追问历史）。

### 中断、客户端断开与启动恢复

- `POST /api/sessions/{id}/interrupt`：取消该会话当前运行（`orchestrator::request_cancel` 通过 session → watch 通道通知后台 worker），并在会话仍为 `running`（或无活动运行却残留 `running`）时调用 `recover_after_failure` 回收会话状态（`done` / `idle` 会话保持原状态不变；`idle`、streaming 文件归位 `done`、任务 / 步骤回落 `pending`（追问分派任务 id 含 `_fu` 时 `result = "已取消"`）、streaming 消息标记 `error`、等待中的提问置为 `skipped`（多问题卡片 `answers = []`）、未完成指派卡片（`pending` / `accepted` 且关联任务非 `done` 或缺失）标记 `cancelled`），用户可马上发送新消息；旧 worker 检测到取消后在 streaming / 工具循环 / 等待提问 / 停顿处逐处退出，且若已有新运行接替则不再覆盖其状态。
- 客户端断开 SSE 流（刷新 / 关闭页面）只结束当前订阅，不会取消后台运行；`GET /api/ag-ui/sessions/{id}/stream` 可重放该轮历史事件并继续监听（EventHub 历史最多 20,000 条事件且近似体积上限 16 MiB，超出从队首淘汰并至少保留最新一条；游标早于窗口起点时从窗口起点重放），只有 `POST /api/sessions/{id}/interrupt` 才会取消并执行 `recover_after_failure`。
- 服务启动时 `recover_stale_running_sessions` 把数据库中上次进程残留的 `running` 会话全部回收为 `idle`（含清理流式中间态），`fail_stale_running_runs` 把残留的 `running` 运行记录回收为 `failed`；优雅退出时取消活跃运行（等待 5 秒）、关闭沙箱后台任务闸门并等待在途后台任务（10 秒，超时回收残留运行记录），30 秒看门狗强制退出。

### 会话标题生成

规则位于 `src/title.rs`（与前端 `app/frontend/src/lib/sessionTitle.ts` 同口径）：

- **词数口径**：CJK 字符（汉字 / 假名 / 谚文）每字计 1 个词，其他语言的连续字母数字串（按空白与标点切分）每段计 1 个词，标点不计；
- **≤ 10 个词**：折叠空白后直接作为标题（`source = "message"`）；
- **> 10 个词**：调用大模型总结（提示词要求「少于 10 个词」，`source = "llm"`；单次尝试、20 秒超时，超时 / 失败 / 输出被截断 / 清洗后为空时回退本地规则，不重试，`source = "fallback"`）；
- **长度约束**：生成标题 ≤ 9 个词且 ≤ 24 个字符，去掉「标题：」前缀、引号与首尾标点；本地回退截断时直接按上限截断，不追加 `…`（与前端口径一致）；
- **触发时机**：`execute_run` 在某会话第一条 `user` 消息落库后自动生成一次（已有用户消息的会话不再覆盖），写入 `sessions.title`、通过 `CUSTOM session_title` 事件同步前端，日志打印 `会话标题已生成（source=…）：…`；也可用 `POST /api/sessions/{id}/title` 主动生成（见 `docs/API.md`）。

### 切换到真实模型（adk-rust OpenAI 兼容接口）

`src/agents.rs` 使用 adk-rust 3.1.0 的 `OpenAICompatible`（`openai` 特性）：

```rust
use adk_rust::prelude::{Content, Llm, LlmRequest, OpenAICompatible, OpenAICompatibleConfig};

let config = OpenAICompatibleConfig::new(api_key, model)
    .with_provider_name("openai-compatible")
    .with_base_url("https://api.openai.com/v1"); // 任意 OpenAI 兼容地址
let client = OpenAICompatible::new(config)?;       // Arc<dyn Llm>

let request = LlmRequest::new(
    model.to_string(),
    vec![
        Content::new("system").with_text("你是调研 Agent……"),
        Content::new("user").with_text("用户需求：……"),
    ],
);
let mut stream = client.generate_content(request, true).await?;
while let Some(chunk) = stream.next().await { /* chunk.content -> parts -> text() */ }
```

启用步骤：

```bash
# .env
LLM_ENABLED=true
LLM_API_KEY=sk-xxx
LLM_BASE_URL=https://api.openai.com/v1     # 或 https://api.deepseek.com/v1 等
LLM_MODEL=gpt-4o-mini
LLM_PROVIDER_NAME=openai-compatible
```

启动日志会打印 `多智能体编排：真实模型（adk-rust OpenAI 兼容，provider=…，model=…，base_url=…）`；
若 `LLM_ENABLED=true` 但缺少 `LLM_API_KEY` 或客户端构建失败，会自动回退到演示编排并打印警告。
`GET /api/health` 的 `llm_mode` 可确认当前实际生效的模式（`mock` / `llm`）。

### 任务计划与产物（`src/planner.rs`）

真实模型模式下，模型不仅输出对话文案，还生成任务计划与交付文件：

- **计划**：主控模型按固定 4 个角色（`research` / `writer` / `coder` / `reviewer`）返回 JSON `{"tasks":[{agent,title,description,deliverables:[{path,summary}]}]}`（每个任务 1–5 个交付文件，首个为主交付文件，兼容旧单文件 `deliverable` 字段）；`parse_plans` 按角色归一化、跨任务重映射重复路径、缺失字段沿用演示默认值，`sanitize_rel_path` 去除 `..` 与非法字符。解析失败回退 `mock::plan_from_prompt` 并发 `warning`。
- **文件正文**：首轮各角色通过会话工具循环（`write_file` / `edit_file` / `run_command` 等）写入交付文件并可自验证；模型未写出计划文件时回退对应角色模型单文件生成（提示词约束 Markdown ≤120 行、源码 ≤200 行完整可运行），`clean_file_content` 剥离外层代码块围栏，失败时写入对应语言注释的占位内容并发送 `warning`；修复复检轮把修改写回已有产物并记录新版本。
- **联动**：`stream_file` 按路径扩展名推断语言（`python` / `rust` / `typescript` / `markdown` 等）；`adapt_tool_specs` 把工具调用中的读写目标替换为计划里的实际路径，检查命令按语言切换（`.py` → `python3 -m py_compile '<path>'`，`.js` → `node --check '<path>'`）。
- **实测**：`deepseek-v4.1-flash` 对接下，Python 需求生成 `todo_cli.py`、`scripts/sales_stats.py` 与 `docs/*.md` 并在 Podman 容器内运行通过。

已验证的 API 用法（来自 adk-rust 3.1.0 源码）：`OpenAICompatibleConfig::new(api_key, model)` 为 builder 风格，提供 `.with_provider_name` / `.with_base_url` / `.with_organization` 等；`OpenAICompatible::new(config) -> Result<Self, AdkError>`；`Llm::generate_content(&self, LlmRequest, stream: bool) -> Result<LlmResponseStream>`；请求体为 `LlmRequest::new(model, Vec<Content>)`，消息内容用 `Content::new("system" | "user").with_text(...)` 构造；流式响应为 `LlmResponse { content: Option<Content>, partial, turn_complete, .. }`，文本通过 `Part::text()` 读取。

## AG-UI 协议对接

前后端流式交互统一使用 **AG-UI 1.0** 协议：`POST /api/ag-ui/sessions/{id}/stream`，请求体为标准 `RunAgentInput`，响应为 `text/event-stream`（`data: <AG-UI 事件 JSON>\n\n`）。

```bash
curl -N -X POST http://127.0.0.1:8080/api/ag-ui/sessions/ses_xxx/stream \
  -H 'Content-Type: application/json' -H 'Accept: text/event-stream' \
  -d '{"threadId":"ses_xxx","runId":"run_1","messages":[{"id":"m1","role":"user","content":"帮我做一个多智能体协作工作台"}]}'
```

编排器（演示 / 真实模型两种模式）仍产出内部 `EngineEvent`，由 `src/agui.rs` 的 `AgUiMapper` 统一映射为标准 AG-UI 事件：

| 内部事件 | AG-UI 事件 | CUSTOM 扩展（`name`） |
|---|---|---|
| 会话开始 / 结束 / 出错 | `RUN_STARTED` / `RUN_FINISHED(success)` / `RUN_ERROR` | `session_status`、`session_done` |
| 会话标题（仅首条用户消息） | — | `session_title`（`{sessionId, title, source}`） |
| 文本消息（`normal` / `summary` / `dispatch` / 用户消息） | `TEXT_MESSAGE_START` → `TEXT_MESSAGE_CONTENT` × N → `TEXT_MESSAGE_END` | `message`（完整 `Message` 对象） |
| 工具调用 | `TOOL_CALL_START` → `TOOL_CALL_ARGS` → `TOOL_CALL_END` → `TOOL_CALL_RESULT` | `tool_update`（完整 `ToolCall`） |
| 过程步骤 | `STEP_STARTED` / `STEP_FINISHED` | `step_update`（完整 `ProcessStep`） |
| 提问卡片 / 指派卡片 / 活动卡片消息 | —（无正文流） | `message`（含 `question` / `assignment`） |
| 提问 / 指派状态更新 | — | `question_update` / `assignment_update` |
| 任务 / 文件 | — | `task_update` / `file_created` / `file_delta` / `file_update` / `editor_open` |

顺序保证：每个 run 以 `RUN_STARTED` 开场、以 `RUN_FINISHED` / `RUN_ERROR` 结束；`TOOL_CALL_START` 前先关闭已打开的文本消息；结束前补发所有未关闭项的 `*_END` / `STEP_FINISHED`。

**关于 `adk-rust`**：已核对本地 `adk-rust 3.1.0` 源码与 crates.io 特性列表（`adk-rust` / `adk-server` / `adk-core`），**均未发现 AG-UI 特性或模块**（只有 A2A、MCP、webhook 等；crates.io 上的 `adk-ui` 是 Agent 绘制 UI 的图表目录，不是 AG-UI 协议）。因此协议层采用 crates.io 上独立的 Rust SDK `ag-ui 1.0.0`（lib 名 `ag_ui`），其 `axum` 特性恰好依赖 axum 0.8。集成方式：`AgUiInput` 提取 `RunAgentInput`（内置 `400/413/415/406` 校验），`SseResponse::negotiate` 协商后 `stream(事件流)` 输出（axum 自带 `Sse` 帧封装 + 15 秒 keep-alive）。完整映射表、`RunAgentInput` 示例与 curl 输出见 [`docs/API.md`](docs/API.md) 的「AG-UI 协议端点」章节。旧的 `POST /api/sessions/{id}/stream`（`event:` + `EngineEvent`）保留兼容。

## 容器沙箱（运行 / 终端）

会话产物可以真正「运行」：后端为每个会话维护一个容器（`atoms-sbx-<session_id>`），把会话里的文本产物写入宿主机目录并挂载到容器 `/workspace`，在容器内执行构建 / 运行命令，边跑边把 stdout / stderr 以 SSE 流式回传。

**前置要求（可选）**

- 安装 [podman](https://podman.io/) 或 [docker](https://docs.docker.com/get-docker/)；
- 拉取沙箱镜像：`podman pull rust:1-bookworm node:24-bookworm` 或 `docker pull` 对应镜像（默认的官方 Rust 镜像自带 `python3`（3.11）与 `rustc`/`cargo`，可直接运行模型生成的 `.py` 与 `.rs` 产物；前端需求会话使用 `SANDBOX_IMAGE_NODE` 的 Node 镜像运行 `.js` 产物，未拉取或启动失败时自动回退默认镜像；也可通过 `SANDBOX_IMAGE` / `SANDBOX_IMAGE_NODE` 改用其他镜像）；
- 镜像选择：会话首条用户消息命中前端关键词（如 `前端 / react / vue / 页面 / 界面 / 组件 / node / javascript / typescript / html / css / vite` 等）时使用 `SANDBOX_IMAGE_NODE`，其余使用 `SANDBOX_IMAGE`；容器带 `atoms.image=<镜像>` 标签，已有运行中容器与当前镜像不一致时自动重建（产物挂载宿主机目录，不丢失）；
- `SANDBOX_RUNTIME=auto`（默认）优先 podman、回退 docker；`SANDBOX_ENABLED=false`、`SANDBOX_RUNTIME=none` 或启动时两者都检测不到时使用「模拟运行」（`runtime="simulated"`），事件序列与 SSE 帧保持一致。一旦启用真实运行时，镜像缺失、容器准备 / 启动或执行失败会显式失败：`/run` 记录 `failed` 与非零退出码并保留错误说明，`/terminal` 输出错误说明并以非零退出码结束，`run_command` 返回 `ok=false`，不会静默回退模拟成功。

**adk-rust 能力核实**

- `adk-rust 3.1.0` 的 `full` 特性档包含 `sandbox` / `code` / `code-tools`，其中 `adk-code 3.0.0` 的 `docker` 特性依赖 `bollard ^0.18`（另有 `embedded-js` / `embedded-python` / `vertex-sandbox`）；没有独立的 `terminal` feature，终端能力属于 `harness` / `harness-kernel` 的 sandboxed shell。
- 当前工程只启用 `openai` 特性，该层没有面向「会话级容器 + 交互式终端」的稳定 API 文档，因此 `src/sandbox.rs` 直接用 `tokio::process::Command` 封装 podman / docker CLI，**零新依赖**。后续若想改用 Rust 原生 Docker API，可引入 `bollard`（最新 `0.22.0`）替换 CLI 调用，路由与事件协议不变。

**隔离与限制**

- 容器以 `--memory`、`--cpus`、`--pids-limit 256`、`--cap-drop=ALL` 并仅保留 `DAC_OVERRIDE` / `FOWNER`（兼容 Linux rootful 下绑定挂载写入）、`--security-opt=no-new-privileges`、`sleep infinity` 启动；默认 `SANDBOX_READ_ONLY_ROOT=true` 时追加 `--read-only`、`--tmpfs /tmp:rw,size=<SANDBOX_TMPFS_SIZE>,mode=1777`、`--env HOME=/tmp`、`--env CARGO_HOME=/tmp/cargo`；容器名带 `atoms.sandbox=1`、`atoms.hardened`、`atoms.image`、`atoms.network`、`atoms.npm_cache`、`atoms.proxy_cleared`、`atoms.workdir` 标签；会话级 npm 缓存目录挂载到 `/npm-cache` 并设置 `NPM_CONFIG_CACHE=/npm-cache`；默认 `--network none` 禁网；预览构建（始终）与普通运行 / 终端（`SANDBOX_NETWORK_ENABLED=true` 时）走联网路径，默认使用运行时默认网络（可出站请求、不发布入站端口），若配置了 `SANDBOX_PREVIEW_NETWORK` 则两类联网容器都使用该 `--network` 值；真实运行时命令执行前按 `SANDBOX_DISK_LIMIT_MB` 检查会话工作区体积；预览构建临时启用网络并显式清空 Podman / 系统注入的 `HTTP_PROXY` / `HTTPS_PROXY` / `ALL_PROXY`（含小写）等代理变量，`atoms.proxy_cleared=1` 标签用于让旧容器自动重建，构建结束后立即销毁容器；
- 沙箱命令每条输出流（stdout / stderr）在宿主机侧最多保留 / 转发 64K 字符，预览构建输出最多保留末尾 256KB，超限后继续排空管道并附加截断提示；预览构建内 `npm install` 固定 `--loglevel=error --fetch-retries=1 --fetch-retry-mintimeout=500 --fetch-retry-maxtimeout=2000 --fetch-timeout=20000` 避免网络不可用时长挂起，构建超时时会尽量回收已产生的部分输出并写入错误信息；同一批会话文件中若文件路径同时是目录前缀（如 `.tmp` 与 `.tmp/x`），写入挂载目录与预览工程时跳过冲突文件；非流式模型收集的总超时覆盖发起请求与读完整个流（120 秒）；
- 单条命令超时 `SANDBOX_TIMEOUT_MS`（默认 20 s），超时强制终止并返回退出码 `124`；
- 终端 / 运行共用命令白名单校验（按 shell 语义拆分：`;` / `&&` / `||` / `|` / `&`（后台）与换行分段，引号与反斜杠转义内的分隔符视为参数，`2>&1` / `&>` 等重定向不拆分，支持 `VAR=value` 命令前缀；每段跳过环境变量前缀后校验首词，`env` 会递归校验其后的嵌套命令；默认 Rust 产物 `/tmp/app` 仅允许在同一条命令中紧跟 `rustc -o /tmp/app` 构建后执行，不接受其他路径直接执行；`sh`/`bash` 等 shell 解释器不在白名单内；`rm -rf /`、`mkfs`、`dd if=`、`shutdown`、`reboot`、`sudo ` 等危险模式、`$(...)` / 反引号 / 进程替换、`find -exec` / `-delete`、`sed` 的 `e` 执行命令 / `-f` 脚本文件与 `LD_PRELOAD` / `NODE_OPTIONS` / `BASH_ENV` / `RUSTC_WRAPPER` / `PYTHONPATH` / `GIT_EXTERNAL_DIFF` 等危险环境变量直接拒绝并返回 400；`POST /run`、`POST /terminal` 与 `run_command` 工具共用这套规则）；白名单为「首词过滤 + 黑名单 + 替换 / 嵌套拦截 + 容器隔离（默认 `--network none`，可选默认网络 / `--pids-limit` / 资源限制）」的多层防护，单用户演示期可接受，多人共享环境建议改为命令模板白名单；
- 同会话的预览构建、运行、终端与工具 `run_command` 通过会话级异步互斥锁串行执行（全局锁表只保存 `Weak` 引用，无持有者时自动回收条目）；删除会话 / 项目 / 预览清理在会话忙碌时返回 409，避免互相重建容器；删除会话 / 项目时回收对应容器并级联清理 `run_records`；服务启动后在后台按 `atoms.workdir` 标签清理本实例工作目录下会话已不存在的孤儿沙箱容器（限时执行，不阻塞启动，也不会误删其他 workdir 的容器）。
- 运行 / 终端 / 预览构建与 Agent `run_command` 共享沙箱后台任务计数与 `MAX_CONCURRENT_SANDBOX_TASKS` 上限；达上限返回 429（`run_command` 返回 `ok=false`），优雅退出期间关闭闸门并优先返回 503 `unavailable`；后台任务守卫随实际执行任务存活（SSE 客户端断开不会提前释放），退出等待覆盖准备与执行全过程。
- 宿主机写入 / 读取 / 删除会话与预览目录时使用目录 fd + `openat` + `O_NOFOLLOW` 逐段推进（目标文件 `O_CREAT|O_EXCL|O_NOFOLLOW`，删除以可信根目录为锚点并拒绝中间符号链接），并校验 canonical 路径仍位于会话沙箱目录内，防止容器生成的符号链接在检查与打开之间替换（TOCTOU）引导宿主机越界写入、读取或删除。

**接口与事件**

| 方法 | 路径 | 说明 |
|------|------|------|
| GET | `/api/sessions/{id}/runs` | 运行历史（`RunRecord[]`） |
| POST | `/api/sessions/{id}/run` | 请求体 `{"file_id?","command?"}`；SSE：`run_started` → `run_output` × N → `run_finished` |
| POST | `/api/sessions/{id}/terminal` | 请求体 `{"command"}`；SSE：`terminal_output` × N → `terminal_done` |

- 三类接口的 SSE 帧均为 AG-UI `CUSTOM`（`data: {"type":"CUSTOM","name":"...","value":{...}}`，不加 `event:` 行），前端 `AgUiDecoder` 可直接解码；
- 默认命令按文件类型推导（使用容器 `/workspace` 下的完整相对路径，与写入路径一致）：`.py` → `python3 '<path>'`；`.js` / `.mjs` / `.cjs` → `node '<path>'`；`.rs` → `rustc --crate-type bin -o /tmp/app '<path>' && /tmp/app`；`.md` → `wc -l '<path>' && head -n 20 '<path>'`；`.json` → `cat '<path>' | head -n 40`；其他 → `ls -la && head -n 30 '<path>'`；产物按原始相对路径写入（保留中文与空格文件名，剔除 `..` 路径穿越）；容器内命令以非登录 shell（`sh -c`）执行，保留镜像 ENV 的 PATH（如 `rust:1-bookworm` 的 `/usr/local/cargo/bin`）；
- 每次运行落库 `run_records`（命令、状态、输出、退出码、容器 id、时间），真实运行时容器准备 / 启动失败也会记录为 `failed` 与非零退出码并保留错误说明；`/api/health` 额外返回 `sandbox_runtime` / `sandbox_image` / `sandbox_enabled`。

## 数据表

见 `migrations/0001_init.sql`、`0002_message_run_ref.sql`、`0003_message_question.sql`、`0004_message_nested.sql`、`0005_file_streaming.sql`、`0006_run_records.sql`、`0007_message_segments.sql`、`0008_message_seq_unique.sql`、`0009_file_versions.sql`、`0010_indexes.sql`、`0011_agent_prompts.sql`、`0012_workspace_checkpoints.sql`、`0013_attachments.sql`、`0014_session_summaries.sql`、`0015_auth_sessions.sql`、`0016_perf_indexes.sql`、`0017_project_instructions.sql`、`0018_llm_usage.sql`、`0019_exec_policy.sql`、`0020_run_journal.sql`、`0021_search_fts.sql`、`0022_usage_budget.sql`、`0023_search_fts_final_only.sql`：
`projects`（含 `instructions` 项目规范）、`sessions`（含 `exec_policy`：auto / ask）、`messages`（含 `kind`、`task_ref`、`run_ref`、`question`、`assignment`、`tools`、`parent_ref`）、`run_events`（每会话运行事件日志，迁移 0020）、`messages_fts` / `file_artifacts_fts`（FTS5 trigram 全文索引，迁移 0021；迁移 0023 改为仅在消息 / 文件离开 `streaming` 后写入并同步）、`tasks`、`file_artifacts`（含 `agent_id`、`status`：streaming / done）、`file_versions`（文件版本快照：版本号、正文、来源含 `initial` / `api` / `model` / `tool` / `user` / `recovery` / `rollback` / `restore` / `upload` / `fork`、摘要）、`process_steps`、`run_records`（沙箱运行记录）、`agent_prompts`（平台系统配置：各 Agent 角色自定义系统提示词覆盖）、`auth_sessions`（单管理员登录会话令牌哈希、CSRF 令牌与凭据指纹）、`workspace_checkpoints` / `checkpoint_files`、`attachments`（附件字节与工作区物化 / 抽取路径）、`session_summaries`、`write_approvals`（写文件与命令执行审批记录，`change_type=create|update|command`）、`llm_usage`（真实模型调用 token / 费用统计，迁移 0018；迁移 0022 新增会话 `(session_id, role, model)` 聚合索引）；`messages.segments` 存储思考 / 消息 / 工具的有序过程分段（JSON）。索引迁移 `0016` 新增 `write_approvals(status, requested_at DESC)` 并清理冗余索引。
外键均为 `ON DELETE CASCADE`（文件到任务、运行记录到文件为 `SET NULL`），删除项目/会话会级联清理子表并回收容器。

## 接口文档

完整接口清单、字段说明、SSE 事件格式与 curl 示例见 [`docs/API.md`](docs/API.md)。

## 说明与边界

- 可选访问控制（单管理员登录 `AUTH_ENABLED=true` + `API_TOKEN` 单令牌 + `RATE_LIMIT_PER_MINUTE` + `MAX_ACTIVE_RUNS` / `MAX_CONCURRENT_SANDBOX_TASKS` / `MAX_PARALLEL_SUBAGENTS`，默认关闭 / 不限 / 并行 4）：管理员登录使用 Argon2id 密码哈希、HttpOnly + SameSite=Strict 会话 Cookie、写请求与带副作用流式 GET 校验 `X-CSRF-Token`，会话令牌仅以 SHA-256 落库（迁移 `0015`），可与 `API_TOKEN` 同时使用；所有项目/会话仍属于单一工作空间，无多用户体系与项目级权限，并发计数与限流均为单进程内存态、多实例不共享；`GET /api/metrics` 受保护；公网部署请开启登录或令牌（或前置反向代理鉴权），并注意预览 iframe 静态资源按高熵会话 id 公开读取的例外（后端生成会话 id 为 UUID 级随机值；自定义会话 id 需至少 12 字符且包含至少 6 个不同字符）。
- 默认演示模式不调用任何模型；真实模型模式需要自行提供 OpenAI 兼容服务的 Key。
- 后端不托管在 Atoms 平台内，需自行部署运行。
- 已在 Rust 1.100.1 环境通过 `cargo fmt --check`、`cargo clippy --locked --all-targets -- -D warnings`、`cargo test --locked` **555 项（298 单元 + 257 集成、33 组；CI 固定 Rust 1.95.0）**；真实容器分支 `run_python_artifact_in_real_container_when_enabled` 已以 `ATOMS_REAL_CONTAINER_TESTS=1` + Podman `rust:1-bookworm` 实机复跑通过（1 passed）；历史 Podman 容器（`rust:1-bookworm`）与真实 OpenAI 兼容模型（`deepseek-v4.1-flash`）实机联调通过，模型生成的 Python 产物可在容器内运行；追问中的真实工具调用（`list_files` / `read_file` / `write_file` / `run_command`）为流程改造前实测、后端直接托管前端构建产物与路线 A 应用预览（Podman + Node 镜像内 `npm install && vite build` 并同源托管）历史实机验证；前端会话 Node 镜像选择、会话级 npm 缓存挂载、沙箱网络开关、文件元数据模式、HTTP 加固、并发上限与指标、启动 / 退出回收逻辑已由单元与集成测试覆盖；真实后端 Node / React 预览 e2e 历史以 mock LLM（`llm_mode=mock`，无 `LLM_API_KEY`）+ Podman + `node:24-slim` 复跑为 3 passed + 1 skipped（两个 2048 fixture 与静态预览隔离 fixture 通过，真实模型用例因未启用真实模型跳过；历史真实模型结果早于 `AskUserQuestion` 流程改造）。Agent 独立历史上下文、追问 `dispatch_agent` 分派与 `AskUserQuestion` 多问题卡片由 `tests/agent_history.rs` / `tests/follow_up_dispatch.rs` / `tests/ask_user.rs` / `tests/llm_artifacts.rs`（FakeLlm）覆盖；平台系统配置中的 Agent 系统提示词接口、边界校验、文件库重启持久化与覆盖生效由 `tests/agent_prompts_api.rs` 与 `tests/llm_artifacts.rs::custom_agent_prompts_override_defaults_in_llm_requests` 覆盖；会话附件上传 / 列表 / 下载 / 删除、限制与鉴权、文件名穿越清洗、文本物化到工作区与 Agent 工具可见、消息绑定及首轮 / 追问模型上下文注入由 `tests/attachments_api.rs`（10 项）覆盖，DOCX / PDF 文本抽取物化、唯一路径与非法文件仅二进制由 `tests/attachment_extract.rs`（3 项）覆盖；项目规范与提示词注入 / 文件重命名 / 按角色模型路由、命令执行审批、模型用量统计、跨会话搜索、会话分叉分别由 `tests/features_api.rs`（6 项）/ `tests/command_approval.rs`（7 项）/ `tests/usage_api.rs`（7 项）/ `tests/search_api.rs`（10 项）/ `tests/fork_api.rs`（7 项）覆盖；运行事件日志重放与启动恢复、确定性评测回放、会话生命周期与删除竞态分别由 `tests/run_journal.rs`（6 项）/ `tests/eval_replay.rs`（1 项）/ `tests/session_lifecycle.rs`（6 项）覆盖。
- 真实模型模式首轮每个任务可规划 1–5 个交付文件（首个为主交付文件），由角色模型通过会话工具写入并可自验证（模型未写出时回退单文件生成与占位内容）；修复复检轮与后续追问可通过工具修改 / 新增文件并在沙箱执行命令；追问子 Agent 分派上限 3 次、`AskUserQuestion` 每次工具循环最多 2 次（评审后决策循环最多 1 次）；首轮互不依赖的子 Agent 阶段按 `MAX_PARALLEL_SUBAGENTS` 有界并行执行（提问 / 拆解 / 评审 / 修复复检 / 汇总等其余阶段仍顺序执行），整轮耗时取决于模型速度与额度。
- `run_command` 继承终端白名单（不含 `sh` / `bash` / `cd` 等），模型可能先收到一次白名单拒绝再调整命令；仅模拟运行时下工具命令走模拟执行，真实运行时容器准备 / 启动或执行失败返回 `ok=false` 与失败原因。
- 前端自动化 Playwright e2e 默认套件覆盖本地演示引擎；真实后端预览 e2e 已纳入 CI `real-backend-e2e` job（mock LLM 下运行 `tests/e2e/react-preview.spec.ts`）；其余真实后端链路由 `tests/llm_artifacts.rs`（FakeLlm）与 `tests/sandbox_api.rs` 真实容器分支做自动化覆盖。
- 沙箱是单会话单容器、命令级白名单的轻量实现：已支持只读根文件系统、`tmpfs`、能力裁剪、资源限制、工作区磁盘保护、进程内并发上限（超额直接 429，不在应用内排队）与优雅退出等待；但仍不提供交互式 PTY（终端是一次命令一次 SSE 流）、不做镜像预热；生产使用前请按需进一步加固（如 rootless 运行时、更严格的 seccomp、磁盘级配额；预览构建路径暂未纳入 `SANDBOX_DISK_LIMIT_MB` 检查）。
