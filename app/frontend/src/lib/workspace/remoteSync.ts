import { useCallback, useEffect, useRef, useState, type Dispatch } from 'react';
import { toast } from '@/components/ui/sonner';
import {
  fetchSessionData,
  isRemoteConflict,
  isRemoteDataEnabled,
  isRemoteNotFound,
  listProjects as listProjectsRemote,
  listSessions as listSessionsRemote,
  markBackendDegraded,
  probeBackendDetailed,
  remoteErrorMessage,
  remoteOperational,
} from '../remoteData';
import type { Action } from './reducer';

interface RemoteSync {
  remoteFallback: string | null;
  remoteLoading: boolean;
  notifyRemoteFallback: (reason: string) => void;
  dismissRemoteFallback: () => void;
  runRemoteWrite: (task: () => Promise<void>) => void;
  refreshSession: (sessionId: string) => Promise<boolean>;
  refreshRemoteWorkspace: () => Promise<void>;
  waitForRemoteWrites: () => Promise<void>;
}

export function useRemoteSync(dispatch: Dispatch<Action>): RemoteSync {
  /** 远端回退提示（提示条 + toast）；由 `notifyRemoteFallback` 统一写入。 */
  const [remoteFallback, setRemoteFallback] = useState<string | null>(null);
  const [remoteLoading, setRemoteLoading] = useState<boolean>(() => isRemoteDataEnabled());
  const hydratedRef = useRef(false);
  /** 远端写操作串行队列：保证先创建项目再创建会话等依赖顺序。 */
  const remoteChainRef = useRef<Promise<void>>(Promise.resolve());
  /** 降级期间攒下的远端写操作，探测恢复后按入队顺序补发。 */
  const pendingWritesRef = useRef<Array<() => Promise<void>>>([]);
  /** 恢复补发进行中：新写操作先进入队列，保证排在已排队的旧写操作之后。 */
  const replayingRef = useRef(false);

  const notifyRemoteFallback = useCallback((reason: string) => {
    setRemoteFallback(reason);
    markBackendDegraded(reason);
    toast('后端不可用，已回退本地演示', { description: reason, duration: 6000 });
  }, []);

  const dismissRemoteFallback = useCallback(() => setRemoteFallback(null), []);

  /**
   * 处理一次远端写失败：404 视为资源已不存在（幂等跳过），409 提示冲突并跳过；
   * 其余错误标记降级、提示并把写操作放回队首等待恢复后重试。返回是否可以继续执行后续写操作。
   */
  const handleWriteError = useCallback(
    (err: unknown, task?: () => Promise<void>): boolean => {
      if (isRemoteNotFound(err)) return true;
      if (isRemoteConflict(err)) {
        toast('远端写入冲突', { description: remoteErrorMessage(err), duration: 6000 });
        return true;
      }
      if (task) pendingWritesRef.current.unshift(task);
      const reason = remoteErrorMessage(err);
      markBackendDegraded(reason);
      notifyRemoteFallback(reason);
      return false;
    },
    [notifyRemoteFallback],
  );

  /** 远端写操作：仅在远端启用且可用时执行；降级或恢复补发期间入队，失败（非 404/409）标记降级并保留重试。 */
  const runRemoteWrite = useCallback(
    (task: () => Promise<void>) => {
      if (!isRemoteDataEnabled()) return;
      if (!remoteOperational() || replayingRef.current) {
        pendingWritesRef.current.push(task);
        return;
      }
      remoteChainRef.current = remoteChainRef.current.then(async () => {
        if (!remoteOperational() || replayingRef.current) {
          pendingWritesRef.current.push(task);
          return;
        }
        try {
          await task();
        } catch (err) {
          handleWriteError(err, task);
        }
      });
    },
    [handleWriteError],
  );

  /** 探测恢复后按序补发降级期间排队的写操作；全部成功前不打断，失败则保留未完成项等待下次恢复。 */
  const replayPendingWrites = useCallback(async () => {
    if (!isRemoteDataEnabled() || pendingWritesRef.current.length === 0) return;
    remoteChainRef.current = remoteChainRef.current.then(async () => {
      while (pendingWritesRef.current.length > 0 && remoteOperational()) {
        const task = pendingWritesRef.current.shift()!;
        try {
          await task();
        } catch (err) {
          if (!handleWriteError(err, task)) break;
        }
      }
    });
    await remoteChainRef.current.catch(() => undefined);
  }, [handleWriteError]);

  /** 拉取单个会话的消息 / 任务 / 文件 / 步骤 / 运行记录并写入本地状态。 */
  const loadSessionIntoStore = useCallback(async (sessionId: string) => {
    const data = await fetchSessionData(sessionId);
    dispatch({ type: 'hydrate_session', sessionId, ...data });
  }, [dispatch]);

  const refreshSession = useCallback(
    async (sessionId: string): Promise<boolean> => {
      if (!isRemoteDataEnabled() || !remoteOperational()) return false;
      try {
        await loadSessionIntoStore(sessionId);
        setRemoteFallback(null);
        return true;
      } catch (err) {
        if (isRemoteNotFound(err)) return false;
        const reason = remoteErrorMessage(err);
        markBackendDegraded(reason);
        notifyRemoteFallback(reason);
        return false;
      }
    },
    [loadSessionIntoStore, notifyRemoteFallback],
  );

  const refreshRemoteWorkspace = useCallback(async () => {
    if (!isRemoteDataEnabled()) return;
    // 已降级时必须强制重新探测，否则会继续命中失败缓存而永远无法恢复补发队列。
    const probe = await probeBackendDetailed(!remoteOperational());
    if (!probe.ok) {
      markBackendDegraded(probe.reason);
      notifyRemoteFallback(probe.reason ?? '后端不可用');
      return;
    }
    // 从探测成功开始阻塞新写操作直接执行：它们进入队列，排在旧待补发操作之后。
    replayingRef.current = true;
    try {
      try {
        const [projects, sessions] = await Promise.all([
          listProjectsRemote(),
          listSessionsRemote(),
        ]);
        dispatch({ type: 'hydrate_remote', projects, sessions });
        setRemoteFallback(null);
      } catch (err) {
        const reason = remoteErrorMessage(err);
        markBackendDegraded(reason);
        notifyRemoteFallback(reason);
        return;
      }
      // 探测与列表拉取成功后，按序补发降级期间排队的写操作（含补发期间新入队的操作）。
      await replayPendingWrites();
    } finally {
      replayingRef.current = false;
    }
  }, [notifyRemoteFallback, dispatch, replayPendingWrites]);

  // Remote hydration: on mount, probe the backend and pull projects + sessions into the store.
  useEffect(() => {
    if (hydratedRef.current) return;
    hydratedRef.current = true;
    if (!isRemoteDataEnabled()) {
      setRemoteLoading(false);
      return;
    }
    let cancelled = false;
    const hydrate = async () => {
      const probe = await probeBackendDetailed();
      if (cancelled) return;
      if (!probe.ok) {
        markBackendDegraded(probe.reason);
        notifyRemoteFallback(probe.reason ?? '后端不可用');
        setRemoteLoading(false);
        return;
      }
      try {
        const [projects, sessions] = await Promise.all([
          listProjectsRemote(),
          listSessionsRemote(),
        ]);
        if (cancelled) return;
        // Session detail is loaded by SessionPage (and then reattached if still running);
        // avoid a second in-flight snapshot that could overwrite replayed live events.
        dispatch({ type: 'hydrate_remote', projects, sessions });
      } catch (err) {
        if (cancelled) return;
        const reason = remoteErrorMessage(err);
        markBackendDegraded(reason);
        notifyRemoteFallback(reason);
      } finally {
        if (!cancelled) setRemoteLoading(false);
      }
    };
    void hydrate();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const waitForRemoteWrites = useCallback(() => remoteChainRef.current.catch(() => undefined), []);

  return {
    remoteFallback,
    remoteLoading,
    notifyRemoteFallback,
    dismissRemoteFallback,
    runRemoteWrite,
    refreshSession,
    refreshRemoteWorkspace,
    waitForRemoteWrites,
  };
}
