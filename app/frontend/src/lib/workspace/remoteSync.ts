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
import { subscribeRuntimeConfig } from '../config';
import type { Action } from './reducer';

/** 降级写队列自动恢复探测的初始退避间隔（毫秒）。 */
export const WRITE_RETRY_BASE_MS = 1_000;
/** 降级写队列自动恢复探测的最大退避间隔（毫秒）。 */
export const WRITE_RETRY_MAX_MS = 30_000;

/** 远端写操作对应的实体与动作，用于恢复水合时保护未完成写入的本地乐观状态。 */
export interface RemoteWriteMeta {
  entity: 'project' | 'session';
  id: string;
  operation: 'create' | 'update' | 'delete';
}

interface RemoteWriteEntry {
  task: () => Promise<void>;
  meta?: RemoteWriteMeta;
}

type WriteErrorOutcome = 'continue' | 'reconcile' | 'stop';

interface HydrateProtection {
  pendingProjectIds?: string[];
  pendingSessionIds?: string[];
  pendingDeleteProjectIds?: string[];
  pendingDeleteSessionIds?: string[];
}

interface RemoteSync {
  remoteFallback: string | null;
  remoteLoading: boolean;
  notifyRemoteFallback: (reason: string) => void;
  dismissRemoteFallback: () => void;
  runRemoteWrite: (task: () => Promise<void>, meta?: RemoteWriteMeta) => void;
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
  const pendingWritesRef = useRef<RemoteWriteEntry[]>([]);
  /** 所有尚未完成（排队中 / 执行中 / 等待重试）的写操作，用于水合时保护对应的乐观实体。 */
  const unsettledWritesRef = useRef<RemoteWriteEntry[]>([]);
  /** 恢复补发进行中：新写操作先进入队列，保证排在已排队的旧写操作之后。 */
  const replayingRef = useRef(false);
  /** 降级写队列自动恢复重试定时器（组件卸载时清理）。 */
  const retryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** 下一次自动恢复探测的退避间隔（指数增长，上限 `WRITE_RETRY_MAX_MS`）。 */
  const retryDelayRef = useRef<number>(WRITE_RETRY_BASE_MS);
  /** 正在进行中的恢复流程：避免自动重试与手动刷新并发重复探测/补发。 */
  const recoveryRef = useRef<Promise<void> | null>(null);
  /** 定时器回调始终调用最新的恢复函数（避免与回调定义顺序循环依赖）。 */
  const recoverRef = useRef<() => Promise<void>>(async () => {});
  const mountedRef = useRef(true);
  /** 是否存在进行中的恢复流程（用函数读取 ref，避免 TS 对 ref 属性做控制流收窄）。 */
  const hasPendingRecovery = useCallback(() => recoveryRef.current !== null, []);

  const notifyRemoteFallback = useCallback((reason: string) => {
    setRemoteFallback(reason);
    markBackendDegraded(reason);
    toast('后端不可用，已回退本地演示', { description: reason, duration: 6000 });
  }, []);

  const dismissRemoteFallback = useCallback(() => setRemoteFallback(null), []);

  const clearRetryTimer = useCallback(() => {
    if (retryTimerRef.current !== null) {
      globalThis.clearTimeout(retryTimerRef.current);
      retryTimerRef.current = null;
    }
  }, []);

  /** 计算当前尚未完成写入的实体保护集合，供 hydrate_remote 保留本地乐观状态。 */
  const getHydrateProtection = useCallback((): HydrateProtection => {
    const pendingProjects = new Set<string>();
    const pendingSessions = new Set<string>();
    const pendingDeleteProjects = new Set<string>();
    const pendingDeleteSessions = new Set<string>();
    for (const entry of unsettledWritesRef.current) {
      const meta = entry.meta;
      if (!meta) continue;
      if (meta.operation === 'delete') {
        if (meta.entity === 'project') pendingDeleteProjects.add(meta.id);
        else pendingDeleteSessions.add(meta.id);
      } else if (meta.entity === 'project') {
        pendingProjects.add(meta.id);
      } else {
        pendingSessions.add(meta.id);
      }
    }
    const protection: HydrateProtection = {};
    if (pendingProjects.size > 0) protection.pendingProjectIds = [...pendingProjects];
    if (pendingSessions.size > 0) protection.pendingSessionIds = [...pendingSessions];
    if (pendingDeleteProjects.size > 0) {
      protection.pendingDeleteProjectIds = [...pendingDeleteProjects];
    }
    if (pendingDeleteSessions.size > 0) {
      protection.pendingDeleteSessionIds = [...pendingDeleteSessions];
    }
    return protection;
  }, []);

