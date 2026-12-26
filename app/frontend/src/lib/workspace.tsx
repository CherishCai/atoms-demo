import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import type {
  EngineEvent,
  FileArtifact,
  FileVersion,
  FileVersionMeta,
  Message,
  Project,
  QueuedMessage,
  Session,
  SessionStatus,
  WorkspaceState,
} from './types';
import { loadState, saveState } from './store';
import { nowIso, uid } from './format';
import { provisionalTitle } from './sessionTitle';
import { toast } from '@/components/ui/sonner';
import {
  createProject as createProjectRemote,
  createSession as createSessionRemote,
  deleteProject as deleteProjectRemote,
  deleteSession as deleteSessionRemote,
  fetchSessionData,
  getFileVersion as getFileVersionRemote,
  isRemoteConflict,
  isRemoteDataEnabled,
  isRemoteNotFound,
  listFileVersions as listFileVersionsRemote,
  listProjects as listProjectsRemote,
  listSessions as listSessionsRemote,
  markBackendDegraded,
  probeBackendDetailed,
  remoteErrorMessage,
  remoteOperational,
  rollbackFileVersion as rollbackFileVersionRemote,
  updateProject as updateProjectRemote,
  updateSession as updateSessionRemote,
} from './remoteData';
import { makeLocalFileVersion, nextLocalFileVersion, reducer } from './workspace/reducer';

interface WorkspaceContextValue {
  state: WorkspaceState;
  createProject: (name: string, description: string) => Project;
  updateProject: (id: string, patch: Partial<Project>) => void;
  deleteProject: (id: string) => void;
  setActiveProject: (id: string | null) => void;
  /** Creates a session in the given project; `titleSource` is truncated into the title. */
  createSession: (projectId: string, titleSource: string, status?: SessionStatus) => Session;
  /** Updates a session's title or status (remote mode also PATCHes `/api/sessions/{id}`). */
  updateSession: (id: string, patch: Partial<Pick<Session, 'title' | 'status'>>) => void;
  deleteSession: (id: string) => void;
  setActiveSession: (id: string | null) => void;
  /**
   * Appends a user message and marks the session as running. Only the first user
   * message of a session may set its title: ≤ 10 words directly, longer messages
   * get a provisional title until the run emits `session_title` (summary).
   */
  addUserMessage: (sessionId: string, content: string) => Message;
  /** Adds a message to the session queue while a run is active. */
  enqueueMessage: (sessionId: string, content: string) => QueuedMessage;
  removeQueued: (id: string) => void;
  applyEngineEvent: (event: EngineEvent, options?: { silent?: boolean }) => void;
  /** Opens a file artifact in the code panel (adds a tab and focuses it). */
  openFile: (sessionId: string, fileId: string) => void;
  closeEditor: () => void;
  closeFileTab: (fileId: string) => void;
  setActiveFile: (fileId: string) => void;
  /** Clears terminal lines; pass a sessionId to clear only that session. */
  clearTerminal: (sessionId?: string) => void;
  interruptSession: (sessionId: string) => void;
  /** 远端后端不可用时的回退原因（用于提示条）；为 null 表示未回退。 */
  remoteFallback: string | null;
  /** 记录一次后端回退：显示提示条并弹出 toast。 */
  notifyRemoteFallback: (reason: string) => void;
  dismissRemoteFallback: () => void;
  /** 远端模式：拉取指定会话的消息 / 任务 / 文件 / 步骤 / 运行记录并写入本地状态；成功返回 true。 */
  refreshSession: (sessionId: string) => Promise<boolean>;
  /** 远端模式：从后端重新拉取项目与会话列表，并刷新当前会话详情。 */
  refreshRemoteWorkspace: () => Promise<void>;
  /** 远端模式初始水合是否进行中（用于页面显示加载占位，避免闪现空状态）。 */
  remoteLoading: boolean;
  /** 等待已排队的远端写操作（例如新建项目 / 会话）完成，再发起依赖它们的流式请求。 */
  waitForRemoteWrites: () => Promise<void>;
  /** 文件版本列表（远端读取后端；本地演示读取 localStorage 中的版本记录）。 */
  listFileVersions: (fileId: string) => Promise<FileVersionMeta[]>;
  /** 读取单个版本正文（用于前端计算 Diff）。 */
  getFileVersion: (fileId: string, version: number) => Promise<FileVersion>;
  /** 回滚文件到指定版本（非破坏性：追加新版本并更新文件内容），返回本次回滚产生的版本元数据。 */
  rollbackFileVersion: (fileId: string, version: number) => Promise<FileVersionMeta>;
}

