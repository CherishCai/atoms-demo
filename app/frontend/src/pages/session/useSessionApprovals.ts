import { useCallback, useEffect, useMemo, useState } from 'react';
import type { WriteApproval } from '@/lib/types';
import { compareIsoDesc } from '@/lib/sort';

interface UseSessionApprovalsOptions {
  sessionId: string;
  /** 工作区中的全部审批记录（按会话过滤后展示）。 */
  source: WriteApproval[] | undefined;
  /** 切换会话或远端工具开关变化时重置当前选中的审批。 */
  resetKey: unknown;
}

/**
 * 会话审批记录视图：按会话过滤并按请求时间倒序，自动聚焦最新待审批，
 * 同时保留用户正在查看的非 pending 审批记录。
 */
export function useSessionApprovals({
  sessionId,
  source,
  resetKey,
}: UseSessionApprovalsOptions) {
  const [selectedApprovalId, setSelectedApprovalId] = useState<string | null>(null);

  useEffect(() => {
    setSelectedApprovalId(null);
  }, [sessionId, resetKey]);

  const approvals = useMemo(
    () =>
      (source ?? [])
        .filter((a) => a.session_id === sessionId)
        .slice()
        .sort((a, b) => compareIsoDesc(a.requested_at, b.requested_at)),
    [source, sessionId],
  );
  const pendingApproval = useMemo(
    () => approvals.find((a) => a.status === 'pending'),
    [approvals],
  );
  const focusedApproval = useMemo(
    () =>
      selectedApprovalId
        ? approvals.find((a) => a.id === selectedApprovalId) ?? pendingApproval ?? null
        : pendingApproval ?? null,
    [approvals, pendingApproval, selectedApprovalId],
  );

  // 有新待审批时自动聚焦该审批；保留用户正在查看的非 pending 审批记录。
  useEffect(() => {
    if (!pendingApproval) return;
    if (selectedApprovalId === pendingApproval.id) return;
    const current = selectedApprovalId
      ? approvals.find((a) => a.id === selectedApprovalId)
      : undefined;
    if (!current || current.status === 'pending') {
      setSelectedApprovalId(pendingApproval.id);
    }
  }, [approvals, pendingApproval, selectedApprovalId]);

  const openApproval = useCallback((approvalId: string) => setSelectedApprovalId(approvalId), []);
  const closeApproval = useCallback(() => setSelectedApprovalId(null), []);

  return {
    approvals,
    pendingApproval,
    focusedApproval,
    selectedApprovalId,
    openApproval,
    closeApproval,
  };
}
