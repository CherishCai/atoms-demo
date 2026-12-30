# 功能详解与次要能力（FEATURES）

> [README](../README.md) 聚焦核心能力与快速上手；本文收录完整功能细节、次要能力、配置说明与已知限制。

## 1. 项目与会话管理

- **项目**：项目列表 / 新建 / 切换，项目页支持会话搜索（标题或 ID）、行内重命名（Enter 保存 / Esc 取消）、编辑项目说明与规范与删除确认弹窗；项目页展示当前项目规范摘要与「编辑规范」入口。
- **项目规范（`instructions`）**：新建项目弹窗与「编辑项目」弹窗均可填写可选的项目规范（纯文本，保存时 trim，最多 8000 字符，超限后端 400）。后端持久化在 `projects.instructions`（迁移 `0017`，存量项目默认空串），`POST/PATCH /api/projects` 读写；真实模型编排在读取各角色系统提示词后，若项目规范 trim 后非空则追加 `【项目规范】\n{instructions}` 注入模型请求（覆盖规划前澄清 / 任务规划 / 首轮各角色阶段与交付文件生成 / 修复复检 / 复检 / 追问主控与分派子 Agent），本地演示模式只保存与展示该字段（无模型调用）；前端旧快照缺少 `instructions` 时归一化为空串。
- **会话**：会话创建、历史记录、会话状态（`idle` / `running` / `done`）、删除。
- **跨会话搜索**：侧栏「搜索消息与文件…」入口打开全局搜索弹层，调用 `GET /api/search?q=<关键词>&limit=10` 跨会话检索消息正文与未删除工作区文件正文；结果按消息 / 文件分组展示会话标题、角色或文件路径与命中片段（命中前后各约 60 字符，换行折叠为空格），点击结果跳转到对应会话（目标即当前会话时不触发离开守卫）。查询 trim 后为空不发送，支持加载态 / 空态 / 错误态（401 显示鉴权提示）与请求代次防过期响应覆盖，Esc 或关闭按钮关闭；远端与本地演示模式均支持（远端经 `src/lib/remoteData.ts::searchWorkspace`，本地经 `src/lib/localSearch.ts` 在消息与文件正文做大小写不敏感子串匹配并生成片段）。
- **会话分叉**：会话页页头「分叉」按钮从当前会话复制出新副本（`POST /api/sessions/{id}/fork`，默认复制全部消息 / 任务 / 步骤 / 活跃文件）；「快照」抽屉中每个快照提供「分叉」按钮按该快照文件分叉（请求 `from_checkpoint_id`，忽略当前文件；仅远端模式支持）。后端在单个写事务内复制并重建实体 id、映射 `parent_ref` / `task_ref` / 文件 `task_id`，保留任务 / 步骤源记录时间戳，新会话标题追加 ` (副本)`（≤200 字符）、状态 `idle`，每个复制出的文件追加 `fork` 初始版本；复制时归一化在途状态（消息 `streaming` → `done`、提问 `waiting` → `skipped`、工具 `running` / `awaiting_approval` → `error`、任务 / 步骤 `in_progress` → `pending`、流式文件 → `done`）；不复制附件关联、运行记录、会话摘要、快照、预览与审批策略 / 记录。前端分叉成功后 toast 并导航到新会话；快照分叉前有未保存草稿先走离开守卫确认；本地演示模式支持普通会话分叉（在本地复制消息 / 任务 / 文件 / 步骤与文件版本并切换活动会话，复用共享 fork 归一化 helper 与后端保持一致：清空消息 `run_ref`、按任务 id 重映射消息 / 指派的 `task_ref`、`waiting` 提问归一化为 `skipped` 并补 `answers: []`，并为每个副本文件追加 `fork` 初始版本），不支持按快照分叉；远端业务拒绝（401 / 429 / 503 / 4xx）不回退本地 mock。
- **继续协作**：当会话存在未完成任务（`status != done`）或未完成步骤且当前未运行 / 未等待提问时，会话页页头显示「继续协作」入口；点击后按未完成任务（按 seq 排序并标注「进行中 / 待处理」）构造追问提示词（`src/pages/session/continuePrompt.ts`），复用现有追问发送流程发送新消息，提示模型结合当前工作区已有产物继续完成、避免重复已完成工作并在完成后汇总；不新增后端接口，远端模式仍按普通追问轮执行（不传续跑参数）；全部完成时隐藏入口。
- **会话标题自动生成**：前后端同口径。
  - 词数口径：CJK 字符（汉字 / 假名 / 谚文）每个字符计 1 个词，其他语言按空白与标点切分为连续字母数字片段计词；标点不计。
  - 首条消息 ≤ 10 个词：规范化空白后直接作为标题（`source=message`）。
  - 首条消息 > 10 个词：调用大模型总结（`source=llm`，单次尝试、20 秒超时；超时 / 失败 / 输出被截断时回退本地规则，不重试），未启用模型或失败时回退本地规则（`source=fallback`）；生成标题限制为 ≤ 9 个词且 ≤ 24 个字符，去掉引号与多余标点。
- **本地持久化**：本地演示模式数据默认存放在浏览器 IndexedDB（数据库 `atoms-workspace` / store `snapshots` / key `main` 的 JSON 快照，异步节流写入并支持配额降级裁剪与告警）；IndexedDB 不可用（如 jsdom / 旧浏览器）时回退 `localStorage`（键 `atoms.multiagent.v1`），首次启用 IndexedDB 时会自动迁移旧 `localStorage` 合法快照并在 IndexedDB 写入成功后清理旧键；IndexedDB 打开/写入发生非配额错误时回退 `localStorage`，两者均失败时提示「本地存储不可用」；启动异步水合完成前不落盘，且若用户已产生新变更则丢弃迟到旧快照。
- **附件上传（会话附件）**：首页与会话页输入框剪贴按钮为真实 `<input type="file" multiple>` 选择器（不再是 ComingSoon 占位）；选中文件后显示待发送 chips（文件名、大小、上传中 / 失败状态、移除与失败重试），上传中或失败未处理时禁用发送。
  - **远端模式**：会话页选中即上传 `POST /api/sessions/{id}/attachments`（multipart 字段 `file`）；首页首条消息在创建会话并等待远端落库后、启动运行前上传，失败时回滚本次创建的空会话并保留文件 chips 供重试 / 移除。发送时把已上传附件 id 随消息提交（AG-UI `forwardedProps.attachmentIds`，旧版 `POST /api/sessions/{id}/stream` 使用 `attachment_ids`），后端在同一轮运行中把附件绑定到新建的用户消息并内嵌到 `GET /api/sessions/{id}/messages` 响应；消息气泡展示附件 chips，远端附件可点击下载（`fetch` 携带 `Authorization: Bearer` 头取 blob 后保存，令牌不放入 URL）。
  - **工作区物化与 Agent 上下文**：文本类附件（文本 MIME 或常见文本扩展名、合法 UTF-8、无 NUL、≤500000 字符）在同一事务内物化为会话工作区文件 `uploads/<安全唯一文件名>`（重名追加 `-2`、`-3`，写入 `file_artifacts` 与 `upload` 版本快照，可被 `list_files` / `read_file` / `run_command` 与沙箱 `/workspace` 使用，也受工作区快照 / 恢复管理）。
  - **DOCX / PDF 文本抽取物化**：`.docx`（或 DOCX MIME）读取 `word/document.xml`（最多 8 MiB）剥离标签、按段落 / 表格行换行、解码 XML 实体（含命名与数字实体）；`.pdf`（或 `application/pdf`）通过 `pdf-extract` 抽取文本层。抽取结果 trim 后非空时截断到 500000 字符，物化为 `uploads/<原附件名>.extracted.txt`（重名追加 `-2`、`-3`，写入 `file_artifacts` 与 `source=upload` 版本，摘要「上传附件文本抽取：<原文件名>」，`materialized_path` 指向该副本，可被 Agent 工具 / 沙箱 / 代码面板访问并受快照管理）；解析失败 / 异常仅告警并保持该附件仅二进制存储（不阻塞上传）；扫描版 / 图片 PDF 无文本层抽取为空，同样仅二进制存储。抽取为纯文本，不保留版式 / 表格结构，不做 OCR。
  - **二进制与删除回收**：二进制 / 图片仅保存字节并保留下载能力，不污染工作区。附件清单（文件名、类型、大小、物化路径或“仅附件存储”说明）注入真实模型首轮各阶段（含修复复检）与多轮追问上下文；删除附件时仅移除仍保持上传原样的物化 / 抽取副本（版本 1 且 `source=upload`、正文与附件物化文本一致），已被模型 / 用户原位编辑或重命名的工作区文件及其版本历史保留。
  - **安全与限制**：字节存 SQLite BLOB（不按用户文件名落宿主机路径），文件名剥离目录 / 穿越 / 控制字符并限制长度（仅显示与工作区相对路径使用）；下载始终 `Content-Disposition: attachment`（ASCII 回退 + RFC 5987 `filename*=UTF-8''`），HTML / SVG / XML / JS 等危险 MIME 强制 `application/octet-stream` 并附加 CSP `sandbox; default-src 'none'`，不做内联渲染；空文件返回 400，单文件超限 / 会话总量超限返回 413 `payload_too_large`，会话数量超限返回 400 `attachment_limit_exceeded`（默认上限 10 MiB / 20 个 / 50 MiB，可用 `ATTACHMENT_MAX_BYTES` / `ATTACHMENT_MAX_PER_SESSION` / `ATTACHMENT_MAX_TOTAL_BYTES` 调整）；失败上传不残留附件记录或工作区文件；所有附件接口受 `API_TOKEN` 鉴权与 `no-store` 保护。
  - **本地 mock / 离线模式**：不发起上传，仅构造附件元数据（`origin: local`）随用户消息保存到本地持久化快照并在时间线展示；消息附件不可下载。离线降级（远端探测失败）时同样退回本地元数据，不阻塞发送。
  - **状态收束**：切换会话 / 刷新 / 卸载会中止在途上传请求并清空待发送 chips；移除已上传但未发送的附件会尽力调用 `DELETE /api/sessions/{id}/attachments/{aid}`，队列消息保留并展示其附件并在发送时一并提交。
- **模型用量**：远端模式会话页头展示当前会话用量 chip（`用量 N tokens · 费用`，调用次数 > 0 时显示，数据来自 `GET /api/sessions/{id}/usage`，加载失败 / 401 静默隐藏）；设置页「模型用量统计」区块展示全局汇总（`GET /api/usage`：总 Token 与输入 / 输出拆分、调用次数、费用估算、模型数、按角色 / 模型明细表与会话用量 Top 列表），本地模式显示连接后端提示，加载失败静默空态。用量在真实模型调用返回 `usage_metadata` 时落库 `llm_usage`（迁移 `0018`，随会话删除级联清理），逐次模型调用记录，`role` 含角色 id（`lead` / `research` / `writer` / `coder` / `reviewer`）与内部阶段 `planner`（任务规划）/ `title`（标题总结）/ `summary`（上下文摘要），`cost` 仅当供应商返回时记录；接口受鉴权保护。
- **表单与跨会话隔离**：项目创建对话框名称输入与项目页会话行内重命名在中文输入法组合（`isComposing`）期间按 Enter 不提交 / 不取消；会话切换时重置终端未提交输入 / 历史游标 / 草稿、运行参数与完整命令设置，并清空上一个会话的时间线滚动状态。

## 2. 对话与消息体验

- **时间线**：展示用户消息、主控与子 Agent 回复、嵌套「子任务回复」、活动卡片（「已处理 N 个步骤」折叠 / 展开）、指派卡片与工具调用卡片；中断 / 错误 / 会话结束时自动把遗留 running 的工具与运行结算为错误 / 失败，避免一直转圈；每个 Agent 输出框按发生顺序交错渲染 `thinking`（思考过程，可折叠，完成后自动收起）→ `message`（正文）→ `tool`（工具卡片），不再把正文固定压在前部、工具全部堆到末尾。
- **消息操作**：消息复制、重新发送。
- **消息队列**：协作进行中继续输入，输入框 placeholder 提示「按 Return 将消息加入队列 · 本轮协作结束后自动发送」，队列显示「队列 (N)」，本轮结束后自动发送。
- **指派卡片**：主控 → 调研 / 写作 / 编码 / 评审，状态为「待接手 / 已接手 / 已完成 / 已取消」（`pending | accepted | done | cancelled`；追问分派被取消时标记为 `cancelled`，对应任务回落 `pending` 且 `result = "已取消"`）。
- **首轮子 Agent 并行与事件合并**：首轮执行阶段（调研 / 写作 / 编码等）按计划顺序先创建任务消息（seq 稳定、最终顺序确定），再按 `MAX_PARALLEL_SUBAGENTS`（默认 `4`，范围 `1..=8`，`1` 串行，`0` / 非法值回退默认，超过上限按 8）有界并行执行真实模型工具循环或演示工具 / 文本流；互不依赖且交付路径互不重叠的任务才进入同一并行组，无交付文件或与更早任务共享交付路径的任务保留顺序执行。并行事件（`message_delta` / `tool_update` / `task_update` / `file_delta` 等）可交错，但每条消息的 `message_start → message_delta → message_end` 生命周期按 `message_id` 自洽，前端按 `message_id` 归并、不串消息不丢尾；消息 seq 分配使用 `BEGIN IMMEDIATE` 事务串行化，写文件工具与会话文件版本事务串行防竞态；缺失交付文件按计划顺序预创建（文件列表顺序稳定）后并行流式写入，同一路径由首个任务负责。评审 / 修复复检 / 汇总阶段仍按原有顺序执行；取消（`/interrupt` / watch 取消）时并行任务尽快停止并放弃完成态，不把任务 / 指派卡片标为 `done`、不写入过期结果。
- **终端**：清空仅作用于当前会话的终端记录；无法归属到已登记运行的 `run_output` 增量会被忽略，避免串到其他会话。
- **错误边界**：应用根部包裹路由级 ErrorBoundary，渲染异常显示可重置 / 重新加载的提示页而非白屏；页脚按实际数据源标注「后端生成」或「演示脚本生成（演示结果）」。
- **404 与滚动监听**：未知前端路由在应用壳内渲染「页面不存在」404 页并提供返回首页入口；空会话首条消息出现后重新绑定时间线滚动监听，用户上滚可停止自动吸底。
- **工具调用卡片**：显示动作、目标、入参（可展开）、结果与状态；按时间线出现在对应消息段落之间（单条卡片可展开）；`write_file` 卡片可跳转代码面板查看。单条消息过程超过 3 次工具调用时，仅展示前 3 次及其间过程，其余折叠为「显示 N 个更多 / 收起」，最终回复始终可见。历史消息无分段数据时按「工具在前、正文在后」回退渲染。
- **继续任务**：本地演示模式下从中断处继续，从首个未完成步骤续跑，已完成的任务 / 文件不重复产出；远端模式下按钮为「重新发起本轮」（发起新一轮，不传续跑参数）。（区别于页头「继续协作」入口：后者基于未完成任务 / 步骤构造追问提示词并作为普通新消息发送，详见第 1 节。）

