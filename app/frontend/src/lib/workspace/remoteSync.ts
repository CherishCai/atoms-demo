import { useCallback, useEffect, useRef, useState, type Dispatch } from 'react';
import { toast } from '@/components/ui/sonner';
import {
  fetchSessionData,
  isRemoteConflict,
  isRemoteDataEnabled,
  isRemoteNotFound,
  isRemotePermanentClientError,
  isRemoteUnauthorized,
  listProjects as listProjectsRemote,
  listSessions as listSessionsRemote,
  markBackendDegraded,
  probeBackendDetailed,
  remoteAuthFailureMessage,
  remoteErrorMessage,
  remoteOperational,
  REMOTE_AUTH_REQUIRED_MESSAGE,
} from '../remoteData';
import { subscribeRuntimeConfig } from '../config';
import {
  broadcastWorkspaceSync,
  createSyncSenderId,
  createWriteQueueEntryId,
  loadWriteQueue,
  subscribeWorkspaceSync,
  WorkspaceQueueCoordinator,
  type PersistedWriteEntry,
  type WorkspaceSyncMessage,
} from '../queueStore';
import type { Action } from './reducer';

export { WRITE_QUEUE_STORAGE_KEY, WORKSPACE_SYNC_CHANNEL } from '../queueStore';

/** 降级写队列自动恢复探测的初始退避间隔（毫秒）。 */
export const WRITE_RETRY_BASE_MS = 1_000;
/** 降级写队列自动恢复探测的最大退避间隔（毫秒）。 */
export const WRITE_RETRY_MAX_MS = 30_000;
/** 默认回退提示标题。 */
export const DEFAULT_FALLBACK_TITLE = '后端不可用，已回退本地演示';
/** 鉴权失败提示标题。 */
export const AUTH_REQUIRED_TITLE = '需要访问令牌';
/** 鉴权失败且服务端未提供说明时的引导文案。 */
export const AUTH_REQUIRED_DESCRIPTION = '请在「连接设置」中保存访问令牌';
/** 永久 4xx 写失败提示标题。 */
export const WRITE_REJECTED_TITLE = '远端写入失败';

export interface NotifyRemoteFallbackOptions {
  /** 自定义 toast 标题；默认保持「后端不可用，已回退本地演示」。 */
  title?: string;
  /** 仅提示鉴权等业务错误、不写入离线降级缓存（保持远端可用，后续请求继续尝试远端）。 */
  skipDegrade?: boolean;
}

/** 远端写操作对应的实体与动作，用于恢复水合时保护未完成写入的本地乐观状态。 */
export interface RemoteWriteMeta {
  entity: 'project' | 'session';
  id: string;
  operation: 'create' | 'update' | 'delete';
}

interface RemoteWriteEntry {
  /** 可执行写任务；从持久化队列恢复的条目没有闭包，恢复同步后按远端为准清理。 */
  task?: () => Promise<void>;
  meta?: RemoteWriteMeta;
  /** 持久化条目 id（跨刷新 / 跨标签页队列视图使用）。 */
  id?: string;
  /** 入队时间（epoch ms）。 */
  createdAt?: number;
  /** 从 localStorage 恢复的条目。 */
  restored?: boolean;
}

type WriteErrorOutcome = 'continue' | 'reconcile' | 'stop' | 'auth';

function authFailureDescription(input: unknown): string {
  const message = remoteAuthFailureMessage(input);
  return message === REMOTE_AUTH_REQUIRED_MESSAGE
    ? AUTH_REQUIRED_DESCRIPTION
    : message;
}

interface HydrateProtection {
  pendingProjectIds?: string[];
  pendingSessionIds?: string[];
  pendingDeleteProjectIds?: string[];
  pendingDeleteSessionIds?: string[];
}

