import { useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  KeyRound,
  Loader2,
  LogOut,
  Plug,
  RotateCcw,
  Save,
  Server,
  ShieldCheck,
  Trash2,
} from 'lucide-react';
import { AppShell } from '@/components/layout/AppShell';
import { AgentPromptsSection } from '@/components/settings/AgentPromptsSection';
import { ApprovalAuditSection } from '@/components/settings/ApprovalAuditSection';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { toast } from '@/components/ui/sonner';
import {
  clearConnectionOverride,
  getAgUiEndpoint,
  getConnectionOverride,
  isInsecureBackendBase,
  normalizeBackendBase,
  saveConnectionOverride,
} from '@/lib/config';
import { testBackendConnection, type ConnectionTestResult } from '@/lib/connection';
import { clearAuthToken, getAuthToken, saveAuthToken } from '@/lib/authToken';
import { isRemoteDataEnabled, remoteApiBase, resetRemoteState } from '@/lib/remoteData';
import { confirmEditorLeave } from '@/lib/editorLeaveGuard';
import { useAuth } from '@/lib/authContext';
import { useWorkspaceActions } from '@/lib/workspace';
import { cn } from '@/lib/utils';

/** 从 AG-UI 端点反推后端根地址（去掉 `/ag-ui`、`/api` 后缀）。 */
function baseFromEndpoint(endpoint: string): string {
  return endpoint
    .replace(/\/ag-ui\/?$/i, '')
    .replace(/\/api\/?$/i, '')
    .replace(/\/+$/, '');
}

const INVALID_ADDRESS_MESSAGE =
  '请输入以 http:// 或 https:// 开头的后端地址，例如 http://127.0.0.1:8080';

