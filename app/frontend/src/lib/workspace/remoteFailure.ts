import {
  cachedProbeFailure,
  markBackendDegraded,
  remoteAuthFailureMessage,
  remoteErrorMessage,
} from '../remoteData';
import { classifyRemoteError, remoteRejectionNotice } from '../remoteErrorPolicy';

export type RemoteFallbackNotifier = (
  reason: string,
  options?: { title?: string; skipDegrade?: boolean },
) => void;

/**
 * 远端失败分类：
 * - `auth`：401 鉴权失败，提示访问令牌但不降级；
 * - `business`：429 / 503 与其它 4xx，业务拒绝，不降级也不提示回退；
 * - `degraded`：网络错误（无状态码）与其它 5xx，标记后端降级并通知回退。
 */
export type RemoteFailureOutcome = 'auth' | 'business' | 'degraded';

/**
 * 统一的远端失败处理策略，供文件管理 / 文件版本 / 快照审批 / 分叉等动作共用。
 * 调用方仍负责向上抛出原始错误（例如业务拒绝由 UI 展示具体原因）。
 */
export function handleRemoteFailure(
  err: unknown,
  notifyRemoteFallback: RemoteFallbackNotifier,
): RemoteFailureOutcome {
  // 复用统一错误分类（同时兼容 RemoteError / RemoteHttpError）：401 auth、429/503/其它 4xx business、
  // 网络错误与其它 5xx degrade。
  const kind = classifyRemoteError(err);
  if (kind === 'auth') {
    const notice = remoteRejectionNotice(401, remoteAuthFailureMessage(err));
    notifyRemoteFallback(notice.description, {
      title: notice.title,
      skipDegrade: true,
    });
    return 'auth';
  }
  if (kind === 'degrade') {
    const reason = remoteErrorMessage(err);
    // 降级缓存统一由 notifyRemoteFallback 写入；自定义 notifier 未写入时由策略层兜底。
    notifyRemoteFallback(reason);
    if (cachedProbeFailure() !== reason) markBackendDegraded(reason);
    return 'degraded';
  }
  return 'business';
}