## 3. 提问卡片交互

- 主控在关键节点发出提问卡片，支持单选、多选（`multiSelect`）、自定义输入（「其他」）、「全部跳过」。
- **演示模式**保留两张固定单问题模板卡片（首轮规划前确认方向、评审后确认是否修复）；**真实模型模式**改由主控按需调用 `AskUserQuestion` 工具发布**多问题卡片**（1–4 题，每题 2–4 个选项，题 id `q1..`、选项 id `opt_1..`，含 `header`、选项 `description` 与 `multi_select`），信息明确时不提问、不产生卡片。子 Agent 不直接向用户提问。
- 卡片带 60 秒倒计时：真实后端会等待用户选择（`POST /api/messages/{id}/answer`），倒计时结束按默认选项继续，跳过时多问题卡片 `answers` 为空数组；提交后通过 `question_update` 事件同步状态与 `answers`。
- 多问题卡片应答：`POST /api/messages/{id}/answer` 请求体 `answers: [{question_id, selected_option_ids, custom_text?}]`（规范字段 `selected_option_ids`，兼容 `option_ids` / `optionIds` / `selectedOptionIds` 别名），`expired > skip > answers > custom_text > option_id` 优先级；逐题校验（每题必答、选项 id 存在、单选最多一个、未选选项需填写自定义文本），非法返回 400 且不唤醒等待方；旧单问题字段 `{option_id}` / `{custom_text}` 继续兼容。
- 用户选择影响后续编排：
  - 初版方向（如「先做可运行版本 + 设计文档」，或 `AskUserQuestion` 逐题答案汇总）写入主控拆解文案与模型规划提示词；
  - 第二张追问（演示模式）选择「只记录问题，暂不修复」会跳过第 5 个修复复检任务，并在汇总中说明已跳过；真实模型模式由主控在内部工具循环中解析决策 JSON `{"action":"fix"|"skip","note":"..."}`（不创建可见消息 / 不流式输出），非法 JSON 或调用失败发 `warning` 并按默认 `fix` 继续。
- 回答校验：不存在的提问或已过期的提问返回 404，空回答或 `answers` 校验失败返回 400。
- `DEMO_DELAY_MS=0` 时演示编排全速自动继续（按默认选项；多问题卡片自动写入每题第一个选项并标记 `answered`），便于自动化测试与演示。

## 4. 多轮追问细节

- 同一会话再次发送消息时走「后续追问」流程：主控结合「早期滚动摘要 + 最近对话窗口」（含提问卡片问答摘要）、按相关性 Top-K 检索的已产出文件摘录与最近任务列表回复；历史内容超过 `CONTEXT_SUMMARY_TRIGGER_CHARS`（默认 6000）时生成并持久化摘要（`session_summaries`），模型调用 20 秒超时单次尝试，失败 / 截断或演示模式回退确定性本地摘要；新消息 seq 分配不低于已持久化的对话摘要游标，删除尾部消息后不会复用游标以内的序号。
- 不重跑提问 / 拆解 / 产物生成流程，不新增过程步骤，会话标题保持不变。
- 真实模型在追问中可调用 6 个会话工具（`list_files` / `search_files` / `read_file` / `write_file` / `edit_file` / `run_command`）读取或修改文件、在沙箱中运行命令验证；主控另可调用 `dispatch_agent`（每次追问最多 3 次）按需分派子 Agent（子 Agent 仅具备 6 个会话工具，不可再次分派）与 `AskUserQuestion`（每次工具循环最多 2 次，评审后决策循环最多 1 次）。
- **追问分派**：`dispatch_agent` 或演示模式关键词路由（优先级 `coder → reviewer → research → writer`）命中时，复用任务 + 指派卡片 + 子 Agent 嵌套消息流程（`task_update` / `assignment_update` / 嵌套 `parent_ref` 消息），子 Agent 结果以 `FunctionResponse` 回填主控；主控汇总消息在最后一个分派完成后新建，保证时间线顺序为「主控工作消息 → 指派卡片 → 子 Agent 消息 → 主控汇总消息」。未命中 / 未分派时为单条主控回复。取消分派时子 Agent 消息以 `error` 收尾、任务回落 `pending`（`result = "已取消"`）、指派卡片标记 `cancelled`。
- **各 Agent 独立历史上下文**：真实模型模式下每个角色模型的请求都注入该角色自身的历史工作轨迹（原始需求、历次任务说明、该角色回复、工具调用摘要、产出文件清单；总长 ≤4000 字、最近任务窗口受 `CONTEXT_RECENT_TASK_LIMIT` 控制（默认 6），子 Agent 之间互不可见；见 `rust-backend/src/agent_history.rs`），主控追问使用会话级历史。超阈值时按 `agent:<role>` 作用域滚动压缩旧任务为摘要，与最近窗口组合并记录 `covered_upto` 增量游标。
- **工作区文件按需检索注入**：`CONTEXT_FILE_TOP_K`（默认 4）与 `CONTEXT_FILE_EXCERPT_CHARS`（默认 500）控制注入的 Top-K 相关文件与单文件正文摘录预算；中文按 CJK bigram、英文按单词分词，文件名 / 路径加权，摘要与正文词频打分，输出附「因预算省略 N 个文件」提示，空 / 无匹配时给出简洁说明；配置均从环境变量安全解析，非法值回退默认（见 `rust-backend/src/context_retrieval.rs`）。
- 「已中断」提示只针对最近一轮未完成步骤：若之后已有来自其它轮次的已完成正式回复（`normal` / `summary` / `dispatch`），提示自动隐藏；同轮消息不参与覆盖判定（前端实现见 `app/frontend/src/lib/sessionSteps.ts`）。

## 5. 中断、状态回收与终止保障

- **中断入口**：只有前端「中断」会触发后端取消（远端模式调用 `POST /api/sessions/{id}/interrupt`；仅会话仍处于 `running` 时执行回收，已完成（`done`）或 `idle` 会话保持原状态不被倒退）；刷新页面、离开会话页或断开 SSE 连接只结束当前订阅，后台 `agent_loop` 轮次继续运行，重新进入 / 刷新后通过 `GET /api/ag-ui/sessions/{id}/stream` 重放当前运行历史（`replay_complete` 之前的重放事件静默应用，不重复弹 toast / 打开编辑器）并继续监听；流提前结束或连接异常时自动退避重试重连，直到本轮结束或后端返回无活动运行。
- **取消传播**：全局 active run 注册表按会话记录 `(run_id, watch::Sender<bool>, EventHub)`；取消信号贯穿流式分块、暂停等待、提问等待（`select` 超时 60 秒 / 取消）、模型生成调用、工具循环与阶段切换；被中断的旧运行不会继续写文件、推进状态或覆盖新运行（运行令牌校验 `is_active_run`）。EventHub 保留本轮事件历史并通知订阅者：最多 20,000 条事件且近似体积预算 16 MiB，超出从队首淘汰最旧事件并始终至少保留最新一条；重放游标按绝对序号计算，游标早于窗口起点时夹到窗口起点；POST 连接断开不影响后台 worker，GET 重连先重放历史再续听实时事件，运行结束 / 中断后自动关闭。
- **状态回收**：取消或致命错误后，`recover_after_failure` 仅在会话当前状态为 `running` 时执行（`done` / `idle` 直接保持不变），将：
  - 会话状态恢复 `idle`；
  - `streaming` 文件归位为 `done`；
  - `in_progress` 任务 / 步骤恢复 `pending`；
  - `streaming` 消息标记 `error`；
  - 等待中的提问标记为 `skipped`；
  - 追问分派被取消时：子 Agent 嵌套消息以 `error` 收尾、任务回落 `pending` 且 `result` 记为「已取消」、指派卡片标记 `cancelled`（不标记 `done`）。
- **启动回收**：后端启动时执行 `recover_stale_running_sessions`，回收上次进程异常退出残留的 `running` 会话，避免新消息被「会话正在运行」卡住；同一流程把残留的 `pending` 写文件 / 命令审批记录收束为 `cancelled` 并清理等待注册表、把 `waiting` 提问卡片归一化为 `skipped` 且补齐 `answers: []`；同时执行 `fail_stale_running_runs` 把残留的 `running` 运行记录标记为 `failed`（保留已有 `exit_code` / `finished_at`，缺失时分别补 130 与当前时间，幂等）。
- **运行事件日志（run journal）**：广播路径上的 `EngineEvent` 按会话与绝对序号异步串行落库 `run_events`（迁移 `0020`，每会话保留最近 2000 条且近似体积上限 16 MiB；写入队列有界（2048），队列满时丢弃非终止事件并限频 `warn`、终止事件 `session_done` / `error` 异步等待空间不丢，Flush 屏障确保此前事件全部落库）；新一轮运行开始前等待上一轮写入队列排空后清理上一轮事件。进程重启后 `GET /api/ag-ui/sessions/{id}/stream` 在无活动运行但存在未正常终止的 `run_events` 时，重放该会话最近一轮（启动恢复按最新一行 `run_id` 隔离并清理其它旧 run 残留事件；重放查询同样按 `run_id` 过滤）的持久化事件，重放支持 `after` 游标续传（仅当客户端 `run` 与日志所属 `run_id` 一致时生效，`seq <= after` 的事件作为 mapper 预热以恢复已打开消息等状态）与 `run` 匹配，日志重放完成后发送 `CUSTOM replay_complete` 并结束该重放流（不补发 `RUN_ERROR`；进程重启后无实时活动运行），同时清理该会话重放目标（仅当仍指向同一 `run_id`，避免误清新一轮运行；保留 `run_events` 供后续排查与新一轮 reset 清理），因此无活动运行且已完成重放后再次 attach 返回 `204`；无活动运行且无可重放日志时同样返回 `204`；正常结束的轮次标记为非重放候选。取消路径中已创建的流式消息（含追问分派汇总消息）会以 `error` 收尾，不遗留 `streaming` 状态。
- **退出回收与任务闸门**：优雅退出时取消所有活跃协作运行（等待最多 5 秒），关闭沙箱后台任务闸门并等待在途后台任务收尾（最多 10 秒；超时后把残留 `running` 运行记录标记 `failed`），另有 30 秒硬超时看门狗强制结束进程；退出等待期间到达的新协作运行 / 运行 / 终端 / 预览构建请求返回 503 `unavailable`（沙箱后台任务闸门优先于并发上限判定），Agent `run_command` 返回 `ok=false`。
- **并发上限与运行指标**：`MAX_ACTIVE_RUNS`（默认 0 不限，非法值按 0）限制全局同时活跃的协作会话数，超限时新会话启动（AG-UI 与旧版 SSE）返回 429 `too_many_requests`「当前活跃协作会话数已达上限，请稍后重试」，同一会话已有运行仍返回 409；`MAX_CONCURRENT_SANDBOX_TASKS`（默认 0 不限，非法值按 0）限制全局在途沙箱后台任务（运行 / 终端 / 预览构建与 Agent `run_command` 共享同一计数），超限返回 429 `too_many_requests`「沙箱后台任务数已达上限，请稍后重试」（预览被拒绝不残留 `building` 占位；`run_command` 返回 `ok=false` 与原因）。`GET /api/metrics`（受访问令牌保护，不在公开白名单）返回 `service` / `version` / `uptime_seconds` / `active_runs` / `max_active_runs` / `active_sandbox_tasks` / `max_concurrent_sandbox_tasks` / `llm_mode` / `sandbox_runtime` / `projects_total` / `sessions_total` / `messages_total` / `files_total` / `usage_tokens_total` / `usage_cost_total` / `usage_calls_total` / `budget_enabled` / `budget_exceeded` / `budget_tokens_exceeded` / `budget_cost_exceeded` / `budget_tokens_used` / `budget_tokens_limit` / `budget_tokens_remaining` / `budget_cost_used` / `budget_cost_limit` / `budget_cost_remaining`。
- **输出与超时上限**：单条沙箱命令在宿主机侧每条输出流（stdout / stderr）最多保留 / 转发 64K 字符，预览构建输出最多保留末尾 256KB，超限后继续排空管道并附加截断提示；非流式模型收集的总超时覆盖「发起请求 + 读完整个流」（120 秒），避免上游挂起。
- **工具循环上限**：单轮最多 256 轮模型调用、最多 256 次工具调用；达到任一上限时立即停止，发送 `warning`（以「工具调用已终止：…」开头）并在回复末尾追加引用块说明终止原因，随后正常发出 `message_end` / `session_done`（或进入回退文案）。
- **前端流式收尾兜底**：远端流若提前结束且未收到 `session_done` / `error`，前端补发带 `session_id` 的 `error` 事件收束运行状态，避免页面一直等待。

## 6. 代码面板

