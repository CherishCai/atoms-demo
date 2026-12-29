import { useMemo, useState } from 'react';
import { Check, Clock, FilePen, ShieldAlert, SquareTerminal, X } from 'lucide-react';
import type { WriteApproval, WriteApprovalStatus } from '@/lib/types';
import { diffLines, diffStats } from '@/lib/diff';
import { fileLanguage, formatTime } from '@/lib/format';
import { cn } from '@/lib/utils';
import { DiffView } from '@/components/panel/code/DiffView';
import { useModalFocus } from '@/hooks/useModalFocus';

const STATUS_LABEL: Record<WriteApprovalStatus, string> = {
  pending: '待审批',
  approved: '已批准',
  rejected: '已拒绝',
  expired: '已超时',
  cancelled: '已取消',
};

const CHANGE_LABEL: Record<string, string> = {
  create: '新建文件',
  update: '修改文件',
  command: '执行命令',
};

interface WriteApprovalDialogProps {
  approval: WriteApproval;
  onApprove: () => Promise<void> | void;
  onReject: (reason: string) => Promise<void> | void;
  onClose?: () => void;
}

/**
 * ask 模式下的写文件审批卡片 / 对话框：展示文件路径、变更类型、统一 diff（复用 diff 工具与 DiffView），
 * 支持批准、拒绝（可选原因）以及处理中 / 已批准 / 已拒绝状态展示。
 */