  /**
   * 处理一次远端写失败：delete 404 视为资源已不存在（幂等成功），其它 404/409 视为需要以远端为准
   * 重新对账（提示用户并由调用方刷新）；其余错误标记降级、提示并把写操作放回队首等待恢复后重试。
   */
  const handleWriteError = useCallback(
    (err: unknown, entry: RemoteWriteEntry): WriteErrorOutcome => {
      if (!mountedRef.current) return 'continue';
      if (isRemoteNotFound(err)) {
        if (entry.meta && entry.meta.operation !== 'delete') {
          toast('远端资源不存在', { description: remoteErrorMessage(err), duration: 6000 });
          return 'reconcile';
        }
        return 'continue';
      }
      if (isRemoteConflict(err)) {
        toast('远端写入冲突', { description: remoteErrorMessage(err), duration: 6000 });
        return 'reconcile';
      }
      pendingWritesRef.current.unshift(entry);
      const reason = remoteErrorMessage(err);
      markBackendDegraded(reason);
      notifyRemoteFallback(reason);
      return 'stop';
    },
    [notifyRemoteFallback],
  );

  /** 拉取远端权威列表并水合本地状态（同时保护其它尚未完成的乐观写）。 */
  const reconcileFromRemote = useCallback(async () => {
    if (!isRemoteDataEnabled()) return;
    try {
      const [projects, sessions] = await Promise.all([
        listProjectsRemote(),
        listSessionsRemote(),
      ]);
      if (!mountedRef.current) return;
      dispatch({
        type: 'hydrate_remote',
        projects,
        sessions,
        ...getHydrateProtection(),
      });
      setRemoteFallback(null);
    } catch (err) {
      if (!mountedRef.current) return;
      const reason = remoteErrorMessage(err);
      markBackendDegraded(reason);
      notifyRemoteFallback(reason);
    }
  }, [dispatch, getHydrateProtection, notifyRemoteFallback]);

  const removeUnsettled = useCallback((entry: RemoteWriteEntry) => {
    unsettledWritesRef.current = unsettledWritesRef.current.filter((item) => item !== entry);
  }, []);

  /** 排期一次带指数退避的自动恢复探测；已有定时器或没有待补发写操作时不重复排期。 */
  const scheduleRetry = useCallback(() => {
    if (!mountedRef.current) return;
    if (!isRemoteDataEnabled()) return;
    if (pendingWritesRef.current.length === 0) return;
    if (retryTimerRef.current !== null) return;
    const delay = retryDelayRef.current;
    retryDelayRef.current = Math.min(delay * 2, WRITE_RETRY_MAX_MS);
    retryTimerRef.current = globalThis.setTimeout(() => {
      retryTimerRef.current = null;
      if (!mountedRef.current) return;
      if (pendingWritesRef.current.length === 0) return;
      void recoverRef.current();
    }, delay);
  }, []);

  /** 执行单个写操作并处理失败；成功或丢弃（404/409）后移出未完成集合，网络失败保留等待重试。 */
  const executeWrite = useCallback(
    async (entry: RemoteWriteEntry): Promise<WriteErrorOutcome | 'ok'> => {
      try {
        await entry.task();
        removeUnsettled(entry);
        return 'ok';
      } catch (err) {
        if (!mountedRef.current) return 'continue';
        const outcome = handleWriteError(err, entry);
        // 'stop' 表示已放回重试队列，仍需保护其乐观实体；其余情况写操作已结束并交由远端对账。
        if (outcome !== 'stop') removeUnsettled(entry);
        else scheduleRetry();
        return outcome;
      }
    },
    [handleWriteError, removeUnsettled, scheduleRetry],
  );

  /** 远端写操作：仅在远端启用且可用时执行；降级、存在待补发队列或恢复补发期间入队，失败（非 404/409）标记降级并保留重试。 */
  const runRemoteWrite = useCallback(
    (task: () => Promise<void>, meta?: RemoteWriteMeta) => {
      if (!isRemoteDataEnabled()) return;
      const entry: RemoteWriteEntry = { task, meta };
      unsettledWritesRef.current.push(entry);
      // 只要旧队列尚未清空，新写入就必须排在队尾：即使探测缓存过期导致 `remoteOperational()`
      // 暂时回落到 true，也不能绕过旧队列直接发送，否则补发时会与旧写入乱序。
      if (pendingWritesRef.current.length > 0 || !remoteOperational() || replayingRef.current) {
        pendingWritesRef.current.push(entry);
        scheduleRetry();
        return;
      }
      remoteChainRef.current = remoteChainRef.current.then(async () => {
        if (pendingWritesRef.current.length > 0 || !remoteOperational() || replayingRef.current) {
          pendingWritesRef.current.push(entry);
          scheduleRetry();
          return;
        }
        const outcome = await executeWrite(entry);
        if (outcome === 'reconcile') await reconcileFromRemote();
      });
    },
    [executeWrite, reconcileFromRemote, scheduleRetry],
  );

  /** 探测恢复后按序补发降级期间排队的写操作；全部成功前不打断，失败则保留未完成项等待下次恢复。 */
  const replayPendingWrites = useCallback(async () => {
    if (!isRemoteDataEnabled() || pendingWritesRef.current.length === 0) return;
    remoteChainRef.current = remoteChainRef.current.then(async () => {
      while (mountedRef.current && pendingWritesRef.current.length > 0 && remoteOperational()) {
        const entry = pendingWritesRef.current.shift()!;
        const outcome = await executeWrite(entry);
        // 冲突/404 已在 handleWriteError 中提示；refreshRemoteWorkspace 随后拉取远端权威列表完成对账。
        if (outcome === 'stop') break;
      }
    });
    await remoteChainRef.current.catch(() => undefined);
  }, [executeWrite]);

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

