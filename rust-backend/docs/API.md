# 接口文档 — multiagent-backend

基础地址：`http://127.0.0.1:8080`，全部业务接口位于 `/api` 前缀下。
前端执行 `pnpm run build` 后，后端会直接托管 `FRONTEND_DIST`（默认 `../app/frontend/dist`）下的页面与静态资源：`GET /` 返回 `index.html`，非 `/api` 的前端 SPA 路由未命中文件时回退 `index.html`，`/api/*` 仍为 REST / SSE 接口；找不到 `index.html` 时 `GET /` 返回服务信息 JSON。
请求与响应均为 `application/json; charset=utf-8`；时间字段为 RFC 3339 字符串（UTC）。

**响应安全头与统一错误信封**：

- 所有响应附带 `X-Content-Type-Options: nosniff`、`Referrer-Policy: strict-origin-when-cross-origin`、`X-Frame-Options: SAMEORIGIN`、`Strict-Transport-Security: max-age=31536000; includeSubDomains`（仅 HTTPS 下生效）、`Permissions-Policy`、`Cross-Origin-Opener-Policy: same-origin`、`Cross-Origin-Resource-Policy: same-origin` 与 `X-XSS-Protection: 0`。
- `/api` 响应附带 `Cache-Control: no-store`，不附加静态 CSP；非 `/api` 响应（托管前端页面 / 静态资源 / 未托管时的根 JSON）在尚未设置 CSP 时附加：
  `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: http: https:; font-src 'self' data:; connect-src 'self' http: https:; frame-src 'self' http: https:; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'self'`（`img-src` 允许 Markdown 外链图片、`connect-src` 允许连接任意用户配置的后端地址、`frame-src` 允许跨源预览 iframe，不放行 `ws` / `wss`；预览路由自带 CSP `sandbox` 保持不变）。
- `/api` 下由 axum 提取器 / 框架产生且非 JSON 的 `400 / 404 / 405 / 413 / 415 / 422` 响应统一改写为 JSON 错误信封（保留状态码与 `Allow` / CORS 等响应头，移除过期 `Content-Length`；错误体读取上限 64 KiB，超限使用兜底说明）；既有 JSON 错误不二次包装。`401` / `429` / `503` 等由错误层直接返回同一信封。

错误统一格式：

```json
{ "error": { "code": "not_found", "message": "session xxx not found" } }
```

| HTTP | code | 含义 |
|------|------|------|
| 400 | `bad_request` | 参数缺失、取值非法或 JSON 格式错误 |
| 401 | `unauthorized` | 已启用 `API_TOKEN` / 管理员登录但缺少或无效的访问令牌 / 会话 Cookie |
| 401 | `invalid_credentials` | 管理员登录用户名或密码错误（不区分具体原因） |
| 403 | `csrf_invalid` | Cookie 认证的写请求或带副作用流式 GET 缺少 / 无效 `X-CSRF-Token` |
| 429 | `too_many_attempts` | 登录尝试超过独立限流阈值（IP 每 5 分钟 10 次 / 用户名每 15 分钟 20 次） |
| 404 | `not_found` | 资源不存在（含未知 `/api` 路由） |
| 405 | `method_not_allowed` | 路径存在但 HTTP 方法不被允许（保留 `Allow` 头） |
| 409 | `conflict` | 资源冲突（会话正在运行中 / id 已存在等） |
| 413 | `payload_too_large` | 请求体超过上限（JSON 默认约 2 MiB） |
| 415 | `unsupported_media_type` | 请求 `Content-Type` 不是 JSON 等 |
| 422 | `unprocessable_entity` | JSON 缺少必填字段或类型不符 |
| 429 | `rate_limited` | 超过 `RATE_LIMIT_PER_MINUTE` 限流阈值 |
| 429 | `too_many_requests` | 达到 `MAX_ACTIVE_RUNS` / `MAX_CONCURRENT_SANDBOX_TASKS` 并发上限，或真实模型模式 `LLM_BUDGET_TOKENS` / `LLM_BUDGET_COST_USD` 预算超限（预算响应仍为统一错误信封，预算状态通过 `/api/usage` 与 `/api/metrics` 查看） |
| 500 | `internal_error` | 数据库等内部错误 |
| 503 | `unavailable` | 服务正在退出 / 暂不可用（新协作运行、终端或预览构建被拒绝）；健康检查数据库不可用时返回 `{"status":"degraded","db_ok":false,...}`（非错误信封） |

**访问控制（可选）**：设置 `API_TOKEN` 后，除以下公开端点外，所有 `/api/*` 请求必须携带 `Authorization: Bearer <token>`（常量时间比较；`GET /api/metrics` 不在公开端点内，需令牌）：

- `GET` / `HEAD` `/api/health`、`/api/health/live`、`/api/config`；
- `OPTIONS` 跨域预检；
- `/api/auth/{login,session,logout}`（管理员登录、登录态探测与登出；需保持公开以便未登录客户端登录与探测）；
- `GET` / `HEAD` `/api/sessions/{id}/preview/` 与 `/api/sessions/{id}/preview/{*path}`（预览 iframe 只读静态资源；iframe 导航无法附加 Authorization 头，内容经 CSP sandbox 隔离并按高熵会话 id 作为能力凭证；预览状态 `GET /api/sessions/{id}/preview` 与 `POST` / `DELETE` 仍需令牌）。

`RATE_LIMIT_PER_MINUTE>0` 时按客户端 IP 做 60 秒固定窗口限流：默认使用 `ConnectInfo` 中的直接 peer IP 并忽略 `X-Forwarded-For`；仅当 peer IP 命中 `TRUSTED_PROXIES`（逗号分隔 IP / IPv4 CIDR，默认空）时，才从右向左解析 `X-Forwarded-For`，跳过可信代理取第一个非可信合法 IP，取不到则回退 peer IP。除 `OPTIONS` 预检外所有 `/api/*` 请求（含健康检查与公开预览静态资源）均计入窗口，最多跟踪 4096 个客户端键。前端可在「连接设置」保存同名 `API_TOKEN` 并自动注入请求头。

**管理员登录认证（可选，默认关闭）**：设置 `AUTH_ENABLED=true` 并在服务端配置 `ADMIN_USERNAME` + `ADMIN_PASSWORD`（长度 ≥12、至少 3 类字符），或提供 Argon2id PHC 哈希 `ADMIN_PASSWORD_HASH`；配置缺失或强度不足时服务拒绝启动，运行时配置无效则失败关闭（受保护请求与登录返回 `503 auth_misconfigured`）。

| 方法 | 路径 | 说明 |
|------|------|------|
| POST | `/api/auth/login` | 请求体 `{"username","password"}`（上限 8 KiB）。成功返回 `{"username","csrf_token","expires_in"}` 并下发 `Set-Cookie: atoms_session=<高熵令牌>; Path=/; HttpOnly; SameSite=Strict; Max-Age=<秒>; [Secure]`；失败统一返回 `401 invalid_credentials`「用户名或密码错误」（不泄露用户名是否存在），超限返回 `429 too_many_attempts` |
| GET | `/api/auth/session` | 返回 `{"auth_enabled", "authenticated", "username"?, "csrf_token"?}`；仅当会话 Cookie 有效时返回 `csrf_token` |
| POST | `/api/auth/logout` | 删除当前会话记录并返回 `Set-Cookie` 清除 Cookie（204）；携带有效会话 Cookie 时需匹配的 `X-CSRF-Token`（否则 403 `csrf_invalid`） |

开启后所有受保护 `/api/*` 请求需携带有效会话 Cookie（或仍可使用 `API_TOKEN` Bearer 令牌）；Cookie 认证的写请求（POST / PUT / PATCH / DELETE）以及带副作用的 `GET /api/sessions/{id}/stream` 还必须携带与当前会话匹配的 `X-CSRF-Token` 请求头，否则返回 `403 csrf_invalid`。会话令牌仅以 SHA-256 哈希保存于 SQLite `auth_sessions`（迁移 `0015`），会话受 `AUTH_SESSION_TTL_HOURS` 绝对有效期约束（默认 12 小时），修改管理员用户名 / 密码后旧会话自动失效；会话 Cookie 的 `Secure` 属性在 `AUTH_COOKIE_SECURE` 留空时按请求是否 HTTPS（含可信反代透传的 `X-Forwarded-Proto: https`）自动判定。启用登录后 `GET /api/health` 对未认证请求仅返回 `status / db_ok / service`，不暴露模型与沙箱配置，已认证请求保留完整诊断字段；显式 `CORS_ORIGIN` 来源列表会开启 `Access-Control-Allow-Credentials: true` 并显式列出方法与请求头，`*` 通配来源不开启凭据；预览 iframe 只读静态资源继续保持按高熵会话 id 的能力凭证公开读取（详见下方公开端点与限制说明）。

**并发上限（可选）**：`MAX_ACTIVE_RUNS`（默认 0 不限，非法值按 0）限制全局活跃协作会话数，超限时新会话启动返回 `429 too_many_requests`（同会话仍 409；服务退出期间优先 503）；`MAX_CONCURRENT_SANDBOX_TASKS`（默认 0 不限，非法值按 0）限制全局在途沙箱后台任务（运行 / 终端 / 预览构建与 Agent `run_command` 共享计数），超限返回 `429 too_many_requests`（服务退出期间优先 503）；两者均可在 `GET /api/metrics` 观测。

> 路径参数说明：服务基于 **axum 0.8**，路由路径参数使用 `{id}` 语法（axum 0.8 起不再支持 `:id`）。下文表格统一写作 `/api/projects/{id}` 等形式。

## 1. 数据模型

字段与前端 `app/frontend/src/lib/types.ts` 完全一致（snake_case）。

| 实体 | 字段 |
|------|------|
| `Project` | `id, name, description, instructions, created_at, updated_at`（`instructions` 为项目规范文本，默认空串，保存时 trim 且最多 8000 字符） |
| `Session` | `id, project_id, title, status(idle\|running\|done), created_at, updated_at` |
| `Message` | `id, session_id, seq, role(user\|agent\|system), agent_id?, content, status(streaming\|done\|error), kind?(normal\|summary\|dispatch\|activity\|question\|assignment), task_ref?, run_ref?, question?, assignment?, tools?, segments?, parent_ref?, created_at` |
| `Task` | `id, session_id, seq, title, description, assignee_agent_id, status(pending\|in_progress\|done), result?, created_at, updated_at`（追问分派被取消时任务回落 `pending` 且 `result` 记为「已取消」，不新增任务状态） |
| `FileArtifact` | `id, session_id, task_id?, agent_id?, name, path, language, size_bytes, summary, content, status(streaming\|done), created_at` |
| `ProcessStep` | `id, session_id, seq, key(decompose\|dispatch\|execute\|review\|summarize), title, detail, agent_id, status, created_at, updated_at` |
| `RunRecord` | `id, session_id, file_id?, command, status(running\|success\|failed), output, exit_code?, container_id?, runtime(podman\|docker\|simulated), created_at, finished_at?` |
| `AgentRole` | `id, name, personName?, role, description, accent, status` |
| `AgentPromptEntry` | `id, name, role, description, default_prompt, prompt, customized, updated_at?`（平台系统配置中的 Agent 系统提示词：内置默认值 + 当前生效值） |

预置 Agent：`lead`（主控调度 Mike）、`research`（调研）、`writer`（写作）、`coder`（编码 Alex）、`reviewer`（评审）。

说明：

- `kind=activity` 的消息是主控在每轮协作开始时发布的「已处理 N 个步骤」活动卡片，`run_ref` 指向该轮次（与步骤 id `stp_<run_ref>_<key>` 对应），`content` 为空字符串。
- `kind=question` 的消息是主控的提问卡片，`question` 字段为 JSON 对象，结构同前端 `Clarification`。演示模式使用旧单问题结构（同时向后兼容）：

```json
{
  "prompt": "在生成草案前，还有一个关键点需要与你确认：围绕「…」，初版希望优先交付什么？",
  "options": [
    { "id": "opt_runnable", "label": "先做可运行版本 + 设计文档" },
    { "id": "opt_prototype", "label": "前端原型 + 后端代码" },
    { "id": "opt_frontend", "label": "只做前端原型" }
  ],
  "allow_custom": true,
  "status": "waiting | answered | skipped | expired",
  "selected_option_id": "opt_runnable",
  "custom_text": null,
  "auto_continue_at": "2026-12-22T08:00:00.000Z"
}
```

  真实模型模式由 `AskUserQuestion` 工具发布多问题卡片（1–4 题，每题 2–4 个选项，题 id 为 `q1..`、选项 id 为每题内 `opt_1..`）：

```json
{
  "questions": [
    {
      "id": "q1",
      "prompt": "初版希望优先交付什么？",
      "header": "交付重点",
      "multi_select": false,
      "options": [
        { "id": "opt_1", "label": "前端原型", "description": "先出可交互原型" },
        { "id": "opt_2", "label": "后端接口", "description": "先定义接口契约" }
      ]
    }
  ],
  "answers": [
    { "question_id": "q1", "selected_option_ids": ["opt_1"], "custom_text": null }
  ],
  "allow_custom": true,
  "status": "waiting | answered | skipped | expired",
  "auto_continue_at": "2026-12-22T08:00:00.000Z"
}
```

  - `status`: `waiting`（等待中）/ `answered`（已作答，`answers` 填用户选择）/ `skipped`（跳过，`answers` 为空数组）/ `expired`（60 秒超时自动继续，多问题卡片 `answers` 为空数组，与 `skipped` 相同）。`expired` 时按每题第一个选项继续仅体现在回填模型的文本（`回答：超时默认：<第一个选项 label>`）与前端摘要（「已自动继续（默认选项）」），落库的 `answers` 不填入默认选项；仅 `DEMO_DELAY_MS=0` 全速模式会写入每题第一个选项的 `answers` 并标记 `status: answered`；旧单问题卡片 `expired` 仅置 `status`（不写 `selected_option_id`）。
  - 每题始终允许「其他」自定义输入（`allow_custom: true`，对应 `custom_text`）。

