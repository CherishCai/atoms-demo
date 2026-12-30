import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import type {
  AttachmentMeta,
  EngineEvent,
  ExecPolicy,
  FileArtifact,
  FileVersion,
  FileVersionMeta,
  Message,
  Project,
  QueuedMessage,
  Session,
  SessionStatus,
  WorkspaceCheckpoint,
  CheckpointDetail,
  RestoreCheckpointResponse,
  WorkspaceState,
  WriteApproval,
  WriteApprovalPolicy,
} from './types';
import {
  buildDegradedStateCandidates,
  consumeLoadWarning,
  decodePersistedSnapshot,
  isQuotaError,
  loadState,
  saveStateWithStatus,
  serializeWorkspaceState,
  STORAGE_FALLBACK_KEY,
  STORAGE_KEY,
  type StorageLoadIssue,
  type StorageSaveStatus,
} from './store';
import {
  idbLoadSnapshot,
  idbSaveSnapshot,
  isIndexedDbAvailable,
} from './persistence';
import { nowIso, uid } from './format';
import { provisionalTitle } from './sessionTitle';
import { toast } from '@/components/ui/sonner';
import {
  createProject as createProjectRemote,
  createSession as createSessionRemote,
  deleteProject as deleteProjectRemote,
  deleteSession as deleteSessionRemote,
  getFile as getFileRemote,
  isFileContentPending,
  isRemoteDataEnabled,
  setWritePolicy as setWritePolicyRemote,
  updateProject as updateProjectRemote,
  updateSession as updateSessionRemote,
} from './remoteData';
import { reducer, type Action } from './workspace/reducer';
import { useFileVersionActions } from './workspace/fileVersions';
import { useFileActions } from './workspace/fileActions';
import { useSessionFork } from './workspace/fork';
import { useWorkspaceExtras } from './workspace/checkpoints';
import { handleRemoteFailure } from './workspace/remoteFailure';
import { useRemoteSync, type NotifyRemoteFallbackOptions } from './workspace/remoteSync';
import type { AgUiSource } from './aguiClient';

/** 高频流式更新下的持久化节流间隔：首次变更后最多等待该时间必写一次。 */
export const PERSIST_THROTTLE_MS = 500;
/** 存储失败 / 降级告警的重复提示间隔，避免连续流式失败刷屏，同时不会永久静默。 */
export const STORAGE_WARN_INTERVAL_MS = 15000;