- 深色代码查看器：文件目录树（搜索、展开 / 收起）、行号、多语言语法高亮（Rust / TypeScript / JavaScript / JSON / Markdown / HTML / CSS / Python / Shell / SQL / TOML / YAML）。
- 渲染与编辑：源码 / Diff 视图使用 CodeMirror 6 原生视口虚拟化，行号、折叠、搜索替换、多光标、括号匹配、原生撤销 / 重做栈；超过 50 万字符的只读大文件关闭语法解析与折叠以保持响应；长会话时间线超过 40 条消息按估算高度 + 实测校正窗口化渲染，自动滚底与嵌套/折叠行为不变。
- 格式化代码、自动换行、复制 / 下载、行数显示。
- Markdown 文件支持「源码 / 预览」切换。
- **远端文件正文懒加载**：远端模式进入会话时只拉取文件元数据（`GET /api/sessions/{id}/files?meta=1`，`content` 为空、保留 `size_bytes` 等元数据），打开文件时按需调用 `GET /api/files/{id}` 加载正文并写入工作区（`hydrate_file_content` 不覆盖流式文件或已有正文的文件）；同一文件并发请求去重，加载中显示占位并禁用编辑 / 格式化 / 复制 / 下载 / 运行，失败显示错误与重试按钮；空文件（`size_bytes=0`）与流式文件不触发加载；401 走鉴权提示（不标记离线降级），其它错误降级并抛错；本地演示模式或正文已存在时直接返回。导出会话前会并发加载当前会话待加载文件正文，部分失败仍继续导出并提示。
- **文件管理（新建 / 重命名 / 删除）**：文件目录树顶部提供「新建」「重命名」「删除」操作（远端模式分别调用 `POST /api/sessions/{id}/files`、`POST /api/files/{id}/rename`、`DELETE /api/files/{id}`，本地演示模式在本地 reducer 更新并随工作区快照持久化）。新建弹窗输入相对路径与可选初始内容；重命名弹窗可修改文件名或完整相对路径（远端仅更新 `name` / `path` / `language`，不改正文与版本历史，同会话路径冲突 409、非法路径 400、不存在 404）；删除前弹确认框，删除后移除文件并关闭对应编辑器标签；流式写入中的文件禁用重命名与删除；操作前对未保存草稿走离开守卫确认，弹窗失败时保留并显示错误；远端 401 走鉴权提示且不回退本地，404 删除幂等移除本地文件。重命名 / 新建后已打开标签与活动文件同步刷新，懒加载正文在元数据响应中保留本地已加载内容。
- **手动编辑保存与草稿保护**：文件标签（非流式、非工具 / 步骤详情）提供「编辑」按钮进入 CodeMirror 6 编辑器（行号、语法高亮、括号匹配、折叠、搜索替换、多光标、撤销 / 重做），支持 Ctrl/Cmd+S 快捷保存、取消与「未保存」提示；保存替换正文、更新大小并追加一条 `user` 版本快照，失败时保留编辑态并显示错误。未保存草稿在关闭代码面板、切换 / 关闭标签、从目录树打开其它文件、外部切换活动文件、文件进入流式或只读状态、站内链接 / 侧栏导航 / 返回首页与页面 `beforeunload` 时确认保护（取消切换会恢复原编辑文件与草稿；原编辑文件已关闭无法恢复时再次确认）；文件被外部更新时显示冲突横幅，可「重新加载最新内容」（放弃草稿）或确认「仍然保存」覆盖最新内容，普通保存遇冲突先确认一次，草稿改为与最新内容一致时冲突状态自动清除；只读 / 流式状态禁用保存按钮与 Ctrl/Cmd+S。
- **文件版本历史与 Diff / 回滚**：代码面板「历史版本」抽屉列出文件版本（来源：接口创建 / 模型生成 / 工具修改 / 手动编辑 / 中断回收 / 回滚 / 快照恢复，含摘要、大小与时间）；选中任一版本可按行对比当前内容（Unified Diff，`+` 新增 / `-` 删除与行号），也可确认后回滚——回滚恢复目标版本正文并追加一条 `rollback` 版本，不丢失当前内容。后端在创建文件、模型生成完成、`write_file` / `edit_file` 工具修改、中断回收时自动记录版本（流式增量不逐块记录），并兼容旧库首次升级快照；后端每个文件最多保留最近 50 个版本，超出后自动清理更早快照；本地演示模式在本地持久化（IndexedDB，回退 `localStorage`）中记录版本（每个文件最多保留最近 20 个本地版本，超出裁剪最旧快照），示例会话预置两版调研报告便于体验；远端版本 / 保存 / 回滚接口返回 401 时走鉴权提示（不标记离线降级、不回退本地版本），404 保持不存在错误，其它 4xx 按业务错误返回，仅网络错误或 5xx 才标记后端降级。
- 流式写入时自动滚动；可从文件面板「在代码面板打开」、工具卡片「在代码面板查看 →」或点击步骤标题打开。
- 支持「运行当前文件」，运行输出、命令与退出码摘要合并追加到终端页签。

### 会话级工作区快照与写文件审批

- **工作区快照（checkpoint）**：会话页页头「快照」入口打开抽屉，列出自动（每轮协作开始前创建，说明「协作开始前自动快照」）与手动快照（可填写说明），支持查看文件清单（路径 / 大小）、选择另一个快照进行跨快照对比（新增 / 删除 / 修改文件统计与按行差异）、恢复与删除。恢复确认会提示覆盖当前工作区，若有未保存的文件草稿先走草稿守卫确认；可选择是否「删除快照之后新增的文件」（默认勾选）。恢复后：快照内文件缺失则新建、内容 / 元信息变化则更新并追加 `restore` 版本（历史版本保留），快照后新增文件软删除（写入 `deleted_at` 并追加 `restore` 版本，不物理删除版本历史），前端随后刷新会话文件并关闭已不存在的编辑器标签。上限：每会话最多 20 个自动快照、总数最多 50 个（超出淘汰最旧自动优先）。接口：`/api/sessions/{id}/checkpoints`（列表 / 创建）、`/checkpoints/{cid}`（详情 / 删除）、`/checkpoints/{cid}/restore`（恢复）；会话运行中或有文件流式生成时恢复返回 409。仅远端模式支持，本地演示模式隐藏入口。
- **Agent 写文件前审批策略**：会话级策略 `auto`（默认，自动应用，保持既有行为）| `ask`（写前审批），通过会话页或首页输入框底部操作栏（「多智能体调度」旁）的「写文件审批」下拉切换（首页选择会在新建会话时一并写入该会话策略并记住上次选择）（`GET/PUT /api/sessions/{id}/write-policy`，按会话隔离）。`ask` 模式下，模型在首轮角色工具循环、修复复检轮、多轮追问与 `dispatch_agent` 分派子 Agent 中调用 `write_file` / `edit_file` 写文件前，后端先生成 old/new 统一 diff 并落库 `pending` 审批记录，工具卡片切换为「待审批」（`awaiting_approval`，带 `approval_id`，可点击「查看审批详情」定位），前端弹出审批对话框展示文件路径、新建 / 修改类型、Unified Diff（复用 `diffLines` 与 `DiffView`），支持批准或填写拒绝原因拒绝；批准后落库并追加 `tool` 版本继续模型循环，拒绝不写文件并把失败原因回传模型；重复审批返回 409。待审批状态随 `write_approval_update` 事件及刷新时 `GET /api/sessions/{id}/approvals` 恢复，事件重放不会重复执行写操作；超过 `WRITE_APPROVAL_TIMEOUT_MS`（默认 300000 毫秒）自动 `expired` 并跳过写入；会话中断 / 服务关闭 / 启动恢复将挂起审批收束为 `cancelled` 并清理等待注册表。审批记录保留 `decided_by`（`user` / `system`）与时间供审计。设置页新增「写文件 / 命令执行审批记录」审计面板：通过 `GET /api/approvals?status=&limit=` 跨会话列出最近审批（默认 50 条，可按状态筛选与手动刷新），展示路径、状态、来源 Agent、变更类型、决定人与原因；本地模式显示连接后端提示。写前审批开启时，模型未调用工具触发的单文件生成回退会被跳过并发出 warning（不绕过审批落库）；演示编排内置文件生成不经过审批。
- **Agent 命令执行前审批策略**：会话级 `exec_policy`（迁移 `0019`，默认 `auto`）| `ask`（执行前审批），通过会话页输入框底部操作栏的「命令执行审批」下拉切换（`GET/PUT /api/sessions/{id}/exec-policy`，按会话隔离；首页不提供该选择，新建会话默认 `auto`）。`ask` 模式下，模型在首轮角色工具循环、修复复检轮、多轮追问主控与 `dispatch_agent` 分派子 Agent 中调用 `run_command` 时，后端先按终端白名单校验命令（非法命令直接返回失败且不产生审批请求），通过后落库 `pending` 审批记录：`tool_name=run_command`、`change_type=command`、`path=command`、`new_content=<命令>`、`diff=执行命令：<命令>`，工具卡片切换为「待审批」并复用 `write_approval_update` 事件与 `POST /api/approvals/{id}` 决定接口；审批对话框对命令类型展示「待执行命令」代码块（替代 Unified Diff），支持批准或填写原因拒绝。批准后调用原 `run_command`（保留白名单、沙箱后台任务闸门、容器 / 模拟执行与失败返回 `ok=false`）；拒绝不执行并把拒绝原因回传模型；超时 `WRITE_APPROVAL_TIMEOUT_MS` 置 `expired` 跳过执行并返回原因；中断 / 关闭 / 启动恢复收束为 `cancelled` 并清理等待注册表。设置页审计面板将命令记录展示为「执行命令」变更类型；`auto` 模式不产生审批记录；用户主动执行的 `/run` 与 `/terminal` 不受该策略影响；演示模式不调用模型工具，不经过命令审批。

## 7. 运行、终端与容器沙箱

### 运行输出（合并入终端）

- 底部停靠区只有「终端 / 预览」两个页签；点击「运行当前文件」自动打开终端，运行命令以 `$ <command>` 追加到终端输出，stdout / stderr 流式写入同一会话记录，结束后追加「运行成功 / 运行失败 · 退出码 N」摘要；运行中终端页签显示脉冲，终端命令输入与运行设置禁用。
- 终端顶部运行栏显示最近一次运行的文件名、状态与退出码（`运行成功 · 退出码 N` / `运行失败 · 退出码 N`）、运行来源（`Podman 容器 · atoms-sbx-…` 或「模拟运行」）及「重新运行」按钮。
- **参数 / 完整命令**设置栏与输出同处终端顶部：
  - 「参数」模式：在默认命令后追加参数，例如 `data/sales.csv --top 10` → `python3 'scripts/sales_stats.py' data/sales.csv --top 10`；
  - 「完整命令」模式：切换时预填默认命令，可直接整体改写；
  - 运行中或终端命令执行中禁用输入与按钮；完整命令为空时禁用运行；命令超过 400 字符时前端校验提示。
- 运行命令与终端命令共用同一套白名单 / 黑名单校验（后端 `POST /api/sessions/{id}/run` 与 `/terminal` 均调用 `validate_terminal_command`），被拒绝时以 400 返回原因并在终端中显示 stderr、追加「运行失败 · 退出码 1」摘要并更新运行栏为「命令被沙箱拒绝」，不回退本地演示。
- 默认运行命令按文件类型推导：
  - `.py` → `python3 '<path>'`
  - `.js` / `.mjs` / `.cjs` → `node '<path>'`
  - `.rs` → `rustc --crate-type bin -o /tmp/app '<path>' && /tmp/app`
  - `.md` → `wc -l '<path>' && head -n 20 '<path>'`
  - `.json` → `cat '<path>' | head -n 40`
  - 其他 → `ls -la && head -n 30 '<path>'`
- 每次运行落库 `run_records`（命令、状态、输出、退出码、容器 id）。远端运行 / 终端流返回 401 / 429 / 503 属于业务拒绝（鉴权失败 / 限流 / 服务关闭或暂不可用）：提示原因后直接结束，不回退本地模拟；404 / 409 仍为业务错误（404 由本地演示继续，409 提示「会话正在运行」并结束）。远端流提前结束但未收到 `run_finished` / `terminal_done` 时，前端补发失败终态（保留已输出内容并附带「运行输出提前结束」/「终端输出提前结束」错误行，退出码 1），取消操作不补发终态。

### 终端

- 交互：全屏显示 / 退出全屏（Esc 也可退出，顶部有「全屏模式 · 按 Esc 退出」提示）、清屏、执行命令（回车）。
- 命令历史：↑ / ↓ 调出历史命令与草稿恢复；历史保存在 `localStorage`；切换会话时清空未提交输入、历史游标与草稿，避免跨会话串扰。
- 命令与文件补全：Tab 补全或点击下方建议命令条。
- 终端 / 运行命令白名单按 shell 语义解析：
  - `;`、`&&`、`||`、`|`、后台 `&` 与换行作为命令分隔符；
  - 单引号 / 双引号与反斜杠转义内的字符视为参数（如 `grep "a\|b"`、`python3 -c "import os; ..."`）；
  - `2>&1`、`&>` 重定向不拆分；支持 `VAR=value` 命令前缀；
  - 允许命令：`ls`、`cat`、`pwd`、`echo`、`whoami`、`id`、`uname`、`head`、`tail`、`wc`、`grep`、`sed`、`find`、`env`、`date`、`tree`、`file`、`stat`、`df`、`du`、`free`、`ps`、`which`、`rustc`、`cargo`、`node`、`npm`、`pnpm`、`npx`、`python`、`python3`、`go`、`sqlite3`、`git`、`jq`、`diff`、`cmp`、`sort`、`uniq`、`cut`、`tr`、`tee`、`nl`、`seq`、`basename`、`dirname`、`realpath`、`readlink`、`printf`、`touch`、`mkdir`、`patch`、`gcc`、`g++`、`clang`、`javac`、`java`、`true`、`false`（不支持 `sh` / `bash` / `cd`、`cp` / `mv`、`make`）。
  - 默认 Rust 产物 `/tmp/app` 仅允许在同一条命令中紧跟在 `rustc -o /tmp/app` 构建之后执行，不接受其他相对 / 绝对可执行路径；`env` 会继续校验其后的嵌套命令。
  - 危险模式黑名单：`rm -rf /`、`:(){`、`mkfs`、`dd if=`、`shutdown`、`reboot`、`sudo `；额外阻止 `$(...)`、反引号、进程替换 `<(...)`、`find -exec / -delete`、`sed` 的 `e` 执行命令 / `-f` 脚本文件，以及 `LD_PRELOAD`、`NODE_OPTIONS`、`BASH_ENV`、`RUSTC_WRAPPER`、`PYTHONPATH`、`GIT_EXTERNAL_DIFF` 等危险环境变量。

