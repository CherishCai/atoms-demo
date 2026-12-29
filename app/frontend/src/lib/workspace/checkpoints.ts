import { useCallback, type Dispatch } from 'react';
import type {
  CheckpointDetail,
  ExecPolicy,
  RestoreCheckpointResponse,
  WorkspaceCheckpoint,
  WriteApproval,
  WriteApprovalPolicy,
} from '../types';
import {
  createCheckpoint as createCheckpointRemote,
  decideWriteApproval as decideWriteApprovalRemote,
  deleteCheckpoint as deleteCheckpointRemote,
  getCheckpoint as getCheckpointRemote,
  getExecPolicy as getExecPolicyRemote,
  getWriteApproval as getWriteApprovalRemote,
  getWritePolicy as getWritePolicyRemote,
  isRemoteDataEnabled,
  isRemoteNotFound,
  isRemoteUnauthorized,
  listCheckpoints as listCheckpointsRemote,
  listWriteApprovals as listWriteApprovalsRemote,
  markBackendDegraded,
  remoteAuthFailureMessage,
  remoteErrorStatus,
  remoteErrorMessage,
  remoteOperational,
  remoteRejectedTitle,
  restoreCheckpoint as restoreCheckpointRemote,
  setExecPolicy as setExecPolicyRemote,
  setWritePolicy as setWritePolicyRemote,
} from '../remoteData';
import type { Action } from './reducer';

interface WorkspaceExtrasOptions {
  dispatch: Dispatch<Action>;
  notifyRemoteFallback: (reason: string, options?: { title?: string; skipDegrade?: boolean }) => void;
  refreshSession: (sessionId: string) => Promise<boolean>;
}

/**
 * 会话级工作区快照 / 写文件审批策略 / 审批决定的动作集合。
 * 远端模式读写后端；失败时区分鉴权失败与普通降级并向上抛出供 UI 展示。
 */