- `kind=assignment` 的消息是主控 → 子 Agent 的指派卡片，`assignment` 字段为 JSON 对象，结构同前端 `Assignment`：

```json
{
  "from": "lead",
  "to": "coder",
  "title": "设计前后端一致的数据模型",
  "detail": "定义项目、会话、消息、任务、文件、过程步骤与流式事件。",
  "task_ref": "tsk_run_xxx_3",
  "status": "pending | accepted | done | cancelled"
}
```

  - `status`: `pending`（待接手）→ `accepted`（已接手）→ `done`（已完成）；追问分派被取消时标记为 `cancelled`（已取消），不标记 `done`，对应任务回落 `pending` 且 `result = "已取消"`。运行失败 / 中断回收（`recover_after_failure`）时：等待中的提问置 `skipped`（多问题卡片 `answers = []`，旧单问题保留旧字段仅置状态）、未完成指派卡片（`pending` / `accepted` 且关联任务非 `done` 或缺失）标记 `cancelled`、进行中任务回落 `pending`（追问分派任务 id 含 `_fu` 时 `result = "已取消"`）。

- `tools` 字段是消息携带的工具调用列表（`ToolCall[]` JSON），按执行顺序保存；每个工具调用包含 `id, name, action, target, note?, input?, output?, status(running|done|error), started_at, finished_at?`，其中 `input` 为 JSON 文本（展开时展示入参）。
- `segments` 字段是消息的有序过程分段（`MessageSegment[]` JSON：思考 / 消息 / 工具按真实发生顺序交错），供刷新恢复后保持与原流式过程一致的展示顺序。
- `parent_ref` 指向父消息 id：子 Agent 的执行消息嵌套在对应的指派卡片下，前端据此缩进显示并标注「子任务回复」。
- 队列（`QueuedMessage`）是前端的会话内状态（`localStorage` 持久化），后端不单独建表。

**附件（`AttachmentMeta`）**：`{id, session_id, message_id?, filename, mime, size_bytes, materialized_path?, created_at}`；`message_id` 在发送前为 `null`，运行启动时绑定到对应用户消息；`GET /api/sessions/{id}/messages` 的每条消息内嵌 `attachments`（无附件时省略）。`materialized_path` 为文本附件（或 DOCX / PDF 抽取文本）物化到会话工作区的相对路径；完整字节仅存于 `attachments.content`，不通过列表接口返回。详见「会话附件 Attachments」小节。

**模型用量与搜索响应**：
- `SessionUsage`：`{session_id, prompt_tokens, completion_tokens, total_tokens, cost, calls, by_role}`；`GlobalUsage`：`{prompt_tokens, completion_tokens, total_tokens, cost, calls, by_role, sessions, budget}`（`budget` 为 `UsageBudget`：`{enabled, tokens_limit, cost_limit, tokens_used, cost_used, tokens_remaining, cost_remaining, tokens_exceeded, cost_exceeded, exceeded}`）；`UsageByRole`：`{role, model, prompt_tokens, completion_tokens, total_tokens, cost, calls}`；`SessionUsageSummary`：`{session_id, title, prompt_tokens, completion_tokens, total_tokens, cost, calls}`（全局汇总取用量最高的前 20 个会话）。无记录时计数与 `cost` 均为 0。
- `SearchResponse`：`{query, messages:[SearchMessageHit], files:[SearchFileHit]}`；`SearchMessageHit`：`{session_id, session_title, message_id, role, snippet, created_at}`；`SearchFileHit`：`{session_id, session_title, file_id, path, snippet}`。`snippet` 为命中词前后各最多 60 个字符的上下文（换行 / 制表符折叠为空格，截断处加 `…`）。

## 2. 接口清单

### 基础

| 方法 | 路径 | 说明 |
|------|------|------|
| GET | `/` | 后端托管前端时返回 `dist/index.html`（SPA 路由同样回退到页面）；未找到前端产物时返回服务信息 JSON（`service` / `version` / `api_base`） |
| GET | `/api/health` | 健康检查：`{"status":"ok","db_ok":true,"service":"multiagent-backend","llm_enabled":false,"llm_mode":"mock","llm_model":null,"sandbox_runtime":"simulated","sandbox_image":"rust:1-bookworm","sandbox_enabled":true,"sandbox_network_enabled":false}`；真实模型生效时 `llm_enabled=true`、`llm_mode="llm"`、`llm_model="gpt-4o-mini"`；`sandbox_runtime` 为实际选用的运行时（`podman` / `docker` / `simulated`）；`PRAGMA quick_check` 结果缓存 30 秒，连接池关闭时立即返回 503 `degraded` |
| GET | `/api/health/live` | 轻量存活探针：不访问数据库，返回 `{"status":"ok"}` |
| GET | `/api/metrics` | 运行指标（受 `API_TOKEN` 保护，不在公开白名单）：`{"service":"multiagent-backend","version":"0.2.0","uptime_seconds":12,"active_runs":0,"max_active_runs":0,"active_sandbox_tasks":0,"max_concurrent_sandbox_tasks":0,"llm_mode":"mock","sandbox_runtime":"simulated","projects_total":0,"sessions_total":0,"messages_total":0,"files_total":0,"usage_tokens_total":0,"usage_cost_total":0.0,"usage_calls_total":0,"budget_enabled":false,"budget_exceeded":false,"budget_tokens_exceeded":false,"budget_cost_exceeded":false,"budget_tokens_used":0,"budget_tokens_limit":0,"budget_tokens_remaining":null,"budget_cost_used":0.0,"budget_cost_limit":0.0,"budget_cost_remaining":null}`；`active_runs` / `active_sandbox_tasks` 为当前全局活跃协作运行数 / 沙箱后台任务数，`max_*` 为配置上限（0 表示不限），`*_total` 为对应数据表当前记录数，`usage_tokens_total` / `usage_cost_total` / `usage_calls_total` 为全局模型用量汇总（tokens / 费用 / 调用次数），`budget_*` 为 `LLM_BUDGET_TOKENS` / `LLM_BUDGET_COST_USD` 预算状态（未启用维度 remaining 为 null） |
| GET | `/api/agents` | 获取 5 个预置 Agent 角色（`personName` 为 camelCase，与前端 `Agent` 类型一致） |
| GET | `/api/config` | 前端运行时配置：`{"API_BASE_URL":"http://127.0.0.1:8080","AGUI_ENDPOINT":""}`。`API_BASE_URL` 优先按请求 `X-Forwarded-Host` / `Host` 与 `X-Forwarded-Proto` 推导浏览器可达来源，无法推导时回退配置的 `host:port`；`AGUI_ENDPOINT` 优先取环境变量显式配置；留空且后端托管前端时按同一来源规则推导 `<origin>/api/ag-ui`；留空且未托管前端时为 `""`（前端使用本地 mock 数据源） |

### 平台系统配置 Agent 系统提示词

| 方法 | 路径 | 说明 |
|------|------|------|
| GET | `/api/settings/agent-prompts` | 列出 5 个预置 Agent 的系统提示词（按 `lead / research / writer / coder / reviewer` 顺序），每项含内置默认值 `default_prompt`、当前生效值 `prompt`、是否已自定义 `customized` 与自定义更新时间 `updated_at?` |
| PUT | `/api/settings/agent-prompts/{id}` | 保存角色的系统提示词 `{prompt}`，返回更新后的 `AgentPromptEntry`；`prompt` 去首尾空白后为空、超过 8000 个 Unicode 字符、缺失 `prompt` 或请求体非法 JSON 统一返回 `400` JSON 错误（`{"error":...}`），未知角色返回 `404`；提交内容等于内置默认提示词时自动清除自定义覆盖（`customized=false`） |
| DELETE | `/api/settings/agent-prompts/{id}` | 清除角色自定义提示词并恢复内置默认值（幂等），返回恢复后的 `AgentPromptEntry`；未知角色返回 `404` |

说明：自定义值持久化在 SQLite `agent_prompts` 表（迁移 `0011`），未配置或读取失败时回退 `rust-backend/src/agents.rs` 的内置默认提示词；编排在首轮澄清 / 任务规划 / 评审决策 / 追问与分派 / 修复复检 / 交付文件生成等各角色模型调用前实时读取当前生效值，保存后后续模型调用立即生效。该接口与其它 `/api/*` 一样在启用 `API_TOKEN` 时受鉴权保护。

### 项目 Projects

| 方法 | 路径 | 说明 |
|------|------|------|
| GET | `/api/projects` | 项目列表（按 updated_at 倒序） |
| POST | `/api/projects` | 新建项目 `{name, description?, instructions?, id?}` → 201（`id` 可选：调用方预先分配时沿用该 id，已存在返回 `409`；缺省由后端生成 `prj_*`；`instructions` 缺省为空串，保存时 trim，超过 8000 个 Unicode 字符返回 `400`） |
| GET | `/api/projects/{id}` | 项目详情 |
| PATCH | `/api/projects/{id}` | 更新 `{name?, description?, instructions?}`；`instructions` 缺省（省略字段或 `null`）保持原值不变，传空串表示清空，保存时 trim 且最多 8000 字符（超限 `400`） |
| DELETE | `/api/projects/{id}` | 删除项目并级联删除其会话及子表 → 204 |
| GET | `/api/projects/{id}/sessions` | 项目下的会话列表 |

**项目规范（`instructions`）**：每个项目可保存一段纯文本协作规范 / 交付约定，持久化在 SQLite `projects.instructions`（迁移 `0017`，存量项目默认空串）。真实模型编排在读取各角色系统提示词后（规划前澄清、任务规划、首轮各角色阶段与交付文件生成、修复复检、复检、追问主控与分派子 Agent 等），若项目规范 trim 后非空则追加 `\n\n【项目规范】\n{instructions}` 注入模型请求；演示模式不调用模型，仅保存 / 展示该字段。

### 会话 Sessions

| 方法 | 路径 | 说明 |
|------|------|------|
| GET | `/api/sessions?project_id=` | 会话列表（可按项目过滤） |
| POST | `/api/sessions` | 新建会话 `{project_id, title?, id?}` → 201（`id` 可选：调用方预先分配时沿用该 id，已存在返回 `409`；缺省由后端生成 `ses_*`；自定义 `id` 仅允许字母 / 数字 / `_` / `-`，且作为预览能力凭证需至少 12 字符并包含至少 6 个不同字符） |
| GET | `/api/sessions/{id}` | 会话详情 |
| PATCH | `/api/sessions/{id}` | 更新 `{title?}`；`status` 由编排 / 中断 / 启动恢复维护，请求携带非空 `status` 返回 400（不再允许客户端直接修改会话运行状态） |
| POST | `/api/sessions/{id}/interrupt` | 取消该会话正在进行的协作；仅会话当前为 `running`（或无活动运行残留 `running`）时回收状态（`done` / `idle` 会话保持不变；streaming 消息 `error`、所有等待提问 `skipped` 且 `answers = []`、未完成指派卡片 `cancelled`、任务 / 步骤回落 `pending`（追问分派任务 `result = "已取消"`）、会话 `idle`，并释放内存等待提问注册表）→ 204；会话不存在返回 404 |
| DELETE | `/api/sessions/{id}` | 删除会话及消息/任务/文件/步骤 → 204 |
| POST | `/api/sessions/{id}/title` | 按首条用户消息生成并持久化会话标题：请求体 `{"prompt?":"..."}`（省略时取会话第一条 `user` 消息），响应 `{"session_id","title","source"}`；无可用消息返回 `400` |
| POST | `/api/sessions/{id}/fork` | 分叉会话：请求体可选 `{"up_to_message_id?":"msg_...","from_checkpoint_id?":"cp_..."}`（可省略请求体）→ `201` 新建的 `Session`（同项目、`status="idle"`、标题追加 ` (副本)`，超过 200 字符截断）；详见下方「分叉会话」 |
| GET | `/api/sessions/{id}/exec-policy` | 读取会话级命令执行审批策略 → `{"session_id","policy":"auto"\|"ask"}`；未配置默认 `auto`；会话不存在 404 |
| PUT | `/api/sessions/{id}/exec-policy` | 更新命令执行审批策略 `{"policy":"auto"\|"ask"}`（trim 后校验）→ 返回更新后的 `{"session_id","policy"}`；非法值 400，会话不存在 404；其它会话保持独立 |
| GET | `/api/sessions/{id}/usage` | 会话级模型用量汇总（`SessionUsage`）；会话不存在 404 |
| GET | `/api/usage` | 全局模型用量汇总（`GlobalUsage`，会话 Top 最多 20 条；新增 `budget` 预算状态对象） |

**分叉会话（`POST /api/sessions/{id}/fork`）**：

- 在单个写事务内新建副本会话并复制：任务（按 `seq`）、消息（按 `seq`，可用 `up_to_message_id` 截断到该消息 `seq` 含为止）、过程步骤（按 `seq`）、文件与文件版本；所有实体重建 `id` 并重映射 `messages.parent_ref` / `messages.task_ref` / `files.task_id`。
- 文件来源：默认复制源会话当前未软删除的活跃文件；提供 `from_checkpoint_id` 时改用该快照的 `checkpoint_files` 并忽略当前文件（`streaming` 状态的快照 / 当前文件在副本中归一为 `done`）。每个复制出的文件追加一条 `source="fork"` 的初始版本记录（来源说明为「分叉创建初始版本」或「分叉自快照（checkpoint <id>）」）。
- 校验与错误：源会话不存在返回 404；`up_to_message_id` 不属于源会话返回 400；`from_checkpoint_id` 不存在或不属于源会话返回 404。
- 不复制：附件绑定、运行记录 `run_records`、会话摘要 `session_summaries`、工作区快照 `workspace_checkpoints`、预览状态、写文件 / 命令审批策略（副本使用默认策略）与审批记录；分叉后的会话可正常继续追问 / 运行。
- 引用归一化：消息 `run_ref` 置空，`assignment.task_ref` 与 `messages.task_ref` 按任务 id 映射重映射，`waiting` 提问归一化为 `skipped` 并补 `answers: []`；`from_checkpoint_id` 引用的快照文件归一为 `done`。