### 应用预览（路线 A 静态托管）

- 底部停靠区与页头新增「预览」入口：打开后自动读取预览状态，未构建时自动发起构建，就绪后在面板内用沙箱隔离 iframe 展示应用（响应带 CSP `sandbox` 指令运行在 opaque origin，无法读取主应用存储或父页面 DOM；HTML 入口自动注入内存版 localStorage / sessionStorage 兜底）；支持刷新、新窗口打开、重新构建、停止清理（删除预览产物）与构建日志展开。
- **产物识别**：会话存在带 `scripts.build` 的 `package.json` + `index.html`（完整 Vite/前端项目）时优先使用项目自身配置构建；否则存在 `.tsx` / `.jsx`（或含 React 标记的 `.js` / `.ts`）时套用内置 Vite 5 + React 18 模板（`base: './'`）构建；否则存在 `.html` 时直接做静态站点托管；均不存在时提示需要前端产物。
- **构建方式**：React 组件写入 `.preview/app`（缺失 `export default` 自动补齐、缺失 CSS 导入补空文件），在会话容器内执行 `npm install`（固定 `--prefer-offline --loglevel=error --fetch-retries=1 --fetch-retry-mintimeout=500 --fetch-retry-maxtimeout=2000 --fetch-timeout=20000`，默认追加 `--ignore-scripts`，`SANDBOX_NPM_IGNORE_SCRIPTS=false` 时放开）与 `npm run build`；完整项目则复制全部会话文件到 `.preview/app` 并在项目根目录执行同样命令（若会话同时存在 `.tmp` 文件与 `.tmp/*` 子路径，写入前跳过冲突文件），若 `npm run build` 因类型检查失败但检测到 Vite 工程，自动回退 `./node_modules/.bin/vite build`（跳过类型检查并保留两次日志），输出目录支持 `dist` / `build` / `out`；预览场景启用容器网络（`SANDBOX_PREVIEW_NETWORK` 留空时为运行时默认网络 `atoms.network=default`，设置后使用指定 `--network` 值）且显式清空 `HTTP_PROXY` / `HTTPS_PROXY` / `ALL_PROXY`（含小写）等 Podman / 系统注入代理，避免失效代理导致 `npm install` 反复 `ECONNREFUSED` 直到 240 秒超时，不受 `SANDBOX_NETWORK_ENABLED=false` 限制；后续普通运行 / 终端检测到网络标签不一致会自动重建回 `--network none`。
- **会话级 npm 缓存**：宿主机 `SANDBOX_NPM_CACHE_DIR`（默认 `data/npm-cache`）作为根目录，按会话创建子目录挂载到容器 `/npm-cache`，并通过容器环境变量 `NPM_CONFIG_CACHE=/npm-cache` 生效；配合 `--prefer-offline` 与保留的 `node_modules` 加速同会话重建，同时避免跨会话共享可写缓存被投毒（配置变化记入 `atoms.npm_cache` 标签并自动重建容器；留空可禁用缓存挂载）。
- **静态托管**：`/api/sessions/{id}/preview/` 同源托管构建产物，支持 `no-store`、SPA 无扩展名路由回退入口 HTML、入口重定向、路径穿越拒绝与常见静态资源 MIME。
- **状态与缓存**：`idle | building | ready | failed`；构建日志截断保留末尾 6000 字符，构建超时会保留已产生的部分输出一并写入错误便于排查；重新构建保留 `app/node_modules` 复用 npm 缓存（首次约 1~2 分钟，二次约十余秒）；最终状态落盘 `.preview/preview.json`，重启后仍可读取；预览构建计入沙箱后台任务上限（超限 429 且不残留 `building` 占位，服务退出期间 503）。
- **回退与提示**：模拟沙箱运行时检测到 React 组件 / 前端项目时明确提示无法执行 `npm install / vite build`；静态 HTML 预览在模拟运行时可用；未配置后端时前端展示本地 mock 占位预览页。
- **真实模型前端纠偏**：纯前端 / React 需求下，planner 自动纠正 coder 交付路径为 `src/App.tsx`，并约束模型输出自包含 React 组件（内联样式或 `<style>`、不引入第三方包与不存在的本地模块），使首轮产物即可直接预览。
- **Node / 预览 e2e**：`tests/e2e/react-preview.spec.ts` 提供真实后端用例（`E2E_REAL_BACKEND=1` 开启）：固定 2048 产物验证 Node 镜像选择 + Vite 构建 + 方向键合并 / 分数 / 重新开始；真实模型用例按提示词「请使用 React 生成一个可直接运行的 2048 小游戏…」走 UI 生成（`AskUserQuestion` 卡片按需出现时自动点击「全部跳过」）并验证可交互预览。

### 容器沙箱

- 后端用 `tokio::process::Command` 封装 **podman** 或 **docker** CLI，为每个会话创建隔离容器，把会话产物目录（宿主机绝对路径）挂载到容器内 `/workspace`。
- 默认镜像 `rust:1-bookworm`：官方 Rust 镜像，自带 Python 3.11 与 rustc / cargo，可直接运行 `.py` / `.rs` 产物。
- **前端会话镜像选择**：按会话首条用户消息判断需求方向（与演示编排共用 `sandbox::is_frontend_prompt`，关键词含 `前端 / react / vue / angular / svelte / 页面 / 界面 / 组件 / 网页 / 小程序 / node / nodejs / javascript / typescript / html / css / vite / next.js / nuxt`）；命中前端时使用 `SANDBOX_IMAGE_NODE`（默认 `node:24-bookworm`，可直接运行 `.js` 产物），其余使用 `SANDBOX_IMAGE`；Node 镜像不存在或启动失败时自动回退默认镜像。
- **容器与镜像一致性**：容器带 `atoms.image=<镜像>`、`atoms.network=<none|default>`、`atoms.npm_cache=<会话缓存路径>` 与 `atoms.workdir=<工作目录根路径>` 标签；若已有运行中的同名容器镜像、网络模式或会话级 npm 缓存配置不一致，自动删除并重建（产物挂载在宿主机目录，不丢失）。模拟沙箱模式不创建容器，镜像选择与网络模式逻辑仍可测试。
- **会话级 npm 缓存挂载**：`SANDBOX_NPM_CACHE_DIR`（默认 `data/npm-cache`）按会话创建 `<根目录>/<session_id>`，以 `-v <绝对路径>:/npm-cache --env NPM_CONFIG_CACHE=/npm-cache` 挂载到沙箱容器；留空则不挂载。预览容器通过 `atoms.proxy_cleared=1` 标签区分旧容器，配置不一致时自动重建；预览构建完成后立即销毁临时联网容器。
- 容器以 `sleep infinity` 保活，默认 `--network none` 无网络并应用内存 / CPU / 进程限制（`SANDBOX_NETWORK_ENABLED=true` 时使用运行时默认网络，可发起出站请求；不发布入站端口）；容器内命令以非登录 shell（`sh -c`）执行，保留镜像 ENV 的 PATH（如 `/usr/local/cargo/bin`）。
- `SANDBOX_ENABLED=false` 或启动时未检测到可用运行时（`SANDBOX_RUNTIME=none` 或 podman / docker 均不可用）时自动回退模拟运行 / 模拟终端，接口与事件行为一致；已启用真实运行时但容器准备 / 启动或执行失败时显式失败（`/run` 落库 `failed` 与非零退出码、`/terminal` 非零退出码、`run_command` 返回 `ok=false`），不会静默回退模拟成功。
- **宿主机与预览边界**：会话 / 预览目录写入使用目录 fd + `openat` + `O_NOFOLLOW` 逐段推进（目标文件 `O_CREAT|O_EXCL|O_NOFOLLOW`），恶意容器后台进程无法在检查与打开之间用符号链接替换目录/文件（TOCTOU）把宿主机读写引到会话目录之外；读取与删除 / 清空同样逐段 `O_NOFOLLOW` 打开（删除以可信根目录为锚点，拒绝中间符号链接与删除可信根自身，空目录回收也在 fd 内完成）；预览文件读取同样逐段 `O_NOFOLLOW` 打开，非 HTML 静态资源流式回传且上限 64 MiB；容器运行时 CLI 调用带 15–30 秒超时，命令主进程退出后管道最多排空 1 秒，避免后台子进程占住管道导致执行永久挂起。
- 同会话的预览构建、运行、终端与工具 `run_command` 通过会话级异步互斥锁串行执行（全局锁表使用 `Weak` 引用，无持有者时自动回收条目）；运行 / 终端 / 预览构建与 Agent `run_command` 共享在途后台任务计数与 `MAX_CONCURRENT_SANDBOX_TASKS` 上限：达到上限返回 429 `too_many_requests`（`run_command` 返回 `ok=false`），服务正在退出时关闭闸门并优先返回 503 `unavailable`（`run_command` 返回 `ok=false`）；预览被拒绝时不残留 `building` 占位；优雅退出等待在途后台任务最多 10 秒，超时后回收残留 `running` 运行记录；删除会话 / 项目 / 预览清理在会话忙碌时返回 409。
- 沙箱环境变量：`SANDBOX_ENABLED`（默认 `true`）、`SANDBOX_RUNTIME`（`auto` 优先 podman 回退 docker / `podman` / `docker` / `none`）、`SANDBOX_IMAGE`（默认镜像，默认 `rust:1-bookworm`）、`SANDBOX_IMAGE_NODE`（前端会话镜像，默认 `node:24-bookworm`）、`SANDBOX_NETWORK_ENABLED`（默认 `false` 即 `--network none`；`true` 使用运行时默认网络，切换后已有容器下次运行自动重建）、`SANDBOX_TIMEOUT_MS`（默认 20000，超时返回退出码 124）、`SANDBOX_MEMORY`（`512m`）、`SANDBOX_CPUS`（`1`）、`SANDBOX_WORKDIR`（默认 `data/sandboxes`）、`SANDBOX_NPM_CACHE_DIR`（npm 缓存根目录，默认 `data/npm-cache`，按会话子目录挂载到容器 `/npm-cache` 并设置 `NPM_CONFIG_CACHE`，留空禁用）、`SANDBOX_READ_ONLY_ROOT`（默认 `true`，只读根文件系统 + `tmpfs /tmp` + `HOME=/tmp` + `CARGO_HOME=/tmp/cargo`）、`SANDBOX_TMPFS_SIZE`（默认 `64m`）、`SANDBOX_DISK_LIMIT_MB`（默认 `512`，真实运行时命令执行前工作区体积上限，`0` 关闭；预览构建路径暂未纳入）、`SANDBOX_PREVIEW_NETWORK`（预览/联网容器 `--network` 值，默认空=运行时默认网络，可设 `none` 或专用网络名）、`SANDBOX_NPM_IGNORE_SCRIPTS`（默认 `true`，预览 `npm install` 追加 `--ignore-scripts`；设为 `false` 放开依赖生命周期脚本）。只读根与专用网络需在真实 podman/docker 环境验证。

### 后端直接托管前端（单服务）

- 前端执行 `pnpm run build` 生成 `app/frontend/dist/`；后端启动时若 `FRONTEND_DIST`（默认 `../app/frontend/dist`，从仓库根目录启动时也兼容 `app/frontend/dist`）下存在 `index.html`，自动挂载静态托管：
  - `GET /` 与静态资源由 `tower-http` 的 `ServeDir` 提供；
  - 前端 SPA 路由（如 `/sessions/xxx`）未命中文件时回退 `index.html`；
  - `/api/*` 路由保持 REST / SSE，未知 `/api/*` 仍返回统一 JSON 404，不会回退到页面；
  - 找不到 `index.html` 时 `GET /` 退回服务信息 JSON，未知路径返回 JSON 404；
  - 所有响应附加 `X-Content-Type-Options: nosniff` 与 `Referrer-Policy: strict-origin-when-cross-origin`；非 `/api` 响应在尚未设置 CSP 时附加前端 CSP（`default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: http: https:; font-src 'self' data:; connect-src 'self' http: https:; frame-src 'self' http: https:; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'self'`，其中 `img-src` 允许 Markdown 外链图片、`connect-src` 允许连接任意用户配置的后端地址、`frame-src` 允许跨源预览 iframe，不放行 `ws` / `wss`）；`/api` 响应附加 `Cache-Control: no-store` 且不附加静态 CSP；`/api` 下由框架 / 提取器产生且非 JSON 的 400 / 404 / 405 / 413 / 415 / 422 响应统一改写为 `{"error":{"code","message"}}`（保留状态码与 `Allow` / CORS 等响应头，错误体读取上限 64 KiB）；401 / 429 / 503 等由错误层直接返回同一 JSON 信封。
- 托管前端且 `AGUI_ENDPOINT` 留空时，`GET /api/config` 按请求头自动推导同源 AG-UI 端点 `<origin>/api/ag-ui`：
  - 主机取 `X-Forwarded-Host` 优先，其次 `Host`；
  - 协议取 `X-Forwarded-Proto`（多值取第一个，仅接受 `http` / `https`，缺省 `http`）；
  - 显式配置 `AGUI_ENDPOINT` 时始终优先；未托管前端且未配置时保持空串（本地 mock 默认）。
- 公网部署只需把 80/443 全量转发到后端 `127.0.0.1:8080`（Caddy / nginx / Cloudflare Tunnel），无需单独托管静态目录；反代需透传 `Host` 与 `X-Forwarded-Proto`（nginx 另可设置 `X-Forwarded-Host`）。具体配置见 [README](../README.md) 的「暴露 80 端口与公网部署」。

## 8. 真实大模型与 Tools 细节

### 环境变量