interface RemoteSync {
  remoteFallback: string | null;
  remoteFallbackTitle: string | null;
  remoteLoading: boolean;
  notifyRemoteFallback: (reason: string, options?: NotifyRemoteFallbackOptions) => void;
  dismissRemoteFallback: () => void;
  runRemoteWrite: (task: () => Promise<void>, meta?: RemoteWriteMeta) => void;
  refreshSession: (sessionId: string) => Promise<boolean>;
  refreshRemoteWorkspace: () => Promise<void>;
  waitForRemoteWrites: () => Promise<void>;
  /** 当前降级写队列（可序列化视图）。 */
  pendingWrites: PersistedWriteEntry[];
  /** 当前降级写队列长度。 */
  pendingWriteCount: number;
  /** 远端恢复代数：每次恢复 / 手动刷新成功后递增，驱动会话详情与策略 / 用量等查询重新加载。 */
  recoveryGeneration: number;
}

export function useRemoteSync(dispatch: Dispatch<Action>): RemoteSync {
  /** 远端回退提示（提示条 + toast）；由 `notifyRemoteFallback` 统一写入。 */
  const [remoteFallback, setRemoteFallback] = useState<string | null>(null);
  const [remoteFallbackTitle, setRemoteFallbackTitle] = useState<string | null>(null);
  const [remoteLoading, setRemoteLoading] = useState<boolean>(() => isRemoteDataEnabled());
  /** 持久化写队列的只读视图（数量 / 条目），供跨标签页同步与后续 UI 展示。 */
  const [pendingWrites, setPendingWrites] = useState<PersistedWriteEntry[]>([]);
  const [recoveryGeneration, setRecoveryGeneration] = useState(0);
  const mountedRef = useRef(true);
  const hydratedRef = useRef(false);
  const remoteFallbackRef = useRef<string | null>(null);
  /** 本标签页发送者 id（惰性初始化一次），用于忽略自身广播。 */
  const [senderId] = useState(createSyncSenderId);
  /** 跨标签页队列合并 / 快照比较 / 持久化协调器。 */
  const queueCoordinatorRef = useRef<WorkspaceQueueCoordinator | null>(null);
  if (!queueCoordinatorRef.current) {
    queueCoordinatorRef.current = new WorkspaceQueueCoordinator({
      senderId,
      onEntriesChanged: (entries) => {
        if (mountedRef.current) setPendingWrites(entries);
      },
    });
  }
  const queueCoordinator = queueCoordinatorRef.current;
  /** 正在由其它标签页广播触发的远端重新同步：期间抑制向外广播，避免广播循环。 */
  const resyncingFromRemoteRef = useRef(false);
  /** 持久化队列只在首次挂载时恢复一次。 */
  const restoredQueueRef = useRef(false);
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
  /** 鉴权失败标记：在手动重试成功前不排期自动探测重试。 */
  const authBlockedRef = useRef(false);
  /** 正在进行中的恢复流程：避免自动重试与手动刷新并发重复探测/补发。 */
  const recoveryRef = useRef<Promise<void> | null>(null);
  /** 定时器回调始终调用最新的恢复函数（避免与回调定义顺序循环依赖）。 */
  const recoverRef = useRef<() => Promise<void>>(async () => {});
  /** 是否存在进行中的恢复流程（用函数读取 ref，避免 TS 对 ref 属性做控制流收窄）。 */
  const hasPendingRecovery = useCallback(() => recoveryRef.current !== null, []);

  /** 收集当前降级写队列中可序列化的条目（仅包含带 meta 的写操作）。 */
  const collectPersistedEntries = useCallback((): PersistedWriteEntry[] => {
    const out: PersistedWriteEntry[] = [];
    for (const entry of pendingWritesRef.current) {
      if (!entry.meta || !entry.id || entry.createdAt === undefined) continue;
      out.push({ id: entry.id, createdAt: entry.createdAt, meta: entry.meta });
    }
    return out;
  }, []);

  /** 持久化合并后的队列快照、更新队列视图并向其它标签页广播本标签页条目（快照未变化时跳过）。 */
  const syncQueueState = useCallback(() => {
    queueCoordinator.syncLocal(collectPersistedEntries());
  }, [collectPersistedEntries, queueCoordinator]);

  /** 清理从持久化恢复的旧条目（无闭包任务，远端水合 / 对账后以远端权威数据为准）。 */
  const clearRestoredEntries = useCallback(() => {
    const hasRestored =
      pendingWritesRef.current.some((entry) => entry.restored) ||
      unsettledWritesRef.current.some((entry) => entry.restored);
    if (!hasRestored) return;
    pendingWritesRef.current = pendingWritesRef.current.filter((entry) => !entry.restored);
    unsettledWritesRef.current = unsettledWritesRef.current.filter((entry) => !entry.restored);
    syncQueueState();
  }, [syncQueueState]);

  /** 由其它标签页广播触发的静默远端重新同步（抑制回广播，避免循环）。 */
  const requestRemoteResync = useCallback(() => {
    if (!mountedRef.current) return;
    if (!isRemoteDataEnabled()) return;
    if (resyncingFromRemoteRef.current) return;
    resyncingFromRemoteRef.current = true;
    queueCoordinator.beginResync();
    void recoverRef.current()
      .catch(() => undefined)
      .finally(() => {
        resyncingFromRemoteRef.current = false;
        queueCoordinator.endResync(collectPersistedEntries());
      });
  }, [collectPersistedEntries, queueCoordinator]);

  const notifyRemoteFallback = useCallback(
    (reason: string, options?: NotifyRemoteFallbackOptions) => {
      // 默认不写标题，让 AppShell / SessionComposer 维持各自原有的默认文案。
      const customTitle = options?.title ?? null;
      remoteFallbackRef.current = reason;
      setRemoteFallback(reason);
      setRemoteFallbackTitle(customTitle);
      if (options?.skipDegrade !== true) markBackendDegraded(reason);
      toast(customTitle ?? DEFAULT_FALLBACK_TITLE, { description: reason, duration: 6000 });
    },
    [],
  );

  const clearRemoteFallback = useCallback(() => {
    const hadFallback = remoteFallbackRef.current !== null;
    remoteFallbackRef.current = null;
    setRemoteFallback(null);
    setRemoteFallbackTitle(null);
    if (hadFallback && !resyncingFromRemoteRef.current) {
      broadcastWorkspaceSync({
        type: 'remote_recovered',
        senderId,
        at: Date.now(),
      });
    }
  }, [senderId]);

  const dismissRemoteFallback = useCallback(() => {
    remoteFallbackRef.current = null;
    setRemoteFallback(null);
    setRemoteFallbackTitle(null);
  }, []);

  const clearRetryTimer = useCallback(() => {
    if (retryTimerRef.current !== null) {
      globalThis.clearTimeout(retryTimerRef.current);
      retryTimerRef.current = null;
    }
  }, []);

  const reportAuthFailure = useCallback(
    (input: unknown) => {
      authBlockedRef.current = true;
      clearRetryTimer();
      notifyRemoteFallback(authFailureDescription(input), {
        title: AUTH_REQUIRED_TITLE,
        skipDegrade: true,
      });
    },
    [clearRetryTimer, notifyRemoteFallback],
  );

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
      if (isRemoteUnauthorized(err)) {
        // 401 写操作保留在队列头部等待令牌恢复后补发，不静默丢弃本地乐观实体。
        pendingWritesRef.current.unshift(entry);
        syncQueueState();
        reportAuthFailure(err);
        return 'auth';
      }
      if (isRemotePermanentClientError(err)) {
        toast(WRITE_REJECTED_TITLE, { description: remoteErrorMessage(err), duration: 6000 });
        return 'reconcile';
      }
      pendingWritesRef.current.unshift(entry);
      syncQueueState();
      // 降级缓存由 notifyRemoteFallback 统一写入（skipDegrade 时除外），避免重复调用。
      notifyRemoteFallback(remoteErrorMessage(err));
      return 'stop';
    },
    [notifyRemoteFallback, reportAuthFailure, syncQueueState],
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
      // 远端列表已重新水合：先清理无法重放的历史恢复条目，避免它们继续保护陈旧的乐观实体。
      clearRestoredEntries();
      dispatch({
        type: 'hydrate_remote',
        projects,
        sessions,
        ...getHydrateProtection(),
      });
      clearRemoteFallback();
    } catch (err) {
      if (!mountedRef.current) return;
      if (isRemoteUnauthorized(err)) {
        reportAuthFailure(err);
        return;
      }
      notifyRemoteFallback(remoteErrorMessage(err));
    }
  }, [
    clearRemoteFallback,
    clearRestoredEntries,
    dispatch,
    getHydrateProtection,
    notifyRemoteFallback,
    reportAuthFailure,
  ]);

  const removeUnsettled = useCallback((entry: RemoteWriteEntry) => {
    unsettledWritesRef.current = unsettledWritesRef.current.filter((item) => item !== entry);
  }, []);

  /** 排期一次带指数退避的自动恢复探测；已有定时器或没有待补发写操作时不重复排期。 */
  const scheduleRetry = useCallback(() => {
    if (!mountedRef.current) return;
    if (!isRemoteDataEnabled()) return;
    if (authBlockedRef.current) return;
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
      if (!entry.task) {
        // 从持久化恢复的旧条目没有闭包任务：远端恢复后可执行时直接清理，由后续水合对账。
        removeUnsettled(entry);
        return 'ok';
      }
      try {
        await entry.task();
        removeUnsettled(entry);
        return 'ok';
      } catch (err) {
        if (!mountedRef.current) return 'continue';
        const outcome = handleWriteError(err, entry);
        // 'stop' / 'auth' 表示已放回待补发队列，仍需保护其乐观实体；其余情况写操作已结束并交由远端对账。
        if (outcome === 'stop') scheduleRetry();
        else if (outcome !== 'auth') removeUnsettled(entry);
        if (outcome === 'auth') clearRetryTimer();
        return outcome;
      }
    },
    [clearRetryTimer, handleWriteError, removeUnsettled, scheduleRetry],
  );

  /** 远端写操作：仅在远端启用且可用时执行；降级、存在待补发队列或恢复补发期间入队，失败（非 404/409）标记降级并保留重试。 */
  const runRemoteWrite = useCallback(
    (task: () => Promise<void>, meta?: RemoteWriteMeta) => {
      if (!isRemoteDataEnabled()) return;
      const entry: RemoteWriteEntry = {
        task,
        meta,
        id: meta ? createWriteQueueEntryId() : undefined,
        createdAt: Date.now(),
      };
      unsettledWritesRef.current.push(entry);
      // 只要旧队列尚未清空，新写入就必须排在队尾：即使探测缓存过期导致 `remoteOperational()`
      // 暂时回落到 true，也不能绕过旧队列直接发送，否则补发时会与旧写入乱序。
      if (pendingWritesRef.current.length > 0 || !remoteOperational() || replayingRef.current) {
        pendingWritesRef.current.push(entry);
        syncQueueState();
        scheduleRetry();
        return;
      }
      remoteChainRef.current = remoteChainRef.current.then(async () => {
        if (pendingWritesRef.current.length > 0 || !remoteOperational() || replayingRef.current) {
          pendingWritesRef.current.push(entry);
          syncQueueState();
          scheduleRetry();
          return;
        }
        const outcome = await executeWrite(entry);
        if (outcome === 'reconcile') await reconcileFromRemote();
      });
    },
    [executeWrite, reconcileFromRemote, scheduleRetry, syncQueueState],
  );

  /** 探测恢复后按序补发降级期间排队的写操作；返回是否遇到需要以远端为准重新对账的失败。 */
  const replayPendingWrites = useCallback(async (): Promise<boolean> => {
    if (!isRemoteDataEnabled() || pendingWritesRef.current.length === 0) return false;
    let needsReconcile = false;
    remoteChainRef.current = remoteChainRef.current.then(async () => {
      while (mountedRef.current && pendingWritesRef.current.length > 0 && remoteOperational()) {
        const entry = pendingWritesRef.current.shift()!;
        const outcome = await executeWrite(entry);
        if (outcome === 'reconcile') needsReconcile = true;
        // 冲突/404/永久 4xx 已在 handleWriteError 中提示；继续后续项，网络失败或鉴权失败则停止。
        if (outcome === 'stop' || outcome === 'auth') break;
      }
      syncQueueState();
    });
    await remoteChainRef.current.catch(() => undefined);
    return needsReconcile;
  }, [executeWrite, syncQueueState]);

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
        clearRemoteFallback();
        return true;
      } catch (err) {
        if (isRemoteNotFound(err)) return false;
        if (isRemoteUnauthorized(err)) {
          reportAuthFailure(err);
          return false;
        }
        notifyRemoteFallback(remoteErrorMessage(err));
        return false;
      }
    },
    [clearRemoteFallback, loadSessionIntoStore, notifyRemoteFallback, reportAuthFailure],
  );

  /**
   * 探测并恢复远端工作区：成功后按序补发降级队列、拉取权威列表水合，并清理自动重试退避。
   * `silent` 用于后台自动重试，探测失败时不重复弹 toast，但仍更新降级缓存并继续退避。
   */
  const recoverRemoteWorkspace = useCallback(
    async (options: { forceProbe?: boolean; silent?: boolean; forceHydrate?: boolean } = {}) => {
      if (!isRemoteDataEnabled()) return;
      const inflight = recoveryRef.current;
      if (inflight) {
        await inflight;
        if (options.silent) return;
        // manual refresh（forceHydrate）需要重新拉取列表对账，即使等待的恢复流程已成功完成。
        if (!options.forceHydrate && remoteOperational() && pendingWritesRef.current.length === 0) {
          return;
        }
        // 等待期间若又有新的恢复流程启动，交给它继续处理；否则按手动语义重新强制探测一次。
        if (hasPendingRecovery()) return;
      }
      const work = (async () => {
        // 手动恢复（如保存新地址/令牌）先解除旧的鉴权阻塞，避免新探测失败后永久抑制自动重试。
        if (!options.silent) authBlockedRef.current = false;
        // 已降级（或还有待补发队列）时必须强制重新探测，否则会继续命中失败缓存而永远无法恢复补发队列。
        const forceProbe =
          options.forceProbe ?? (!remoteOperational() || pendingWritesRef.current.length > 0);
        const probe = await probeBackendDetailed(forceProbe);
        if (!mountedRef.current) return;
        if (!probe.ok) {
          if (!options.silent) notifyRemoteFallback(probe.reason ?? '后端不可用');
          else markBackendDegraded(probe.reason);
          scheduleRetry();
          return;
        }
        // 探测成功（含手动重试）：解除鉴权阻塞，允许补发队列并重新校验令牌。
        authBlockedRef.current = false;
        // 从探测成功开始阻塞新写操作直接执行：它们进入队列，排在旧待补发操作之后。
        replayingRef.current = true;
        try {
          // 先按序重放未完成写，再拉取远端权威列表：避免恢复水合先删除本地乐观创建的实体。
          await replayPendingWrites();
          if (!mountedRef.current) return;
          if (authBlockedRef.current) return;
          if (!remoteOperational()) {
            // 补发遇到网络故障已降级（401 已触发鉴权提示并阻止重试）：保留本地乐观状态等待恢复。
            if (!authBlockedRef.current) scheduleRetry();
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
            clearRemoteFallback();
          } catch (err) {
            if (!mountedRef.current) return;
            if (isRemoteUnauthorized(err)) {
              reportAuthFailure(err);
              return;
            }
            notifyRemoteFallback(remoteErrorMessage(err));
            scheduleRetry();
            return;
          }
          // 列表拉取期间新入队的写操作继续按序补发（水合已保护其乐观实体）；
          // 若补发遇到永久 4xx / 冲突，需要再以远端列表对账一次。
          const needsReconcile = await replayPendingWrites();
          if (!mountedRef.current) return;
          if (authBlockedRef.current) return;
          if (needsReconcile) await reconcileFromRemote();
          if (!mountedRef.current) return;
          if (authBlockedRef.current) return;
          if (remoteOperational()) {
            authBlockedRef.current = false;
            clearRemoteFallback();
            if (pendingWritesRef.current.length === 0) {
              clearRetryTimer();
              retryDelayRef.current = WRITE_RETRY_BASE_MS;
            }
            setRecoveryGeneration((generation) => generation + 1);
          } else if (!authBlockedRef.current) {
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
      reportAuthFailure,
      dispatch,
      replayPendingWrites,
      reconcileFromRemote,
      clearRemoteFallback,
      getHydrateProtection,
      scheduleRetry,
      clearRetryTimer,
      hasPendingRecovery,
    ],
  );

  const refreshRemoteWorkspace = useCallback(async () => {
    await recoverRemoteWorkspace({ forceHydrate: true });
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

  // 初始化时恢复持久化的降级写队列（仅包含可序列化条目）。
  useEffect(() => {
    if (restoredQueueRef.current) return;
    restoredQueueRef.current = true;
    const stored = loadWriteQueue();
    if (stored.length === 0) return;
    const restoredEntries: RemoteWriteEntry[] = stored.map((item) => ({
      meta: item.meta,
      id: item.id,
      createdAt: item.createdAt,
      restored: true,
    }));
    pendingWritesRef.current = [...restoredEntries, ...pendingWritesRef.current];
    unsettledWritesRef.current = [...restoredEntries, ...unsettledWritesRef.current];
    queueCoordinator.hydrate(stored);
  }, [queueCoordinator]);

  // 多标签页同步：收到其它标签页的队列变化 / 远端恢复广播后刷新队列视图或静默重新同步。
  useEffect(() => {
    const unsubscribe = subscribeWorkspaceSync((message: WorkspaceSyncMessage) => {
      if (message.senderId === senderId) return;
      if (message.type === 'queue_changed') {
        const shouldResync = queueCoordinator.applyRemoteQueue(
          message,
          collectPersistedEntries(),
          { inFallback: remoteFallbackRef.current !== null || !remoteOperational() },
        );
        if (shouldResync) requestRemoteResync();
        return;
      }
      requestRemoteResync();
    });
    return unsubscribe;
  }, [collectPersistedEntries, queueCoordinator, requestRemoteResync, senderId]);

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
        notifyRemoteFallback(probe.reason ?? '后端不可用');
        setRemoteLoading(false);
        // 恢复队列非空时按指数退避自动重试，避免挂载探测失败后队列永久停留。
        if (pendingWritesRef.current.length > 0) scheduleRetry();
        return;
      }
      try {
        const [projects, sessions] = await Promise.all([
          listProjectsRemote(),
          listSessionsRemote(),
        ]);
        if (cancelled) return;
        // 恢复队列 → 水合 → 清理：先从恢复队列中移除无法重放的持久化条目（仅保留可重放的实时写），
        // 再计算保护集合，避免过期的恢复条目继续保护被远端清单淘汰的乐观实体。
        clearRestoredEntries();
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
        if (isRemoteUnauthorized(err)) {
          reportAuthFailure(err);
        } else {
          notifyRemoteFallback(remoteErrorMessage(err));
          // 列表拉取失败（而非探测失败）同样需要驱动降级队列退避重试，避免队列永久滞留。
          if (pendingWritesRef.current.length > 0) scheduleRetry();
        }
      } finally {
        if (!cancelled) setRemoteLoading(false);
      }
    };
    void hydrate();
    return () => {
      cancelled = true;
    };
    // oxlint-disable-next-line react/exhaustive-deps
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

  /**
   * 等待当前已排队的远端写操作落库或明确结束：先等串行链，再等待进行中的恢复补发；
   * 若后端可用且仍有待补发队列则主动触发一次补发。离线 / 401 阻塞时立即结束，
   * 避免调用方（策略 / 用量 / 启动运行）无限挂起并按降级语义继续。
   */
  const waitForRemoteWrites = useCallback(async () => {
    for (let round = 0; round < 4; round += 1) {
      await remoteChainRef.current.catch(() => undefined);
      if (pendingWritesRef.current.length === 0) return;
      if (!isRemoteDataEnabled() || authBlockedRef.current) return;
      const recovery = recoveryRef.current;
      if (recovery) {
        await recovery.catch(() => undefined);
        continue;
      }
      // 降级（离线）时不主动探测或等待退避定时器，保持原有离线立即回退 mock 的语义。
      if (!remoteOperational()) return;
      await replayPendingWrites().catch(() => false);
    }
  }, [replayPendingWrites]);

  return {
    remoteFallback,
    remoteFallbackTitle,
    remoteLoading,
    notifyRemoteFallback,
    dismissRemoteFallback,
    runRemoteWrite,
    refreshSession,
    refreshRemoteWorkspace,
    waitForRemoteWrites,
    pendingWrites,
    pendingWriteCount: pendingWrites.length,
    recoveryGeneration,
  };
}