**模型用量统计**：

- 落库：仅在真实模型调用返回 `usage_metadata` 时记录一条 `llm_usage`（迁移 `0018`）：`id / session_id / role / model / prompt_tokens / candidates_tokens / total_tokens / cost / created_at`；记录失败仅告警不影响编排。流式调用取最后一条非空 `usage_metadata`（逐次模型调用 / 工具循环每轮分别记录）；`total_tokens_count` 缺失或 <=0 时按 `prompt + candidates` 计算，负数字段按 0；`cost` 仅当供应商返回时记录。
- 角色口径：`role` 为实际调用的角色 id（`lead` / `research` / `writer` / `coder` / `reviewer`），以及内部阶段 `planner`（任务规划）、`title`（标题总结）、`summary`（滚动上下文摘要）；`model` 为该次请求实际使用的模型名（可因按角色模型路由而不同）。
- 汇总：`GET /api/sessions/{id}/usage` 与 `GET /api/usage` 返回 `prompt_tokens / completion_tokens / total_tokens / cost / calls`（数据库列 `candidates_tokens` 在接口中映射为 `completion_tokens`）与按 `role, model` 分组的 `by_role`（按总 token 降序，其次调用次数、角色、模型）；全局汇总额外返回按总 token 降序的会话 Top 列表 `sessions`（`title` 取会话当前标题，会话缺失时为空串）与 `budget`：`{enabled, tokens_limit, cost_limit, tokens_used, cost_used, tokens_remaining, cost_remaining, tokens_exceeded, cost_exceeded, exceeded}`（阈值来自 `LLM_BUDGET_TOKENS` / `LLM_BUDGET_COST_USD`，默认 0 不启用；启用维度达到 / 超过阈值即 `exceeded=true`，未启用维度 remaining 为 `null`、已超限剩余为 `0`）。预算超限时启动新运行（AG-UI 与旧版 stream 均经编排入口 `run_session_events_with_attachments` 统一检查；仅真实模型模式检查，演示模式不消耗模型不检查预算）返回 429 `too_many_requests`「模型用量预算已超限（…）」，已在途运行继续完成。`llm_usage` 随会话删除级联清理；接口受 `/api/*` 鉴权保护。

**会话标题规则**：

- **词数口径**：CJK 字符（汉字 / 假名 / 谚文）每个字符计 1 个词；其他语言的连续字母数字串（按空白与标点切分）每个片段计 1 个词；标点不计入词数。
- **≤ 10 个词**：规范化空白（折叠换行与首尾空白）后直接作为标题，`source = "message"`。
- **> 10 个词**：调用大模型总结（复用 `LLM_ENABLED` / `LLM_MODEL` 配置，提示词要求「少于 10 个词」，单次尝试、20 秒超时），`source = "llm"`；模型未启用、超时、调用失败、输出被截断或清洗后为空时回退本地规则（去客套前缀与功能词后取关键词），`source = "fallback"`，不重试。
- **长度约束**：总结与回退生成的标题均 ≤ 9 个词且 ≤ 24 个字符，去掉「标题：」前缀、引号与首尾多余标点；本地回退截断时直接按上限截断，不追加 `…`（与前端 `localTitle` 口径一致）。
- **自动触发**：`POST /api/ag-ui/sessions/{id}/stream` 与旧版 `/api/sessions/{id}/stream` 在某会话**首条**用户消息落库后自动执行一次（已有用户消息的会话不再重新生成），同步写入 `sessions.title` 并下发 `session_title` 事件；日志输出 `会话标题已生成（source=…）：…`，回退时另输出 `warn`。新建会话仍默认标题「新的协作会话」。

### 消息 Messages

| 方法 | 路径 | 说明 |
|------|------|------|
| GET | `/api/sessions/{id}/messages` | 消息列表（按 seq 升序） |
| POST | `/api/sessions/{id}/messages` | 新增消息 `{role, agent_id?, content, kind?, task_ref?, run_ref?, question?, assignment?, tools?, parent_ref?}` → 201 |
| POST | `/api/messages/{id}/answer` | 回答等待中的提问卡片：请求体 `{option_id?}` / `{custom_text?}` / `{skip?:true}` / `{expired?:true}` / `{answers?:[{question_id, selected_option_ids, custom_text?}]}`（也接受 `optionId` / `customText` / `questionId` / `option_ids` / `optionIds` / `selectedOptionIds`）→ 200 `{"ok":true}`；提问不存在或已处理（超时 / 重复提交）返回 `404`，空回答或 `answers` 校验失败返回 `400` |
| PATCH | `/api/messages/{id}` | 更新 `{content?, status?, kind?, question?, assignment?, tools?, parent_ref?}` |
| DELETE | `/api/messages/{id}` | 删除消息 → 204 |

**`POST /api/messages/{id}/answer` 应答规则**：

- 字段优先级：`expired > skip > answers > custom_text > option_id`；`expired:true` / `skip:true` 对旧单问题与多问题卡片均生效。
- `answers` 为多问题卡片的规范载荷，条目 `{question_id, selected_option_ids: string[], custom_text?: string}`（兼容 `questionId`、`option_ids`、`optionIds`、`selectedOptionIds`、`customText` 别名；规范输出字段为 `selected_option_ids`）；校验基于该消息已落库的 `question`：
  - 问题卡片必须为多问题结构（`questions` 数组非空）；
  - 每条答案的 `question_id` 必须是卡片中的题 id；
  - 卡片中**每一题**都必须有答案条目；
  - 所有 `selected_option_ids` 必须是该题已存在的选项 id；
  - 非 `multi_select` 的题最多选 1 个选项；
  - 每题至少要选一个选项或填写非空 `custom_text`。
- 校验失败返回 `400` 且**不唤醒**等待方（仍可重新提交）；提问不存在、已处理（超时 / 重复提交）或消息不是等待中的提问返回 `404`；空回答返回 `400`。
- 接受后编排器写入 `status` / `answers`（或旧字段 `selected_option_id` / `custom_text`），广播 `question_update`，并把逐题答案格式化后回填给模型（`AskUserQuestion` 的 `FunctionResponse` 或首轮确认方向）。

### 任务 Tasks

| 方法 | 路径 | 说明 |
|------|------|------|
| GET | `/api/sessions/{id}/tasks` | 任务清单（按 seq 升序） |
| POST | `/api/sessions/{id}/tasks` | 新增任务 `{title, description?, assignee_agent_id, seq?}` → 201 |
| PATCH | `/api/tasks/{id}` | 更新 `{title?, description?, assignee_agent_id?, status?, result?}` |
| DELETE | `/api/tasks/{id}` | 删除任务 → 204 |

### 文件 Files

| 方法 | 路径 | 说明 |
|------|------|------|
| GET | `/api/sessions/{id}/files` | 会话产出文件列表；支持 `?meta=1` / `?meta=true`（大小写不敏感）元数据模式：`content` 固定为空串，`size_bytes` / `path` / `language` / `summary` 等元数据与完整模式一致，其它值或缺失参数按完整模式返回 `content`；会话不存在返回 404 |
| POST | `/api/sessions/{id}/files` | 新增文件 `{task_id?, agent_id?, name, path, language?, size_bytes?, summary?, content}` → 201（`status` 固定为 `done`） |
| GET | `/api/files/{id}` | 文件详情（含 content） |
| PATCH | `/api/files/{id}` | 代码面板手动编辑保存 `{content, summary?}` → 返回 `{file, version}`（单事务校验并替换正文、更新大小、追加 `user` 版本；内容未变化 400，文件生成中 409，正文上限 500000 字符） |
| DELETE | `/api/files/{id}` | 删除文件 → 204 |
| GET | `/api/files/{id}/versions` | 文件版本列表（`FileVersionMeta[]`，按版本号倒序，不含正文） |
| GET | `/api/files/{id}/versions/{version}` | 指定版本完整内容（`FileVersion`，含 content；版本号不存在 404，`<=0` 返回 400） |
| POST | `/api/files/{id}/rollback` | 回滚到指定版本，请求体 `{"version": N}` → 返回 `{file, version}`（更新后的文件与新建的 rollback 版本记录） |
| POST | `/api/files/{id}/rename` | 重命名 / 移动工作区文件，请求体 `{"name?":"...","path?":"..."}`（至少提供一个非空值）→ 返回更新后的 `FileArtifact`；仅改 `name` / `path` / `language`，不改正文、`size_bytes` 与版本历史；详见下方说明 |

- **新增文件规则**：`POST /api/sessions/{id}/files` 对 `name` 与 `path` 做规范化与校验：`name` trim 后拒绝空串 / 控制字符 / 路径分隔符 / `.`、`..` / 盘符（含 `:`）；`path` trim、反斜杠转正斜杠并去除 `.` 与空段，拒绝空串 / 控制字符 / 绝对路径 / `..` 段 / Windows 盘符；非法输入返回 `400`（`bad_request`），同会话未删除文件占用同一路径返回 `409`（`文件路径已存在：<path>`）；`language` 缺省按 `name` 推断，`size_bytes` 始终由服务端按正文计算（忽略请求值），会话不存在返回 `404`。
- **重命名规则**：`name` 与 `path` 去首尾空白后至少一个非空，否则 400；仅提供 `name` 时保持原目录，仅提供 `path` 时 `name` 取路径末段，两者都提供时分别按各自规则校验并落库。路径与文件名经清洗校验（相对路径，拒绝空串 / 控制字符 / 绝对路径 / `..` 段 / Windows 盘符 / 路径分隔符出现在 name 中，`.` 与空段被去除）；`language` 按新文件名重新推断。同会话其它未删除文件占用新路径返回 `409`（`文件路径已存在：<path>`）；文件不存在或已软删除返回 `404`。重命名不追加新版本记录，既有版本历史保持原样。

- **元数据模式（懒加载）**：前端远端会话水合使用 `GET /api/sessions/{id}/files?meta=1` 仅拉取文件元数据（不读取正文），打开文件或导出前再调用 `GET /api/files/{id}` 获取完整正文。
- **版本记录**：文件创建（`source=api`）、模型生成完成（`model`）、`write_file` / `edit_file` 工具更新或创建（`tool`）、代码面板手动编辑保存（`user`）、中断回收（`recovery`）与回滚（`rollback`）时自动追加版本快照；流式增量（`streaming`）不逐块记录。回滚为非破坏性：恢复目标版本正文并追加新版本，历史版本保留。Diff 由前端基于两个版本正文计算（不提供独立 diff 接口）。删除文件/会话/项目时版本记录级联清理；旧库升级迁移 `0009_file_versions.sql` 会为既有非空文件补一条 `initial` 快照。
- **快照恢复版本**：恢复 checkpoint 也会追加 `source=restore` 的文件版本（记录 restore 来源与快照 id）；快照之后新增的文件被软删除时追加一条 `restore` 版本后写入 `deleted_at`，不物理删除文件行与历史版本（`GET /api/files/{id}/versions` 仍可查询）。

### 跨会话搜索 Search

| 方法 | 路径 | 说明 |
|------|------|------|
| GET | `/api/search?q=<关键词>&limit=<N>` | 跨会话搜索消息正文与未删除文件正文，返回 `SearchResponse`；`q` trim 后为空返回 400；`limit` 默认 10 并收敛到 `1..=50`（兼容数字或字符串形式，缺失 / 非数字按默认 10 处理）；受 `/api/*` 鉴权保护 |