export default function SettingsPage() {
  const { authEnabled, username, logout } = useAuth();
  const { refreshRemoteWorkspace } = useWorkspaceActions();

  const [address, setAddress] = useState(
    () => getConnectionOverride() || baseFromEndpoint(getAgUiEndpoint()),
  );
  const [savedBase, setSavedBase] = useState(() => getConnectionOverride());
  const [error, setError] = useState<string | null>(null);
  const [testing, setTesting] = useState(false);
  const [result, setResult] = useState<ConnectionTestResult | null>(null);
  const [tokenInput, setTokenInput] = useState(() => getAuthToken());
  const [savedToken, setSavedToken] = useState(() => getAuthToken());
  const [tokenError, setTokenError] = useState<string | null>(null);
  /** 连接测试请求代次：地址 / 令牌变化或重复点击后忽略过期响应。 */
  const testGenerationRef = useRef(0);

  const invalidateTest = () => {
    testGenerationRef.current += 1;
    setTesting(false);
  };

  useEffect(() => {
    return () => {
      testGenerationRef.current += 1;
    };
  }, []);

  const override = getConnectionOverride();
  const endpoint = getAgUiEndpoint();
  const remoteEnabled = isRemoteDataEnabled();
  const effectiveBase = remoteApiBase() || (endpoint ? baseFromEndpoint(endpoint) : '');
  const normalizedInput = normalizeBackendBase(address);
  const insecureInput = normalizedInput ? isInsecureBackendBase(normalizedInput) : false;
  const insecureActive = effectiveBase ? isInsecureBackendBase(effectiveBase) : false;
  const insecureTarget = insecureInput || insecureActive;
  const dirty = normalizedInput !== (savedBase || baseFromEndpoint(endpoint));
  const sourceLabel = override
    ? '本地连接设置（已覆盖环境变量）'
    : endpoint
      ? '环境变量或运行时配置'
      : '默认（本地演示）';

  const handleTest = async () => {
    if (!normalizedInput) {
      setError(INVALID_ADDRESS_MESSAGE);
      setResult({ ok: false, base: '', reason: '后端地址无效' });
      return;
    }
    const generation = (testGenerationRef.current += 1);
    setError(null);
    setTesting(true);
    setResult(null);
    try {
      const next = await testBackendConnection(normalizedInput);
      if (testGenerationRef.current !== generation) return;
      setResult(next);
    } finally {
      if (testGenerationRef.current === generation) setTesting(false);
    }
  };

  const handleSave = () => {
    if (!normalizedInput) {
      setError(INVALID_ADDRESS_MESSAGE);
      toast('后端地址无效', { description: INVALID_ADDRESS_MESSAGE });
      return;
    }
    saveConnectionOverride(normalizedInput);
    resetRemoteState();
    invalidateTest();
    setSavedBase(normalizedInput);
    setAddress(normalizedInput);
    setError(null);
    if (result && result.base !== normalizedInput) setResult(null);
    toast('连接设置已保存', {
      description: `已指向 ${normalizedInput}，新的对话与运行会立即使用该地址`,
    });
    if (isRemoteDataEnabled()) void refreshRemoteWorkspace();
  };

  const handleReset = () => {
    clearConnectionOverride();
    resetRemoteState();
    invalidateTest();
    setSavedBase('');
    setResult(null);
    setError(null);
    const nextEndpoint = getAgUiEndpoint();
    setAddress(baseFromEndpoint(nextEndpoint));
    toast('已恢复默认配置', {
      description: nextEndpoint ? '将使用环境变量或运行时配置的后端' : '已回到本地演示模式',
    });
    if (isRemoteDataEnabled()) void refreshRemoteWorkspace();
  };

  const tokenDirty = tokenInput.trim() !== savedToken;

  const handleSaveToken = () => {
    if (insecureTarget && tokenInput.trim()) {
      const message =
        '当前连接使用明文 HTTP 且不是本机地址，已阻止保存访问令牌；请改用 https:// 或 localhost/127.0.0.1。';
      setTokenError(message);
      toast('已阻止保存访问令牌', { description: message });
      return;
    }
    setTokenError(null);
    const saved = saveAuthToken(tokenInput);
    setTokenInput(saved);
    setSavedToken(saved);
    resetRemoteState();
    invalidateTest();
    setResult(null);
    toast(saved ? '访问令牌已保存' : '访问令牌为空', {
      description: saved
        ? '后续请求会自动携带 Authorization: Bearer 头'
        : '未设置令牌，请求不会携带鉴权头',
    });
    if (isRemoteDataEnabled()) void refreshRemoteWorkspace();
  };

  const handleClearToken = () => {
    clearAuthToken();
    setTokenInput('');
    setSavedToken('');
    setTokenError(null);
    resetRemoteState();
    invalidateTest();
    setResult(null);
    toast('已清除访问令牌', { description: '后续请求不再携带鉴权头' });
    if (isRemoteDataEnabled()) void refreshRemoteWorkspace();
  };

  const health = result?.health;

  return (
    <AppShell>
      <div className="mx-auto w-full max-w-[880px] px-4 pb-14 pt-8 sm:px-6 lg:px-8">
        <div className="flex flex-wrap items-end justify-between gap-4">
          <div>
            <h1 className="text-[24px] font-extrabold tracking-tight text-ink sm:text-[28px]">
              连接设置
            </h1>
            <p className="mt-1.5 text-[13.5px] leading-relaxed text-ink-muted">
              把前端指向本地运行的 Rust 后端，或随时切回本地演示模式。默认无需任何配置即可使用内置演示。
            </p>
          </div>
        </div>

        {/* 当前状态 */}
        <section
          className="mt-6 rounded-2xl border border-line bg-surface p-5"
          aria-labelledby="connection-status-heading"
        >
          <div className="flex items-center gap-2">
            <span className="flex h-8 w-8 items-center justify-center rounded-xl bg-brand-soft text-brand" aria-hidden>
              <Server className="h-4 w-4" />
            </span>
            <h2 id="connection-status-heading" className="text-[16px] font-bold text-ink">
              当前状态
            </h2>
          </div>
          <dl className="mt-4 grid gap-3 sm:grid-cols-2">
            <div className="rounded-xl border border-line bg-canvas px-3.5 py-3">
              <dt className="text-[12px] text-ink-muted">当前数据模式</dt>
              <dd className="mt-1.5">
                <span
                  data-testid="connection-mode"
                  className={cn(
                    'inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-[12.5px] font-semibold',
                    remoteEnabled ? 'bg-ok/10 text-ok' : 'bg-secondary text-ink',
                  )}
                >
                  <span
                    className={cn('h-1.5 w-1.5 rounded-full', remoteEnabled ? 'bg-ok' : 'bg-ink-muted')}
                    aria-hidden
                  />
                  {remoteEnabled ? '远端后端' : '本地演示（mock）'}
                </span>
              </dd>
            </div>
            <div className="rounded-xl border border-line bg-canvas px-3.5 py-3">
              <dt className="text-[12px] text-ink-muted">远端数据同步</dt>
              <dd className="mt-1.5 text-[13.5px] font-semibold text-ink">
                <span data-testid="remote-sync-state">{remoteEnabled ? '已开启' : '未开启'}</span>
              </dd>
            </div>
            <div className="rounded-xl border border-line bg-canvas px-3.5 py-3 sm:col-span-2">
              <dt className="text-[12px] text-ink-muted">当前 AG-UI 端点</dt>
              <dd className="mt-1.5">
                <code
                  data-testid="current-endpoint"
                  className="block break-all rounded-lg bg-surface px-2.5 py-1.5 font-mono-num text-[12.5px] text-ink"
                >
                  {endpoint || '未配置（使用本地 mock 事件流）'}
                </code>
              </dd>
            </div>
            <div className="rounded-xl border border-line bg-canvas px-3.5 py-3">
              <dt className="text-[12px] text-ink-muted">后端基址</dt>
              <dd className="mt-1.5 break-all text-[13px] text-ink">
                {effectiveBase || '—'}
              </dd>
            </div>
            <div className="rounded-xl border border-line bg-canvas px-3.5 py-3">
              <dt className="text-[12px] text-ink-muted">配置来源</dt>
              <dd className="mt-1.5 text-[13px] text-ink">{sourceLabel}</dd>
            </div>
          </dl>
        </section>

        {/* 后端地址 */}
        <section
          className="mt-4 rounded-2xl border border-line bg-surface p-5"
          aria-labelledby="connection-address-heading"
        >
          <div className="flex items-center gap-2">
            <span className="flex h-8 w-8 items-center justify-center rounded-xl bg-brand-soft text-brand" aria-hidden>
              <Plug className="h-4 w-4" />
            </span>
            <h2 id="connection-address-heading" className="text-[16px] font-bold text-ink">
              后端连接
            </h2>
          </div>

          <div className="mt-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <Label htmlFor="backend-address" className="text-[13px] font-semibold text-ink">
                后端地址
              </Label>
              {dirty && (
                <span className="rounded-full bg-run/10 px-2.5 py-0.5 text-[11.5px] font-semibold text-run">
                  有未保存的修改
                </span>
              )}
            </div>
            <Input
              id="backend-address"
              name="backend-address"
              type="url"
              inputMode="url"
              autoComplete="url"
              spellCheck={false}
              value={address}
              onChange={(event) => {
                invalidateTest();
                setAddress(event.target.value);
                if (error) setError(null);
                if (tokenError) setTokenError(null);
              }}
              placeholder="http://127.0.0.1:8080"
              aria-describedby="backend-address-help"
              aria-invalid={error ? true : undefined}
              className="mt-2 h-10 rounded-xl border-line bg-canvas font-mono-num text-[13px]"
            />
            <p id="backend-address-help" className="mt-2 text-[12.5px] leading-relaxed text-ink-muted">
              填写后端根地址即可（无需 <code>/api</code> 或 <code>/ag-ui</code> 后缀）。保存后写入浏览器本地存储，
              优先级高于环境变量，新的对话、运行与数据同步会立即使用该地址。
            </p>
            {error && (
              <p role="alert" className="mt-2 text-[12.5px] font-medium text-destructive">
                {error}
              </p>
            )}
            {insecureTarget && (
              <div
                data-testid="insecure-connection-warning"
                className="mt-3 flex items-start gap-2 rounded-xl border border-run/30 bg-run/[0.06] px-3.5 py-2.5 text-[12.5px] leading-relaxed text-ink"
              >
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-run" aria-hidden />
                <p>
                  不安全目标：当前连接使用明文 HTTP 且不是本机回环地址（localhost / 127.0.0.1）。
                  访问令牌不会发送到该地址，页面内容与接口数据也可能被窃听；请改用 HTTPS，或仅在本机调试时使用
                  http://127.0.0.1。
                </p>
              </div>
            )}

            <div className="mt-4 flex flex-wrap items-center gap-2">
              <Button
                type="button"
                onClick={handleTest}
                disabled={testing}
                variant="outline"
                className="h-9 rounded-full border-line !bg-transparent px-4 text-[13px] font-semibold text-ink hover:!bg-secondary"
              >
                {testing ? (
                  <Loader2 className="h-4 w-4 animate-spin" aria-hidden />
                ) : (
                  <Plug className="h-4 w-4" aria-hidden />
                )}
                {testing ? '测试中…' : '测试连接'}
              </Button>
              <Button
                type="button"
                onClick={handleSave}
                className="h-9 rounded-full bg-ink px-4 text-[13px] font-semibold text-white hover:bg-brand"
              >
                <Save className="h-4 w-4" aria-hidden />
                保存并应用
              </Button>
              <Button
                type="button"
                onClick={handleReset}
                variant="ghost"
                className="h-9 rounded-full px-3.5 text-[13px] font-semibold text-ink-muted hover:bg-secondary hover:text-ink"
              >
                <RotateCcw className="h-4 w-4" aria-hidden />
                恢复默认
              </Button>
            </div>

            <p className="mt-4 rounded-xl border border-line bg-canvas px-3.5 py-2.5 text-[12.5px] leading-relaxed text-ink-muted">
              本地启动后端：在 <code className="font-mono-num text-ink">rust-backend</code> 目录执行{' '}
              <code className="font-mono-num text-ink">cargo run</code>，默认监听{' '}
              <code className="font-mono-num text-ink">http://127.0.0.1:8080</code>；健康检查接口为{' '}
              <code className="font-mono-num text-ink">GET /api/health</code>。
            </p>
          </div>

          {result && (
            <div
              role="status"
              aria-live="polite"
              data-testid="connection-result"
              data-status={result.ok ? 'ok' : 'error'}
              className={cn(
                'mt-4 rounded-xl border px-3.5 py-3',
                result.ok ? 'border-ok/30 bg-ok/[0.06]' : 'border-destructive/30 bg-destructive/[0.05]',
              )}
            >
              <div className="flex items-start gap-2">
                {result.ok ? (
                  <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-ok" aria-hidden />
                ) : (
                  <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-destructive" aria-hidden />
                )}
                <div className="min-w-0 flex-1">
                  <p
                    className={cn(
                      'text-[13.5px] font-semibold',
                      result.ok ? 'text-ok' : 'text-destructive',
                    )}
                  >
                    {result.ok ? '连接成功' : '连接失败'}
                  </p>
                  {result.ok ? (
                    <>
                      <p className="mt-1 break-all text-[12.5px] leading-relaxed text-ink-muted">
                        已连接到 {result.base}
                      </p>
                      {health && (
                        <dl className="mt-3 grid gap-2 sm:grid-cols-2">
                          <div className="rounded-lg border border-line bg-surface px-3 py-2">
                            <dt className="text-[11.5px] text-ink-muted">模型模式（llm_mode）</dt>
                            <dd className="mt-0.5 break-all text-[12.5px] font-semibold text-ink">
                              {health.llm_mode ?? '未知'}
                              {health.llm_mode === 'llm' && health.llm_model
                                ? ` · ${health.llm_model}`
                                : ''}
                            </dd>
                          </div>
                          <div className="rounded-lg border border-line bg-surface px-3 py-2">
                            <dt className="text-[11.5px] text-ink-muted">沙箱运行时（sandbox_runtime）</dt>
                            <dd className="mt-0.5 break-all text-[12.5px] font-semibold text-ink">
                              {health.sandbox_runtime ?? '未知'}
                            </dd>
                          </div>
                          <div className="rounded-lg border border-line bg-surface px-3 py-2">
                            <dt className="text-[11.5px] text-ink-muted">沙箱镜像</dt>
                            <dd className="mt-0.5 break-all text-[12.5px] font-semibold text-ink">
                              {health.sandbox_image ?? '—'}
                            </dd>
                          </div>
                          <div className="rounded-lg border border-line bg-surface px-3 py-2">
                            <dt className="text-[11.5px] text-ink-muted">服务</dt>
                            <dd className="mt-0.5 break-all text-[12.5px] font-semibold text-ink">
                              {health.service ?? '—'}
                            </dd>
                          </div>
                        </dl>
                      )}
                      {dirty && (
                        <p className="mt-2.5 text-[12px] leading-relaxed text-ink-muted">
                          当前输入的地址尚未保存，点击「保存并应用」后前端才会使用它。
                        </p>
                      )}
                    </>
                  ) : (
                    <>
                      <p className="mt-1 break-all text-[12.5px] leading-relaxed text-ink">
                        {result.reason ?? '无法连接到后端'}
                      </p>
                      <p className="mt-2 rounded-lg border border-line bg-surface px-3 py-2 text-[12px] leading-relaxed text-ink-muted">
                        请确认后端已启动：在 <code className="font-mono-num text-ink">rust-backend</code> 目录执行{' '}
                        <code className="font-mono-num text-ink">cargo run</code>（默认监听{' '}
                        <code className="font-mono-num text-ink">http://127.0.0.1:8080</code>），并检查地址是否填写正确、
                        是否允许跨域访问。
                      </p>
                    </>
                  )}
                </div>
              </div>
            </div>
          )}
        </section>

        {authEnabled && (
          <section
            className="mt-4 rounded-2xl border border-line bg-surface p-5"
            aria-labelledby="account-session-heading"
          >
            <div className="flex items-center gap-2">
              <span
                className="flex h-8 w-8 items-center justify-center rounded-xl bg-brand-soft text-brand"
                aria-hidden
              >
                <ShieldCheck className="h-4 w-4" />
              </span>
              <h2 id="account-session-heading" className="text-[16px] font-bold text-ink">
                登录会话
              </h2>
            </div>
            <p className="mt-3 text-[13px] leading-relaxed text-ink-muted">
              当前以管理员{' '}
              <code className="font-mono-num text-ink">{username ?? 'admin'}</code> 登录；登录态保存在
              HttpOnly + SameSite=Strict 会话 Cookie 中，退出后服务端会话立即失效。
            </p>
            <Button
              type="button"
              onClick={() => {
                if (!confirmEditorLeave()) return;
                void logout();
              }}
              variant="ghost"
              className="mt-3 h-9 rounded-full px-3.5 text-[13px] font-semibold text-ink-muted hover:bg-secondary hover:text-ink"
            >
              <LogOut className="h-4 w-4" aria-hidden />
              退出登录
            </Button>
          </section>
        )}

        {/* 访问令牌 */}
        <section
          className="mt-4 rounded-2xl border border-line bg-surface p-5"
          aria-labelledby="connection-token-heading"
        >
          <div className="flex items-center gap-2">
            <span className="flex h-8 w-8 items-center justify-center rounded-xl bg-brand-soft text-brand" aria-hidden>
              <KeyRound className="h-4 w-4" />
            </span>
            <h2 id="connection-token-heading" className="text-[16px] font-bold text-ink">
              访问令牌
            </h2>
          </div>

          <div className="mt-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <Label htmlFor="api-token" className="text-[13px] font-semibold text-ink">
                API Token
              </Label>
              <span
                data-testid="token-status"
                className={cn(
                  'rounded-full px-2.5 py-0.5 text-[11.5px] font-semibold',
                  savedToken ? 'bg-ok/10 text-ok' : 'bg-secondary text-ink-muted',
                )}
              >
                {savedToken ? '已配置访问令牌' : '未配置访问令牌'}
              </span>
              {tokenDirty && (
                <span className="rounded-full bg-run/10 px-2.5 py-0.5 text-[11.5px] font-semibold text-run">
                  有未保存的修改
                </span>
              )}
            </div>
            <Input
              id="api-token"
              name="api-token"
              type="password"
              autoComplete="off"
              spellCheck={false}
              value={tokenInput}
              onChange={(event) => {
                setTokenInput(event.target.value);
                if (tokenError) setTokenError(null);
              }}
              placeholder="后端启用管理员登录时无需填写；仅启用 API_TOKEN 时填写"
              aria-describedby="api-token-help"
              className="mt-2 h-10 rounded-xl border-line bg-canvas font-mono-num text-[13px]"
            />
            <p id="api-token-help" className="mt-2 text-[12.5px] leading-relaxed text-ink-muted">
              与后端环境变量 <code className="font-mono-num text-ink">API_TOKEN</code> 保持一致即可。保存后写入浏览器本地存储，
              后续远端 API 请求会自动携带 <code className="font-mono-num text-ink">Authorization: Bearer</code> 请求头；
              令牌仅会发送到 HTTPS、同源或本机回环地址，且以明文保存在浏览器本地存储，请仅在可信设备上使用；
              后端启用 <code className="font-mono-num text-ink">AUTH_ENABLED</code> 管理员登录时请直接使用登录页，无需填写。
            </p>
            {insecureTarget && (
              <p
                data-testid="insecure-token-warning"
                className="mt-2 rounded-xl border border-run/30 bg-run/[0.06] px-3.5 py-2.5 text-[12.5px] leading-relaxed text-ink"
              >
                当前连接地址不安全（非 HTTPS 非本机），已禁止保存访问令牌，也不会向该地址发送 Bearer 令牌。
                请先改用 https:// 或 localhost/127.0.0.1。
              </p>
            )}
            {tokenError && (
              <p role="alert" data-testid="token-error" className="mt-2 text-[12.5px] font-medium text-destructive">
                {tokenError}
              </p>
            )}

            <div className="mt-4 flex flex-wrap items-center gap-2">
              <Button
                type="button"
                onClick={handleSaveToken}
                className="h-9 rounded-full bg-ink px-4 text-[13px] font-semibold text-white hover:bg-brand"
              >
                <Save className="h-4 w-4" aria-hidden />
                保存令牌
              </Button>
              <Button
                type="button"
                onClick={handleClearToken}
                variant="ghost"
                className="h-9 rounded-full px-3.5 text-[13px] font-semibold text-ink-muted hover:bg-secondary hover:text-ink"
              >
                <Trash2 className="h-4 w-4" aria-hidden />
                清除令牌
              </Button>
            </div>
          </div>
        </section>

        {/* 写文件审批审计 */}
        <ApprovalAuditSection />

        {/* Agent 系统提示词 */}
        <AgentPromptsSection />
      </div>
    </AppShell>
  );
}