| 变量 | 说明 |
|------|------|
| `LLM_ENABLED=true` | 启用真实模型（adk-rust `OpenAICompatible` 客户端） |
| `LLM_API_KEY` | 服务 API Key（启用时必填；`rust-backend/.env` 已被 git 忽略，不要提交密钥） |
| `LLM_BASE_URL` | 接口 Base URL，**不带** `/chat/completions` 后缀（如 `https://api.openai.com/v1`；各供应商兼容路径以实际为准） |
| `LLM_MODEL` | 模型名（如 `gpt-4o-mini`、`deepseek-chat`）；会话首条消息 > 10 个词时也用它总结标题（20 秒超时、单次尝试，失败回退本地规则）；任务规划与会话标题使用该模型 |
| `LLM_MODEL_LEAD` / `LLM_MODEL_RESEARCH` / `LLM_MODEL_WRITER` / `LLM_MODEL_CODER` / `LLM_MODEL_REVIEWER` | 可选，按角色覆盖模型名（保存时 trim，空值忽略）；留空 / 未设置回退 `LLM_MODEL`。澄清 / 评审后决策 / 汇总 / 追问主控 / 对话摘要使用 `lead` 模型；首轮各阶段、交付文件生成、修复复检与角色历史摘要使用对应角色模型；任务规划与会话标题仍使用主模型 |
| `LLM_PROVIDER_NAME` | 可选，日志与错误信息中的供应商标识 |
| `WRITE_APPROVAL_TIMEOUT_MS` | 可选，ask 模式写文件审批等待超时毫秒数（默认 `300000`，超时置 expired 并跳过写入） |
| `MAX_PARALLEL_SUBAGENTS` | 可选，首轮子 Agent 并行最大并发数（默认 `4`，范围 `1..=8`；`1` 为串行，`0` / 非法值回退默认，超过 8 按 8 处理）；演示与真实模型模式均生效 |
| `ATTACHMENT_MAX_BYTES` | 可选，单附件大小上限字节数（默认 `10485760` = 10 MiB；超限 413 `payload_too_large`） |
| `ATTACHMENT_MAX_PER_SESSION` | 可选，单会话附件数量上限（默认 `20`；超限 400 `attachment_limit_exceeded`） |
| `ATTACHMENT_MAX_TOTAL_BYTES` | 可选，单会话附件总大小上限字节数（默认 `52428800` = 50 MiB；超限 413 `payload_too_large`） |

### 任务计划与产物

- 主控模型输出 JSON 计划，按固定 4 个角色（调研 / 写作 / 编码 / 评审）决定每个交付文件的路径与语言；路径经 `sanitize_rel_path` 清洗（剔除 `..` 与非法字符）。
- 各角色模型根据「任务标题 + 描述 + 文件路径 / 摘要 + 前序产出摘要」直接生成完整文件内容（代码文件自动剥离 Markdown 代码块围栏）。
- 工具调用目标与检查命令随计划适配：`.py` → `python3 -m py_compile '<path>'`，`.js` → `node --check '<path>'`。
- 失败分级回退：
  - 计划 JSON 解析失败 → 回退演示计划并发 `warning`；
  - 单文件生成失败 → 写入对应语言注释的占位内容并发 `warning`；
  - 对话阶段失败 → 回退演示文案并发 `warning`；
  - 仅致命错误发送终止性 `error` 并回收会话状态。
- 长文件流式输出按内容长度自适应放大分块（每块 4–48 字），避免逐字推送拖慢整轮。

### Tools 工具调用

- 真实模型通过 OpenAI 兼容 function calling 提供工具，声明见 `rust-backend/src/agent_tools.rs`（多问题卡片校验与格式化见 `src/ask_user.rs`，角色历史见 `src/agent_history.rs`）：
  - 会话工具（首轮各角色、修复复检轮、复检、追问主控、追问分派子 Agent 可用）：`list_files`（列出工作区文件：路径、语言、大小、摘要）、`search_files`（在工作区文件内容中检索关键字，返回 path:行号:内容，默认最多 20 条，按相关度排序）、`read_file`（读取文件内容，截断上限 8000 字符）、`write_file`（创建或覆盖文件，单文件最多 500000 字符，路径清洗，落库并推送 `file_created` / `file_update` / `editor_open` 事件）、`edit_file`（对已有文件按 `old_string` / `new_string` 精确替换，默认要求唯一匹配否则报错并提示补充上下文或 `replace_all=true`，版本化落库并推送 `file_update` 事件）、`run_command`（在会话沙箱容器 `/workspace` 执行命令，受终端白名单限制，输出与退出码回传模型；与运行 / 终端 / 预览共享后台任务闸门与 `MAX_CONCURRENT_SANDBOX_TASKS` 上限，超限或服务关闭返回 `ok=false` 与原因；仅模拟运行时走模拟执行，真实运行时容器准备或执行失败返回 `ok=false` 与错误说明）；
  - `dispatch_agent`（仅主控追问声明）：参数 `agent`（research / writer / coder / reviewer）+ `title` + `description`，建任务 + 指派卡片 + 嵌套子 Agent 消息，子 Agent 仅用 6 个会话工具并注入自身历史，结果回填主控；每次追问最多 3 次，非法角色 / 参数 / 超限返回错误结果；
  - `AskUserQuestion`（仅主控声明，规划前澄清 / 评审后决策 / 追问可用）：1–4 题、每题 2–4 个非空选项，支持 `multiSelect` 与自定义输入；发布多问题提问卡片并回填逐题答案，不渲染工具卡片；每次工具循环最多 2 次（评审后决策循环最多 1 次）。
- 工具集按阶段与角色收敛：子 Agent 仅 6 个会话工具，主控追问为 8 个工具（6 会话 + `dispatch_agent` + `AskUserQuestion`），规划前澄清与评审后决策仅 `AskUserQuestion`；未声明的工具调用只返回错误 `FunctionResponse`，不执行也不生成工具卡片。
- 每次会话工具调用先以 `running` 广播工具卡片，执行后更新为 `done` / `error` 并保存入参、输出与耗时；结果以 `FunctionResponse` 回传模型继续推理。（`dispatch_agent` 同样以工具卡片展示，`AskUserQuestion` 只产生提问卡片。）
- 各 Agent 模型请求注入自身历史工作轨迹（`agent_history`：任务 / 回复 / 工具 / 文件 / 原始需求，≤4000 字、最近 6 任务；子 Agent 互不可见）；主控追问使用会话级历史（≤6000 字，含提问卡片摘要）。
- 首轮调研 / 写作 / 编码 / 评审阶段也通过会话工具循环产出文件：任务计划支持每个任务 1–5 个 `deliverables`（兼容旧单文件 `deliverable`），角色模型用 `write_file` / `edit_file` 写入全部计划交付文件并按需补充支撑文件，用 `run_command` 自验证；模型未写出计划文件时回退单文件生成与占位内容（失败发 `warning`）；修复复检轮在提示词中附带当前工作区产物清单，要求通过 `edit_file` / `write_file` 将修改写回已有产物（版本化落库并推送 `file_update`），复检轮同样使用会话工具读取 / 验证最新文件。
- 工具循环上限 256 轮模型调用 / 256 次工具调用，达到上限后终止并向模型与前端明确说明原因（详见第 5 节）。
- 前端对包含「工具调用已终止」的 `warning` 使用专属标题 toast（12 秒），其它 `warning` 保持「部分阶段已回退演示文案」提示（6 秒）。

## 9. 远端数据层、连接设置与回退

- **AG-UI 协议**：前后端统一以 AG-UI 1.0 事件交互（标准 `RUN_*` / `TEXT_MESSAGE_*` / `TOOL_CALL_*` / `STEP_*` 事件 + 业务 `CUSTOM` 事件）。本地 mock 与远端走同一条协议通路（`MockAgUiEncoder` → `AgUiDecoder` / 远端 SSE → `AgUiDecoder`）。
- **端点配置**：
  - `POST {endpoint}/sessions/{id}/stream`，请求体为 `RunAgentInput`，响应 `text/event-stream`（`data: <单行 JSON>`）；`endpoint` 不含 `/sessions/{id}/stream` 后缀。
  - 优先级：本地「连接设置」覆盖（`localStorage` 键 `atoms.connection.v1`）> `/api/config` 下发的 `AGUI_ENDPOINT`（后端托管前端且未显式配置时自动推导同源 `<origin>/api/ag-ui`；`/api/config` 不可用时回退构建期 `VITE_AGUI_ENDPOINT`）> 本地 mock。
- **连接设置页**：侧栏齿轮进入 `/settings`（「连接设置」），查看当前数据模式 / AG-UI 端点 / 远端同步状态；填写后端地址（如 `http://127.0.0.1:8080`，无需 `/api` 或 `/ag-ui` 后缀）→「测试连接」调用 `GET {base}/api/health` 展示 `llm_mode` / `sandbox_runtime`，并继续携带鉴权头调用受保护的 `GET {base}/api/projects` 验证访问令牌（401 提示「后端已启用访问控制：访问令牌缺失或无效」，其它非 200 提示 `鉴权检查失败（HTTP N）`）→「保存并应用」立即按新地址重新拉取项目与会话；「恢复默认」清除覆盖回到本地演示。地址 / 令牌变化或保存 / 重置后会丢弃过期的测试响应。页面另提供掩码 `API Token` 输入（`localStorage` 键 `atoms.authToken.v1`），保存 / 清除后自动注入 `Authorization: Bearer <token>` 并刷新工作区（用于启用后端 `API_TOKEN` 的场景）。
- **平台系统配置：Agent 系统提示词**：连接设置页底部提供「Agent 系统提示词」区块，列出主控调度 / 调研 / 写作 / 编码 / 评审 5 个角色的内置默认值、当前生效值、角色说明与「默认 / 已自定义」状态；支持逐角色编辑保存与恢复默认（`GET /api/settings/agent-prompts`、`PUT /api/settings/agent-prompts/{id}`、`DELETE /api/settings/agent-prompts/{id}`）；存在未保存草稿时恢复默认会先确认，保存后后续模型调用（含首轮工具调用、任务规划、修复复检与追问）立即使用新提示词。自定义值持久化在 SQLite `agent_prompts` 表（迁移 `0011`），未配置或读取失败时回退内置默认提示词；本地演示模式显示需先连接后端的提示。
- **模型用量统计**：连接设置页新增「模型用量统计」区块（`UsageSection`），仅远端模式拉取 `GET /api/usage`，展示总 Token（含输入 / 输出）、调用次数、费用估算、模型数、按角色 / 模型明细、会话用量 Top 与预算状态（未启用 / 已启用 / 已超限，按启用维度展示已用 / 上限与剩余，`GlobalUsage.budget` 与后端 `UsageBudget` 字段一一对应）；本地模式显示连接后端提示，请求失败 / 401 静默显示空态（不阻塞页面并防止过期响应覆盖）；会话页头另展示会话级用量 chip（`GET /api/sessions/{id}/usage`）。`LLM_BUDGET_TOKENS` / `LLM_BUDGET_COST_USD`（默认 0 不启用，仅真实模型模式检查）任一维度达到或超过阈值时，新运行启动返回 429 `too_many_requests`「模型用量预算已超限（…）」。
- **远端数据层（REST）**：`src/lib/remoteData.ts` 封装健康探测（按 base + 30 秒 TTL 缓存）与项目（含 `instructions`）/ 会话 / 消息 / 任务 / 文件（含新建 / 重命名 / 删除）/ 步骤 / 运行记录 / 会话分叉 / 会话与全局用量 / 命令执行策略 / 跨会话搜索的读写；字段 snake_case 直传（仅 `AgentRole.personName` 为 camelCase）。`workspace` 新增文件新建 / 重命名 / 删除 action（本地 mock 与远端双路径）、会话分叉 action（远端成功后加入 sessions 并切换活动会话，本地复制消息 / 任务 / 文件 / 步骤与文件版本并归一化在途状态（清空 `run_ref`、重映射 `task_ref`、追加 `fork` 初始版本）；401 / 429 / 503 与业务 4xx 不回退 mock）以及会话工作区命令执行审批策略读写 action（失败按原策略回退并提示）。
  - 远端模式由 `AGUI_ENDPOINT` 自动开启；`VITE_REMOTE_DATA=1` 显式开启，`VITE_REMOTE_DATA=0` 强制关闭。
  - 启动时拉取 `GET /api/projects` 与 `GET /api/sessions` 写入本地状态，进入会话（或刷新）时并行拉取会话的 `messages` / `tasks` / `steps` / `runs` 与文件元数据（`GET /api/sessions/{id}/files?meta=1`）恢复历史；打开文件时再按需调用 `GET /api/files/{id}` 加载正文（同一文件并发去重，`hydrate_file_content` 不覆盖流式或已有正文的本地文件），导出前加载当前会话待加载文件正文。
  - 新建 / 更新 / 删除项目与会话先乐观更新本地再调用对应 REST 接口（创建时提交本地生成的 `id`，后端沿用该 id）。
  - `user` 消息与 `running` 状态由 AG-UI 流式端点统一落库，前端不重复写入。
