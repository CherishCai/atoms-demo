import { useCallback } from 'react';
import type { SessionUsage } from '@/lib/types';
import { getSessionUsage, isRemoteDataEnabled } from '@/lib/remoteData';
import { useRemoteQuery } from '@/hooks/useRemoteQuery';

interface UseSessionUsageOptions {
  sessionId: string;
  sessionStatus?: string;
  waitForRemoteWrites: () => Promise<void>;
  /** 远端恢复代数：变化时重新拉取用量。 */
  recoveryGeneration?: number;
}

/**
 * 远端模式：加载当前会话的模型用量（失败静默，不影响会话其它内容）。
 * 新建远端会话时等待排队写入落库后再读取，避免首屏 404 静默。
 */
export function useSessionUsage({
  sessionId,
  sessionStatus,
  waitForRemoteWrites,
  recoveryGeneration = 0,
}: UseSessionUsageOptions): SessionUsage | null {
  const enabled = isRemoteDataEnabled();
  const fetcher = useCallback(async () => {
    // 与写策略 / 命令策略一致：新建远端会话时等待排队写入落库后再读取，避免首屏 404 静默。
    await waitForRemoteWrites();
    return getSessionUsage(sessionId);
  }, [sessionId, waitForRemoteWrites]);
  const { data } = useRemoteQuery<SessionUsage>({
    enabled,
    fetcher,
    // 失败静默：不展示用量 chip。
    silentError: true,
    // 切换会话 / 状态时立即清空旧用量，避免短暂展示上一会话数据。
    clearOnReload: true,
    deps: [sessionId, sessionStatus, waitForRemoteWrites, recoveryGeneration],
  });
  return data;
}