/** 稳定动作集合：不包含任何 state，引用不随流式状态更新变化。 */
export interface WorkspaceActions {
  createProject: (name: string, description: string, instructions?: string) => Project;
  updateProject: (id: string, patch: Partial<Project>) => void;
  deleteProject: (id: string) => void;
  setActiveProject: (id: string | null) => void;
  /** Creates a session in the given project; `titleSource` is truncated into the title. */
  createSession: (
    projectId: string,
    titleSource: string,
    status?: SessionStatus,
    options?: { writePolicy?: WriteApprovalPolicy },
  ) => Session;
  /** Updates a session's title (remote mode also PATCHes `/api/sessions/{id}`). */
  updateSession: (id: string, patch: Partial<Pick<Session, 'title'>>) => void;
  deleteSession: (id: string) => void;
  setActiveSession: (id: string | null) => void;
  /**
   * Appends a user message and marks the session as running. Only the first user
   * message of a session may set its title: ≤ 10 words directly, longer messages
   * get a provisional title until the run emits `session_title` (summary).
   */
  addUserMessage: (sessionId: string, content: string, attachments?: AttachmentMeta[]) => Message;
  /** Adds a message to the session queue while a run is active. */
  enqueueMessage: (sessionId: string, content: string, attachments?: AttachmentMeta[]) => QueuedMessage;
  removeQueued: (id: string) => void;
  applyEngineEvent: (
    event: EngineEvent,
    options?: { silent?: boolean; source?: AgUiSource },
  ) => void;
  /** Opens a file artifact in the code panel (adds a tab and focuses it). */
  openFile: (sessionId: string, fileId: string) => void;
  closeEditor: () => void;
  closeFileTab: (fileId: string) => void;
  setActiveFile: (fileId: string) => void;
  /** Clears terminal lines; pass a sessionId to clear only that session. */
  clearTerminal: (sessionId?: string) => void;
  interruptSession: (sessionId: string) => void;
  /** 记录一次后端回退：显示提示条并弹出 toast；`options.title` 可自定义标题。 */
  notifyRemoteFallback: (reason: string, options?: NotifyRemoteFallbackOptions) => void;
  dismissRemoteFallback: () => void;
  /** 远端模式：拉取指定会话的消息 / 任务 / 文件 / 步骤 / 运行记录并写入本地状态；成功返回 true。 */
  refreshSession: (sessionId: string) => Promise<boolean>;
  /** 远端模式：从后端重新拉取项目与会话列表，并刷新当前会话详情。 */
  refreshRemoteWorkspace: () => Promise<void>;
  /** 等待已排队的远端写操作（例如新建项目 / 会话）完成，再发起依赖它们的流式请求。 */
  waitForRemoteWrites: () => Promise<void>;
  /** 文件版本列表（远端读取后端；本地演示读取 localStorage 中的版本记录）。 */
  listFileVersions: (fileId: string) => Promise<FileVersionMeta[]>;
  /** 读取单个版本正文（用于前端计算 Diff）。 */
  getFileVersion: (fileId: string, version: number) => Promise<FileVersion>;
  /** 回滚文件到指定版本（非破坏性：追加新版本并更新文件内容），返回本次回滚产生的版本元数据。 */
  rollbackFileVersion: (fileId: string, version: number) => Promise<FileVersionMeta>;
  /** 代码面板手动编辑保存：更新文件正文并追加一条 `user` 版本快照。 */
  saveFileContent: (fileId: string, content: string) => Promise<FileVersionMeta>;
  /** 按需加载文件正文（远端模式读取 GET /api/files/{id} 并写入本地状态）；本地模式或已加载时直接返回。 */
  loadFileContent: (fileId: string) => Promise<FileArtifact | void>;
  /** 会话工作区快照：列表 / 手动创建 / 详情 / 恢复（恢复后刷新会话文件）/ 删除。 */
  listCheckpoints: (sessionId: string) => Promise<WorkspaceCheckpoint[]>;
  createCheckpoint: (sessionId: string, reason?: string) => Promise<WorkspaceCheckpoint>;
  getCheckpoint: (sessionId: string, checkpointId: string) => Promise<CheckpointDetail>;
  restoreCheckpoint: (
    sessionId: string,
    checkpointId: string,
    options?: { prune_extra?: boolean },
  ) => Promise<RestoreCheckpointResponse>;
  deleteCheckpoint: (sessionId: string, checkpointId: string) => Promise<void>;
  /** 读取 / 更新会话写文件审批策略。 */
  getWritePolicy: (sessionId: string) => Promise<WriteApprovalPolicy>;
  setWritePolicy: (sessionId: string, policy: WriteApprovalPolicy) => Promise<WriteApprovalPolicy>;
  /** 读取 / 更新会话命令执行审批策略。 */
  getExecPolicy: (sessionId: string) => Promise<ExecPolicy>;
  setExecPolicy: (sessionId: string, policy: ExecPolicy) => Promise<ExecPolicy>;
  /** 代码面板文件管理：新建 / 重命名 / 删除文件（本地与远端双路径）。 */
  createFile: (
    sessionId: string,
    input: { path: string; content?: string },
  ) => Promise<FileArtifact>;
  renameFile: (
    fileId: string,
    input: { name?: string; path?: string },
  ) => Promise<FileArtifact>;
  deleteFile: (fileId: string) => Promise<void>;
  /** 分叉会话：远端成功后加入 sessions 并切换 active；本地演示模式在本地复制会话数据。 */
  forkSession: (
    sessionId: string,
    options?: { up_to_message_id?: string; from_checkpoint_id?: string },
  ) => Promise<Session>;
  /** 提交写文件审批决定（approve / reject，可带拒绝原因）并更新本地审批记录。 */
  respondWriteApproval: (
    approvalId: string,
    decision: 'approve' | 'reject',
    reason?: string,
  ) => Promise<WriteApproval>;
  /** 从后端刷新会话审批记录（恢复未决审批 / 审计记录）。 */
  refreshApprovals: (sessionId: string) => Promise<void>;
}

/** 远端回退 / 水合状态：仅在回退提示或加载状态变化时更新。 */
export interface WorkspaceRemoteStatus {
  /** 远端后端不可用时的回退原因（用于提示条）；为 null 表示未回退。 */
  remoteFallback: string | null;
  /** 回退提示条标题（例如鉴权失败时显示「需要访问令牌」）；null 使用默认标题。 */
  remoteFallbackTitle: string | null;
  /** 远端模式初始水合是否进行中（用于页面显示加载占位，避免闪现空状态）。 */
  remoteLoading: boolean;
  /** 远端恢复代数：每次恢复 / 手动刷新成功后递增，驱动会话详情与策略 / 用量等查询重新加载。 */
  recoveryGeneration: number;
  /** 记录一次后端回退：显示提示条并弹出 toast；`options.title` 可自定义标题。 */
  notifyRemoteFallback: (reason: string, options?: NotifyRemoteFallbackOptions) => void;
  dismissRemoteFallback: () => void;
  /** 远端模式：拉取指定会话的消息 / 任务 / 文件 / 步骤 / 运行记录并写入本地状态；成功返回 true。 */
  refreshSession: (sessionId: string) => Promise<boolean>;
  /** 远端模式：从后端重新拉取项目与会话列表，并刷新当前会话详情。 */
  refreshRemoteWorkspace: () => Promise<void>;
}

/** 兼容旧调用点的聚合视图（状态 + 动作 + 远端回退状态）。新代码请使用细粒度 hooks。 */
export interface WorkspaceContextValue extends WorkspaceActions, WorkspaceRemoteStatus {
  state: WorkspaceState;
}

/** 导航 / 侧边栏所需的基础数据切片：消息 / 文件流式更新不会改变其引用。 */
export interface WorkspaceProjectsSessions {
  projects: Project[];
  sessions: Session[];
  active_project_id: string | null;
  active_session_id: string | null;
}