- **写入队列分类与手动恢复**：远端写操作失败时，网络错误 / 5xx / 408 / 429 入队并标记后端降级、按 1s→30s 退避自动探测恢复补发；队列条目（可序列化写操作）持久化到 `localStorage`（`atoms.writeQueue.v1`）并刷新后恢复，清空时移除；通过 `BroadcastChannel`（不可用时 storage 事件回退）在标签页间同步队列变化并触发对账，避免广播循环；409 冲突与 404 以远端为准对账（冲突提示 / 删除 404 幂等）；401 鉴权失败不标记降级、不自动重试，页面与 toast 标题提示「需要访问令牌」且不回退本地（手动保存地址 / 令牌或刷新工作区后解除阻塞并重新探测）；其它永久 4xx 提示「远端写入失败」并核对远端状态，不阻塞后续队列。恢复补发中如遇冲突 / 永久 4xx 会继续后续项并在结束后以远端列表重新对账；后续新写操作在补发期间继续排队。
- **Workspace context 拆分**：`WorkspaceProvider` 拆为 state / actions / remoteStatus 三个 context（`useWorkspaceState` / `useWorkspaceActions` / `useWorkspaceRemoteStatus`，保留聚合 `useWorkspace` 兼容旧调用）；actions 集合稳定不随流式 delta 重建，流式消息 / 文件增量只重渲染 state 消费者，远端回退状态变化只影响 remoteStatus 消费者；`SessionPage` 的派生数据使用 `useMemo` 稳定引用，重组件 `CodePanel` / `SessionComposer` / `InfoPanel` / `ChatTimeline` / `SessionHeader` 使用 `React.memo` 并在父级保持回调稳定（如 `handleResume` 通过 ref 读取流式状态，避免每个 delta 重建 props）。队列消息仅在真正启动（`sendPrompt` 的 `onLaunch`）时出队，切换会话 / 停止不会丢失排队消息；`useSessionRun` 拆出 `useRunAnswer` 与 `usePromptQueue` 管理提问与队列。
- **重连与收尾语义**：AG-UI 重连带 `after` 游标续传（进程重启后的 `run_events` 日志重放同样支持，游标匹配 `run_id` 时跳过事件作为 mapper 预热）；无游标从头重放时解码器跳过 `CUSTOM` 快照已包含的正文重复前缀，游标所属 run 与当前活动运行 / 日志所属 run 不一致时忽略游标从头重放；日志重放流以 `CUSTOM replay_complete` 标记重放阶段结束、不补发 `RUN_ERROR`；`replay_complete` 不是运行终止信号（仅 `session_done` / `error` 结束运行），流在 `replay_complete` 后结束时前端继续重连或刷新会话状态以避免停在 `running`；标准 `RUN_FINISHED` 或流结束会结算未完成流式消息，`CUSTOM session_done` / `error` 会按会话收尾流式消息、工具、运行记录与未关闭终端行；重连遇 401 / 429 / 503 终止重试并提示（401 触发鉴权提示）。
- **远端不可用与业务拒绝**：探测失败、超时或 5xx 等不可用错误标记降级（TTL 内不再重复请求），操作回退本地 mock / `localStorage`，页面顶部显示「后端不可用，已回退本地演示」提示条（支持自定义标题如「需要访问令牌」，附失败原因与关闭按钮）及 toast；流式 / 运行 / 终端请求返回 401 / 429 / 503 属于业务拒绝（鉴权失败 / 限流 / 服务关闭或暂不可用）：提示原因并以 `error` 收尾，不回退本地 mock；若远端已输出部分事件后才中断，同样只收尾不重复播放演示。文件新建 / 保存 / 版本 / 回滚 / 删除、快照、策略读写、分叉与加载正文接口统一按同一策略处理（`lib/workspace/remoteFailure.ts`）；远端已启用但处于降级脱离状态时，文件新建 / 重命名 / 删除 / 保存 / 回滚直接拒绝并提示「后端暂不可用」，避免仅修改本地在恢复后被远端快照覆盖（本地演示模式仍走本地修改）；远端恢复 / 手动刷新成功后递增恢复代数，自动重新加载当前会话详情、审批策略、审批记录与用量；流式启动 / 重连 / 沙箱拒绝状态由 `lib/remoteErrorPolicy.ts` 统一分类（`auth` / `business` / `degrade`）：401 走鉴权提示不降级，429 / 503 与其它 4xx 属于业务拒绝不降级，网络错误与其它 5xx 才标记后端降级。
- **本地演示模式全局搜索与命令面板**：侧栏搜索在本地演示模式同样可用（`lib/localSearch.ts` 在当前工作区消息正文与文件正文中做大小写不敏感子串匹配并生成命中片段，`SearchDialog` 统一承接远端 / 本地结果并跳转会话）；`Cmd/Ctrl+K` 命令面板（回首页 / 项目 / 连接设置 / 打开搜索）与全屏终端 / 代码面板浮层均复用 `useModalFocus` 焦点陷阱与弹层栈（焦点在容器自身时 Tab / Shift+Tab 同样首尾回绕，Esc 仅栈顶响应）。
- 完整接口清单、curl 示例与 AG-UI 映射表见 `rust-backend/docs/API.md`。

## 10. 管理员登录与访问控制

- **单管理员登录（可选，默认关闭）**：在 `.env` 设置 `AUTH_ENABLED=true` 并提供 `ADMIN_USERNAME` + `ADMIN_PASSWORD`（至少 12 字符且包含 3 类字符），或直接提供 Argon2id PHC 哈希 `ADMIN_PASSWORD_HASH`；密码使用 Argon2id（64 MiB / 3 轮）校验。前端探测到登录启用且未登录时展示登录页（`LoginPage` / `AuthGate`），登录后会话令牌仅以 SHA-256 落库（`auth_sessions`，迁移 `0015`），通过 HttpOnly + SameSite=Strict 的 `atoms_session` Cookie 下发，默认 12 小时绝对有效期，修改管理员凭据后旧会话自动失效。
- **CSRF 与公开端点**：写请求与带副作用的流式 GET（`GET /api/sessions/{id}/stream`）需携带 `X-CSRF-Token` 头（前端自动注入）；`GET /api/health`、`GET /api/health/live`、`GET /api/config`、`/api/auth/{login,session,logout}`、`OPTIONS` 预检与预览 iframe 只读静态资源 `GET /api/sessions/{id}/preview/...` 保持公开。登录接口按 IP / 用户名独立限流并限制并发密码校验；开启登录后公开健康检查不再暴露模型与沙箱细节，SQLite 数据目录 / 文件权限收紧为 `0700` / `0600`。
- **与 `API_TOKEN` 并存**：保留 Bearer Token 作为 API 客户端鉴权，二者可同时使用；显式 `CORS_ORIGIN` 支持凭据，`*` 不开启凭据；HTTPS 反向代理部署建议设置 `AUTH_COOKIE_SECURE=true`。完整环境变量见 README 与 `rust-backend/.env.example`。

## 11. 会话导出

- 页头「导出会话」支持导出为 **Markdown**、**JSON** 或 **HTML**，包含消息、任务、产出文件、过程步骤与运行记录；HTML 导出为自包含离线页面（`buildSessionHtmlExport`，全部内容 HTML 转义、内联样式、CSP 禁用脚本与外链）；远端模式下导出前会先加载当前会话待加载的文件正文，部分加载失败时提示「部分文件正文加载失败」并继续导出。

## 12. 目录结构详解

```
atoms-demo/
├── app/frontend/              # 前端（React 19 + Vite 8 + TypeScript + Tailwind 4 + React Router 7 + shadcn/ui）
│   ├── src/
│   │   ├── pages/             # HomePage / SessionPage（含 session 子组件 continuePrompt）/ ProjectsPage（含 projects 弹窗）/ SettingsPage / LoginPage / ComingSoonPage / NotFoundPage
│   │   ├── components/        # chat（时间线、消息气泡、卡片、输入栏、WriteApprovalDialog）、panel（信息面板、代码面板含 code 弹窗 / 终端（含运行输出）/ 预览停靠区 / CheckpointDrawer）、layout（Sidebar / SearchDialog）、settings（UsageSection / ApprovalAuditSection 等）、common、ui
│   │   └── lib/               # types、store、workspace（拆分 state/actions/remoteStatus，fileActions / fork / checkpoints）、remoteData、connection、demoEngine、agui、aguiClient、sandboxClient、config、editorLeaveGuard、markdown、highlight、fileTree、formatter、sessionTitle、sessionExport、sessionSteps、terminalHistory、seed
│   ├── tests/                 # unit（纯函数 / 数据层）、integration（组件与页面）、e2e（Playwright）
│   ├── DESIGN.md              # 视觉与交互设计规范
│   └── README.md              # 前端目录与命令说明
├── rust-backend/              # 后端（Rust edition 2024，adk-rust + axum + sqlx/SQLite）
│   ├── src/                   # main、lib、config、state、db、models、repo（files / projects / search / sessions / usage / approvals / attachments 等）、mock、orchestrator（mod / flow / ask / stream / tools / approval / context / hub / run / journal）、planner、agent_tools、agent_history、ask_user、questions、agui（mapper / constants）、title、session_context、context_retrieval、attachments、approvals、text、sandbox（含 command / container / exec / runtime / workspace）、preview（assets / build / plan）、safe_fs、agents、auth、http_guard、routes（含 metrics / usage）、error
│   ├── migrations/            # 0001–0023 SQL 迁移（0016 性能索引、0017 项目规范、0018 模型用量、0019 命令执行审批策略、0020 运行事件日志、0021 FTS5 全文索引、0022 会话用量聚合索引、0023 FTS 仅终态行入索引）
│   ├── tests/                 # REST / AG-UI / 沙箱 / LLM 产物 / 交互 / 工具调用 / 角色历史 / 追问分派 / 多问题卡片 / 静态托管 / HTTP 加固 / 懒加载文件 / 运维指标与并发上限 / 启动退出回收 / 项目规范与角色模型路由 / 文件重命名 / 命令审批 / 用量统计 / 搜索 / 分叉 / DOCX-PDF 抽取等集成测试（内存 SQLite、FakeLlm；真实容器分支按需启用）
│   ├── docs/API.md            # 接口文档（REST、SSE、AG-UI 映射表、前端对接说明）
│   ├── .env.example           # 环境变量示例
│   └── README.md              # 后端部署与配置说明
├── docs/                      # 本文档、验收指南、评审记录、assets/screenshots 截图
└── README.md                  # 项目总览与快速开始
```

## 13. 测试体系与验证状态

### 前端（三层测试）

```bash
cd app/frontend
pnpm run lint && pnpm run typecheck && pnpm run build
pnpm exec vitest run tests/unit tests/integration
pnpm exec playwright test tests/e2e

# 真实后端 Node 沙箱 / React 预览 e2e（前置：后端 + Podman/Docker + Node 镜像；真实模型用例还需 LLM_ENABLED=true）
E2E_REAL_BACKEND=1 E2E_BACKEND_URL=http://127.0.0.1:8080 \
  pnpm exec playwright test tests/e2e/react-preview.spec.ts
```

- **单元测试（`tests/unit`）**：格式化（含 token / 费用格式化）、高亮、文件树、标题规则、导出、终端历史 / 补全、步骤中断判定（`sessionSteps`）、继续协作提示词（`continuePrompt`）、AG-UI 编解码与客户端（含重放重复前缀去重、RUN_FINISHED 结算、远端不可用回退、缺失终止事件补发 `error`、401 / 429 / 503 业务拒绝、404/409 业务错误）、沙箱客户端（默认命令、`composeRunCommand`、流提前结束补发失败终态、401/429/503 拒绝与预览客户端 mock / 远端 / 错误与 204 处理）、演示引擎、工作区归约（含 `hydrate_file_content` 与本地版本裁剪）、Workspace context 拆分（state / actions / remoteStatus 隔离与引用稳定）、远端数据层（`remoteData`：开关 / 基址 / 探测缓存 / 字段映射 / 401 / 可重试与永久 4xx 判定 / 文件元数据与 `isFileContentPending` / 提问回答与中断 / Agent 提示词接口映射 / 项目规范 / 文件重命名 / 会话分叉 / 命令执行策略 / 用量 / 搜索接口映射）、工作区任务 6 动作（文件新建 / 重命名 / 删除、会话分叉、命令审批策略的本地与远端 / 业务拒绝行为）、远端写队列（401 不自动重试与手动恢复、永久 4xx 不阻塞队列、降级补发与对账）、连接设置（地址规范化 / 健康检查解析 / 受保护接口令牌校验）、访问令牌存储与请求头注入（`authToken`）、编辑器离开守卫（`editorLeaveGuard`）、Markdown 安全渲染（raw HTML 禁用 / 危险协议链接拦截）、消息分段归并（`messageSegments`）与即将上线功能注册表（`features`）。
- **集成测试（`tests/integration`）**：代码面板（草稿保护 / 冲突横幅 / 站内导航与 beforeunload 确认 / 按需加载占位、失败重试与禁用操作 / 新建、重命名、删除文件与草稿 / 流式禁用）、终端面板（含合并的运行输出、状态 / 重跑与参数 / 完整命令控件、会话切换输入重置）、应用预览面板（mock 自动加载、构建失败日志与重试、就绪与停止、iframe 地址）、聊天卡片、会话页（导出前懒加载正文、窄视口、回退提示、运行参数全流程、会话文件管理与审批策略切换、继续协作入口）、会话分叉（页头分叉并导航 / 拒绝时保留当前会话并提示 / 快照抽屉按快照分叉）、全局搜索（消息与文件命中并跳转 / 空态 / 错误态与 Esc 关闭）、模型用量（会话页头用量 chip、设置页全局用量区块、失败静默与本地提示）、命令审批（策略切换、命令审批对话框、审批审计面板命令类型）、远端工作区（元数据水合 / 按需加载 / 降级与 401 处理 / 写同步 / 刷新恢复 / 回退）、文件版本（账号鉴权 401 提示与回滚）、404 路由、项目页会话管理（搜索 / 行内重命名 / IME 与删除确认 / 项目规范展示与编辑）、连接设置页（状态展示 / 地址校验 / 测试连接 / 保存与恢复默认 / API Token 保存清除与测试连接携带令牌 / 测试请求代次防竞态 / Agent 系统提示词加载、保存、恢复默认确认、本地提示、连接与令牌切换重载及失败重试）。
- **端到端测试（`tests/e2e`）**：样例会话全流程、首页发送需求全流程、会话标题、会话导出、窄视口布局、连接设置页（基于本地 mock 演示引擎）；`react-preview.spec.ts` 在 `E2E_REAL_BACKEND=1` 时针对真实后端验证 Node 沙箱镜像选择、Vite 构建与可交互预览（固定 2048 单组件 / 多文件 Vite 项目 / 真实模型按指定提示词生成 2048 / 静态预览隔离四个用例）。

