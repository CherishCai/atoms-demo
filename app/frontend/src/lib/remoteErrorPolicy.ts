import {
  remoteAuthFailureMessage,
  remoteErrorMessage,
  remoteErrorStatus,
  remoteRejectedMessage,
  remoteRejectedTitle,
} from './remoteData';

/**
 * 远端错误分类：
 * - `auth`：401 鉴权失败，提示访问令牌但不降级；
 * - `business`：429 / 503 与其它 4xx，业务拒绝，不降级也不提示回退；
 * - `degrade`：网络错误（无状态码）与其它 5xx，标记后端降级并通知回退。
 */
export type RemoteErrorKind = 'auth' | 'business' | 'degrade';

/**
 * 提取 HTTP 状态码：兼容 `RemoteError`（remoteData）与 `RemoteHttpError`（aguiClient / sandbox）。
 */
export function remoteErrorStatusOf(err: unknown): number | undefined {
  const status = remoteErrorStatus(err);
  if (status !== undefined) return status;
  if (err && typeof err === 'object' && 'status' in err) {
    const value = (err as { status?: unknown }).status;
    if (typeof value === 'number' && Number.isFinite(value)) return value;
  }
  return undefined;
}

export function classifyRemoteStatus(status: number | undefined): RemoteErrorKind {
  if (status === 401) return 'auth';
  if (status === undefined || (status >= 500 && status !== 503)) return 'degrade';
  return 'business';
}

export function classifyRemoteError(err: unknown): RemoteErrorKind {
  return classifyRemoteStatus(remoteErrorStatusOf(err));
}

/**
 * 按统一错误策略格式化界面提示文案：
 * 401（含 RemoteHttpError）统一为访问令牌引导；429 / 503 等业务拒绝保留服务端说明；其它取错误消息。
 */
export function remoteErrorDisplayMessage(err: unknown): string {
  if (classifyRemoteError(err) === 'auth') {
    const raw = err instanceof Error ? err.message : undefined;
    return remoteAuthFailureMessage(raw ?? err);
  }
  return remoteErrorMessage(err);
}

export interface RemoteRejectionNotice {
  kind: RemoteErrorKind;
  title: string;
  description: string;
}

/** 远端业务拒绝（401 / 4xx / 429 / 503）统一的 toast 标题与说明；`message` 优先使用服务端返回。 */
export function remoteRejectionNotice(status: number, message?: string): RemoteRejectionNotice {
  const description =
    message !== undefined
      ? status === 401
        ? remoteAuthFailureMessage(message)
        : message
      : remoteRejectedMessage(status);
  return {
    kind: classifyRemoteStatus(status),
    title: remoteRejectedTitle(status),
    description,
  };
}
