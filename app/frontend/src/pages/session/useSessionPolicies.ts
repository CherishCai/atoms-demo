import { useEffect } from 'react';
import type { ExecPolicy, WriteApprovalPolicy } from '@/lib/types';
import { toast } from '@/components/ui/sonner';
import { usePolicyState } from './usePolicyState';

interface UseSessionPoliciesOptions {
  sessionId: string;
  /** 远端工作区工具是否启用（仅远端模式读取 / 写入审批策略）。 */
  enabled: boolean;
  getWritePolicy: (sessionId: string) => Promise<WriteApprovalPolicy>;
  setWritePolicy: (sessionId: string, policy: WriteApprovalPolicy) => Promise<WriteApprovalPolicy>;
  getExecPolicy: (sessionId: string) => Promise<ExecPolicy>;
  setExecPolicy: (sessionId: string, policy: ExecPolicy) => Promise<ExecPolicy>;
  refreshApprovals: (sessionId: string) => Promise<void>;
  waitForRemoteWrites: () => Promise<void>;
  /** 远端恢复代数：变化时重新加载策略与审批记录。 */
  recoveryGeneration?: number;
}

/**
 * 会话级写文件 / 命令执行审批策略的加载与切换：
 * 远端模式等待排队写入落库后读取策略并恢复审批记录；切换时用单调序号丢弃过期响应并乐观更新。
 */
export function useSessionPolicies({
  sessionId,
  enabled,
  getWritePolicy,
  setWritePolicy,
  getExecPolicy,
  setExecPolicy,
  refreshApprovals,
  waitForRemoteWrites,
  recoveryGeneration = 0,
}: UseSessionPoliciesOptions) {
  const write = usePolicyState<WriteApprovalPolicy>({
    sessionId,
    enabled,
    initial: 'auto',
    getPolicy: getWritePolicy,
    setPolicy: setWritePolicy,
    waitForRemoteWrites,
    reloadKey: recoveryGeneration,
    onSaved: (saved) => {
      toast(`写文件审批策略已切换为${saved === 'ask' ? '写前审批' : '自动应用'}`, {
        description:
          saved === 'ask'
            ? 'Agent 通过 write_file / edit_file 写文件前会请求你的批准。'
            : 'Agent 写入工作区文件将自动应用。',
      });
    },
    onSaveError: (err) => {
      toast('切换写文件审批策略失败', {
        description: err instanceof Error ? err.message : String(err),
      });
    },
  });

  const exec = usePolicyState<ExecPolicy>({
    sessionId,
    enabled,
    initial: 'auto',
    getPolicy: getExecPolicy,
    setPolicy: setExecPolicy,
    waitForRemoteWrites,
    reloadKey: recoveryGeneration,
    onSaved: (saved) => {
      toast(`命令执行审批策略已切换为${saved === 'ask' ? '执行前审批' : '自动执行'}`, {
        description:
          saved === 'ask'
            ? 'Agent 通过 run_command 执行命令前会请求你的批准。'
            : 'Agent 在沙箱中执行命令将自动放行。',
      });
    },
    onSaveError: (err) => {
      toast('切换命令执行审批策略失败', {
        description: err instanceof Error ? err.message : String(err),
      });
    },
  });

  // 远端模式：等待排队写入落库后恢复审批记录（刷新 / 重连后未决审批可继续处理），避免新会话 404。
  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    void (async () => {
      await waitForRemoteWrites();
      if (cancelled) return;
      await refreshApprovals(sessionId);
    })().catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [sessionId, enabled, refreshApprovals, waitForRemoteWrites, recoveryGeneration]);

  return {
    writePolicy: write.value,
    writePolicySaving: write.saving,
    execPolicy: exec.value,
    execPolicySaving: exec.saving,
    handleChangePolicy: write.change,
    handleChangeExecPolicy: exec.change,
  };
}