| 检查项 | 结果 |
| --- | --- |
| 后端构建（Rust 1.95.0 / 1.100.1） | 通过 |
| 后端 `cargo test` | **555 项全部通过**：298 单元 + 集成 257 项（33 组：`agent_history` 1 + `agent_prompts_api` 5 + `agent_tools` 8 + `agui_stream` 8 + `ask_user` 12 + `attachment_extract` 3 + `attachments_api` 10 + `auth_api` 13 + `auth_login_api` 19 + `command_approval` 7 + `context_governance` 5 + `eval_replay` 1 + `features_api` 6 + `file_versions` 6 + `follow_up_dispatch` 7 + `fork_api` 7 + `http_hardening` 7 + `interaction` 8 + `lazy_files` 5 + `llm_artifacts` 23 + `ops_platform` 5 + `parallel_subagents` 4 + `preview_api` 9 + `rest_api` 21 + `run_journal` 6 + `runtime_recovery` 1 + `sandbox_api` 11 + `search_api` 10 + `session_lifecycle` 6 + `static_frontend` 4 + `usage_api` 7 + `workspace_checkpoints` 5 + `write_approval` 7 = 257 项） |
| HTTP 加固与统一错误信封 | 集成测试通过：静态页面 / 资源 / SPA 回退带安全头与前端 CSP（`img-src` / `connect-src` / `frame-src` 放开 http(s)，不放行 ws/wss）；`/api` 带 `Cache-Control: no-store` 且无静态 CSP；未知 API 404、405（保留 `Allow`）、畸形 JSON 400、缺少字段 422、415、413 与已有 JSON 错误均保持统一 `{"error":{"code","message"}}` 信封；与 CORS 响应头共存 |
| 文件列表元数据模式 | 集成测试通过：`?meta=1` / `?meta=true`（大小写不敏感）返回空 `content` 并保留元数据；未知 / 缺失 `meta` 回退完整模式；缺失会话 404；`GET /api/files/{id}` 仍返回完整正文 |
| 项目规范 / 文件重命名 / 按角色模型路由 | 集成测试通过（`tests/features_api.rs` 6 项）：项目规范 trim / 更新 / 清空 / 8000 字符上限 / 400，规范以 `【项目规范】` 注入模型提示词；文件重命名仅更新 `name` / `path` / `language`、保留正文与版本、非法载荷与路径 400、冲突 409、缺失 404；各角色模型按 `LLM_MODEL_*` 路由（规划保持主模型、澄清 / 决策 / 汇总使用 lead） |
| 命令执行审批与模型用量 | 集成测试通过（`tests/command_approval.rs` 7 项、`tests/usage_api.rs` 7 项）：`exec_policy` 默认 `auto` / 校验 / 按会话持久化、`ask` 下 `run_command` 批准后执行 / 拒绝返回原因 / 超时 `expired` / 中断 `cancelled` / 子 Agent 生效 / 审批记录隔离；`usage_metadata` 落库与会话 / 全局汇总（token、费用、`by_role`、会话 Top）、无用量不落库、接口鉴权 |
| 跨会话搜索 / 会话分叉 / 附件抽取 | 集成测试通过（`tests/search_api.rs` 10 项、`tests/fork_api.rs` 7 项、`tests/attachment_extract.rs` 3 项）：搜索消息与文件命中 / 片段 / `limit` 默认与上下限 clamp / 空查询 / 通配符转义 / 鉴权；分叉复制与 `fork` 版本 / 按消息截断 / 按快照 / 404 与标题截断 / 在途状态归一化与时间戳保留 / 鉴权 401；DOCX / PDF 抽取物化为 `.extracted.txt`、唯一路径、Agent 工具可见与删除回收、非法文件仅二进制 |
| 并发上限与运行指标 | 集成测试通过：`GET /api/metrics` 字段与活跃计数、受 `API_TOKEN` 保护；`MAX_ACTIVE_RUNS=1` 时第二个会话 429 `too_many_requests`（AG-UI 与旧版 SSE 均映射），同会话 409 优先；`MAX_CONCURRENT_SANDBOX_TASKS=1` 时终端 / 运行 / 预览均 429 且预览不残留 `building` 占位；`run_command` 共享上限；后台任务闸门关闭 / 等待 / 计数与释放测试通过 |
| 启动 / 退出回收 | 集成 + 单元测试通过：启动时回收残留 `running` 运行记录为 `failed` 并保留已有退出码 / 结束时间；退出等待覆盖在途后台任务；沙箱后台任务闸门拒绝关闭后的新任务并唤醒等待方 |
| 沙箱网络开关 | 单元 / 集成测试通过：默认 `none`，`SANDBOX_NETWORK_ENABLED=true` 为 `default`；`/api/health` 返回 `sandbox_network_enabled` |
| 沙箱镜像选择 | 单元 + 集成测试通过：前端首条用户消息（React / Node / HTML 等）选择 `node:24-bookworm`，其余需求与无消息会话使用默认 `rust:1-bookworm`，后续追问不改变会话镜像 |
| 应用预览（路线 A） | 单元 + 集成 + 历史实机通过：静态 HTML 预览托管 / 入口重定向 / SPA 回退 / MIME / 路径穿越防护 / 重建与清理；模拟运行时 React 明确失败提示；历史真机 Podman + `node:24-slim` 在启用默认网络容器内完成 `npm install && vite build`，单组件会话首次 86 秒、二次 13 秒就绪，含 `.tmp` 文件/目录冲突的项目会话首次 96 秒就绪；会话级 npm 缓存 + 保留 `node_modules` 复用缓存；预览构建结束后自动销毁临时联网容器 |
| 后端直接托管前端 | 历史实机通过：`pnpm run build` 后访问后端根路径返回页面，SPA 路由回退、静态资源与 MIME、`/api` 正常、未知 API JSON 404、同源 `AGUI_ENDPOINT` 推导 |
| 真实容器分支（`ATOMS_REAL_CONTAINER_TESTS=1`） | 已以 `ATOMS_REAL_CONTAINER_TESTS=1` + Podman 6.2.0 + `rust:1-bookworm` 实机复跑通过（1 passed）：`.py` 产物在只读根文件系统沙箱内运行成功；历史验证覆盖 `python3` / `rustc` / `cargo` 版本检查与删除会话回收容器 |
| 前端 `lint` / `typecheck` / `build` | 通过（本轮已复跑） |
| 前端 Vitest（`tests/unit` + `tests/integration`） | **81 个文件 913 项全部通过**（含项目规范、代码面板文件管理、模型用量、命令审批与审计、全局搜索、会话分叉、继续协作、并行子 Agent 交错事件归并与双流式消息不串消息、消息分段归并 / 功能注册表、附件上传 / 选择 / chips / 失败重试 / 下载鉴权 / 本地 mock 元数据持久化 / 切换会话 / 卸载后在途上传清理服务端残留附件，以及既有编辑器 / 草稿 / 快照 / 审批 / 事件解码 / 持久化 / 设置等测试） |
| 前端 Playwright 默认 e2e | **6/6 通过**（本地 mock 演示引擎，本地 Chromium 全量复跑通过；`react-preview.spec.ts` 在设置 `E2E_REAL_BACKEND=1` 时另跑真实后端预览 e2e，mock 模式下跳过） |
| 真实后端 Node / 预览 e2e（`E2E_REAL_BACKEND=1`） | 本轮复跑 **3 passed + 1 skipped**（mock LLM + Podman + `node:24-slim`；已纳入 CI `real-backend-e2e` job）：固定 2048 单组件、多文件 Vite 项目两个构建 fixture 与静态预览隔离 fixture 通过（Node 镜像选择、方向键合并 / 计分 / 重新开始、opaque origin 模块脚本与 localStorage 兜底、父页面隔离）；真实模型用例因未启用真实模型跳过 |
| 真实模型联调（OpenAI 兼容 `deepseek-v4.1-flash`） | 历史实测：模型生成计划与 4 个交付文件（含 `.py`），无回退 `warning`；生成的脚本在 Podman 容器运行成功；真实工具调用（`list_files → read_file → run_command → write_file`）为流程改造前实测。真实模型 `AskUserQuestion` 按需提问与追问 `dispatch_agent` 分派由 FakeLlm 集成测试覆盖（`llm_artifacts` / `follow_up_dispatch` / `ask_user`） |

### 后端测试命令

```bash
cd rust-backend
cargo test

# 可选：真实容器分支（需要 podman/docker 与镜像）
ATOMS_REAL_CONTAINER_TESTS=1 cargo test --test sandbox_api \
  run_python_artifact_in_real_container_when_enabled -- --nocapture
```

- 单元测试内嵌于 `src/*.rs` 的 `#[cfg(test)]` 模块（配置、沙箱命令校验、标题规则与 20 秒单次超时回退、mock 文案、planner 解析 / 清洗、AG-UI 映射、EventHub 字节预算、后台任务闸门与会话锁、HTTP 错误改写、auth 限流等）。
- 集成测试位于 `tests/rest_api.rs`、`tests/agui_stream.rs`、`tests/llm_artifacts.rs`、`tests/sandbox_api.rs`、`tests/interaction.rs`、`tests/agent_tools.rs`、`tests/agent_history.rs`、`tests/ask_user.rs`、`tests/follow_up_dispatch.rs`、`tests/agent_prompts_api.rs`、`tests/attachments_api.rs`、`tests/attachment_extract.rs`、`tests/auth_api.rs`、`tests/auth_login_api.rs`、`tests/command_approval.rs`、`tests/context_governance.rs`、`tests/eval_replay.rs`、`tests/features_api.rs`、`tests/fork_api.rs`、`tests/parallel_subagents.rs`、`tests/run_journal.rs`、`tests/session_lifecycle.rs`、`tests/file_versions.rs`、`tests/http_hardening.rs`、`tests/lazy_files.rs`、`tests/ops_platform.rs`、`tests/preview_api.rs`、`tests/runtime_recovery.rs`、`tests/search_api.rs`、`tests/static_frontend.rs`、`tests/usage_api.rs`、`tests/workspace_checkpoints.rs`、`tests/write_approval.rs`（内存 SQLite、`demo_delay_ms=0`、模拟沙箱运行时；`llm_artifacts` / `features_api` / `command_approval` / `usage_api` 注入 FakeLlm / ScriptedLlm；`attachment_extract` 验证 DOCX / PDF 抽取物化、Agent 工具可见、唯一路径与非法文件仅二进制；`features_api` 验证项目规范持久化与提示词注入、文件重命名与按角色模型路由；`command_approval` 验证 exec-policy 默认 / 校验、ask 模式 run_command 审批批准 / 拒绝 / 超时 / 取消与子 Agent 生效；`usage_api` 验证 usage_metadata 落库、会话 / 全局汇总、无 usage 不落库与鉴权；`fork_api` 验证分叉复制 / 按消息截断 / 按快照 / 404 与标题截断 / 在途状态归一化与时间戳保留 / 鉴权 401；`search_api` 验证跨会话消息与文件命中 / limit 与上限 clamp 50 / 空查询 / 通配符转义 / 鉴权；`agent_history` 验证按角色重建历史；`ask_user` 验证多问题卡片应答接口校验与兼容；`follow_up_dispatch` 验证追问 `dispatch_agent` 分派、消息顺序与取消回收；`agent_prompts_api` / `auth_api` / `file_versions` 覆盖平台配置、鉴权限流与版本；`http_hardening` 验证安全头 / CSP / `no-store` / 统一错误信封；`lazy_files` 验证元数据模式与单文件完整正文；`ops_platform` 验证指标与并发上限 429/409；`runtime_recovery` 验证残留运行记录回收；`run_journal` 验证运行事件落库 / 中断后重放 / 游标预热 / 启动隔离与重放完成后 204；`eval_replay` 验证确定性评测回放基线；`session_lifecycle` 验证会话 / 项目删除与运行登记锁互斥、中断状态保护；`static_frontend` 使用临时 `dist` 目录验证静态托管与端点推导；`preview_api` 使用临时沙箱工作目录验证静态预览托管、路径穿越、重建清理与 React 模拟运行时提示）。

## 14. 已知限制