- **匹配语义**：优先使用 FTS5 trigram 索引（迁移 `0021` 建表 / 触发器，迁移 `0023` 调整为仅终态行入索引：`streaming` 中的消息 / 文件进度更新不再反复重建整行索引，FTS 与 `LIKE` 两条路径均排除 `status='streaming'` 行；`messages_fts` / `file_artifacts_fts` 为外部内容表）对 `q` 做短语子串匹配（按字面量转义 FTS 引号 / 语法字符），`file_artifacts` 仍过滤 `deleted_at IS NULL`；查询去除首尾空白后长度不足 3 个字符或 FTS 不可用时回退参数化 `LIKE '%q%' ESCAPE '\'`（`%` / `_` / `\` 按字面量转义，ASCII 大小写不敏感）。消息命中按 `m.created_at DESC, m.seq DESC` 取前 `limit` 条，文件命中按 `f.created_at DESC, f.rowid DESC` 各取前 `limit` 条（消息与文件分别受 `limit` 限制）。
- **命中片段**：`snippet` 保留命中词原始大小写，取命中位置前后各最多 60 个字符，换行 / 回车 / 制表符折叠为空格并在截断处追加 `…`；返回项内含所属会话 `session_id` 与 `session_title`。

### 会话附件 Attachments（会话级）

| 方法 | 路径 | 说明 |
|------|------|------|
| POST | `/api/sessions/{id}/attachments` | 上传单个附件（`multipart/form-data`，文件字段名 `file`）→ 201 `AttachmentMeta`（`id/session_id/message_id/filename/mime/size_bytes/materialized_path/created_at`，不含字节） |
| GET | `/api/sessions/{id}/attachments` | 会话附件元数据列表（按上传时间升序，不含字节；会话不存在 404） |
| GET | `/api/sessions/{id}/attachments/{aid}/download` | 下载附件原始字节：`Content-Type` 为存储 MIME（危险 MIME 降级 `application/octet-stream`），`Content-Disposition: attachment; filename="<ASCII 回退>"; filename*=UTF-8''<编码>`，附 `Content-Security-Policy: sandbox; default-src 'none'`、`X-Content-Type-Options: nosniff`、`Cache-Control: no-store` |
| DELETE | `/api/sessions/{id}/attachments/{aid}` | 删除附件记录；仅当工作区物化文件仍是上传原样（版本 1 且 `source=upload`、正文一致）时一并移除，已被编辑的文件与版本历史保留 → 204 |

- **存储与物化**：字节存 SQLite `attachments.content`（BLOB，迁移 `0013_attachments.sql`），不按用户文件名落宿主机路径；文件名经清洗（剥离 `/`、`\`、`..` 与目录段、控制字符 / 危险字符替换 `_`、裁剪到 80 字符并保留扩展名）。文本类附件（文本 MIME 或常见文本扩展名、合法 UTF-8、无 NUL、≤500000 字符）在同一数据库事务内物化为工作区文件 `uploads/<安全唯一文件名>`（重名追加 `-2`、`-3`，写入 `file_artifacts` 与 `source=upload` 版本快照，可由 `list_files` / `read_file` / `run_command`、代码面板与沙箱 `/workspace` 使用）。
- **DOCX / PDF 文本抽取**：非文本类附件中，`.docx`（或 DOCX MIME）读取 `word/document.xml` 剥离标签、段落 / 表格行换行并解码 XML 实体（读取上限 8 MiB）；`.pdf`（或 `application/pdf`）用 `pdf-extract` 抽取文本层。抽取结果 trim 后非空且不超过 500000 字符时（超长截断到 500000 字符），以工作区文件 `uploads/<原附件名>.extracted.txt` 物化（重名同样追加 `-2`、`-3`；摘要为「上传附件文本抽取：<原文件名>」，版本来源仍为 `upload`），`materialized_path` 指向该路径；解析失败或 panic 仅记录告警并按二进制附件处理（不阻塞上传）。扫描版 / 纯图片 PDF 没有文本层，抽取为空，保持仅二进制存储。
- **删除回收**：删除附件时仅移除仍保持上传原样（版本 1 且 `source=upload`、正文与物化 / 抽取文本一致）的工作区文件（含 `.extracted.txt`）；已被模型 / 用户重命名或原位编辑的文件及其版本历史保留。二进制 / 图片仅保存附件与下载能力，`materialized_path` 为 `null`。
- **限制与错误码**：空文件 400 `bad_request`；单文件超过 `ATTACHMENT_MAX_BYTES`（默认 10 MiB；设为 `0` 表示不限制，受上传请求体硬上限 256 MiB 约束）或会话总大小超过 `ATTACHMENT_MAX_TOTAL_BYTES`（默认 50 MiB）返回 413 `payload_too_large`；PDF / DOCX 抽取在 blocking 线程池异步执行并限制 10 秒超时、PDF 输入上限 32 MiB，超时 / 超限仅告警并保持二进制存储；会话附件数量达到 `ATTACHMENT_MAX_PER_SESSION`（默认 20）返回 400 `attachment_limit_exceeded`；缺少文件字段 400；会话 / 附件不存在或跨会话访问返回 404；校验失败不残留附件记录 / 工作区文件；所有接口受 `API_TOKEN` 鉴权保护（下载不在公开白名单）。上传与删除按数据库写锁串行化，避免并发超卖。
- **消息关联与运行上下文**：发送消息时把附件 id 随运行提交——AG-UI `RunAgentInput.forwardedProps.attachmentIds`（兼容 `attachment_ids` / `attachments: [{id}]`）或旧版 `POST /api/sessions/{id}/stream` 的 `{"prompt":"...","attachment_ids":["att_..."]}`。运行启动时校验附件属于该会话且尚未绑定（否则以 `error` 事件收尾，不创建用户消息），随后绑定到本轮新建的 `user` 消息并内嵌到 `GET /api/sessions/{id}/messages` 的 `message.attachments` 数组；同一附件不可重复绑定到其它消息。真实模型首轮（任务规划 / 澄清 / 规划前与阶段生成 / 交付文件）与多轮追问的提示词都会注入 `【用户上传的附件】` 清单（文件名、MIME、字节数、工作区路径；二进制标记“仅作为附件存储”），追问历史中的用户消息也会附上各轮附件文件名。
- **危险 MIME**：HTML / SVG / XML / JS 等仍可上传保存为数据，但下载强制 `application/octet-stream` + `attachment` + CSP `sandbox`，浏览器不会内联渲染或执行。

### 工作区快照 Checkpoints（会话级）

| 方法 | 路径 | 说明 |
|------|------|------|
| GET | `/api/sessions/{id}/checkpoints` | 快照列表（最新在前，`WorkspaceCheckpoint[]`：`id/session_id/kind/reason/file_count/total_bytes/created_at`；`kind=manual` 手动 / `auto` 自动） |
| POST | `/api/sessions/{id}/checkpoints` | 创建手动快照，请求体可选 `{"reason":"..."}`（空 / 缺省为「手动快照」）→ 201 `WorkspaceCheckpoint` |
| GET | `/api/sessions/{id}/checkpoints/{cid}` | 快照详情与文件清单（`CheckpointDetail`：元数据 + `files[]` 含 `path/name/language/summary/size_bytes/content/agent_id/task_id/status/created_at`；不存在或不属于该会话返回 404） |
| POST | `/api/sessions/{id}/checkpoints/{cid}/restore` | 恢复整个工作区，请求体可选 `{"prune_extra": true}`（默认 `true`）；会话有活动运行或文件正在生成返回 409；不存在 / 跨会话返回 404 |
| DELETE | `/api/sessions/{id}/checkpoints/{cid}` | 删除快照（文件明细级联删除，不影响当前工作区）→ 204 |

**恢复语义**：快照内文件缺失则新建（新 `fil_*` 并追加 `restore` 版本），内容或元信息变化则更新并追加 `restore` 版本，完全一致则保持 `unchanged`；`prune_extra=true`（默认）时快照之后新增的文件被软删除（写入 `deleted_at` 并从文件列表隐藏，版本历史保留），`false` 时保留。响应 `RestoreCheckpointResponse` 返回 `checkpoint`、`restored`（恢复后的快照内文件完整对象）、分类路径 `created/updated/unchanged/deleted`、`affected[{path,action,file_id}]` 与 `prune_extra`。

**自动快照与上限**：每轮协作 `execute_run` 开始前自动创建 `kind=auto`、`reason="协作开始前自动快照"` 的快照；每个会话最多保留最近 20 个自动快照（超出淘汰最旧自动），快照总数最多 50 个（超出按最旧优先淘汰）。创建 / 恢复 / 删除均受 `/api` 统一鉴权、限流与状态隔离约束。

### Agent 写文件前审批与命令执行审批（会话级策略）

| 方法 | 路径 | 说明 |
|------|------|------|
| GET | `/api/sessions/{id}/write-policy` | 读取会话写文件审批策略 → `{"session_id","policy":"auto"\|"ask"}`；未配置默认 `auto` |
| PUT | `/api/sessions/{id}/write-policy` | 更新策略 `{"policy":"auto"\|"ask"}`；非法值 400；其它会话保持独立 |
| GET/PUT | `/api/sessions/{id}/exec-policy` | 会话命令执行审批策略（`auto`\|`ask`，默认 `auto`，迁移 `0019`）；读写契约见上方「会话 Sessions」表 |
| GET | `/api/approvals?status=&limit=` | 跨会话审批审计记录（`limit` 默认 50，收敛到 1..=200；可按 `status=pending\|approved\|rejected\|expired\|cancelled` 过滤；供设置页「写文件 / 命令执行审批记录」面板使用；包含写文件与命令执行记录） |
| GET | `/api/sessions/{id}/approvals?status=` | 会话审批记录（最新在前，可按 `status=pending\|approved\|rejected\|expired\|cancelled` 过滤；用于审计与刷新恢复） |
| GET | `/api/approvals/{id}` | 单条审批记录 |
| POST | `/api/approvals/{id}` | 提交决定 `{"decision":"approve"\|"reject","reason"?}`（也接受 `approved`/`rejected`）→ 返回更新后的 `WriteApproval`；记录非 `pending`、重复提交或等待已失效返回 409；非法 decision 400；不存在 404 |

- **写文件策略语义**：`auto`（默认，保持历史行为）写文件直接应用；`ask` 下模型通过 `write_file` / `edit_file` 写文件前，编排器校验入参并计算新内容，生成 old/new 统一 diff（`--- a/path` / `+++ b/path` + hunk），先落库 `status=pending` 的审批记录（`message_id` / `tool_id` / `tool_name` / `agent_id` / `path` / `change_type=create|update` / `old_content` / `new_content` / `diff` / `requested_at`），把工具卡片状态置为 `awaiting_approval` 并携带 `approval_id`，广播 `write_approval_update` 后挂起工具执行；覆盖首轮角色工具循环、修复复检轮、多轮追问主控与 `dispatch_agent` 分派子 Agent 的全部写文件调用。
- **命令执行策略语义**：`auto`（默认）下 `run_command` 直接按原有沙箱流程执行且不产生审批记录；`ask` 下模型调用 `run_command` 前先按终端白名单校验命令（非法命令直接返回 `ok=false`「命令被拒绝：…」，不产生审批请求），再落库 `status=pending` 的审批记录并挂起：`tool_name="run_command"`、`path="command"`、`change_type="command"`、`old_content=""`、`new_content=<规范化命令>`、`diff="执行命令：<command>"`，工具卡片同样置为 `awaiting_approval` 并携带 `approval_id`（复用 `write_approval_update` 事件与审批决定接口）。覆盖首轮角色工具循环、修复复检轮、多轮追问主控与 `dispatch_agent` 分派子 Agent 的全部 `run_command` 调用；用户主动发起的 `/run`、`/terminal` 接口不受该策略影响。审批记录 `WriteApproval.change_type` 因此取值为 `create | update | command`。
- **决定与收束**：写文件批准后真正落库并追加 `tool` 版本；命令批准后调用原有 `run_command` 分发（保留白名单、后台任务闸门、沙箱与模拟运行行为），继续 Agent 循环。拒绝写文件不写文件 / 拒绝命令不执行命令，返回 `ok=false` 与拒绝原因给模型继续；等待超过 `WRITE_APPROVAL_TIMEOUT_MS`（默认 300000）自动置 `expired` 并跳过写入 / 执行，返回超时原因给模型；会话中断 / 服务关闭 / 启动恢复会把挂起审批收束为 `cancelled` 并清理进程内等待注册表（无残留等待项）；取消时命令审批同样结束工具循环。每次状态变化广播 `write_approval_update`（`approval` 为完整记录），断线重连重放事件不会重复执行写操作 / 命令。审批记录记录 `decided_by`（用户提交为 `user`，超时 / 取消 / 恢复清理为 `system`）与 `decided_at` 供审计。
- **限制**：ask 拦截工具写文件路径；模型未调用工具时由 `ensure_planned_deliverables` 触发的单文件生成回退（`stream_file`）在 ask 模式下会被跳过并发出 warning，不绕过审批落库；演示编排内置文件生成不经过审批。软删除文件对单文件读取 / 保存 / 回滚返回 404，历史版本接口仍保留查询。

### 过程步骤 Steps

| 方法 | 路径 | 说明 |
|------|------|------|
| GET | `/api/sessions/{id}/steps` | 五步协作过程（按 seq 升序） |
| DELETE | `/api/steps/{id}` | 删除步骤 → 204 |

### 运行与终端 Sandbox

| 方法 | 路径 | 说明 |
|------|------|------|
| GET | `/api/sessions/{id}/runs` | 运行历史（`RunRecord[]`，按 `created_at` 升序） |
| POST | `/api/sessions/{id}/run` | 在会话容器内运行产物：请求体 `{"file_id?","command?"}`，命令与终端共用白名单校验（拒绝返回 400），响应 `text/event-stream`，帧为 AG-UI `CUSTOM`：`run_started` → `run_output` × N → `run_finished` |
| POST | `/api/sessions/{id}/terminal` | 在会话容器内执行一条终端命令：请求体 `{"command"}`，响应 `text/event-stream`，帧为 `terminal_output` × N → `terminal_done` |

- **目标文件**：`file_id` 省略时取会话下第一个 `language=rust` 的产物，否则取最后一个产物；会话没有产物返回 `400`，`file_id` 不存在返回 `404`。
- **默认命令**：`command` 省略时按文件类型推导，命令使用产物在容器 `/workspace` 下的完整相对路径（与写入路径一致，例如 `docs/调研报告.md`、`scripts/sales_stats.py`）——`.py` → `python3 '<path>'`；`.js` / `.mjs` / `.cjs` → `node '<path>'`；`.rs` → `rustc --crate-type bin -o /tmp/app '<path>' && /tmp/app`；`.md` → `wc -l '<path>' && head -n 20 '<path>'`；`.json` → `cat '<path>' | head -n 40`；其他 → `ls -la && head -n 30 '<path>'`。命令超过 400 字符返回 `400`。
- **默认镜像与执行方式**：`SANDBOX_IMAGE` 默认 `rust:1-bookworm`（官方 Rust 镜像，自带 `python3`、`rustc`、`cargo`）；会话首条用户消息命中前端关键词（`前端 / react / vue / 页面 / 界面 / 组件 / node / javascript / typescript / html / css` 等）时改选 `SANDBOX_IMAGE_NODE`（默认 `node:24-bookworm`），Node 镜像不可用时回退默认镜像；容器内命令以非登录 shell（`sh -c`）执行，保留镜像 ENV 的 PATH。
- **容器隔离**：每个会话一个容器（`atoms-sbx-<session_id 字母数字>`），把会话全部文本产物按原始相对路径（保留中文与空格文件名，剔除 `..` 等路径穿越）写入宿主机目录（`SANDBOX_WORKDIR/<session_id>`）并挂载到容器 `/workspace`，以 `--memory`、`--cpus`、`--pids-limit 256`、`--cap-drop=ALL`（仅保留 `DAC_OVERRIDE` / `FOWNER`）、`--security-opt=no-new-privileges` 运行 `sleep infinity`；默认 `SANDBOX_READ_ONLY_ROOT=true` 时追加 `--read-only`、`--tmpfs /tmp:rw,size=<SANDBOX_TMPFS_SIZE>,mode=1777`、`HOME=/tmp`、`CARGO_HOME=/tmp/cargo`；默认加 `--network none` 禁网，`SANDBOX_NETWORK_ENABLED=true` 时改用运行时默认网络（可出站请求、不发布入站端口），配置 `SANDBOX_PREVIEW_NETWORK` 时使用指定网络；真实运行时命令执行前按 `SANDBOX_DISK_LIMIT_MB` 检查工作区体积；容器带 `atoms.hardened` / `atoms.image` / `atoms.network` / `atoms.npm_cache` / `atoms.proxy_cleared` / `atoms.workdir` 标签，配置变化时自动重建，不存在或已停止时自动创建。
- **运行时回退**：`SANDBOX_RUNTIME=auto` 优先 `podman`、回退 `docker`；`SANDBOX_ENABLED=false`、`SANDBOX_RUNTIME=none` 或启动时两者都不可用时使用「模拟运行」（`runtime="simulated"`），事件序列与 SSE 帧保持一致。一旦启用真实运行时，镜像缺失、容器准备 / 启动或执行失败会显式失败：`/run` 正常发送 `run_started` / `run_output` / `run_finished`，落库 `status="failed"` 与非零退出码并保留错误说明；`/terminal` 输出错误说明并以非零 `exitCode` 结束；`run_command` 返回 `ok=false` 与失败原因，不会静默回退模拟成功。
- **终端 / 运行校验**：命令不能为空、最多 400 字符；`/run`、`/terminal` 与 `run_command` 工具共用 `validate_terminal_command`。按 shell 语义解析组合命令（`;` / `&&` / `||` / `|` / `&` 后台 / 换行分段，引号与反斜杠转义内的分隔符属于参数，`2>&1` / `&>` 重定向不拆分，支持 `VAR=value` 前缀），每段首词需在允许列表内（`ls/cat/pwd/echo/whoami/id/uname/head/tail/wc/grep/sed/find/env/date/tree/file/stat/df/du/free/ps/which/rustc/cargo/node/npm/pnpm/npx/python/python3/go/sqlite3/git/jq/diff/cmp/sort/uniq/cut/tr/tee/nl/seq/basename/dirname/realpath/readlink/printf/touch/mkdir/patch/gcc/g++/clang/javac/java/true/false`，**不含 `sh`/`bash` 等 shell 解释器、`cp`/`mv` 与 `make`**）；`env` 会递归校验嵌套命令，默认 Rust 产物 `/tmp/app` 仅允许在同一条命令中紧跟 `rustc -o /tmp/app` 构建后执行，不接受其他相对 / 绝对可执行路径；包含 `rm -rf /`、`mkfs`、`dd if=`、`shutdown`、`reboot`、`sudo ` 等危险模式、`$(...)` / 反引号 / 进程替换、`find -exec` / `-delete`、`sed` 的 `e` 执行命令 / `-f` 脚本文件或 `LD_PRELOAD` / `NODE_OPTIONS` / `BASH_ENV` / `RUSTC_WRAPPER` / `PYTHONPATH` / `GIT_EXTERNAL_DIFF` 等危险环境变量直接返回 `400 {"error":{"code":"bad_request","message":"..."}}`。白名单是「首词级过滤 + 危险模式黑名单 + 替换 / 嵌套拦截 + 容器隔离（默认 `--network none`，可选 `SANDBOX_NETWORK_ENABLED=true` 使用默认网络；`--pids-limit`/`--memory`/`--cpus`）」的多层防护，单用户演示期可接受；面向多人共享环境时应改为命令模板白名单。注意：允许的解释器（`python3` / `node` / `npx` / `sqlite3` / `cargo` 等）本就可执行任意脚本或内联代码（模型也能先写脚本文件再运行），该白名单不是强隔离边界，不可信执行环境必须依赖容器隔离与只读根 / 无网络 / 资源限制。
- **超时**：单条命令超过 `SANDBOX_TIMEOUT_MS`（默认 20000 ms）会被终止（`kill` 后再 `wait` 回收子进程），输出追加超时说明，退出码 `124`。
- **并发上限与退出拒绝**：`/run`、`/terminal`、`/preview` 构建与 Agent `run_command` 共享沙箱后台任务计数，达到 `MAX_CONCURRENT_SANDBOX_TASKS`（默认 0 不限）时返回 429 `too_many_requests`「沙箱后台任务数已达上限，请稍后重试」（预览拒绝不残留 `building` 占位；`run_command` 返回 `ok=false`）；服务优雅退出期间优先返回 503 `unavailable`「服务正在关闭，无法启动新的运行 / 终端命令 / 预览构建」。同会话的预览构建、运行、终端与 `run_command` 由会话级互斥锁串行执行，删除 / 清理在忙碌时返回 409。
- **SSE 帧格式**：与 AG-UI 端点一致，单行 `data: {"type":"CUSTOM","name":"<事件名>","value":{...}}\n\n`（不带 `event:` 行），前端可直接用 `AgUiDecoder` 解码；每 15 秒 keep-alive。
- **落库与回收**：每次运行写入 `run_records`（迁移 `0006_run_records.sql`），开始时 `status=running`，结束后更新为 `success`/`failed`、完整输出、退出码与 `finished_at`；删除会话/项目时级联清理并回收容器。服务启动时把残留 `running` 运行记录标记为 `failed`（保留已有 `exit_code` / `finished_at`，缺失时分别补 130 / 当前时间），优雅退出时取消活跃协作、关闭后台任务闸门并等待在途后台任务（超时回收残留 running 记录，30 秒看门狗强制退出）。

`run_started` / `run_finished` 的 `value`：`{"run": RunRecord}`；`run_output`：`{"runId","stream":"stdout"|"stderr","delta"}`；`terminal_output`：`{"sessionId","stream","delta"}`；`terminal_done`：`{"sessionId","command","exitCode","runtime"}`。

### 应用预览 Preview（路线 A 静态托管）

| 方法 | 路径 | 说明 |
|------|------|------|
| GET | `/api/sessions/{id}/preview` | 读取预览状态（`PreviewStatus`）：`status=idle\|building\|ready\|failed`，`kind=react\|static`，`entry`、`out_dir`、`log`、`error`、`runtime`、`updated_at` |
| POST | `/api/sessions/{id}/preview` | 异步启动预览构建：原子占位 `building` 后立即返回 `200` + `status=building`，后台任务完成后通过 GET 查询到 `ready` / `failed`；并发构建返回 `409`；达到 `MAX_CONCURRENT_SANDBOX_TASKS` 返回 429（不残留 `building` 占位），服务退出期间返回 503 |
| DELETE | `/api/sessions/{id}/preview` | 清理预览产物与状态 → `204`（不删除会话文件与容器；构建进行中返回 `409`） |
| GET | `/api/sessions/{id}/preview/` | 预览入口（iframe 地址）；静态入口非根 `index.html` 时 `302` 重定向到 `entry` |
| GET | `/api/sessions/{id}/preview/{*path}` | 托管构建后的静态资源（`Cache-Control: no-store`、`X-Content-Type-Options: nosniff`、单文件上限 64 MiB：请求开始时超限返回 413，流式传输中途超限中断响应流、SPA 无扩展名路由回退入口 HTML、缺失资源 404、拒绝 `..` / 反斜杠路径穿越） |

- **产物识别（`src/preview.rs`）**：优先检测完整前端项目——存在带非空 `scripts.build` 的 `package.json` 且同目录有 `index.html`（支持根目录或子目录项目）；否则存在 `.tsx` / `.jsx`（或含 React 标记的 `.js` / `.ts`）时按 React 单组件模板处理，优先选择 `App.tsx` / `App.jsx` 且含 `export default` 的文件；否则存在 `.html` 时按静态站点处理（优先 `index.html`，其次路径字典序首个 HTML）；都没有则返回 `failed` 并提示需要带 build 脚本的项目、`.tsx` / `.jsx` 组件或 `.html` 页面。
- **完整前端项目构建**：把会话文件按相对路径复制到 `<SANDBOX_WORKDIR>/<session>/.preview/app`（若同时存在 `.tmp` 文件与 `.tmp/*` 子路径，跳过冲突文件），在 `package.json` 所在目录执行 `npm install`（`--no-audit --no-fund --prefer-offline --loglevel=error --fetch-retries=1 --fetch-retry-mintimeout=500 --fetch-retry-maxtimeout=2000 --fetch-timeout=20000`）与 `npm run build`；若 `npm run build` 失败（如生成项目把测试文件纳入 `tsc --noEmit`）且检测到 Vite 依赖 / `vite.config.*`，自动回退执行 `./node_modules/.bin/vite build`（跳过类型检查），两次日志均保留；构建后检查 `dist` / `build` / `out` 下的 `index.html`，并将输出目录（相对 `.preview/`）记录到 `PreviewStatus.out_dir`。
- **React 模板构建**：内置 Vite 5 + React 18 模板（`package.json`、`vite.config.ts` 使用 `base: './'` 与 `outDir: 'dist'`、`index.html`、`src/main.tsx`、`src/index.css`、`src/App.tsx` 壳），组件写入 `src/GeneratedApp.tsx`（无 `export default` 时自动识别 PascalCase 组件并补默认导出，缺失的相对 CSS 导入补空文件）。工程写入宿主机 `<SANDBOX_WORKDIR>/<session>/.preview/app`，在会话容器内执行 `cd /workspace/.preview/app && npm install`（同上参数）`&& npm run build`，产物为 `.preview/app/dist`。
- **会话级 npm 缓存**：宿主机 `SANDBOX_NPM_CACHE_DIR`（默认 `data/npm-cache`，相对路径按后端工作目录解析为绝对路径）按会话创建 `<根目录>/<session_id>`，以 `-v <dir>:/npm-cache --env NPM_CONFIG_CACHE=/npm-cache` 挂载到沙箱容器；配合 `--prefer-offline` 加速同会话重建并避免跨会话污染；留空禁用缓存挂载。缓存路径记入容器标签 `atoms.npm_cache`，配置变化时容器自动重建。
- **预览场景网络**：React 构建会通过 `ensure_preview_container` 启用网络以便 `npm install` 拉取依赖，不受全局 `SANDBOX_NETWORK_ENABLED=false` 限制；`SANDBOX_PREVIEW_NETWORK` 留空时使用运行时默认网络（容器标签 `atoms.network=default`），设置后使用指定 `--network` 值（如 `none` 或预创建的专用网络名，标签 `net:<name>`）；`SANDBOX_NPM_IGNORE_SCRIPTS` 默认 `true`，为 `npm install` 追加 `--ignore-scripts` 禁用依赖生命周期脚本；设为 `false` 放开；容器创建时显式传入 `--env HTTP_PROXY= --env HTTPS_PROXY= --env ALL_PROXY=`（及小写）清空 Podman / 系统注入的代理变量，并以 `atoms.proxy_cleared=1` 标签让未清代理的旧容器自动重建；后续普通运行 / 终端再次使用该容器时若与全局网络配置不一致会自动重建回 `--network none`。构建超时 240 秒，`kill_on_drop` 回收子进程，日志保留末尾 6000 字符；超时错误会附带已产生的部分构建输出，构建结果写入后端日志（失败为 warn）。
- **静态 HTML 预览**：会话文件复制到 `<session>/.preview/static`（保留相对路径并剔除路径穿越），不依赖容器，模拟运行时也可用。
- **缓存与状态**：重新构建会清理 `static/`、`app/dist`、`app/src` 与模板文件，但保留 `app/node_modules` 复用 npm 缓存（实测首次约 86~96 秒，二次含容器重建约 13 秒、构建本身约 1~2 秒）；最终状态写入 `.preview/preview.json`，服务重启后 `GET` 回退读取磁盘状态（`building` 降级为 `idle`，产物缺失时 `ready` 降级为 `failed`）。
- **模拟运行时**：检测到 React 组件但运行时为 `simulated` 时返回 `failed`，错误说明无法执行 `npm install / vite build` 并提示启用 Podman / Docker 或提供静态 HTML 产物。

### 流式协作 SSE

| 方法 | 路径 | 说明 |
|------|------|------|
| POST | `/api/sessions/{id}/stream` | 请求体 `{"prompt":"...", "attachment_ids"?: ["att_..."]}`，响应 `text/event-stream`（旧版内部事件协议，兼容保留） |
| GET | `/api/sessions/{id}/stream?prompt=...` | 同上，便于 `EventSource` / `curl -N` 直接订阅 |
| POST | `/api/ag-ui/sessions/{id}/stream` | **AG-UI 1.0 协议端点**：请求体为 `RunAgentInput`（可用 `forwardedProps.attachmentIds` 携带本轮附件 id），响应为标准 AG-UI SSE 事件流 |

- 会话 `status=running` 时再次调用返回 `409 conflict`；达到 `MAX_ACTIVE_RUNS`（默认 0 不限）全局活跃会话上限时，新会话启动返回 `429 too_many_requests`「当前活跃协作会话数已达上限，请稍后重试」（同会话 409 优先）；服务优雅退出期间返回 `503 unavailable`「服务正在关闭，无法启动新的协作运行」（优先于并发上限）。AG-UI 与旧版 SSE 启动端点共用同一映射。
- 响应帧格式：`event: <事件名>\ndata: <JSON>\n\n`，每 15 秒发送一次 keep-alive 注释帧。
- 同一次调用中，`prompt` 会被保存为一条 `user` 消息，随后由主控编排写入其余消息、任务、步骤与文件。

#### 两种编排模式

| 模式 | 触发条件 | 文本来源 |
|------|----------|----------|
| 演示编排（默认） | `LLM_ENABLED=false`，或为 `true` 但缺少 `LLM_API_KEY` / 客户端构建失败 | `src/mock.rs` 按用户输入动态生成各阶段文案（不发起外部请求） |
| 真实模型 | `LLM_ENABLED=true` + `LLM_API_KEY`（可选 `LLM_BASE_URL` / `LLM_MODEL` / `LLM_MODEL_LEAD` / `LLM_MODEL_RESEARCH` / `LLM_MODEL_WRITER` / `LLM_MODEL_CODER` / `LLM_MODEL_REVIEWER` / `LLM_PROVIDER_NAME`） | adk-rust `OpenAICompatible` 客户端流式调用 `{LLM_BASE_URL}/chat/completions`；任务计划（4 个任务及交付文件路径，如按需求生成 `.py` / `.rs` 等）与各产物文件正文也由模型生成（首轮各角色通过会话工具写入交付文件；模型未写出时回退 `src/planner.rs` 的单文件生成与占位内容），计划解析失败回退演示计划、单个文件生成失败回退占位内容并发送 `warning`；各角色模型名按 `LLM_MODEL_<ROLE>` 覆盖，留空 / 未设置回退 `LLM_MODEL`（任务规划与会话标题使用 `LLM_MODEL`；澄清 / 评审后决策 / 汇总 / 追问主控 / 对话摘要使用 `LLM_MODEL_LEAD`；首轮各阶段、交付文件生成、修复复检与角色历史摘要使用对应角色模型）；启用项目规范时各角色系统提示词追加 `【项目规范】` 段；真实模型调用返回 `usage_metadata` 时记录用量（见「模型用量统计」） |

交互式提问与多轮追问：首轮编排发布 `kind=question` 卡片后按消息 id 等待 `POST /api/messages/{id}/answer`（最长 60 秒；`DEMO_DELAY_MS=0` 的全速演示 / 测试模式自动按默认选项继续），回答后广播 `question_update`（`status: answered / skipped / expired`）；演示模式保留首轮与评审后两张固定单问题模板卡片（第一张方向写入规划提示词，第二张选择 `opt_note` / `opt_ship` 时跳过修复复检轮）。真实模型模式改用主控按需调用 `AskUserQuestion`（1–4 题多问题卡片，支持多选与自定义；规划前澄清与评审后决策工具循环只声明 `AskUserQuestion`，每次工具循环最多 2 次、评审后决策循环最多 1 次，信息明确时不提问、不产生卡片），评审后在内部工具循环中解析 `{"action":"fix"|"skip","note":"..."}` 决策 JSON 决定是否修复复检（不创建可见消息、不流式输出，仅按需发布的提问卡片可见；非法 JSON 或调用失败发 `warning` 并按 `fix` 默认继续）。会话已有用户消息时，新的流式请求进入多轮追问：主控结合历史对话（含提问卡片问答摘要）、已产出文件与任务上下文回复（不重跑提问 / 拆解），真实模型模式可调用 6 个会话工具 + `dispatch_agent`（每次追问最多 3 次分派）+ `AskUserQuestion`（每次工具循环最多 2 次），演示模式按关键词路由（`coder → reviewer → research → writer`）命中时走任务 + 指派卡片 + 子 Agent 嵌套消息 + 主控汇总流程，未命中直接回复。

真实模型工具调用（`src/agent_tools.rs`、`src/ask_user.rs`、`src/agent_history.rs`）：子 Agent 请求仅声明 `list_files` / `search_files` / `read_file` / `write_file` / `edit_file` / `run_command` 六个会话工具；主控追问声明 8 个工具（6 会话 + `dispatch_agent` + `AskUserQuestion`）；规划前澄清与评审后决策只声明 `AskUserQuestion`。工具执行受本次请求声明的工具集约束：未声明的工具调用不执行、不生成工具卡片，只返回错误 `FunctionResponse`；已声明工具（如 `dispatch_agent` / 会话工具）参数非法时仍可能生成一张 `error` 状态的工具卡片（不建任务 / 不发指派卡片）。工具循环最多 256 轮模型调用 / 256 次工具调用；达到上限会发送 `warning`（`工具调用已终止：…`）并在消息末尾追加引用块说明终止原因，随后正常发出 `message_end` 与后续终止事件；模型返回 `FunctionCall` 时逐个执行并广播真实 `tool_update`（`running → done / error`，含入参、输出与起止时间），`write_file` 落库并推送 `file_created` / `file_update` / `editor_open`，`run_command` 复用终端白名单在会话沙箱容器执行并回传输出与退出码（与运行 / 终端 / 预览共享沙箱后台任务闸门与 `MAX_CONCURRENT_SANDBOX_TASKS` 上限，超限或服务退出时返回 `ok=false`）；`dispatch_agent` 建任务 + 指派卡片 + 嵌套子 Agent 消息并把结果以 `FunctionResponse` 回填主控；`AskUserQuestion` 发布多问题提问卡片并按题回填答案（不渲染工具卡片）；各角色模型请求注入自身历史工作轨迹（≤4000 字、最近 6 个任务，子 Agent 互不可见）。首轮调研 / 写作 / 编码 / 评审阶段也通过该工具循环写入交付文件（任务计划每个任务支持 1–5 个 `deliverables`，兼容旧单文件 `deliverable`；模型未写出时回退单文件生成与占位内容）；修复复检轮提示词附带工作区文件清单并把修改写回产物，复检轮同样声明会话工具。

**追问分派事件与顺序（`dispatch_agent` 或演示模式关键词命中）**：

- 发生分派时依次产生 `message_start(主控工作消息)`（叙述文本与工具卡片，含 `dispatch_agent` 卡片）→ `task_update`（新任务 `in_progress`）→ `message_start(kind=assignment)` + `assignment_update(pending → accepted)` → 子 Agent 嵌套消息 `message_start`（`parent_ref` 指向指派卡片）/ `tool_update` / 文件事件 → `task_update(done)` + `assignment_update(done)` → 主控汇总消息 `message_start(kind=normal)`（**在最后一个分派完成后新建**，保证 `seq` 排在子 Agent 消息之后）→ `session_done`。
- 演示模式关键词命中时先发 `kind=dispatch` 主控分派说明，再按上述任务 / 指派卡片 / 子 Agent 嵌套消息执行，最后新建主控汇总消息；未命中时为单条主控回复。
- 追问分派不创建 `process_steps`；取消分派时子 Agent 消息与分派汇总消息以 `error` 收尾（不遗留 `streaming`）、任务回落 `pending`（`result = "已取消"`）并广播 `task_update`、指派卡片标记 `cancelled` 并广播 `assignment_update`（不会标记为 `done`）。
- 分派失败（非法角色、缺少参数、超过 3 次）向模型返回 `ok:false` 的 `FunctionResponse`，不建任务、不发指派卡片；主控追问请求已声明 `dispatch_agent`，这类已声明工具的非法调用仍可能生成一张 `error` 状态的工具卡片，而未声明的调用（如子 Agent / 澄清阶段越权调用 `dispatch_agent`）不生成工具卡片。子 Agent 模型调用失败发送 `warning` 并回退演示文案，仍收尾任务并回填结果。

真实模型模式的任务计划与产物（`src/planner.rs`）：主控模型输出 4 个任务及交付文件路径（JSON），`parse_plans` 按固定角色顺序归一化并对路径做去除 `..` / 非法字符清洗；首轮各角色通过会话工具（`write_file` / `edit_file` / `run_command` 等）写入交付文件，模型未写出计划文件时回退 `generate_deliverable_content`（注入该角色历史轨迹，代码文件剥离外层代码块围栏）生成单文件与占位内容；工具调用目标与 `python3 -m py_compile '<path>'` / `node --check '<path>'` 等检查命令随计划替换。计划解析失败回退演示计划、文件生成失败写入对应语言注释的占位内容，均发送非终止 `warning`。

两种模式的编排流程、事件与落库一致。真实模型模式下某个阶段调用失败时，会发送**非终止**的 `warning` 事件（`CUSTOM name="warning"`）并在该阶段回退为演示文案，整轮协作继续完成；只有致命错误才发送终止性的 `error` 事件（`RUN_ERROR`），并先把会话状态从 `running` 回收为 `idle`、进行中的任务/步骤回落为 `pending`、流式消息标记为 `error`、流式文件归位为 `done`。`warning` 由前端以非阻塞 toast 轻提示展示，不改变会话状态。请求示例：

```bash
# 默认：演示编排
LLM_ENABLED=false cargo run

# 真实模型（任意 OpenAI 兼容服务）
LLM_ENABLED=true LLM_API_KEY=sk-xxx LLM_BASE_URL=https://api.openai.com/v1 LLM_MODEL=gpt-4o-mini cargo run
```

#### SSE 事件

| `event` | data 示例 |
|---------|-----------|
| `session_status` | `{"type":"session_status","session_id":"ses_x","status":"running"}` |
| `session_title` | `{"type":"session_title","session_id":"ses_x","title":"Rust React 多智能体协作工","source":"fallback"}`（仅会话首条用户消息时下发；`source` 为 `message` \| `llm` \| `fallback`） |
| `message_start` | `{"type":"message_start","message":{...Message}}` |
| `message_delta` | `{"type":"message_delta","message_id":"msg_x","delta":"收到需求"}` |
| `message_end` | `{"type":"message_end","message_id":"msg_x","kind":"summary"}` |
| `question_update` | `{"type":"question_update","message_id":"msg_x","question":{...Clarification}}`（`status: answered\|skipped\|expired`；多问题卡片同时携带逐题 `answers`） |
| `assignment_update` | `{"type":"assignment_update","message_id":"msg_x","assignment":{...Assignment}}`（`status: pending→accepted→done`，取消分派为 `cancelled`） |
| `tool_update` | `{"type":"tool_update","message_id":"msg_x","tool":{...ToolCall}}` |
| `step_update` | `{"type":"step_update","step":{...ProcessStep}}` |
| `task_update` | `{"type":"task_update","task":{...Task}}` |
| `file_created` | `{"type":"file_created","file":{...FileArtifact}}`（流式产出时 `status=streaming`、`content=""`） |
| `file_delta` | `{"type":"file_delta","file_id":"fil_x","delta":"## 调研报告\n"}` |
| `file_update` | `{"type":"file_update","file":{...FileArtifact}}`（收尾时 `status=done`，携带完整 `content`） |
| `editor_open` | `{"type":"editor_open","session_id":"ses_x","file_id":"fil_x"}`（前端据此在代码面板打开该文件） |
| `run_started` | `{"type":"run_started","run":{...RunRecord}}`（`status=running`，含 `command`、`container_id`、`runtime`） |
| `run_output` | `{"type":"run_output","run_id":"run_x","stream":"stdout","delta":"   Compiling ..."}` |
| `run_finished` | `{"type":"run_finished","run":{...RunRecord}}`（`status=success\|failed`，含 `exit_code`、完整 `output`、`finished_at`） |
| `terminal_output` | `{"type":"terminal_output","session_id":"ses_x","stream":"stdout","delta":"docs/\n"}` |
| `terminal_done` | `{"type":"terminal_done","session_id":"ses_x","command":"ls","exit_code":0}` |
| `session_done` | `{"type":"session_done","session_id":"ses_x"}` |
| `error` | `{"type":"error","message":"...","session_id":"ses_x"}`（仅致命错误，终止事件，之后不再发任何事件；`session_id` 可选，用于前端只收尾出错会话，缺省时按全局收尾） |
| `warning` | `{"type":"warning","message":"模型调用失败，已回退到演示文案：..."}`（非终止，阶段级失败时下发，运行继续；前端以 toast 轻提示展示） |

事件顺序（两轮协作）：`session_status` → `message_start(user)` → `session_title`（仅首条用户消息）→ 提问卡片 `message_start(kind=question)` → `message_end` → `question_update`（演示模式固定模板；真实模型模式仅在主控调用 `AskUserQuestion` 时出现，不调用则无此卡片）→ `message_start(activity 卡片)` → `step_update × 5` → 主控拆解消息与 `task_update(pending) × 4` → 分派消息（`kind=dispatch`，含 `@调研 @写作 @编码 @评审`）→ 3 张指派卡片 `message_start(kind=assignment)` + `assignment_update(pending→accepted)` → 子 Agent 消息（`parent_ref` 指向指派卡片）/ `tool_update(running→done)` / 任务状态 / `assignment_update(done)` / 文件流（`file_created(status=streaming)` → `editor_open` → `file_delta` × N → `file_update(status=done)`；文件路径由任务计划决定——演示模式为默认 4 个文件 `docs/调研报告.md` / `docs/协作方案说明.md` / `rust-backend/src/models.rs` / `docs/评审报告.md`，真实模型模式为模型生成的 4 个交付文件，例如 Python 需求生成 `scripts/sales_stats.py` 与 3 个 Markdown 文档）→ 评审指派卡片与评审消息（`parent_ref` + `tool_update`）→ 评审报告文件流 → 第二张追问卡片 `message_start(kind=question)` + `question_update`（演示模式默认选项「立即修复并复检」；真实模型模式仅在主控调用 `AskUserQuestion` 时出现，随后主控在内部工具循环中解析 `{"action":"fix"|"skip"}` 决策 JSON（不创建可见消息 / 不流式输出），跳过时后续修复 / 复检事件不出现）→ 修复轮（任务「修复评审问题并复检」、编码指派卡片、修复消息 `parent_ref` + `tool_update`）→ 复检轮（评审指派卡片、复检消息 `parent_ref` + `tool_update`）→ 汇总消息 → `session_done`。`message_start(activity)` 的 `message.run_ref` 与同轮 `step_update.step.id` 前缀 `stp_<run_ref>_` 一致，提问卡片与指派卡片消息同样带 `run_ref`。

追问轮事件顺序（发生分派时）：`session_status` → `message_start(user)` → `message_start(主控工作消息)`（叙述 + `tool_update`，含 `dispatch_agent`）→ `task_update(新任务 in_progress)` → `message_start(kind=assignment)` + `assignment_update(pending→accepted)` → 子 Agent 嵌套消息（`parent_ref`）/ `tool_update` / 文件事件 → `task_update(done)` + `assignment_update(done)` → `message_start(kind=normal 主控汇总消息)`（**最后创建**，`seq` 排在子 Agent 消息之后）→ `session_done`；未分派时为单条主控消息（可含调用卡片），无任务 / 指派 / 嵌套消息，也不产生 `step_update`。

演示模式下的分块节奏：文本按 2–6 字的不等分块输出，分块间隔在 `DEMO_DELAY_MS` 基础上按 50%–130% 浮动，阶段之间穿插 `DEMO_DELAY_MS × 8~20` 的停顿；真实模型模式把模型返回的增量再切成小块按同样节奏推送；真实模型生成的产物文件按内容长度自适应放大分块（4–48 字/块）。

## 3. curl 示例

以下示例假设服务运行在 `http://127.0.0.1:8080`。

### 创建项目 → 创建会话

```bash
curl -s -X POST http://127.0.0.1:8080/api/projects \
  -H 'Content-Type: application/json' \
  -d '{"name":"AI 多智能体工程","description":"主控调度子 Agent 的协作工作台"}'

curl -s -X POST http://127.0.0.1:8080/api/sessions \
  -H 'Content-Type: application/json' \
  -d '{"project_id":"prj_xxx","title":"多智能体协作初版方案"}'
```

### 发起流式协作（SSE）

```bash
curl -N -X POST http://127.0.0.1:8080/api/sessions/ses_xxx/stream \
  -H 'Content-Type: application/json' \
  -d '{"prompt":"请设计一个主控 Agent 调度子 Agent 的多智能体协作工作台初版，前端 React，后端 Rust（adk-rust + axum）。"}'
```

返回片段：

```text
event: session_status
data: {"type":"session_status","session_id":"ses_xxx","status":"running"}

event: message_start
data: {"type":"message_start","message":{"id":"msg_1","session_id":"ses_xxx","seq":1,"role":"user",...}}

event: message_start
data: {"type":"message_start","message":{"id":"msg_2","session_id":"ses_xxx","seq":2,"role":"agent","agent_id":"lead","kind":"question","question":{"prompt":"在生成草案前…","options":[...],"status":"waiting",...},...}}

event: question_update
data: {"type":"question_update","message_id":"msg_2","question":{"status":"answered","selected_option_id":"opt_runnable",...}}

event: message_start
data: {"type":"message_start","message":{"id":"msg_9","role":"agent","agent_id":"lead","kind":"assignment","assignment":{"from":"lead","to":"coder","title":"实现前后端核心模块","status":"pending"},"parent_ref":null,...}}

event: assignment_update
data: {"type":"assignment_update","message_id":"msg_9","assignment":{"from":"lead","to":"coder","status":"accepted",...}}

event: tool_update
data: {"type":"tool_update","message_id":"msg_10","tool":{"id":"tool_xxx","name":"read_file","action":"读取文件","target":"src/lib/types.ts","status":"running",...}}

event: tool_update
data: {"type":"tool_update","message_id":"msg_10","tool":{"id":"tool_xxx","name":"read_file","action":"读取文件","target":"src/lib/types.ts","status":"done","output":"已读取 158 行…",...}}

event: file_created
data: {"type":"file_created","file":{"id":"fil_xxx","name":"协作方案说明.md","path":"docs/协作方案说明.md",...}}

event: session_done
data: {"type":"session_done","session_id":"ses_xxx"}

event: message_delta
data: {"type":"message_delta","message_id":"msg_4","delta":"收到需求（已确认：先做"}

event: task_update
data: {"type":"task_update","task":{"id":"tsk_run_xxx_1","seq":1,"title":"调研背景与约束","status":"pending",...}}

event: file_created
data: {"type":"file_created","file":{"id":"fil_xxx","name":"调研报告.md","path":"docs/调研报告.md","status":"streaming","content":"",...}}

event: editor_open
data: {"type":"editor_open","session_id":"ses_xxx","file_id":"fil_xxx"}

event: file_delta
data: {"type":"file_delta","file_id":"fil_xxx","delta":"# 调研报告\n"}

event: file_update
data: {"type":"file_update","file":{"id":"fil_xxx","name":"调研报告.md","status":"done","content":"# 调研报告\n…",...}}

event: session_done
data: {"type":"session_done","session_id":"ses_xxx"}
```

### 查询结果

```bash
curl -s http://127.0.0.1:8080/api/sessions/ses_xxx/messages
curl -s http://127.0.0.1:8080/api/sessions/ses_xxx/tasks
curl -s http://127.0.0.1:8080/api/sessions/ses_xxx/files
curl -s http://127.0.0.1:8080/api/sessions/ses_xxx/steps
```

### 附件上传与发送

```bash
# 上传（multipart 字段名 file）→ 201 AttachmentMeta
curl -s -X POST http://127.0.0.1:8080/api/sessions/ses_xxx/attachments \
  -F 'file=@./notes.md;type=text/markdown'
# 列表 / 下载 / 删除
curl -s http://127.0.0.1:8080/api/sessions/ses_xxx/attachments
curl -s -OJ http://127.0.0.1:8080/api/sessions/ses_xxx/attachments/att_xxx/download
curl -s -X DELETE http://127.0.0.1:8080/api/sessions/ses_xxx/attachments/att_xxx -i   # 204
# 发送消息携带附件 id（旧版 stream；AG-UI 使用 forwardedProps.attachmentIds）
curl -N -X POST http://127.0.0.1:8080/api/sessions/ses_xxx/stream \
  -H 'Content-Type: application/json' \
  -d '{"prompt":"请阅读附件并开始","attachment_ids":["att_xxx"]}'
```

### 手动维护任务 / 文件

```bash
curl -s -X POST http://127.0.0.1:8080/api/sessions/ses_xxx/tasks \
  -H 'Content-Type: application/json' \
  -d '{"title":"补充接口文档","assignee_agent_id":"writer"}'

curl -s -X PATCH http://127.0.0.1:8080/api/tasks/tsk_xxx \
  -H 'Content-Type: application/json' \
  -d '{"status":"done","result":"已完成接口文档"}'

curl -s -X POST http://127.0.0.1:8080/api/sessions/ses_xxx/files \
  -H 'Content-Type: application/json' \
  -d '{"name":"README.md","path":"docs/README.md","content":"# 说明","summary":"项目说明"}'
```

### 删除

```bash
curl -s -X DELETE http://127.0.0.1:8080/api/sessions/ses_xxx -i   # 204
curl -s -X DELETE http://127.0.0.1:8080/api/projects/prj_xxx -i   # 204，级联删除
```

## AG-UI 协议端点（推荐对接方式）

前后端交互统一采用 [AG-UI](https://github.com/ag-ui-protocol/ag-ui) 1.0 协议：一次协作 = 一个 run，服务端以 `text/event-stream` 逐帧输出标准 AG-UI 事件。

### 请求

`POST /api/ag-ui/sessions/{id}/stream`，`Content-Type: application/json`，`Accept: text/event-stream`（缺失 `Accept` 视为 `*/*`；`Accept` 不含可响应类型返回 `406`；`Content-Type` 非 JSON 返回 `415`；请求体非法返回 `400`）。

```json
{
  "threadId": "ses_xxx",
  "runId": "run_xxx",
  "messages": [
    { "id": "msg_u1", "role": "user", "content": "帮我做一个多智能体协作工作台，包含前端页面与 Rust 后端接口" }
  ],
  "state": {},
  "tools": [],
  "context": [],
  "forwardedProps": {}
}
```

- `threadId` 可缺省（默认取路径中的会话 id），`runId` 可缺省（服务端生成）；
- 提示词取自最后一条 `role=user` 消息的文本（`content` 为字符串或文本 parts），也可用 `forwardedProps.prompt`；
- 会话 `status=running` 时 `POST` 返回 `409 conflict`；全局活跃会话达到 `MAX_ACTIVE_RUNS` 时新会话启动返回 `429 too_many_requests`；服务优雅退出期间返回 `503 unavailable`；HTTP/SSE 连接断开不会取消后台运行；
- 重连：`GET /api/ag-ui/sessions/{id}/stream`（`Accept: text/event-stream`）先重放当前活动运行已产生的事件（EventHub 历史窗口最多 20,000 条事件且近似体积上限 16 MiB，超限从队首淘汰最旧事件并至少保留最新一条），再下发 `CUSTOM replay_complete` 标记，随后继续推送实时事件直到 `RUN_FINISHED` / `RUN_ERROR`；进程重启后没有活动运行但存在未正常收尾的 `run_events` 日志时，重放该会话最近一轮（按 `run_id` 过滤旧 run 残留事件；每会话日志最多保留 2000 条且近似体积上限 16 MiB，有界写入队列 2048 且终止事件不丢）的持久化事件并同样以 `CUSTOM replay_complete` 结束该重放流（不会补发 `RUN_ERROR`），重放完成时清理该会话重放目标（仅当仍指向同一 `run_id`，避免误清新一轮运行；保留 `run_events` 供后续排查与新一轮 reset 清理），重放结束即关闭连接，此后无活动运行再次 attach 返回 `204`；没有活动运行也没有可重放日志时同样返回 `204`；`replay_complete` 只标记重放阶段结束，不是运行终止信号：仅 `session_done` / `error` 视为运行结束，重放流在 `replay_complete` 后无终止事件即结束时客户端会再次重连或刷新会话状态，避免断线后停在前端 `running` 态；`after` 为下一条期望的绝对事件序号（内存重放中早于窗口起点时夹到窗口起点，缺省从窗口起点重放；带 `run` 且与当前活动运行 / 日志所属 `run_id` 不一致时忽略 `after` 从头重放；日志重放续传时 `seq <= after` 的已跳过事件作为 mapper 预热输入以恢复流式消息等中间状态，但不重复下发）；
- 响应头 `Content-Type: text/event-stream`，SSE 帧形如 `data: {"type":"RUN_STARTED",...}\n\n`，空闲时每 15 秒发送 `: keep-alive` 注释帧；
- 事件类型与 SSE 编码使用 `ag-ui` crate（`ag_ui::Event`、`ag_ui::axum::SseResponse`）；编排器（演示 / 真实模型两种模式）仍走原有 `EngineEvent` 流程，由 `src/agui.rs` 的 `AgUiMapper` 映射为标准事件。

### 事件类型（标准 AG-UI 1.0）

```bash
curl -N -X POST http://127.0.0.1:8080/api/ag-ui/sessions/ses_xxx/stream \
  -H 'Content-Type: application/json' -H 'Accept: text/event-stream' \
  -d '{"threadId":"ses_xxx","runId":"run_1","messages":[{"id":"m1","role":"user","content":"帮我做一个多智能体协作工作台"}]}'
