/// 完整消息对象（含提问 / 指派 / 活动卡片与普通文本消息）。
pub const CUSTOM_MESSAGE: &str = "message";
/// 消息真正结束（与协议层为工具调用关闭文本分段的 `TEXT_MESSAGE_END` 区分）。
pub const CUSTOM_MESSAGE_END: &str = "message_end";
/// 提问卡片状态更新（已回答 / 跳过 / 自动继续）。
pub const CUSTOM_QUESTION_UPDATE: &str = "question_update";
/// 指派卡片状态更新（pending → accepted → done）。
pub const CUSTOM_ASSIGNMENT_UPDATE: &str = "assignment_update";
/// 工具调用完整对象（含 action / target / note / input / output / status）。
pub const CUSTOM_TOOL_UPDATE: &str = "tool_update";
/// Agent 写文件前审批状态更新（`approval` 为完整审批记录，含统一 diff）。
pub const CUSTOM_WRITE_APPROVAL_UPDATE: &str = "write_approval_update";
/// 模型思考过程增量（与正文、工具卡片按发生顺序交错下发）。
pub const CUSTOM_THINKING_DELTA: &str = "thinking_delta";
/// 重连流中的历史事件重放结束标记。
pub const CUSTOM_REPLAY_COMPLETE: &str = "replay_complete";
/// 重连流绝对事件游标（index 为该事件之后的绝对序号）。
pub const CUSTOM_STREAM_CURSOR: &str = "stream_cursor";
/// 任务新增或状态更新。
pub const CUSTOM_TASK_UPDATE: &str = "task_update";
/// 产出文件。`file` 携带完整 FileArtifact（`status=streaming` 时内容为空，后续由 `file_delta` 追加）。
pub const CUSTOM_FILE_CREATED: &str = "file_created";
/// 文件内容流式增量（代码面板实时刷新）。
pub const CUSTOM_FILE_DELTA: &str = "file_delta";
/// 文件状态或完整内容更新（流式写入结束）。
pub const CUSTOM_FILE_UPDATE: &str = "file_update";
/// 打开代码面板并聚焦到指定文件。
pub const CUSTOM_EDITOR_OPEN: &str = "editor_open";
/// 过程步骤完整对象（含 title / detail / agent_id / key）。
pub const CUSTOM_STEP_UPDATE: &str = "step_update";
/// 会话状态（running / done）。
pub const CUSTOM_SESSION_STATUS: &str = "session_status";
/// 会话标题（首条用户消息生成，`source` 为 message / llm / fallback）。
pub const CUSTOM_SESSION_TITLE: &str = "session_title";
/// 沙箱运行开始 / 输出 / 结束。
pub const CUSTOM_RUN_STARTED: &str = "run_started";
pub const CUSTOM_RUN_OUTPUT: &str = "run_output";
pub const CUSTOM_RUN_FINISHED: &str = "run_finished";
/// 交互式终端输出 / 命令结束。
pub const CUSTOM_TERMINAL_OUTPUT: &str = "terminal_output";
pub const CUSTOM_TERMINAL_DONE: &str = "terminal_done";
/// 会话结束。
pub const CUSTOM_SESSION_DONE: &str = "session_done";
/// 非终止告警（例如某阶段真实模型失败后回退演示文案）。
pub const CUSTOM_WARNING: &str = "warning";