- **真实模型模式的产物形态**：首轮每个任务可规划 1–5 个交付文件（首个为主交付文件，兼容旧单文件格式），由模型通过会话工具写入（模型未写出时回退单文件生成与占位内容）；修复复检轮与复检通过工具写回 / 验证已有产物；首轮互不依赖的子 Agent 阶段按 `MAX_PARALLEL_SUBAGENTS` 有界并行执行（评审 / 修复复检 / 汇总等其余阶段仍顺序执行），整轮耗时仍取决于模型速度与额度，并发上限建议结合供应商限流调整。
- **真实 LLM 依赖外部服务**：需自备 OpenAI 兼容服务的 Key 与可达的 Base URL；模型输出长度与质量受模型与提示词约束，失败时按级别回退演示计划 / 占位内容 / 演示文案并发送 `warning`。
- **自动化前端 e2e 覆盖范围**：默认套件（6 条）仍走本地 mock；真实后端 Node / React 预览链路已有 `tests/e2e/react-preview.spec.ts`（`E2E_REAL_BACKEND=1`，含真实模型 2048 提示词用例），其余真实模型链路（如 Python / Rust 产物运行）仍通过后端集成测试与接口级实测验证。
- **工具调用范围与限制**：会话工具在首轮各角色（调研 / 写作 / 编码 / 评审）、修复复检轮、复检、多轮追问与追问分派子 Agent 中启用；规划前澄清与评审后决策仅声明 `AskUserQuestion`；`dispatch_agent` 每次追问最多 3 次、`AskUserQuestion` 每次工具循环最多 2 次（评审后决策循环最多 1 次）；`run_command` 受终端白名单限制（不含 `sh` / `bash`、`cd` 等），模型可能需要自行调整命令；仅模拟运行时下自动回退模拟执行，真实运行时容器准备 / 启动或执行失败返回 `ok=false` 与失败原因。
- **前端本地缓存与远端数据并存**：远端模式下项目 / 会话列表、会话历史在启动与进入会话时从后端恢复，同时仍写入本地持久化（IndexedDB，不可用时回退 `localStorage`）作为离线缓存；`user` 消息与运行态由 AG-UI 流式端点统一落库；后端不可用（网络错误 / 5xx 等）时整条链路回退本地 mock / 本地持久化，401 / 429 / 503 与永久 4xx 属于业务拒绝，不回退本地 mock。
- **沙箱为演示级隔离**：单会话单容器、无交互式 PTY、命令级白名单；容器始终 `--cap-drop=ALL` 并仅保留 `DAC_OVERRIDE` / `FOWNER`、`--security-opt=no-new-privileges`；`SANDBOX_PREVIEW_NETWORK` 留空时启动日志会告警预览容器使用运行时默认网络（可能访问内网 / 云元数据地址）；PDF / DOCX 抽取在 blocking 线程池执行并有 10 秒超时与 32 MiB PDF 输入上限；白名单内的解释器（`python3` / `node` / `npx` / `sqlite3` / `cargo` 等）可执行任意脚本或内联代码，这是模型自主验证工作区的预期能力，因此命令白名单只作首词级防线，强隔离需依赖容器只读根 / 默认禁网 / 资源与进程限制 / `SANDBOX_PREVIEW_NETWORK`，多人共享环境应改为命令模板白名单。
- **旧浏览器的浏览器前进 / 后退 history 保护**：代码面板未保存草稿已覆盖关闭 / 切标签 / 外部更新 / 站内链接与命令式导航（侧栏、返回首页）及 `beforeunload` 确认，并在支持 Navigation API 的浏览器中拦截前进 / 后退（`navigate` 事件，取消后地址栏与草稿不变）；不支持 Navigation API 的旧浏览器仍无法在 `popstate` 阶段阻止离开，需要强保护时请先保存或取消编辑。
- **本地持久化与存储配额**：工作区数据默认使用 IndexedDB（`atoms-workspace` / `snapshots`），IndexedDB 不可用或非配额写入失败时回退 `localStorage`（`atoms.multiagent.v1`），IndexedDB 保存成功后清理旧 `localStorage` 快照；连接覆盖、访问令牌、终端历史仍保存在 `localStorage`（`atoms.connection.v1`、`atoms.authToken.v1` 等）。配额不足时按现有降级策略裁剪文件版本 / 终端行 / 运行记录并告警；长列表 / 大文件已窗口化渲染，但超大文件正文仍受单文件 50 万字符与浏览器存储配额约束。
- **真实容器与真实 LLM 依赖外部环境**：真实容器集成测试需要本机 podman / docker 与镜像（未设置 `ATOMS_REAL_CONTAINER_TESTS=1`、运行时不可用或镜像缺失时按预期跳过）；真实模型与真实后端 Node / 预览 e2e 需要外部 OpenAI 兼容服务或容器运行时，当前本地环境缺失时相关分支跳过 / 回退，不代表功能在无外部环境时可端到端工作。
- **长会话摘要的取舍**：摘要仅在历史内容超过 `CONTEXT_SUMMARY_TRIGGER_CHARS` 时触发，模型摘要有信息损耗且依赖模型质量（失败回退本地摘要只做确定性截取）；`session_summaries` 每会话每作用域仅保留最新一条，不保存历史摘要版本；文件检索为词法匹配（无向量语义检索），专有名词或跨语言表述可能漏召回。
- **预览仅覆盖路线 A（静态构建产物）**：React 场景由内置 Vite 模板打包后静态托管，不支持 Vite dev server / HMR / SSR、常驻 Node 服务与入站端口发布（这些属于路线 B）；React 产物需具备 `.tsx` / `.jsx` 组件或含 React 标记的 `.js` / `.ts`，静态站点需含 `.html`；首次 `npm install` 需要容器可访问 npm registry（预览容器自动启用默认网络）；若会话含完整前端项目（存在带非空 `scripts.build` 的 `package.json` 且同目录有 `index.html`），优先按项目自身 `package.json` 执行 `npm install`（默认 `--ignore-scripts`）与 `npm run build`；否则单组件 React 产物套用内置模板（包版本固定为模板内的 React 18 + Vite 5）；预览响应带 CSP `sandbox allow-scripts allow-forms allow-modals; frame-ancestors 'self'`（并追加 `CORS_ORIGIN` 中显式配置的前端来源），iframe 不再授予 `allow-same-origin`；模型生成的页面运行在 opaque origin 下，无法读取主应用存储 / 调用同源 API，localStorage 由注入脚本在内存中模拟（刷新后不保留）。仍建议仅在可信环境运行模型生成代码。
- **访问控制为可选的单管理员 + 单令牌模式**：设置 `AUTH_ENABLED=true` 启用单管理员登录（Argon2id 密码哈希、HttpOnly + SameSite=Strict 会话 Cookie、写请求与带副作用流式 GET 校验 `X-CSRF-Token`、会话令牌仅以 SHA-256 落库、默认 12 小时绝对有效期、修改凭据后旧会话失效；登录接口按 IP / 用户名限流并限制并发密码校验，详见第 10 节）；也可设置 `API_TOKEN` 使用 `Authorization: Bearer <token>`（`GET /api/health`、`GET /api/health/live`、`GET /api/config`、`/api/auth/{login,session,logout}`、`OPTIONS` 预检与预览 iframe 只读静态资源 `GET /api/sessions/{id}/preview/...` 除外；`GET /api/metrics` 受保护），二者可同时使用，未设置时默认无鉴权；`RATE_LIMIT_PER_MINUTE` 提供内存级按 IP 限流（默认关闭，多实例不共享），`MAX_ACTIVE_RUNS` / `MAX_CONCURRENT_SANDBOX_TASKS` 提供进程内并发上限（默认 0 不限，多实例不共享；超限 429，退出期间 503），`MAX_PARALLEL_SUBAGENTS` 控制单轮首轮子 Agent 并行度（默认 4，`1` 串行）。无多用户体系与项目级权限；预览静态资源按高熵会话 id 作为能力凭证公开读取（后端生成的 `ses_*` 为 UUID 级随机值；自定义会话 id 需至少 12 字符且包含至少 6 个不同字符，避免 `demo` / `a` 等低熵值绕过；旧版本地缓存中 8 位随机 id 的会话仍建议通过反代保护预览或重新创建会话；静态站点构建会复制会话文件，对内容保密有要求时请用反代保护或关闭预览）。
- **演示阶段不做兼容性**：`edition = "2024"`、依赖均为最新稳定版，不承诺旧版本工具链兼容。

- **附件上传已知限制**：附件按会话存储（单文件默认 10 MiB、单会话 20 个 / 总计 50 MiB），不是资源库 / 跨会话复用；仅文本类附件与 DOCX / PDF（文本层）物化到工作区，二进制 / 图片不做视觉解析（模型只能看到清单与类型 / 大小，不能直接“看图片”）；DOCX 仅读取 `word/document.xml`（上限 8 MiB），PDF 仅用 `pdf-extract` 抽取文本层，均为纯文本输出（不保留版式 / 表格结构，不做 OCR），扫描版 / 纯图片 PDF、加密 PDF、旧版 `.doc` / RTF / 表格文档等不做抽取且仅二进制存储，抽取失败仅告警不影响上传，抽取文本截断至 500000 字符；本地 mock / 离线模式只保留元数据、不保存文件字节；已上传但未发送的附件若刷新页面或切换会话不会恢复到输入框（服务端记录保留到会话删除或手动清理）；危险 MIME 下载强制为 octet-stream 附件，浏览器不内联预览；单会话上传通过数据库写锁串行化，超大文件上传会占用请求体内存（上限受 `ATTACHMENT_MAX_BYTES` 约束）。
- **附件测试覆盖**：后端 `tests/attachments_api.rs`（10 项）覆盖上传 / 列表 / 下载 / 删除、文本物化与 Agent 工具可见、重名唯一路径、二进制与危险 MIME、文件名穿越清洗与空文件、单文件 / 数量 / 总量限制、鉴权与 404、并发上传上限、消息绑定与复用拒绝、首轮与追问模型上下文清单注入；`tests/attachment_extract.rs`（3 项）覆盖 DOCX / PDF 抽取物化为 `.extracted.txt`、列表 / 版本 / Agent 工具可见与删除回收、重名唯一路径、非法文件保持仅二进制不阻塞上传；前端 `tests/unit/attachments.test.ts`（12 项）与 `tests/integration/attachments.test.tsx`（7 项）覆盖 Composer 文件选择与 chips 状态、上传失败重试、发送携带附件 id、本地 mock 元数据持久化、远端消息下载带认证头、切换会话 / 卸载后在途上传完成时按返回 id 清理服务端残留附件等。
- **项目规范仅作用于真实模型**：`projects.instructions` 为单一纯文本字段（trim 后最多 8000 字符），不支持按会话覆盖或模板变量，追加在系统提示词末尾（`【项目规范】` 段）；演示编排不调用模型，不会使用该内容；项目规范修改后仅影响后续模型调用，不追溯历史会话。
- **按角色模型路由的边界**：`LLM_MODEL_LEAD / RESEARCH / WRITER / CODER / REVIEWER` 仅替换请求中的模型名，仍共用同一 `LLM_BASE_URL` / `LLM_API_KEY` / 超时与提示词；任务规划与会话标题使用主模型 `LLM_MODEL`，不会按角色覆盖；不支持按角色独立设置温度 / 参数或独立供应商；空 / 空白值回退 `LLM_MODEL`。
- **模型用量统计的边界**：仅真实模型调用且上游返回 `usage_metadata` 时落库，模型不返回用量（部分兼容服务或流式末尾无汇总块）时不会估算 token；`cost` 仅当上游返回费用时非零，不内置价格表；`calls` 按 HTTP 模型调用次数计（工具循环每轮、重试尝试、标题 / 规划 / 摘要 / 交付文件生成分别计数）；全局汇总仅返回用量最高的前 20 个会话，不支持按时间范围过滤、导出或自动降级路由；`llm_usage` 随会话删除级联清理，分叉不复制用量记录；预算阈值默认关闭，仅按全局累计判断（非运行前预估、不区分角色 / 模型），超限后真实模型模式的新运行返回 429（预算校验统一在编排运行启动入口 `run_session_events_with_attachments` 执行，演示模式不检查），已在途运行继续完成。
- **运行事件日志边界**：`run_events` 仅保存最近一轮事件（每会话最新 2000 条且近似字节预算 16 MiB，有界写入队列 2048），不做跨进程 LLM 请求中途断点续跑；重启后重放仅用于恢复时间线展示，挂起的审批 / 提问在启动恢复时收束，不会自动继续原运行。
- **命令执行审批的边界**：`exec_policy=ask` 仅拦截模型 `run_command` 工具调用（含子 Agent），不拦截用户主动调用的 `/run` 与 `/terminal`（用户本身已显式执行）；复用写文件审批表 / 事件 / `WRITE_APPROVAL_TIMEOUT_MS`（默认 300000 毫秒）与 `POST /api/approvals/{id}`，无独立按命令模板 / 参数设置策略或记住「总是允许」的能力；命令审批与写文件审批开关相互独立（分别按会话存储）；演示模式不调用工具，无命令审批。
- **搜索与分叉的边界**：搜索优先使用 SQLite FTS5 trigram 索引（迁移 `0021` 建表 + 迁移 `0023` 调整为仅终态行入索引，`streaming` 流式进度更新不写索引，消息与未删除文件正文在离开 `streaming` 后写入并保持同步；sqlx 捆绑 SQLite 已内置 FTS5 trigram）做短语子串匹配，查询短于 3 个字符或查询期 FTS 执行失败时回退参数化 `LIKE`（ASCII 大小写不敏感，两条路径均排除 `streaming` 行），不支持语义检索、按角色 / 时间过滤或附件字节 / 任务标题检索，消息与文件各最多返回 `limit` 条（默认 10，上限 50）；分叉不复制附件绑定、运行记录、会话摘要、工作区快照、预览产物、审批策略与审批记录，`from_checkpoint_id` 仅支持远端，副本标题固定追加 ` (副本)`，本地 mock 仅支持普通分叉；不会阻止对运行中会话发起分叉（副本按当前已落库数据复制并统一归一化在途状态：消息 `streaming` → `done`、提问 `waiting` → `skipped`、工具 `running` / `awaiting_approval` → `error`、任务 / 步骤 `in_progress` → `pending`、流式文件 → `done`）。
- **代码面板文件管理**：新建 / 重命名 / 删除仅针对会话工作区文件（不支持移动目录或批量操作）；重命名只更新 `name` / `path` / `language` 且不追加版本记录；删除为硬删除 `file_artifacts`（`file_versions` 随外键级联清理，不保留已删文件版本历史；附件记录本身保留，其 `materialized_path` 仅作展示参考）；流式写入中的文件禁止重命名 / 删除；本地 mock 模式文件版本仅保存在浏览器本地（最多 20 版），新建文件初始版本来源为 `initial`（仅本地内存模型；远端创建由后端处理）。

## 15. 后续可扩展方向

- 预览路线 B：常驻 Node 服务 / Vite dev server、端口发布与反向代理（含 HMR WebSocket），以及 React 模板自动使用会话自带的 `package.json` 依赖；预览网络默认改为受控内部网络或 egress 代理。
- 引入 `bollard` 等 Rust 原生 Docker API 替换 `sandbox.rs` 中的 CLI 调用，路由与事件协议无需改动。
- 为 `ag-ui` / `adk-rust` 依赖补充编译期契约测试与真实 HTTP 边界测试；真实容器测试与真实后端预览 e2e 已纳入 CI（`container` / `real-backend-e2e` job），可进一步将真实模型与 Python / Rust 产物运行纳入 e2e。
- 更多 Agent 角色与可配置的编排流程（当前固定主控 + 4 个子 Agent 角色与阶段顺序）。
- 按角色 / 会话进一步配置模型参数（温度、超时、上限）与多供应商路由，并支持项目规范按会话覆盖或模板化。
- 附件抽取扩展到 OCR（扫描版 PDF / 图片）、PDF 表格与版式保留，以及 `.doc` / `.xlsx` / `.pptx` 等更多文档格式。
- 搜索增加时间 / 角色 / 附件文本过滤与语义检索。
- 模型用量增加时间范围筛选、按模型价格表估算费用、预算分维度 / 告警推送与导出；分叉支持选择性复制（附件、快照、审批配置）与分支合并回源会话。
- 命令审批支持按命令模板 / 参数白名单策略与「本次会话总是允许」，并扩展至自定义工具审批。
