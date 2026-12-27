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

  const notifyRemoteFallback = useCallback((reason: string) => {
    setRemoteFallback(reason);
    markBackendDegraded(reason);
    toast('后端不可用，已回退本地演示', { description: reason, duration: 6000 });
  }, []);

  const dismissRemoteFallback = useCallback(() => setRemoteFallback(null), []);

  /** 远端写操作：仅在远端启用且可用时执行，失败（非 404/409）标记降级并提示。 */
  const runRemoteWrite = useCallback(
    (task: () => Promise<void>) => {
      if (!isRemoteDataEnabled() || !remoteOperational()) return;
      remoteChainRef.current = remoteChainRef.current.then(async () => {
        if (!remoteOperational()) return;
        try {
          await task();
        } catch (err) {
          if (isRemoteNotFound(err) || isRemoteConflict(err)) return;
          const reason = remoteErrorMessage(err);
          markBackendDegraded(reason);
          notifyRemoteFallback(reason);
        }
      });
    },
    [notifyRemoteFallback],
  );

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
    const probe = await probeBackendDetailed();
    if (!probe.ok) {
      markBackendDegraded(probe.reason);
      notifyRemoteFallback(probe.reason ?? '后端不可用');
      return;
    }
    try {
      const [projects, sessions] = await Promise.all([listProjectsRemote(), listSessionsRemote()]);
      dispatch({ type: 'hydrate_remote', projects, sessions });
      setRemoteFallback(null);
    } catch (err) {
      const reason = remoteErrorMessage(err);
      markBackendDegraded(reason);
      notifyRemoteFallback(reason);
    }
  }, [notifyRemoteFallback, dispatch]);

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