const WorkspaceStateContext = createContext<WorkspaceState | null>(null);
const WorkspaceActionsContext = createContext<WorkspaceActions | null>(null);
const WorkspaceRemoteStatusContext = createContext<WorkspaceRemoteStatus | null>(null);
const WorkspaceProjectsSessionsContext = createContext<WorkspaceProjectsSessions | null>(null);

function toastLoadIssue(issue: StorageLoadIssue): void {
  toast('本地快照已损坏', {
    description: issue.message,
    duration: 10000,
  });
}

function clearLegacySnapshotStorage(): void {
  try {
    window.localStorage.removeItem(STORAGE_KEY);
    window.localStorage.removeItem(STORAGE_FALLBACK_KEY);
  } catch {
    // 清理旧快照失败不影响新存储。
  }
}

function markLocalStorageFallback(): void {
  try {
    window.localStorage.setItem(STORAGE_FALLBACK_KEY, String(Date.now()));
  } catch {
    // 回退标记写入失败不影响 localStorage 主快照。
  }
}

/** 仅水合类动作不视为用户变更，避免启动期远端/本地水合阻断 IDB 快照恢复。 */
const NON_USER_ACTION_TYPES = new Set<Action['type']>([
  'hydrate_persisted',
  'hydrate_remote',
]);

