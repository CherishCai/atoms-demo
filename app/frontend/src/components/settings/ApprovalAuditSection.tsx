import { useEffect, useRef, useState } from 'react';
import { Loader2, RefreshCw, ShieldAlert } from 'lucide-react';
import { getAuthToken } from '@/lib/authToken';
import { formatTime } from '@/lib/format';
import {
  RemoteError,
  isRemoteDataEnabled,
  listAllWriteApprovals,
  remoteApiBase,
  remoteAuthFailureMessage,
  remoteErrorMessage,
} from '@/lib/remoteData';
import type { WriteApproval, WriteApprovalStatus } from '@/lib/types';
import { cn } from '@/lib/utils';

const STATUS_OPTIONS: Array<{ value: '' | WriteApprovalStatus; label: string }> = [
  { value: '', label: '全部状态' },
  { value: 'pending', label: '待审批' },
  { value: 'approved', label: '已批准' },
  { value: 'rejected', label: '已拒绝' },
  { value: 'cancelled', label: '已取消' },
  { value: 'expired', label: '已超时' },
];

const STATUS_META: Record<WriteApprovalStatus, { label: string; className: string }> = {
  pending: { label: '待审批', className: 'bg-run/10 text-run' },
  approved: { label: '已批准', className: 'bg-ok/10 text-ok' },
  rejected: { label: '已拒绝', className: 'bg-destructive/10 text-destructive' },
  cancelled: { label: '已取消', className: 'bg-secondary text-ink-muted' },
  expired: { label: '已超时', className: 'bg-secondary text-ink-muted' },
};