```

```text
data: {"type":"RUN_STARTED","threadId":"ses_xxx","runId":"run_1","protocolVersion":"1.0"}

data: {"type":"TEXT_MESSAGE_START","messageId":"msg_x","role":"assistant","name":"research"}

data: {"type":"TEXT_MESSAGE_CONTENT","messageId":"msg_x","delta":"核心模块已实现"}

data: {"type":"TEXT_MESSAGE_END","messageId":"msg_x"}

data: {"type":"CUSTOM","name":"step_update","value":{"step":{...ProcessStep}}}

data: {"type":"RUN_FINISHED","threadId":"ses_xxx","runId":"run_1","outcome":{"type":"success"}}
```

### AG-UI 事件映射表

内部 `EngineEvent` → AG-UI 事件（由 `src/agui.rs` 的 `AgUiMapper` 完成；所有消息都另外通过 `CUSTOM name="message"` 下发完整 `Message` 对象）：

| 内部事件 / 业务对象 | AG-UI 标准事件 | 补充 `CUSTOM`（`name` / `value`） | 说明 |
|---|---|---|---|
| 会话开始（`session_status=running`） | `RUN_STARTED`（`threadId`=会话 id，`runId`） | `session_status`：`{sessionId, status}` | 每轮固定以 `RUN_STARTED` 开场 |
| 会话标题（`session_title`） | — | `session_title`：`{sessionId, title, source}`（`source`：`message` \| `llm` \| `fallback`） | 仅会话首条用户消息时下发，紧随该条 `message` 之后，早于提问卡片 |
| 会话结束（`session_done`） | `RUN_FINISHED`（`outcome:{type:"success"}`） | `session_done`：`{sessionId}` | 结束前先补发所有未关闭项的 `*_END` / `STEP_FINISHED` |
| `error` | `RUN_ERROR`（`message`） | — | 终止事件（仅致命错误），之后不再发任何事件；`AgUiMapper` 终止后丢弃后续事件。前端 `AgUiDecoder` 解码 `RUN_ERROR` 时会补上当前会话 `session_id`，使 `applyEngineEvent` 只收尾出错会话 |
| `warning` | — | `warning`：`{message}` | 非终止事件，阶段级模型调用失败回退演示文案时下发，运行继续完成 |
| 用户消息 / `kind=normal\|summary\|dispatch` 文本消息 | `TEXT_MESSAGE_START`（`messageId`,`role`,`name`,`metadata`）→ `TEXT_MESSAGE_CONTENT` × N → `TEXT_MESSAGE_END` | `message`：`{message}`（完整对象，含 `agent_id`/`kind`/`task_ref`/`run_ref`/`parent_ref`） | 流式消息收到首段正文时开启；非流式消息立即 START→CONTENT→END |
| 提问卡片（`kind=question`）/ 指派卡片（`kind=assignment`）/ 活动卡片（`kind=activity`） | 不发文本流 | `message`：`{message}`（含 `question` / `assignment` 字段） | 卡片类消息无正文，直接由 CUSTOM 下发 |
| `thinking_delta` | — | `thinking_delta`：`{messageId, delta}` | 模型思考过程增量（`Part::Thinking`），与 `message_delta` / `tool_update` 按发生顺序交错下发，不计入消息正文 |
| `replay_complete`（仅重连流） | — | `replay_complete`：`{}` | 重连流中历史事件重放结束（活动运行重放后继续推送实时事件；进程重启后的日志重放则以此收尾结束流，不补发 `RUN_ERROR`）；前端据此结束重放的静默模式，但不将其视为运行终止（之后继续重连 / 刷新状态，等待 `session_done` / `error` 或 204） |
| `question_update` | — | `question_update`：`{messageId, question}`（完整 Clarification） | 状态：waiting / answered / skipped / expired；多问题卡片同时携带逐题 `answers`（`selected_option_ids`） |
| `assignment_update` | — | `assignment_update`：`{messageId, assignment}`（完整 Assignment） | 状态：pending → accepted → done；追问分派被取消时标记为 `cancelled` |
| `tool_update`（running） | `TOOL_CALL_START`（`toolCallId`,`toolCallName`,`parentMessageId`）→ `TOOL_CALL_ARGS`（`delta`=入参 JSON） | `tool_update`：`{messageId, tool}`（完整 ToolCall） | 工具调用前先关闭已打开的文本消息（AG-UI 顺序要求）；`parentMessageId` 为所属 Agent 消息 id |
| `tool_update`（done / error） | `TOOL_CALL_END` → `TOOL_CALL_RESULT`（`messageId`=`{toolId}_result`,`content`=输出） | `tool_update`：`{messageId, tool}` | `CUSTOM` 先于标准事件下发，携带 `status`/`action`/`target`/`note`/`input`/`output` |
| `write_approval_update` | — | `write_approval_update`：`{approval}`（完整 `WriteApproval`） | 写文件审批（`change_type=create\|update`）与命令执行审批（`change_type=command`）创建 / 决定 / 超时 / 取消时下发；工具卡片状态同步为 `awaiting_approval`（带 `approval_id`） |
| `step_update`（`in_progress`） | `STEP_STARTED`（`stepName`=`<key>:<title>`） | `step_update`：`{step}`（完整 ProcessStep） | 步骤进行中 |
| `step_update`（`done`） | `STEP_FINISHED`（`stepName`） | `step_update`：`{step}` | 步骤完成 |
| `step_update`（`pending`） | — | `step_update`：`{step}` | 仅下发初始化状态 |
| `task_update` | — | `task_update`：`{task}`（完整 Task） | 任务新增 / 状态变更 |
| `file_created` | — | `file_created`：`{file}`（完整 FileArtifact） | 产出文件（流式产出时 `status=streaming`，内容随后由 `file_delta` 追加） |
| `file_delta` | — | `file_delta`：`{fileId, delta}` | 文件内容增量，前端追加到对应文件并刷新代码面板 |
| `file_update` | — | `file_update`：`{file}`（完整 FileArtifact） | 文件收尾 / 状态变更（`status=done`，含完整 `content`） |
| `editor_open` | — | `editor_open`：`{sessionId, fileId}` | 请求前端在代码面板打开并聚焦该文件 |
| `run_started`（运行接口直接下发） | — | `run_started`：`{run}`（完整 RunRecord） | `POST /api/sessions/{id}/run` 的首帧 |
| `run_output`（运行接口直接下发） | — | `run_output`：`{runId, stream, delta}` | 运行输出增量（stdout / stderr） |
| `run_finished`（运行接口直接下发） | — | `run_finished`：`{run}`（含 `exit_code`、完整 `output`、`finished_at`） | 运行结束帧 |
| `terminal_output`（终端接口直接下发） | — | `terminal_output`：`{sessionId, stream, delta}` | 终端输出增量 |
| `terminal_done`（终端接口直接下发） | — | `terminal_done`：`{sessionId, command, exitCode, runtime}` | 终端命令结束帧（含退出码） |
| 队列消息（前端 `QueueBar`） | — | — | 纯前端本地状态，不经过 AG-UI |

说明：

- **顺序规则**：一条文本消息只开启一次；`TOOL_CALL_START` 之前必先发 `TEXT_MESSAGE_END`；同一 `toolCallId` 先 `TOOL_CALL_START` → `TOOL_CALL_ARGS` → `TOOL_CALL_END` → `TOOL_CALL_RESULT`；`RUN_FINISHED` / `RUN_ERROR` 前必须关闭所有已开启的消息、工具调用与步骤。
- **提问卡片**：后端编排发布 `kind=question` 后按消息 id 等待 `POST /api/messages/{id}/answer`（最长 60 秒；超时或跳过按默认选项继续；`DEMO_DELAY_MS=0` 的全速演示 / 测试模式立即按默认选项继续），随后下发 `question_update`（`status=answered / skipped / expired`；多问题卡片 `question.questions` 为题目数组、`question.answers` 为逐题答案，条目规范字段 `selected_option_ids`）；客户端可自行以 `question_update` 覆盖交互状态（前端 mock 数据源即如此）。
- **CUSTOM 扩展**：AG-UI 规范允许应用自定义事件（`CUSTOM {name, value}`），通用客户端可忽略；本项目前端适配层（`src/lib/agui.ts`）同时识别标准事件与这些 `CUSTOM` 事件。`Message.segments` 持久化有序的 `thinking` / `message` / `tool` 分段，供前端刷新后保持输出顺序。
- 旧的 `POST /api/sessions/{id}/stream`（`event: <type>\ndata: <EngineEvent JSON>`）保留兼容，内部逻辑与 AG-UI 端点共用同一编排器。

### 关于 `adk-rust` 与 `ag-ui`

- 核对结论：**`adk-rust 3.1.0`（含 `adk-server` / `adk-core`）没有 AG-UI 特性或模块**——本地源码与 crates.io 特性列表都只有 A2A / MCP / webhook 等，未发现 ag-ui 相关 Cargo feature 或类型；`adk-ui` 是 Agent 绘制 UI 的图表目录，也不是 AG-UI 协议。
- 因此协议层改用 crates.io 上的独立 Rust SDK **`ag-ui 1.0.0`**（crate 名 `ag-ui`，lib 名 `ag_ui`，edition 2024，MIT）：`Cargo.toml` 中 `ag-ui = { version = "1.0", features = ["axum"] }`。
- axum 0.8 集成方式：`ag_ui::axum::{SseResponse, AgUiInput}`。本端点采用「手写 handler + `SseResponse::stream(impl Stream<Item = ag_ui::Event>)`」——先用 `AgUiInput` 提取 `RunAgentInput`（自动做 Content-Type / JSON 校验与 `400/413/415/406` 拒绝），再调用 `SseResponse::negotiate(accept)` 协商 `text/event-stream`，最后 `keep_alive(Duration::from_secs(15)).stream(事件流)` 输出 SSE。`SseResponse` 内部用 axum 自己的 `Sse` 做帧封装，事件 JSON 由 `SseFormatter` 生成单行 `data: {...}`。没有使用 `RouterExt::route_agui`（它要求 `impl ag_ui::server::Agent` 且没有 axum `State` 注入，本项目的会话校验、数据库与 LLM 客户端在 `AppState` 中，因此手写 handler 更直接）。

### 关于容器沙箱（adk-rust 能力核实）

- 核实结论：`adk-rust 3.1.0` 的 `full` 特性档包含 `sandbox` / `code` / `code-tools`，其中 `adk-code 3.0.0` 的 `docker` 特性依赖 `bollard ^0.18`（另有 `embedded-js` / `embedded-python` / `vertex-sandbox`）；**没有独立的 `terminal` feature**，终端能力属于 `harness` / `harness-kernel` 的 sandboxed shell（`enterprise` / `full` 档）。当前工程只启用 `openai` 特性，且这一层没有面向「会话级容器 + 交互式终端」的稳定 API 文档，因此直接封装 `podman` / `docker` CLI（`tokio::process::Command`），**零新依赖**；仅在 `SANDBOX_ENABLED=false` 或启动时未检测到容器运行时的情况下使用「模拟运行」，真实运行时下容器准备 / 执行失败会显式失败，接口与事件格式保持一致。
- 如果后续希望改用 Rust 原生 Docker API，可引入 `bollard`（最新 `0.22.0`）替换 `rust-backend/src/sandbox.rs` 里的 CLI 调用，路由层与事件协议无需改动。

## 4. 前端对接说明

前端的流式交互统一经过 AG-UI 适配层：

- `src/lib/agui.ts`：AG-UI 事件类型、`AgUiDecoder`（AG-UI 事件 → 现有 `EngineEvent`，供 `applyEngineEvent` 消费）、`MockAgUiEncoder`（把演示脚本的 `EngineEvent` 编码为标准 AG-UI 事件）；文件流事件同样走 CUSTOM：`file_created` / `file_delta` / `file_update` / `editor_open`（`value` 的键为 camelCase：`fileId`、`sessionId`）；会话标题走 `CUSTOM name="session_title"`（`value`：`{sessionId, title, source}`），`applyEngineEvent` 据此更新会话标题与侧栏/页头；
- `src/lib/sessionTitle.ts`：前端会话标题规则（与后端 `title.rs` 同口径）；`src/lib/aguiClient.ts` 在本地 mock 路径下对会话首条用户消息先经 `generateSessionTitle`（默认 `mockSummarize` 延迟 300ms）生成标题并发出 `session_title`，再进入演示脚本；远端模式由后端自动生成并随流下发；
- `src/lib/aguiClient.ts`：`runAgUiSession` —— 配置了端点时 `POST RunAgentInput` 并解析 SSE 帧；否则使用「本地 mock AG-UI 事件流」（演示脚本 → 编码 → 解码 → UI），保证无后端时 Preview 完整可用；
- 切换开关：在 `/api/config` 返回 `AGUI_ENDPOINT` 或构建时设置 `VITE_AGUI_ENDPOINT=http://127.0.0.1:8080/api/ag-ui` 即可直连本后端；留空则用 mock。

