-- 0015_auth_sessions.sql — 单管理员登录会话表
-- 仅保存会话令牌的 SHA-256 哈希（不落库明文 Cookie 令牌）；CSRF 令牌随会话下发并在
-- Cookie 认证的非安全请求中通过 X-CSRF-Token 头校验。

CREATE TABLE IF NOT EXISTS auth_sessions (
    token_hash     TEXT PRIMARY KEY,
    username       TEXT NOT NULL,
    csrf_token     TEXT NOT NULL,
    credential_fp  TEXT NOT NULL,
    created_at     TEXT NOT NULL,
    expires_at     TEXT NOT NULL,
    user_agent     TEXT NOT NULL DEFAULT '',
    ip             TEXT NOT NULL DEFAULT ''
);

CREATE INDEX IF NOT EXISTS idx_auth_sessions_expires ON auth_sessions(expires_at);
