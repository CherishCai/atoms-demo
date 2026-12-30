import { Activity, Loader2 } from 'lucide-react';
import { getAuthToken } from '@/lib/authToken';
import { formatCost, formatTokens } from '@/lib/format';
import { getGlobalUsage, isRemoteDataEnabled, remoteApiBase } from '@/lib/remoteData';
import { useRemoteQuery } from '@/hooks/useRemoteQuery';
import type { GlobalUsage } from '@/lib/types';

/**
 * 设置页「模型用量统计」区块：展示全局 token / 调用次数 / 费用汇总，以及按角色 / 模型明细与
 * 会话 Top 列表。仅远端模式可用；加载失败静默（不阻塞设置页其它内容）。
 */
export function UsageSection() {
  const remoteEnabled = isRemoteDataEnabled();
  const apiBase = remoteApiBase();
  const authToken = getAuthToken();
  const { data: usage, loading } = useRemoteQuery<GlobalUsage>({
    enabled: remoteEnabled && Boolean(apiBase),
    fetcher: getGlobalUsage,
    // 失败静默：不显示错误弹窗或告警，仅呈现为空态提示。
    silentError: true,
    deps: [remoteEnabled, apiBase, authToken],
  });

  return (
    <section
      aria-labelledby="usage-stats-heading"
      className="mt-4 rounded-2xl border border-line bg-surface p-5"
      data-testid="usage-section"
    >
      <div className="flex items-center gap-2">
        <span className="flex h-8 w-8 items-center justify-center rounded-xl bg-brand-soft text-brand" aria-hidden>
          <Activity className="h-4 w-4" />
        </span>
        <h2 id="usage-stats-heading" className="text-[16px] font-bold text-ink">
          模型用量统计
        </h2>
      </div>

      {!remoteEnabled || !apiBase ? (
        <p className="mt-3 text-[12.5px] leading-relaxed text-ink-muted">
          连接后端后，可在此查看全局模型调用用量（Token、调用次数与费用估算）及按角色 / 会话明细。
        </p>
      ) : loading ? (
        <p className="mt-3 flex items-center gap-2 text-[12.5px] text-ink-muted">
          <Loader2 className="h-4 w-4 animate-spin" aria-hidden />
          正在加载模型用量统计…
        </p>
      ) : !usage ? (
        <p className="mt-3 text-[12.5px] text-ink-muted" data-testid="usage-unavailable">
          暂无用量数据。
        </p>
      ) : (
        <div className="mt-4 space-y-4" data-testid="usage-content">
          <dl className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            <div className="rounded-xl border border-line bg-canvas px-3.5 py-3">
              <dt className="text-[12px] text-ink-muted">总 Token</dt>
              <dd
                className="mt-1 font-mono-num text-[18px] font-bold text-ink"
                data-testid="usage-total-tokens"
                title={`${usage.total_tokens} tokens`}
              >
                {formatTokens(usage.total_tokens)}
              </dd>
              <dd className="mt-0.5 text-[11px] text-ink-muted">
                输入 {formatTokens(usage.prompt_tokens)} · 输出 {formatTokens(usage.completion_tokens)}
              </dd>
            </div>
            <div className="rounded-xl border border-line bg-canvas px-3.5 py-3">
              <dt className="text-[12px] text-ink-muted">调用次数</dt>
              <dd className="mt-1 font-mono-num text-[18px] font-bold text-ink" data-testid="usage-calls">
                {usage.calls}
              </dd>
            </div>
            <div className="rounded-xl border border-line bg-canvas px-3.5 py-3">
              <dt className="text-[12px] text-ink-muted">费用估算</dt>
              <dd className="mt-1 font-mono-num text-[18px] font-bold text-ink" data-testid="usage-cost">
                {formatCost(usage.cost)}
              </dd>
            </div>
            <div className="rounded-xl border border-line bg-canvas px-3.5 py-3">
              <dt className="text-[12px] text-ink-muted">模型数</dt>
              <dd className="mt-1 font-mono-num text-[18px] font-bold text-ink">
                {new Set(usage.by_role.map((item) => item.model)).size}
              </dd>
            </div>
          </dl>

          {usage.by_role.length > 0 && (
            <div data-testid="usage-by-role">
              <h3 className="text-[13px] font-bold text-ink">按角色 / 模型明细</h3>
              <div className="mt-2 overflow-x-auto rounded-xl border border-line">
                <table className="w-full text-left text-[12px]">
                  <thead className="bg-canvas text-ink-muted">
                    <tr>
                      <th className="px-3 py-2 font-semibold">角色</th>
                      <th className="px-3 py-2 font-semibold">模型</th>
                      <th className="px-3 py-2 text-right font-semibold">总 Token</th>
                      <th className="px-3 py-2 text-right font-semibold">调用次数</th>
                      <th className="px-3 py-2 text-right font-semibold">费用</th>
                    </tr>
                  </thead>
                  <tbody>
                    {usage.by_role.map((item) => (
                      <tr
                        key={`${item.role}-${item.model}`}
                        className="border-t border-line text-ink"
                        data-testid={`usage-role-${item.role}`}
                      >
                        <td className="px-3 py-2 font-medium">{item.role}</td>
                        <td className="px-3 py-2 font-mono-num text-ink-muted">{item.model || '—'}</td>
                        <td className="px-3 py-2 text-right font-mono-num" title={`${item.total_tokens} tokens`}>
                          {formatTokens(item.total_tokens)}
                        </td>
                        <td className="px-3 py-2 text-right font-mono-num">{item.calls}</td>
                        <td className="px-3 py-2 text-right font-mono-num">{formatCost(item.cost)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          {usage.sessions.length > 0 && (
            <div data-testid="usage-sessions">
              <h3 className="text-[13px] font-bold text-ink">会话用量 Top</h3>
              <ul className="mt-2 space-y-1.5">
                {usage.sessions.map((item) => (
                  <li
                    key={item.session_id}
                    data-testid={`usage-session-${item.session_id}`}
                    className="flex flex-wrap items-center gap-x-2 gap-y-0.5 rounded-xl border border-line bg-canvas px-3 py-2 text-[12px]"
                  >
                    <span className="min-w-0 flex-1 truncate font-medium text-ink">
                      {item.title || item.session_id}
                    </span>
                    <span className="font-mono-num text-ink-muted" title={`${item.total_tokens} tokens`}>
                      {formatTokens(item.total_tokens)} tokens
                    </span>
                    <span className="text-ink-muted">· {item.calls} 次调用</span>
                    <span className="font-mono-num text-ink-muted">· {formatCost(item.cost)}</span>
                  </li>
                ))}
              </ul>
            </div>
          )}

          {usage.budget && (
            <div data-testid="usage-budget">
              <div className="flex items-center gap-2">
                <h3 className="text-[13px] font-bold text-ink">用量预算</h3>
                <span
                  data-testid="usage-budget-status"
                  className={
                    !usage.budget.enabled
                      ? 'rounded-full bg-canvas px-2 py-0.5 text-[11px] font-semibold text-ink-muted'
                      : usage.budget.exceeded
                        ? 'rounded-full bg-red-500/10 px-2 py-0.5 text-[11px] font-semibold text-red-600'
                        : 'rounded-full bg-ok/10 px-2 py-0.5 text-[11px] font-semibold text-ok'
                  }
                >
                  {!usage.budget.enabled ? '未启用' : usage.budget.exceeded ? '已超限' : '已启用'}
                </span>
              </div>
              {!usage.budget.enabled ? (
                <p className="mt-1.5 text-[12px] text-ink-muted">
                  未启用用量预算（LLM_BUDGET_TOKENS / LLM_BUDGET_COST_USD 均为 0）。
                </p>
              ) : (
                <dl className="mt-1.5 space-y-1 text-[12px] text-ink" data-testid="usage-budget-detail">
                  {usage.budget.tokens_limit > 0 && (
                    <div data-testid="usage-budget-tokens">
                      Token：已用 {formatTokens(usage.budget.tokens_used)} / 上限{' '}
                      {formatTokens(usage.budget.tokens_limit)} ·{' '}
                      {usage.budget.tokens_exceeded
                        ? '已超限'
                        : `剩余 ${formatTokens(usage.budget.tokens_remaining ?? 0)}`}
                    </div>
                  )}
                  {usage.budget.cost_limit > 0 && (
                    <div data-testid="usage-budget-cost">
                      费用：已用 {formatCost(usage.budget.cost_used)} / 上限{' '}
                      {formatCost(usage.budget.cost_limit)} ·{' '}
                      {usage.budget.cost_exceeded
                        ? '已超限'
                        : `剩余 ${formatCost(usage.budget.cost_remaining ?? 0)}`}
                    </div>
                  )}
                </dl>
              )}
            </div>
          )}

          {usage.by_role.length === 0 && usage.sessions.length === 0 && (
            <p className="text-[12.5px] text-ink-muted">暂无用量数据。</p>
          )}
        </div>
      )}
    </section>
  );
}