切换真实后端时：

1. 前端 `src/lib/remoteData.ts` 已封装下表全部 REST 读写，远端模式下 `WorkspaceProvider` 启动即探测 `GET /api/health` 并拉取 `GET /api/projects`、`GET /api/sessions` 写入本地状态；
2. `runAgUiSession` 在远端模式下发送 `POST {endpoint}/sessions/{id}/stream`，`AgUiDecoder` 把事件交给同一个 `applyEngineEvent`（含 `question_update`、`assignment_update`、`tool_update`、`write_approval_update`）；重连 `GET /api/ag-ui/sessions/{id}/stream` 支持 `after` 游标与从前重放时的正文前缀去重，`RUN_FINISHED` 结算未完成流式消息；
3. 进入会话（或刷新）时通过 `GET /api/sessions/{id}/files?meta=1` 拉取文件元数据，并通过 `GET /api/sessions/{id}/{messages,tasks,steps,runs}` 恢复完整历史（`?new=1` 待发起协作的新会话跳过，避免覆盖待发送的用户消息）；打开文件或导出前再按需调用 `GET /api/files/{id}` 加载完整正文；
4. 提问卡片会等待用户作答（前端提交到 `POST /api/messages/{id}/answer`：单问题卡片提交 `{option_id}` / `{custom_text}` / `{skip}`，多问题卡片提交 `{answers}` 透传每题 `selected_option_ids` 与可选 `custom_text`；超时 / 跳过按默认选项继续），用户选择反映到后续规划与修复复检决策中；队列消息由前端在本轮结束后逐条发起新的 run 请求。会话已有用户消息时，新的流式请求进入多轮追问，由主控结合历史对话与已产出文件直接回复（真实模型模式可按需 `dispatch_agent` 分派子 Agent，产生任务 / 指派卡片 / 嵌套消息，主控汇总消息在最后创建）。
5. 远端模式下新建项目 / 会话会带上本地生成的 `id` 调用 `POST /api/projects`、`POST /api/sessions`，后端沿用该 id，保证前后端记录一致；`user` 消息与 `running` 状态由流式端点统一落库，前端不重复 `POST /messages` 或提前 `PATCH status`（避免与流式端点的 `409` 校验冲突）。
6. 远端不可用（探测失败、超时、5xx 等）时前端回退本地 mock / `localStorage`，显示「后端不可用，已回退本地演示」提示条与 toast，TTL 内不再重复请求远端；401 / 429 / 503 属于业务拒绝，提示原因（401 引导在连接设置保存访问令牌）并以 `error` 收尾，不回退本地 mock；写队列中 401 停止自动重试并需手动恢复，永久 4xx 不阻塞后续队列，仅网络错误 / 5xx / 408 / 429 进入退避重试。`VITE_REMOTE_DATA=0` 可强制关闭远端数据层，`VITE_REMOTE_DATA=1` 可在无 `AGUI_ENDPOINT` 时按 `API_BASE_URL` 显式开启。