/** 设置页写文件 / 命令执行审批审计面板：跨会话查看最近的审批记录并按状态筛选（仅远端模式可用）。 */
export function ApprovalAuditSection() {
  const remoteEnabled = isRemoteDataEnabled();
  const apiBase = remoteApiBase();
  const authToken = getAuthToken();
  const requestGenRef = useRef(0);
  const [expanded, setExpanded] = useState(false);
  const [status, setStatus] = useState<'' | WriteApprovalStatus>('');
  const [items, setItems] = useState<WriteApproval[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [reloadToken, setReloadToken] = useState(0);

  useEffect(() => {
    const generation = ++requestGenRef.current;
    if (!remoteEnabled || !apiBase || !expanded) {
      setItems([]);
      setLoading(false);
      setError(null);
      return;
    }
    let cancelled = false;
    const isCurrent = () => !cancelled && requestGenRef.current === generation;
    setLoading(true);
    setError(null);
    listAllWriteApprovals(status || undefined, 50)
      .then((list) => {
        if (isCurrent()) setItems(list);
      })
      .catch((err: unknown) => {
        if (!isCurrent()) return;
        setItems([]);
        setError(
          err instanceof RemoteError && err.status === 401
            ? remoteAuthFailureMessage(err.message)
            : remoteErrorMessage(err),
        );
      })
      .finally(() => {
        if (isCurrent()) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [remoteEnabled, apiBase, authToken, expanded, status, reloadToken]);

  return (
    <section
      aria-labelledby="approval-audit-heading"
      className="rounded-2xl border border-line bg-surface p-5"
    >
      <div className="flex flex-wrap items-center gap-2">
        <ShieldAlert className="h-4 w-4 text-brand" aria-hidden />
        <h2 id="approval-audit-heading" className="text-[16px] font-bold text-ink">
          写文件 / 命令执行审批记录
        </h2>
        {remoteEnabled && apiBase && (
          <button
            type="button"
            onClick={() => setExpanded((value) => !value)}
            aria-label={expanded ? '收起审批记录' : '查看审批记录'}
            aria-expanded={expanded}
            className="ml-auto inline-flex h-8 items-center gap-1.5 rounded-lg border border-line bg-canvas px-2.5 text-[12px] font-medium text-ink-muted transition-colors hover:text-ink"
          >
            {expanded ? '收起' : '查看审批记录'}
          </button>
        )}
      </div>
      {!remoteEnabled || !apiBase ? (
        <p className="mt-3 text-[12.5px] leading-relaxed text-ink-muted">
          连接后端后，可在此查看跨会话的 Agent 写文件与命令执行审批记录（待审批 / 已批准 / 已拒绝 / 已取消 / 超时）。
        </p>
      ) : !expanded ? (
        <p className="mt-3 text-[12.5px] leading-relaxed text-ink-muted">
          按需展开查看最近 50 条 Agent 写文件与命令执行审批记录（可按状态筛选）。
        </p>
      ) : (
        <>
          <div className="mt-3 flex flex-wrap items-center gap-2">
            <label className="text-[12.5px] text-ink-muted">
              状态筛选
              <select
                aria-label="审批状态筛选"
                value={status}
                onChange={(event) => setStatus(event.target.value as '' | WriteApprovalStatus)}
                className="ml-2 rounded-lg border border-line bg-canvas px-2 py-1 text-[12.5px] text-ink outline-none focus:border-ink/30"
              >
                {STATUS_OPTIONS.map((option) => (
                  <option key={option.value} value={option.value}>
                    {option.label}
                  </option>
                ))}
              </select>
            </label>
            <button
              type="button"
              onClick={() => setReloadToken((value) => value + 1)}
              disabled={loading}
              aria-label="刷新审批记录"
              className="ml-auto inline-flex h-8 items-center gap-1.5 rounded-lg border border-line bg-canvas px-2.5 text-[12px] font-medium text-ink-muted transition-colors hover:text-ink disabled:opacity-50"
            >
              {loading ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden />
              ) : (
                <RefreshCw className="h-3.5 w-3.5" aria-hidden />
              )}
              刷新
            </button>
          </div>
          {error && (
            <p role="alert" className="mt-3 text-[12.5px] font-medium text-destructive">
              {error}
            </p>
          )}
          {loading ? (
            <p className="mt-3 flex items-center gap-2 text-[12.5px] text-ink-muted">
              <Loader2 className="h-4 w-4 animate-spin" aria-hidden />
              正在加载审批记录…
            </p>
          ) : error ? null : items.length === 0 ? (
            <p className="mt-3 text-[12.5px] text-ink-muted">暂无审批记录。</p>
          ) : (
            <ul className="mt-3 space-y-2" data-testid="approval-audit-list">
              {items.map((item) => {
                const meta = STATUS_META[item.status] ?? {
                  label: item.status,
                  className: 'bg-secondary text-ink-muted',
                };
                return (
                  <li
                    key={item.id}
                    data-testid={`approval-audit-${item.id}`}
                    className="rounded-xl border border-line bg-canvas p-2.5 text-[12px]"
                  >
                    <div className="flex flex-wrap items-center gap-2">
                      <span
                        className={cn(
                          'rounded-full px-2 py-0.5 text-[10.5px] font-semibold',
                          meta.className,
                        )}
                      >
                        {meta.label}
                      </span>
                      <span className="min-w-0 flex-1 truncate font-mono-num text-ink">
                        {item.path}
                      </span>
                      <span className="shrink-0 text-[11px] text-ink-muted">
                        {formatTime(item.requested_at)}
                      </span>
                    </div>
                    <p className="mt-1 text-[11.5px] leading-relaxed text-ink-muted">
                      会话 {item.session_id} · {item.agent_id} ·{' '}
                      {item.change_type === 'create'
                        ? '新建'
                        : item.change_type === 'update'
                          ? '更新'
                          : item.change_type === 'command'
                            ? '命令执行'
                            : item.change_type}
                      {item.decided_at
                        ? ` · ${item.decided_by || 'system'} 于 ${formatTime(item.decided_at)}`
                        : ''}
                      {item.reason ? ` · ${item.reason}` : ''}
                    </p>
                  </li>
                );
              })}
            </ul>
          )}
        </>
      )}
    </section>
  );
}