export function useWorkspaceExtras({
  dispatch,
  notifyRemoteFallback,
  refreshSession,
}: WorkspaceExtrasOptions) {
  const handleRemoteFailure = useCallback(
    (err: unknown) => {
      if (isRemoteUnauthorized(err)) {
        notifyRemoteFallback(remoteAuthFailureMessage(err), {
          title: remoteRejectedTitle(401),
          skipDegrade: true,
        });
        return;
      }
      const reason = remoteErrorMessage(err);
      markBackendDegraded(reason);
      notifyRemoteFallback(reason);
    },
    [notifyRemoteFallback],
  );

  const requireRemote = useCallback(() => {
    if (!isRemoteDataEnabled()) {
      throw new Error('仅远端模式支持会话工作区快照与写文件审批');
    }
  }, []);

  const listCheckpoints = useCallback(
    async (sessionId: string): Promise<WorkspaceCheckpoint[]> => {
      requireRemote();
      try {
        return await listCheckpointsRemote(sessionId);
      } catch (err) {
        if (!isRemoteNotFound(err)) handleRemoteFailure(err);
        throw err;
      }
    },
    [handleRemoteFailure, requireRemote],
  );

  const createCheckpoint = useCallback(
    async (sessionId: string, reason?: string): Promise<WorkspaceCheckpoint> => {
      requireRemote();
      try {
        return await createCheckpointRemote(sessionId, reason);
      } catch (err) {
        if (!isRemoteNotFound(err)) handleRemoteFailure(err);
        throw err;
      }
    },
    [handleRemoteFailure, requireRemote],
  );

  const getCheckpoint = useCallback(
    async (sessionId: string, checkpointId: string): Promise<CheckpointDetail> => {
      requireRemote();
      try {
        return await getCheckpointRemote(sessionId, checkpointId);
      } catch (err) {
        if (!isRemoteNotFound(err)) handleRemoteFailure(err);
        throw err;
      }
    },
    [handleRemoteFailure, requireRemote],
  );

  const restoreCheckpoint = useCallback(
    async (
      sessionId: string,
      checkpointId: string,
      options?: { prune_extra?: boolean },
    ): Promise<RestoreCheckpointResponse> => {
      requireRemote();
      try {
        const result = await restoreCheckpointRemote(sessionId, checkpointId, options);
        // 直接用恢复响应里的完整正文刷新本地文件，避免 meta 刷新因 size_bytes 相同保留旧正文。
        const removedFileIds = result.affected
          .filter((item) => item.action === 'deleted' && item.file_id)
          .map((item) => item.file_id as string);
        dispatch({
          type: 'apply_checkpoint_restore',
          sessionId,
          files: result.restored,
          removedFileIds,
        });
        await refreshSession(sessionId);
        return result;
      } catch (err) {
        if (!isRemoteNotFound(err) && remoteErrorStatus(err) !== 409) {
          handleRemoteFailure(err);
        }
        throw err;
      }
    },
    [dispatch, handleRemoteFailure, refreshSession, requireRemote],
  );

  const deleteCheckpoint = useCallback(
    async (sessionId: string, checkpointId: string): Promise<void> => {
      requireRemote();
      try {
        await deleteCheckpointRemote(sessionId, checkpointId);
      } catch (err) {
        if (!isRemoteNotFound(err)) handleRemoteFailure(err);
        throw err;
      }
    },
    [handleRemoteFailure, requireRemote],
  );

  const getWritePolicy = useCallback(
    async (sessionId: string): Promise<WriteApprovalPolicy> => {
      if (!isRemoteDataEnabled() || !remoteOperational()) return 'auto';
      try {
        return (await getWritePolicyRemote(sessionId)).policy;
      } catch (err) {
        if (isRemoteNotFound(err)) return 'auto';
        handleRemoteFailure(err);
        return 'auto';
      }
    },
    [handleRemoteFailure],
  );

  const setWritePolicy = useCallback(
    async (sessionId: string, policy: WriteApprovalPolicy): Promise<WriteApprovalPolicy> => {
      requireRemote();
      try {
        return (await setWritePolicyRemote(sessionId, policy)).policy;
      } catch (err) {
        if (isRemoteUnauthorized(err)) {
          handleRemoteFailure(err);
        } else {
          const status = remoteErrorStatus(err);
          if (status === undefined || status >= 500) {
            const reason = remoteErrorMessage(err);
            markBackendDegraded(reason);
            notifyRemoteFallback(reason);
          }
        }
        throw err;
      }
    },
    [handleRemoteFailure, notifyRemoteFallback, requireRemote],
  );

  const getExecPolicy = useCallback(
    async (sessionId: string): Promise<ExecPolicy> => {
      if (!isRemoteDataEnabled() || !remoteOperational()) return 'auto';
      try {
        return (await getExecPolicyRemote(sessionId)).policy;
      } catch (err) {
        if (isRemoteNotFound(err)) return 'auto';
        // 429 / 503 业务拒绝：保持默认 auto，不标记降级也不回退 mock 数据。
        const status = remoteErrorStatus(err);
        if (status !== 429 && status !== 503) handleRemoteFailure(err);
        return 'auto';
      }
    },
    [handleRemoteFailure],
  );

  const setExecPolicy = useCallback(
    async (sessionId: string, policy: ExecPolicy): Promise<ExecPolicy> => {
      requireRemote();
      try {
        return (await setExecPolicyRemote(sessionId, policy)).policy;
      } catch (err) {
        if (isRemoteUnauthorized(err)) {
          handleRemoteFailure(err);
        } else {
          const status = remoteErrorStatus(err);
          // 429 / 503 属于业务拒绝：只抛错供 UI 提示，不标记降级。
          if (status === undefined || (status >= 500 && status !== 503)) {
            const reason = remoteErrorMessage(err);
            markBackendDegraded(reason);
            notifyRemoteFallback(reason);
          }
        }
        throw err;
      }
    },
    [handleRemoteFailure, notifyRemoteFallback, requireRemote],
  );

  const respondWriteApproval = useCallback(
    async (
      approvalId: string,
      decision: 'approve' | 'reject',
      reason?: string,
    ): Promise<WriteApproval> => {
      requireRemote();
      try {
        const approval = await decideWriteApprovalRemote(approvalId, decision, reason);
        dispatch({ type: 'upsert_approval', approval });
        return approval;
      } catch (err) {
        const status = remoteErrorStatus(err);
        if (status === 404 || status === 409) {
          // 审批已被其他标签页处理 / 超时失效：尝试拉取最新记录，失败时本地收束为已失效，
          // 避免轮询/对话框永远停在 pending。
          try {
            const latest = await getWriteApprovalRemote(approvalId);
            dispatch({ type: 'upsert_approval', approval: latest });
          } catch {
            dispatch({
              type: 'settle_local_approval',
              id: approvalId,
              status: 'cancelled',
              reason: '审批已失效或已被处理',
            });
          }
          throw err;
        }
        if (isRemoteUnauthorized(err)) {
          handleRemoteFailure(err);
        } else if (status === undefined || status >= 500) {
          const message = remoteErrorMessage(err);
          markBackendDegraded(message);
          notifyRemoteFallback(message);
        }
        throw err;
      }
    },
    [dispatch, handleRemoteFailure, notifyRemoteFallback, requireRemote],
  );

  /** 刷新会话审批记录（页面刷新 / 重连后恢复未决审批与审计记录）；失败静默，不打断会话加载。 */
  const refreshApprovals = useCallback(
    async (sessionId: string): Promise<void> => {
      if (!isRemoteDataEnabled() || !remoteOperational()) return;
      try {
        const approvals = await listWriteApprovalsRemote(sessionId);
        dispatch({ type: 'hydrate_approvals', sessionId, approvals });
      } catch (err) {
        if (isRemoteUnauthorized(err)) {
          notifyRemoteFallback(remoteAuthFailureMessage(err), {
            title: remoteRejectedTitle(401),
            skipDegrade: true,
          });
        }
      }
    },
    [dispatch, notifyRemoteFallback],
  );

  return {
    listCheckpoints,
    createCheckpoint,
    getCheckpoint,
    restoreCheckpoint,
    deleteCheckpoint,
    getWritePolicy,
    setWritePolicy,
    getExecPolicy,
    setExecPolicy,
    respondWriteApproval,
    refreshApprovals,
  };
}