export function WorkspaceProvider({ children }: { children: ReactNode }) {
  const [state, rawDispatch] = useReducer(reducer, undefined, loadState);
  // 用户产生过真实变更时阻止迟到的 IndexedDB 旧快照覆盖新状态；仅远端列表水合不算用户变更。
  const userChangedRef = useRef(false);
  // 是否存在需要落盘的状态变更；仅 hydrate_persisted 不触发保存。
  const stateDirtyRef = useRef(false);
  // 单调递增的状态修订号：保存成功后仅当期间没有更新的变更才清除脏标记，避免重复整包序列化。
  const stateRevisionRef = useRef(0);
  const savedRevisionRef = useRef(0);
  const dispatch = useCallback<typeof rawDispatch>(
    (action) => {
      if (action.type !== 'hydrate_persisted') {
        stateDirtyRef.current = true;
        stateRevisionRef.current += 1;
      }
      if (!NON_USER_ACTION_TYPES.has(action.type)) userChangedRef.current = true;
      rawDispatch(action);
    },
    [rawDispatch],
  );
  const stateRef = useRef(state);
  /** stateRef 当前对应的修订号：与 stateRef 原子同步，避免旧快照配新 revision 误清 dirty。 */
  const stateSnapshotRevisionRef = useRef(0);
  // 同一 tick 连续本地插入消息时 stateRef 尚未同步，用该表保证 seq 单调且不重复。
  const lastAssignedSeqRef = useRef<Map<string, number>>(new Map());
  const mountedRef = useRef(true);
  const idbHydrationDoneRef = useRef(!isIndexedDbAvailable());
  const idbWriteBrokenRef = useRef(false);
  const [persistenceReady, setPersistenceReady] = useState(() => !isIndexedDbAvailable());

  const storageWarnedRef = useRef(false);
  const lastStorageWarnAtRef = useRef(0);
  const {
    remoteFallback,
    remoteFallbackTitle,
    remoteLoading,
    recoveryGeneration,
    notifyRemoteFallback,
    dismissRemoteFallback,
    runRemoteWrite,
    refreshSession,
    refreshRemoteWorkspace,
    waitForRemoteWrites,
  } = useRemoteSync(dispatch);
  const { listFileVersions, getFileVersion, rollbackFileVersion, saveFileContent } =
    useFileVersionActions({
      stateRef,
      dispatch,
      notifyRemoteFallback,
    });
  const {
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
  } = useWorkspaceExtras({
    dispatch,
    notifyRemoteFallback,
    refreshSession,
  });
  const { createFile, renameFile, deleteFile } = useFileActions({
    stateRef,
    dispatch,
    notifyRemoteFallback,
  });
  const { forkSession } = useSessionFork({
    stateRef,
    dispatch,
    notifyRemoteFallback,
  });

  /** 同一文件的正文加载去重：进行中的请求复用同一个 Promise。 */
  const fileLoadInFlightRef = useRef<Map<string, Promise<FileArtifact | void>>>(new Map());
  const loadFileContent = useCallback(
    (fileId: string): Promise<FileArtifact | void> => {
      if (!isRemoteDataEnabled()) return Promise.resolve();
      const existing = stateRef.current.files.find((f) => f.id === fileId);
      if (!existing || !isFileContentPending(existing)) return Promise.resolve();
      const inflight = fileLoadInFlightRef.current.get(fileId);
      if (inflight) return inflight;
      const task = (async () => {
        try {
          const loaded = await getFileRemote(fileId);
          dispatch({ type: 'hydrate_file_content', file: loaded });
          return loaded;
        } catch (err) {
          // 统一策略：401 鉴权提示不降级；404/409/4xx/429/503 业务拒绝静默抛错；网络/其它 5xx 标记降级。
          handleRemoteFailure(err, notifyRemoteFallback);
          throw err;
        } finally {
          fileLoadInFlightRef.current.delete(fileId);
        }
      })();
      fileLoadInFlightRef.current.set(fileId, task);
      return task;
    },
    [dispatch, notifyRemoteFallback],
  );

  // 用 layout effect 在 DOM 提交后、被动 effect / 定时器 / pagehide 之前同步 stateRef 与修订号，
  // 避免旧 snapshot 配新 revision 被保存并误清 dirty。
  useLayoutEffect(() => {
    stateRef.current = state;
    stateSnapshotRevisionRef.current = stateRevisionRef.current;
  }, [state]);

  // 损坏快照恢复提示只在加载时消费一次。
  useEffect(() => {
    const issue = consumeLoadWarning();
    if (!issue) return;
    toastLoadIssue(issue);
  }, []);

  // 组件卸载时停止后续异步保存告警，但仍允许卸载触发的最后一次落盘继续执行。
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // IndexedDB 异步启动加载、损坏降级与首次从 localStorage 迁移。
  useEffect(() => {
    if (!isIndexedDbAvailable()) {
      idbHydrationDoneRef.current = true;
      setPersistenceReady(true);
      return;
    }
    let cancelled = false;
    let legacyRaw: string | null = null;
    let fallbackMarked = false;
    try {
      legacyRaw = window.localStorage.getItem(STORAGE_KEY);
      fallbackMarked = window.localStorage.getItem(STORAGE_FALLBACK_KEY) !== null;
    } catch {
      legacyRaw = null;
      fallbackMarked = false;
    }
    const markReady = () => {
      if (cancelled) return;
      idbHydrationDoneRef.current = true;
      setPersistenceReady(true);
    };
    const run = async () => {
      let raw: string | null;
      try {
        raw = await idbLoadSnapshot();
      } catch {
        raw = null;
      }
      if (cancelled) return;
      if (raw !== null && fallbackMarked && legacyRaw !== null) {
        // 上次会话 IndexedDB 写入失败后已回退 localStorage 且带标记：localStorage 快照比旧 IDB 更新，
        // 初始 state 已由 loadState 从 localStorage 载入；优先保留它并尝试重新迁移到 IDB。
        const fallback = decodePersistedSnapshot(legacyRaw);
        if (fallback.state) {
          if (userChangedRef.current) {
            markReady();
            return;
          }
          stateRef.current = fallback.state;
          dispatch({ type: 'hydrate_persisted', state: fallback.state });
          try {
            await idbSaveSnapshot(serializeWorkspaceState(fallback.state));
            if (!userChangedRef.current) clearLegacySnapshotStorage();
          } catch {
            // 仍无法写入 IDB：保留 localStorage 回退快照与标记，避免读取旧 IDB 快照。
          }
          markReady();
          if (isRemoteDataEnabled()) void refreshRemoteWorkspace();
          return;
        }
        // localStorage 回退快照不可用：清理过期标记后继续以 IDB 快照为准。
        clearLegacySnapshotStorage();
      }
      if (raw !== null) {
        const decoded = decodePersistedSnapshot(raw);
        if (!decoded.state) {
          if (decoded.issue) toastLoadIssue(decoded.issue);
          markReady();
          return;
        }
        // 竞态保护：异步读取完成前用户已产生新状态时，不用旧快照覆盖新状态；
        // 远端列表水合（hydrate_remote）不算用户变更，恢复后重新拉取远端列表对账。
        if (userChangedRef.current) {
          markReady();
          return;
        }
        stateRef.current = decoded.state;
        dispatch({ type: 'hydrate_persisted', state: decoded.state });
        clearLegacySnapshotStorage();
        markReady();
        if (isRemoteDataEnabled()) void refreshRemoteWorkspace();
        return;
      }
      // 首次迁移：IDB 无快照但 localStorage 有合法旧快照时写入一次。
      if (legacyRaw === null) {
        markReady();
        return;
      }
      const legacy = decodePersistedSnapshot(legacyRaw);
      if (!legacy.state) {
        markReady();
        return;
      }
      if (userChangedRef.current) {
        markReady();
        return;
      }
      stateRef.current = legacy.state;
      dispatch({ type: 'hydrate_persisted', state: legacy.state });
      try {
        await idbSaveSnapshot(serializeWorkspaceState(legacy.state));
        if (!userChangedRef.current) clearLegacySnapshotStorage();
      } catch {
        // 迁移失败不阻断启动；旧 localStorage 快照保留作为回退。
      }
      markReady();
      if (isRemoteDataEnabled()) void refreshRemoteWorkspace();
    };
    void run();
    return () => {
      cancelled = true;
    };
  }, [dispatch, refreshRemoteWorkspace]);

  const saveTimerRef = useRef<number | null>(null);
  const idbSaveInFlightRef = useRef(false);
  const idbSavePendingRef = useRef(false);

  const reportStorageStatus = useCallback(
    (status: StorageSaveStatus, reason: 'quota' | 'unavailable' = 'quota') => {
      if (status === 'saved') {
        // 存储恢复后允许下次失败再次提示。
        storageWarnedRef.current = false;
        lastStorageWarnAtRef.current = 0;
        return;
      }
      const now = Date.now();
      if (
        storageWarnedRef.current &&
        now - lastStorageWarnAtRef.current < STORAGE_WARN_INTERVAL_MS
      ) {
        return;
      }
      storageWarnedRef.current = true;
      lastStorageWarnAtRef.current = now;
      if (status === 'degraded') {
        toast('本地存储空间不足', {
          description: '已自动裁剪历史版本与旧终端输出以继续保存；如需保留完整历史请导出或删除旧会话。',
          duration: 8000,
        });
        return;
      }
      if (reason === 'unavailable') {
        toast('本地存储不可用', {
          description: '浏览器本地存储写入失败，刷新页面可能丢失未保存改动。',
          duration: 8000,
        });
        return;
      }
      toast('本地存储空间不足', {
        description: '最新会话数据未写入浏览器缓存，请导出或删除旧会话；刷新页面可能丢失未保存改动。',
        duration: 8000,
      });
    },
    [],
  );

  const markRevisionSaved = useCallback((revision: number) => {
    if (revision > savedRevisionRef.current) savedRevisionRef.current = revision;
    if (stateRevisionRef.current <= savedRevisionRef.current) stateDirtyRef.current = false;
  }, []);

  const saveStateToIndexedDb = useCallback(
    async (snapshot: WorkspaceState): Promise<StorageSaveStatus | 'unavailable'> => {
      try {
        await idbSaveSnapshot(serializeWorkspaceState(snapshot));
        return 'saved';
      } catch (err) {
        if (!isQuotaError(err)) return 'unavailable';
      }
      for (const candidate of buildDegradedStateCandidates(snapshot)) {
        try {
          await idbSaveSnapshot(serializeWorkspaceState(candidate));
          return 'degraded';
        } catch (err) {
          if (!isQuotaError(err)) return 'unavailable';
        }
      }
      return 'failed';
    },
    [],
  );

  const persistToIndexedDb = useCallback(() => {
    if (idbSaveInFlightRef.current) {
      // 同一时刻最多一个 in-flight 写入；期间的变更合并到完成后补写最新 state。
      idbSavePendingRef.current = true;
      return;
    }
    idbSaveInFlightRef.current = true;
    void (async () => {
      try {
        do {
          idbSavePendingRef.current = false;
          const snapshot = stateRef.current;
          const revision = stateSnapshotRevisionRef.current;
          const status: StorageSaveStatus | 'unavailable' = idbWriteBrokenRef.current
            ? 'unavailable'
            : await saveStateToIndexedDb(snapshot);
          if (status === 'unavailable') {
            // IndexedDB 非配额错误（打开/写入失败）立即回退 localStorage，避免丢失未保存改动。
            idbWriteBrokenRef.current = true;
            const fallbackSnapshot = stateRef.current;
            const fallbackRevision = stateSnapshotRevisionRef.current;
            const fallback = saveStateWithStatus(fallbackSnapshot);
            if (fallback.status !== 'failed') {
              markLocalStorageFallback();
              markRevisionSaved(fallbackRevision);
            }
            if (mountedRef.current) {
              reportStorageStatus(
                fallback.status,
                fallback.status === 'saved' ? 'quota' : 'unavailable',
              );
            }
          } else {
            if (status !== 'failed') {
              clearLegacySnapshotStorage();
              markRevisionSaved(revision);
            }
            if (mountedRef.current) reportStorageStatus(status);
          }
        } while (idbSavePendingRef.current);
      } catch {
        idbWriteBrokenRef.current = true;
        const fallbackSnapshot = stateRef.current;
        const fallbackRevision = stateSnapshotRevisionRef.current;
        const fallback = saveStateWithStatus(fallbackSnapshot);
        if (fallback.status !== 'failed') {
          markLocalStorageFallback();
          markRevisionSaved(fallbackRevision);
        }
        if (mountedRef.current) {
          reportStorageStatus(
            fallback.status,
            fallback.status === 'saved' ? 'quota' : 'unavailable',
          );
        }
      } finally {
        idbSaveInFlightRef.current = false;
      }
    })();
  }, [markRevisionSaved, reportStorageStatus, saveStateToIndexedDb]);

  const persist = useCallback(() => {
    if (!stateDirtyRef.current) return;
    if (
      isIndexedDbAvailable() &&
      !idbWriteBrokenRef.current &&
      idbHydrationDoneRef.current
    ) {
      persistToIndexedDb();
      return;
    }
    // IndexedDB 不可用/非配额失败，或启动水合尚未完成（如 pagehide 提前关闭）时写入 localStorage 并标记，
    // 下次启动优先使用该回退快照，避免被旧 IDB 快照覆盖。
    const snapshot = stateRef.current;
    const revision = stateSnapshotRevisionRef.current;
    const result = saveStateWithStatus(snapshot);
    if (result.status !== 'failed') {
      markLocalStorageFallback();
      markRevisionSaved(revision);
    }
    reportStorageStatus(result.status);
  }, [markRevisionSaved, persistToIndexedDb, reportStorageStatus]);

  // Throttled persistence: streaming deltas arrive every ~30ms, so never reset the timer on each delta.
  // The first change schedules a write within PERSIST_THROTTLE_MS; the latest state is read via stateRef.
  // 启动水合完成前不落盘，避免初始状态抢先覆盖 IDB 中较新的快照。
  useEffect(() => {
    if (!persistenceReady) return;
    if (!stateDirtyRef.current) return;
    if (saveTimerRef.current !== null) return;
    saveTimerRef.current = window.setTimeout(() => {
      saveTimerRef.current = null;
      persist();
    }, PERSIST_THROTTLE_MS);
  }, [state, persist, persistenceReady]);

  useEffect(() => {
    const flush = () => {
      if (saveTimerRef.current !== null) {
        window.clearTimeout(saveTimerRef.current);
        saveTimerRef.current = null;
      }
      persist();
    };
    const flushWhenHidden = () => {
      // 仅在页面真正隐藏时立即落盘；切回前台不额外触发整包序列化。
      if (document.visibilityState === 'hidden') flush();
    };
    window.addEventListener('pagehide', flush);
    document.addEventListener('visibilitychange', flushWhenHidden);
    return () => {
      window.removeEventListener('pagehide', flush);
      document.removeEventListener('visibilitychange', flushWhenHidden);
      flush();
    };
  }, [persist]);

  const createProject = useCallback((name: string, description: string, instructions = '') => {
    const ts = nowIso();
    const project: Project = {
      id: uid('prj'),
      name: name.trim() || '未命名项目',
      description: description.trim(),
      instructions: instructions.trim(),
      created_at: ts,
      updated_at: ts,
      origin: isRemoteDataEnabled() ? 'remote' : 'local',
    };
    dispatch({ type: 'create_project', project });
    runRemoteWrite(
      async () => {
        const saved = await createProjectRemote({
          id: project.id,
          name: project.name,
          description: project.description,
          instructions: project.instructions,
        });
        dispatch({ type: 'sync_project', project: saved });
      },
      { entity: 'project', id: project.id, operation: 'create' },
    );
    return project;
  }, [dispatch, runRemoteWrite]);

  const updateProject = useCallback((id: string, patch: Partial<Project>) => {
    dispatch({ type: 'update_project', id, patch });
    const remotePatch: Partial<Pick<Project, 'name' | 'description' | 'instructions'>> = {};
    if (patch.name !== undefined) remotePatch.name = patch.name;
    if (patch.description !== undefined) remotePatch.description = patch.description;
    if (patch.instructions !== undefined) remotePatch.instructions = patch.instructions;
    if (Object.keys(remotePatch).length > 0) {
      runRemoteWrite(
        async () => {
          const saved = await updateProjectRemote(id, remotePatch);
          dispatch({ type: 'sync_project', project: saved });
        },
        { entity: 'project', id, operation: 'update' },
      );
    }
  }, [dispatch, runRemoteWrite]);

  const deleteProject = useCallback((id: string) => {
    dispatch({ type: 'delete_project', id });
    runRemoteWrite(
      async () => {
        await deleteProjectRemote(id);
      },
      { entity: 'project', id, operation: 'delete' },
    );
  }, [dispatch, runRemoteWrite]);

  const setActiveProject = useCallback((id: string | null) => {
    dispatch({ type: 'set_active_project', id });
  }, [dispatch]);

  const createSession = useCallback(
    (
      projectId: string,
      titleSource: string,
      status: SessionStatus = 'idle',
      options?: { writePolicy?: WriteApprovalPolicy },
    ) => {
      const ts = nowIso();
      const session: Session = {
        id: uid('ses'),
        project_id: projectId,
        title: provisionalTitle(titleSource) || '新的协作会话',
        status,
        created_at: ts,
        updated_at: ts,
        origin: isRemoteDataEnabled() ? 'remote' : 'local',
      };
      dispatch({ type: 'create_session', session });
      dispatch({
        type: 'update_project',
        id: projectId,
        patch: { updated_at: ts },
      });
      runRemoteWrite(
        async () => {
          const saved = await createSessionRemote({
            id: session.id,
            project_id: session.project_id,
            title: session.title,
          });
          // 后端 `create_session` 固定以 idle 落库，运行态由流式端点接管；本地保留调用方期望的状态，
          // 避免 sync 后把 `?new=1` 待启动的会话重置为 idle。
          dispatch({ type: 'sync_session', session: { ...saved, status }, preserveLocal: true });
        },
        { entity: 'session', id: session.id, operation: 'create' },
      );
      if (options?.writePolicy && options.writePolicy !== 'auto') {
        // 策略写入独立排队：即使 PUT 失败重试也不会重复 POST 会话或阻塞 sync_session。
        const writePolicy = options.writePolicy;
        runRemoteWrite(async () => {
          await setWritePolicyRemote(session.id, writePolicy);
        });
      }
      return session;
    },
    [dispatch, runRemoteWrite],
  );

  const updateSession = useCallback(
    (id: string, patch: Partial<Pick<Session, 'title'>>) => {
      dispatch({ type: 'update_session', id, patch });
      runRemoteWrite(
        async () => {
          const saved = await updateSessionRemote(id, patch);
          dispatch({ type: 'sync_session', session: saved });
        },
        { entity: 'session', id, operation: 'update' },
      );
    },
    [dispatch, runRemoteWrite],
  );

  const addUserMessage = useCallback(
    (sessionId: string, content: string, attachments?: AttachmentMeta[]): Message => {
      const current = stateRef.current;
      const existing = current.messages.filter((m) => m.session_id === sessionId);
      const isFirstUserMessage = !existing.some((m) => m.role === 'user');
      const highestExistingSeq = existing.reduce((max, m) => Math.max(max, m.seq), 0);
      const seq = Math.max(highestExistingSeq, lastAssignedSeqRef.current.get(sessionId) ?? 0) + 1;
      lastAssignedSeqRef.current.set(sessionId, seq);
      const message: Message = {
        id: uid('msg'),
        session_id: sessionId,
        seq,
        role: 'user',
        content,
        status: 'done',
        created_at: nowIso(),
        ...(attachments && attachments.length > 0 ? { attachments } : {}),
      };
      dispatch({
        type: 'add_user_message',
        message,
        session_status: 'running',
        session_title: isFirstUserMessage ? provisionalTitle(content) : undefined,
      });
      // 远端模式下 user 消息与 running 状态由流式端点（AG-UI / stream）统一落库，
      // 这里不再 POST 消息或提前 PATCH status（否则会与流式端点的 409 校验冲突）。
      return message;
    },
    [dispatch],
  );

  const enqueueMessage = useCallback(
    (sessionId: string, content: string, attachments?: AttachmentMeta[]): QueuedMessage => {
      const item: QueuedMessage = {
        id: uid('que'),
        session_id: sessionId,
        content,
        created_at: nowIso(),
        ...(attachments && attachments.length > 0 ? { attachments } : {}),
      };
      dispatch({ type: 'enqueue_message', item });
      return item;
    },
    [dispatch],
  );

  const removeQueued = useCallback((id: string) => {
    dispatch({ type: 'remove_queued', id });
  }, [dispatch]);

  const deleteSession = useCallback((id: string) => {
    dispatch({ type: 'delete_session', id });
    runRemoteWrite(
      async () => {
        await deleteSessionRemote(id);
      },
      { entity: 'session', id, operation: 'delete' },
    );
  }, [dispatch, runRemoteWrite]);

  const setActiveSession = useCallback((id: string | null) => {
    dispatch({ type: 'set_active_session', id });
  }, [dispatch]);

  const applyEngineEvent = useCallback(
    (event: EngineEvent, options?: { silent?: boolean; source?: AgUiSource }) => {
      if (options?.silent) {
        // 重放历史事件只恢复数据，不重复触发通知、编辑器弹窗或会话排序副作用。
        if (event.type === 'warning' || event.type === 'editor_open' || event.type === 'session_title') {
          return;
        }
      }
      if (event.type === 'warning') {
        // 非终止告警：工具循环触达上限会明确提示终止原因，其余阶段回退告警沿用原提示；不改会话状态。
        const terminated = event.message.includes('工具调用已终止');
        toast(terminated ? '工具调用已终止' : '部分阶段已回退演示文案', {
          description: event.message,
          duration: terminated ? 12000 : 6000,
        });
      }
      // 按本轮实际数据源记录版本：远端端点配置存在但已回退本地演示时仍应记录本地版本。
      const recordVersions =
        options?.source !== undefined ? options.source === 'mock' : !isRemoteDataEnabled();
      dispatch({ type: 'engine_event', event, recordVersions });
    },
    [dispatch],
  );

  const openFile = useCallback((sessionId: string, fileId: string) => {
    dispatch({ type: 'open_file', sessionId, fileId });
  }, [dispatch]);

  const closeEditor = useCallback(() => {
    dispatch({ type: 'close_editor' });
  }, [dispatch]);

  const closeFileTab = useCallback((fileId: string) => {
    dispatch({ type: 'close_file_tab', fileId });
  }, [dispatch]);

  const setActiveFile = useCallback((fileId: string) => {
    dispatch({ type: 'set_active_file', fileId });
  }, [dispatch]);

  const clearTerminal = useCallback((sessionId?: string) => {
    dispatch({ type: 'clear_terminal', sessionId });
  }, [dispatch]);

  const interruptSession = useCallback((sessionId: string) => {
    dispatch({ type: 'interrupt_session', sessionId });
  }, [dispatch]);

  // 动作全部是稳定回调：依赖列表不包含 state，流式 delta 更新不会重建此对象。
  const actionsValue = useMemo<WorkspaceActions>(
    () => ({
      createProject,
      updateProject,
      deleteProject,
      setActiveProject,
      createSession,
      updateSession,
      deleteSession,
      setActiveSession,
      addUserMessage,
      enqueueMessage,
      removeQueued,
      applyEngineEvent,
      openFile,
      closeEditor,
      closeFileTab,
      setActiveFile,
      clearTerminal,
      interruptSession,
      notifyRemoteFallback,
      dismissRemoteFallback,
      refreshSession,
      refreshRemoteWorkspace,
      waitForRemoteWrites,
      listFileVersions,
      getFileVersion,
      rollbackFileVersion,
      saveFileContent,
      loadFileContent,
      listCheckpoints,
      createCheckpoint,
      getCheckpoint,
      restoreCheckpoint,
      deleteCheckpoint,
      getWritePolicy,
      setWritePolicy,
      getExecPolicy,
      setExecPolicy,
      createFile,
      renameFile,
      deleteFile,
      forkSession,
      respondWriteApproval,
      refreshApprovals,
    }),
    [
      createProject,
      updateProject,
      deleteProject,
      setActiveProject,
      createSession,
      updateSession,
      deleteSession,
      setActiveSession,
      addUserMessage,
      enqueueMessage,
      removeQueued,
      applyEngineEvent,
      openFile,
      closeEditor,
      closeFileTab,
      setActiveFile,
      clearTerminal,
      interruptSession,
      notifyRemoteFallback,
      dismissRemoteFallback,
      refreshSession,
      refreshRemoteWorkspace,
      waitForRemoteWrites,
      listFileVersions,
      getFileVersion,
      rollbackFileVersion,
      saveFileContent,
      loadFileContent,
      listCheckpoints,
      createCheckpoint,
      getCheckpoint,
      restoreCheckpoint,
      deleteCheckpoint,
      getWritePolicy,
      setWritePolicy,
      getExecPolicy,
      setExecPolicy,
      createFile,
      renameFile,
      deleteFile,
      forkSession,
      respondWriteApproval,
      refreshApprovals,
    ],
  );

  const remoteStatusValue = useMemo<WorkspaceRemoteStatus>(
    () => ({
      remoteFallback,
      remoteFallbackTitle,
      remoteLoading,
      recoveryGeneration,
      notifyRemoteFallback,
      dismissRemoteFallback,
      refreshSession,
      refreshRemoteWorkspace,
    }),
    [
      remoteFallback,
      remoteFallbackTitle,
      remoteLoading,
      recoveryGeneration,
      notifyRemoteFallback,
      dismissRemoteFallback,
      refreshSession,
      refreshRemoteWorkspace,
    ],
  );

  // 仅依赖项目 / 会话列表与当前选中项：流式消息 / 文件 / 任务更新不会改变其引用，
  // 使 Sidebar 等消费者避免每个 token 都重渲染。
  const projectsSessionsValue = useMemo<WorkspaceProjectsSessions>(
    () => ({
      projects: state.projects,
      sessions: state.sessions,
      active_project_id: state.active_project_id,
      active_session_id: state.active_session_id,
    }),
    [state.projects, state.sessions, state.active_project_id, state.active_session_id],
  );

  return (
    <WorkspaceStateContext.Provider value={state}>
      <WorkspaceActionsContext.Provider value={actionsValue}>
        <WorkspaceRemoteStatusContext.Provider value={remoteStatusValue}>
          <WorkspaceProjectsSessionsContext.Provider value={projectsSessionsValue}>
            {children}
          </WorkspaceProjectsSessionsContext.Provider>
        </WorkspaceRemoteStatusContext.Provider>
      </WorkspaceActionsContext.Provider>
    </WorkspaceStateContext.Provider>
  );
}