  /**
   * 探测并恢复远端工作区：成功后按序补发降级队列、拉取权威列表水合，并清理自动重试退避。
   * `silent` 用于后台自动重试，探测失败时不重复弹 toast，但仍更新降级缓存并继续退避。
   */
  const recoverRemoteWorkspace = useCallback(
    async (options: { forceProbe?: boolean; silent?: boolean } = {}) => {
      if (!isRemoteDataEnabled()) return;
      const inflight = recoveryRef.current;
      if (inflight) {
        await inflight;
        if (options.silent) return;
        if (remoteOperational() && pendingWritesRef.current.length === 0) return;
        // 等待期间若又有新的恢复流程启动，交给它继续处理；否则按手动语义重新强制探测一次。
        if (hasPendingRecovery()) return;
      }
      const work = (async () => {
        // 已降级（或还有待补发队列）时必须强制重新探测，否则会继续命中失败缓存而永远无法恢复补发队列。
        const forceProbe =
          options.forceProbe ?? (!remoteOperational() || pendingWritesRef.current.length > 0);
        const probe = await probeBackendDetailed(forceProbe);
        if (!mountedRef.current) return;
        if (!probe.ok) {
          markBackendDegraded(probe.reason);
          if (!options.silent) notifyRemoteFallback(probe.reason ?? '后端不可用');
          scheduleRetry();
          return;
        }
        // 从探测成功开始阻塞新写操作直接执行：它们进入队列，排在旧待补发操作之后。
        replayingRef.current = true;
        try {
          // 先按序重放未完成写，再拉取远端权威列表：避免恢复水合先删除本地乐观创建的实体。
          await replayPendingWrites();
          if (!mountedRef.current) return;
          if (!remoteOperational()) {
            // 补发遇到网络故障已降级：保留本地乐观状态，等待下次恢复继续重试。
            scheduleRetry();
            return;
          }
          try {
            const [projects, sessions] = await Promise.all([
              listProjectsRemote(),
              listSessionsRemote(),
            ]);
            if (!mountedRef.current) return;
            dispatch({
              type: 'hydrate_remote',
              projects,
              sessions,
              ...getHydrateProtection(),
            });
            setRemoteFallback(null);
          } catch (err) {
            if (!mountedRef.current) return;
            const reason = remoteErrorMessage(err);
            markBackendDegraded(reason);
            notifyRemoteFallback(reason);
            scheduleRetry();
            return;
          }
          // 列表拉取期间新入队的写操作继续按序补发（水合已保护其乐观实体）。
          await replayPendingWrites();
          if (!mountedRef.current) return;
          if (remoteOperational()) {
            setRemoteFallback(null);
            if (pendingWritesRef.current.length === 0) {
              clearRetryTimer();
              retryDelayRef.current = WRITE_RETRY_BASE_MS;
            }
          } else {
            scheduleRetry();
          }
        } finally {
          replayingRef.current = false;
        }
      })();
      recoveryRef.current = work;
      try {
        await work;
      } finally {
        if (recoveryRef.current === work) recoveryRef.current = null;
      }
    },
    [
      notifyRemoteFallback,
      dispatch,
      replayPendingWrites,
      getHydrateProtection,
      scheduleRetry,
      clearRetryTimer,
      hasPendingRecovery,
    ],
  );

  const refreshRemoteWorkspace = useCallback(async () => {
    await recoverRemoteWorkspace();
  }, [recoverRemoteWorkspace]);

  useEffect(() => {
    recoverRef.current = () => recoverRemoteWorkspace({ forceProbe: true, silent: true });
  }, [recoverRemoteWorkspace]);

  // 组件卸载时清理自动恢复定时器，避免卸载后继续探测/补发。
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      clearRetryTimer();
    };
  }, [clearRetryTimer]);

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
        dispatch({
          type: 'hydrate_remote',
          projects,
          sessions,
          ...getHydrateProtection(),
        });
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

  // 运行时配置可能晚于应用挂载才到达（例如启动超时后重试/恢复成功）：
  // 订阅配置加载完成事件，重新探测后端并水合工作区，避免永久停留在本地 mock 判定。
  useEffect(() => {
    let active = true;
    const unsubscribe = subscribeRuntimeConfig((status) => {
      if (status !== 'loaded' || !isRemoteDataEnabled()) return;
      hydratedRef.current = true;
      setRemoteLoading(true);
      void (async () => {
        try {
          await refreshRemoteWorkspace();
        } finally {
          if (active) setRemoteLoading(false);
        }
      })();
    });
    return () => {
      active = false;
      unsubscribe();
    };
  }, [refreshRemoteWorkspace]);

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