export function WriteApprovalDialog({
  approval,
  onApprove,
  onReject,
  onClose,
}: WriteApprovalDialogProps) {
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState<'approve' | 'reject' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const pending = approval.status === 'pending';
  // pending 审批禁用 Esc 关闭，避免误触跳过审批；非 pending 时 Esc 语义与 onClose 一致。
  const dialogRef = useModalFocus<HTMLDivElement>({
    open: true,
    onClose,
    closeOnEsc: !pending,
  });

  const isCommand = approval.change_type === 'command';
  const diffResult = useMemo(
    () => (isCommand ? [] : diffLines(approval.old_content, approval.new_content)),
    [approval.old_content, approval.new_content, isCommand],
  );
  const diffStat = useMemo(() => diffStats(diffResult), [diffResult]);

  const submit = async (decision: 'approve' | 'reject') => {
    if (busy || !pending) return;
    setError(null);
    setBusy(decision);
    try {
      if (decision === 'approve') await onApprove();
      else await onReject(reason.trim());
    } catch (err) {
      setError(err instanceof Error && err.message ? err.message : '提交审批决定失败');
    } finally {
      setBusy(null);
    }
  };

  const StatusIcon =
    approval.status === 'approved'
      ? Check
      : approval.status === 'pending'
        ? Clock
        : ShieldAlert;

  return (
    <div
      ref={dialogRef}
      tabIndex={-1}
      className="fixed inset-0 z-[70] flex items-center justify-center bg-black/50 p-3 sm:p-6"
      role="dialog"
      aria-modal="true"
      aria-label={isCommand ? '命令执行审批' : '写文件变更审批'}
      data-testid="write-approval-dialog"
      data-status={approval.status}
    >
      <div className="flex max-h-[92vh] w-full max-w-2xl flex-col overflow-hidden rounded-2xl border border-line bg-surface shadow-2xl">
        <div className="flex items-start gap-2.5 border-b border-line px-4 py-3">
          <span className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-brand-soft text-brand">
            {isCommand ? (
              <SquareTerminal className="h-4 w-4" aria-hidden />
            ) : (
              <FilePen className="h-4 w-4" aria-hidden />
            )}
          </span>
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-[14.5px] font-bold text-ink">
                {isCommand ? '命令执行审批' : '写文件审批'}
              </h2>
              <span
                data-testid="approval-status-badge"
                className={cn(
                  'inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-semibold',
                  approval.status === 'pending' && 'bg-run/10 text-run',
                  approval.status === 'approved' && 'bg-ok/10 text-ok',
                  approval.status === 'rejected' && 'bg-destructive/10 text-destructive',
                  (approval.status === 'expired' || approval.status === 'cancelled') &&
                    'bg-secondary text-ink-muted',
                )}
              >
                <StatusIcon className="h-3 w-3" aria-hidden />
                {STATUS_LABEL[approval.status] ?? approval.status}
              </span>
              <span className="rounded-full bg-secondary px-2 py-0.5 text-[11px] font-medium text-ink-muted">
                {CHANGE_LABEL[approval.change_type] ?? approval.change_type}
              </span>
            </div>
            <p className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[12px] text-ink-muted">
              <code
                data-testid="approval-path"
                className="rounded bg-secondary px-1.5 py-0.5 font-mono-num text-[11.5px] text-ink"
              >
                {approval.path}
              </code>
              <span>工具：{approval.tool_name}</span>
              {approval.agent_id && <span>发起：{approval.agent_id}</span>}
              <span>{formatTime(approval.requested_at)}</span>
            </p>
          </div>
          {!pending && onClose && (
            <button
              type="button"
              onClick={onClose}
              aria-label="关闭审批对话框"
              className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-ink-muted transition-colors hover:bg-secondary hover:text-ink"
            >
              <X className="h-4 w-4" aria-hidden />
            </button>
          )}
        </div>

        <div className="scroll-thin min-h-0 flex-1 overflow-auto px-4 py-3">
          {isCommand ? (
            <div
              data-testid="approval-command"
              className="overflow-hidden rounded-xl border border-line bg-[#1e1e1e] text-[#d4d4d4]"
            >
              <div className="flex items-center gap-2 border-b border-black/40 bg-[#252526] px-3 py-2 text-[12px] font-semibold text-[#cccccc]">
                <SquareTerminal className="h-3.5 w-3.5 text-[#89d185]" aria-hidden />
                待执行命令
              </div>
              <pre className="max-h-[40vh] overflow-auto p-3 font-mono-num text-[12.5px] leading-relaxed whitespace-pre-wrap break-all">
                <code data-testid="approval-command-text">{approval.new_content}</code>
              </pre>
            </div>
          ) : (
            <div
              data-testid="approval-diff"
              className="overflow-hidden rounded-xl border border-line bg-[#1e1e1e] text-[#d4d4d4]"
            >
              <div className="max-h-[40vh] overflow-auto">
                <DiffView
                  title={`变更预览 · ${CHANGE_LABEL[approval.change_type] ?? approval.change_type}`}
                  diffResult={diffResult}
                  diffStat={diffStat}
                  language={fileLanguage(approval.path)}
                  wrap
                  emptyMessage="新旧内容一致，无差异"
                />
              </div>
            </div>
          )}

          {!pending && (
            <div className="mt-3 space-y-1 text-[12px] text-ink-muted" data-testid="approval-result">
              <p>
                状态：{STATUS_LABEL[approval.status] ?? approval.status}
                {approval.decided_at ? ` · ${formatTime(approval.decided_at)}` : ''}
                {approval.decided_by ? ` · 处理人：${approval.decided_by}` : ''}
              </p>
              {approval.reason && <p>原因：{approval.reason}</p>}
              {approval.status === 'approved' && (
                <p>
                  {isCommand
                    ? '已批准并执行该命令。'
                    : '已批准并写入工作区（追加新的文件版本）。'}
                </p>
              )}
              {approval.status === 'rejected' && (
                <p>
                  {isCommand
                    ? '已拒绝，本次不会执行该命令。'
                    : '已拒绝，本次不会修改工作区文件。'}
                </p>
              )}
              {approval.status === 'expired' && (
                <p>
                  {isCommand
                    ? '等待审批超时，已跳过本次命令执行。'
                    : '等待审批超时，已跳过本次写入。'}
                </p>
              )}
              {approval.status === 'cancelled' && (
                <p>
                  {isCommand
                    ? '审批已取消，本次不会执行该命令。'
                    : '审批已取消，本次不会修改工作区文件。'}
                </p>
              )}
            </div>
          )}

          {pending && (
            <div className="mt-3">
              <label
                htmlFor={`approval-reason-${approval.id}`}
                className="text-[12px] font-medium text-ink-muted"
              >
                拒绝原因（可选）
              </label>
              <textarea
                id={`approval-reason-${approval.id}`}
                aria-label="拒绝原因"
                value={reason}
                onChange={(e) => setReason(e.target.value)}
                rows={2}
                placeholder={isCommand ? '例如：先不要执行这个命令' : '例如：先不要修改这个文件'}
                className="mt-1 w-full resize-y rounded-lg border border-line bg-canvas px-2.5 py-1.5 text-[12.5px] text-ink outline-none focus:border-ink/30"
              />
            </div>
          )}

          {error && (
            <p
              role="alert"
              className="mt-2 rounded-lg border border-destructive/30 bg-destructive/10 px-2.5 py-1.5 text-[12px] text-destructive"
            >
              {error}
            </p>
          )}
        </div>

        {pending && (
          <div className="flex flex-wrap items-center justify-end gap-2 border-t border-line px-4 py-3">
            <span className="mr-auto text-[11.5px] text-ink-muted">
              {isCommand
                ? '批准后将在会话沙箱中执行该命令；拒绝不会执行。'
                : '批准后将落库并追加新的文件版本；拒绝不会修改文件。'}
            </span>
            <button
              type="button"
              onClick={() => void submit('reject')}
              disabled={busy !== null}
              aria-label={isCommand ? '拒绝执行' : '拒绝写入'}
              className="inline-flex h-8 items-center rounded-lg border border-line bg-surface px-3 text-[12.5px] font-semibold text-ink transition-colors hover:bg-secondary disabled:opacity-50"
            >
              {busy === 'reject' ? '处理中…' : '拒绝'}
            </button>
            <button
              type="button"
              onClick={() => void submit('approve')}
              disabled={busy !== null}
              aria-label={isCommand ? '批准执行' : '批准写入'}
              className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-ink px-3 text-[12.5px] font-semibold text-white transition-colors hover:opacity-90 disabled:opacity-50"
            >
              {busy === 'approve' ? '处理中…' : isCommand ? '批准并执行' : '批准并写入'}
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