const WorkspaceContext = createContext<WorkspaceContextValue | null>(null);

export function WorkspaceProvider({ children }: { children: ReactNode }) {
  const [state, dispatch] = useReducer(reducer, undefined, loadState);
  const stateRef = useRef(state);
  stateRef.current = state;

  /** 远端回退提示（提示条 + toast）；由 `notifyRemoteFallback` 统一写入。 */
  const [remoteFallback, setRemoteFallback] = useState<string | null>(null);
  const [remoteLoading, setRemoteLoading] = useState<boolean>(() => isRemoteDataEnabled());
  const hydratedRef = useRef(false);
  const storageWarnedRef = useRef(false);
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

  // Debounced persistence: streaming deltas arrive every ~30ms, so batch writes.
  useEffect(() => {
    const timer = window.setTimeout(() => {
      if (!saveState(state) && !storageWarnedRef.current) {
        storageWarnedRef.current = true;
        toast('本地存储空间不足', {
          description: '最新会话数据未写入浏览器缓存，请导出或删除旧会话；刷新页面可能丢失未保存改动。',
          duration: 8000,
        });
      }
    }, 300);
    return () => window.clearTimeout(timer);
  }, [state]);

  useEffect(() => {
    const flush = () => {
      saveState(stateRef.current);
    };
    window.addEventListener('pagehide', flush);
    document.addEventListener('visibilitychange', flush);
    return () => {
      window.removeEventListener('pagehide', flush);
      document.removeEventListener('visibilitychange', flush);
      flush();
    };
  }, []);

  /** 拉取单个会话的消息 / 任务 / 文件 / 步骤 / 运行记录并写入本地状态。 */
  const loadSessionIntoStore = useCallback(async (sessionId: string) => {
    const data = await fetchSessionData(sessionId);
    dispatch({ type: 'hydrate_session', sessionId, ...data });
  }, []);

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
  }, [notifyRemoteFallback]);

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

  const createProject = useCallback((name: string, description: string) => {
    const ts = nowIso();
    const project: Project = {
      id: uid('prj'),
      name: name.trim() || '未命名项目',
      description: description.trim(),
      created_at: ts,
      updated_at: ts,
    };
    dispatch({ type: 'create_project', project });
    runRemoteWrite(async () => {
      const saved = await createProjectRemote({
        id: project.id,
        name: project.name,
        description: project.description,
      });
      dispatch({ type: 'sync_project', project: saved });
    });
    return project;
  }, [runRemoteWrite]);

  const updateProject = useCallback((id: string, patch: Partial<Project>) => {
    dispatch({ type: 'update_project', id, patch });
    const remotePatch: Partial<Pick<Project, 'name' | 'description'>> = {};
    if (patch.name !== undefined) remotePatch.name = patch.name;
    if (patch.description !== undefined) remotePatch.description = patch.description;
    if (Object.keys(remotePatch).length > 0) {
      runRemoteWrite(async () => {
        const saved = await updateProjectRemote(id, remotePatch);
        dispatch({ type: 'sync_project', project: saved });
      });
    }
  }, [runRemoteWrite]);

  const deleteProject = useCallback((id: string) => {
    dispatch({ type: 'delete_project', id });
    runRemoteWrite(async () => {
      await deleteProjectRemote(id);
    });
  }, [runRemoteWrite]);

  const setActiveProject = useCallback((id: string | null) => {
    dispatch({ type: 'set_active_project', id });
  }, []);

  const createSession = useCallback(
    (projectId: string, titleSource: string, status: SessionStatus = 'idle') => {
      const ts = nowIso();
      const session: Session = {
        id: uid('ses'),
        project_id: projectId,
        title: provisionalTitle(titleSource) || '新的协作会话',
        status,
        created_at: ts,
        updated_at: ts,
      };
      dispatch({ type: 'create_session', session });
      dispatch({
        type: 'update_project',
        id: projectId,
        patch: { updated_at: ts },
      });
      runRemoteWrite(async () => {
        const saved = await createSessionRemote({
          id: session.id,
          project_id: session.project_id,
          title: session.title,
        });
        // 后端 `create_session` 固定以 idle 落库，运行态由流式端点接管；本地保留调用方期望的状态，
        // 避免 sync 后把 `?new=1` 待启动的会话重置为 idle。
        dispatch({ type: 'sync_session', session: { ...saved, status } });
      });
      return session;
    },
    [runRemoteWrite],
  );

  const updateSession = useCallback(
    (id: string, patch: Partial<Pick<Session, 'title' | 'status'>>) => {
      dispatch({ type: 'update_session', id, patch });
      runRemoteWrite(async () => {
        const saved = await updateSessionRemote(id, patch);
        dispatch({ type: 'sync_session', session: saved });
      });
    },
    [runRemoteWrite],
  );

  const addUserMessage = useCallback((sessionId: string, content: string): Message => {
    const current = stateRef.current;
    const existing = current.messages.filter((m) => m.session_id === sessionId);
    const isFirstUserMessage = !existing.some((m) => m.role === 'user');
    const seq = existing.reduce((max, m) => Math.max(max, m.seq), 0) + 1;
    const message: Message = {
      id: uid('msg'),
      session_id: sessionId,
      seq,
      role: 'user',
      content,
      status: 'done',
      created_at: nowIso(),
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
  }, []);

  const enqueueMessage = useCallback((sessionId: string, content: string): QueuedMessage => {
    const item: QueuedMessage = {
      id: uid('que'),
      session_id: sessionId,
      content,
      created_at: nowIso(),
    };
    dispatch({ type: 'enqueue_message', item });
    return item;
  }, []);

  const removeQueued = useCallback((id: string) => {
    dispatch({ type: 'remove_queued', id });
  }, []);

  const deleteSession = useCallback((id: string) => {
    dispatch({ type: 'delete_session', id });
    runRemoteWrite(async () => {
      await deleteSessionRemote(id);
    });
  }, [runRemoteWrite]);

  const setActiveSession = useCallback((id: string | null) => {
    dispatch({ type: 'set_active_session', id });
  }, []);

  const applyEngineEvent = useCallback((event: EngineEvent, options?: { silent?: boolean }) => {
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
    dispatch({ type: 'engine_event', event, recordVersions: !isRemoteDataEnabled() });
  }, []);

  const openFile = useCallback((sessionId: string, fileId: string) => {
    dispatch({ type: 'open_file', sessionId, fileId });
  }, []);

  const closeEditor = useCallback(() => {
    dispatch({ type: 'close_editor' });
  }, []);

  const closeFileTab = useCallback((fileId: string) => {
    dispatch({ type: 'close_file_tab', fileId });
  }, []);

  const setActiveFile = useCallback((fileId: string) => {
    dispatch({ type: 'set_active_file', fileId });
  }, []);

  const clearTerminal = useCallback((sessionId?: string) => {
    dispatch({ type: 'clear_terminal', sessionId });
  }, []);

  const interruptSession = useCallback((sessionId: string) => {
    dispatch({ type: 'interrupt_session', sessionId });
  }, []);

  const waitForRemoteWrites = useCallback(() => remoteChainRef.current.catch(() => undefined), []);

  const listFileVersions = useCallback(
    async (fileId: string): Promise<FileVersionMeta[]> => {
      if (isRemoteDataEnabled() && remoteOperational()) {
        try {
          return await listFileVersionsRemote(fileId);
        } catch (err) {
          if (!isRemoteNotFound(err)) {
            const reason = remoteErrorMessage(err);
            markBackendDegraded(reason);
            notifyRemoteFallback(reason);
          }
        }
      }
      return (stateRef.current.file_versions ?? [])
        .filter((v) => v.file_id === fileId)
        .sort((a, b) => b.version - a.version)
        .map(({ id, file_id, version, size_bytes, source, summary, created_at }) => ({
          id,
          file_id,
          version,
          size_bytes,
          source,
          summary,
          created_at,
        }));
    },
    [notifyRemoteFallback],
  );

  const getFileVersion = useCallback(
    async (fileId: string, version: number): Promise<FileVersion> => {
      if (isRemoteDataEnabled() && remoteOperational()) {
        return getFileVersionRemote(fileId, version);
      }
      const found = (stateRef.current.file_versions ?? []).find(
        (v) => v.file_id === fileId && v.version === version,
      );
      if (!found) throw new Error(`版本 v${version} 不存在`);
      return found;
    },
    [],
  );

  const rollbackFileVersion = useCallback(
    async (fileId: string, version: number): Promise<FileVersionMeta> => {
      if (isRemoteDataEnabled() && remoteOperational()) {
        try {
          const result = await rollbackFileVersionRemote(fileId, version);
          dispatch({ type: 'apply_file_rollback', file: result.file });
          return result.version;
        } catch (err) {
          if (!isRemoteNotFound(err)) {
            const reason = remoteErrorMessage(err);
            markBackendDegraded(reason);
            notifyRemoteFallback(reason);
          }
          throw err;
        }
      }
      const currentState = stateRef.current;
      const target = (currentState.file_versions ?? []).find(
        (v) => v.file_id === fileId && v.version === version,
      );
      if (!target) throw new Error(`版本 v${version} 不存在`);
      const current = currentState.files.find((f) => f.id === fileId);
      if (!current) throw new Error('文件不存在');
      const updated: FileArtifact = {
        ...current,
        content: target.content,
        size_bytes: target.size_bytes,
        status: 'done',
      };
      const nextVersion = makeLocalFileVersion(
        updated,
        nextLocalFileVersion(currentState.file_versions ?? [], fileId),
        target.content,
        target.size_bytes,
        'rollback',
        `回滚到 v${version}`,
      );
      dispatch({ type: 'apply_file_rollback', file: updated, version: nextVersion });
      return nextVersion;
    },
    [notifyRemoteFallback],
  );

  const value = useMemo<WorkspaceContextValue>(
    () => ({
      state,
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
      remoteFallback,
      notifyRemoteFallback,
      dismissRemoteFallback,
      refreshSession,
      refreshRemoteWorkspace,
      remoteLoading,
      waitForRemoteWrites,
      listFileVersions,
      getFileVersion,
      rollbackFileVersion,
    }),
    [
      state,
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
      remoteFallback,
      notifyRemoteFallback,
      dismissRemoteFallback,
      refreshSession,
      refreshRemoteWorkspace,
      remoteLoading,
      waitForRemoteWrites,
      listFileVersions,
      getFileVersion,
      rollbackFileVersion,
    ],
  );

  return <WorkspaceContext.Provider value={value}>{children}</WorkspaceContext.Provider>;
}

export function useWorkspace(): WorkspaceContextValue {
  const ctx = useContext(WorkspaceContext);
  if (!ctx) throw new Error('useWorkspace must be used inside WorkspaceProvider');
  return ctx;
}

export type { FileArtifact };
