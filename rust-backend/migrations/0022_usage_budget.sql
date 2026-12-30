-- 0022_usage_budget.sql — 会话用量按角色 / 模型聚合索引（可重入）
-- 预算状态按全局 llm_usage 汇总计算（总 token 与 cost 与 llm_usage 列同单位）；
-- 单会话用量查询按 (session_id, role, model) 分组，补充覆盖该分组路径的复合索引。
CREATE INDEX IF NOT EXISTS idx_llm_usage_session_role_model
    ON llm_usage(session_id, role, model);