/** 仅订阅工作区状态；流式 delta 会触发该 hook 的消费者重渲染。 */
export function useWorkspaceState(): WorkspaceState {
  const ctx = useContext(WorkspaceStateContext);
  if (!ctx) throw new Error('useWorkspaceState must be used inside WorkspaceProvider');
  return ctx;
}

/** 仅订阅稳定动作回调集合；不会随状态更新而重渲染。 */
export function useWorkspaceActions(): WorkspaceActions {
  const ctx = useContext(WorkspaceActionsContext);
  if (!ctx) throw new Error('useWorkspaceActions must be used inside WorkspaceProvider');
  return ctx;
}

/** 仅订阅远端回退 / 水合状态；普通消息 / 文件 delta 不会触发重渲染。 */
export function useWorkspaceRemoteStatus(): WorkspaceRemoteStatus {
  const ctx = useContext(WorkspaceRemoteStatusContext);
  if (!ctx) throw new Error('useWorkspaceRemoteStatus must be used inside WorkspaceProvider');
  return ctx;
}

/** 仅订阅项目 / 会话列表与当前选中项；流式消息 / 文件 / 任务更新不会触发重渲染。 */
export function useWorkspaceProjectsSessions(): WorkspaceProjectsSessions {
  const ctx = useContext(WorkspaceProjectsSessionsContext);
  if (!ctx) throw new Error('useWorkspaceProjectsSessions must be used inside WorkspaceProvider');
  return ctx;
}

/** 兼容旧调用点的聚合 hook：等价于同时订阅状态、动作与远端回退状态。 */
export function useWorkspace(): WorkspaceContextValue {
  const state = useWorkspaceState();
  const actions = useWorkspaceActions();
  const remoteStatus = useWorkspaceRemoteStatus();
  return useMemo<WorkspaceContextValue>(
    () => ({ state, ...actions, ...remoteStatus }),
    [state, actions, remoteStatus],
  );
}

export type { FileArtifact };
export { isFileContentPending };
