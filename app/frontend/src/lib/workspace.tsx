import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useReducer,
  useRef,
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
import { consumeLoadWarning, loadState, saveStateWithStatus } from './store';
import { nowIso, uid } from './format';
import { provisionalTitle } from './sessionTitle';
import { toast } from '@/components/ui/sonner';
import {
  createProject as createProjectRemote,
  createSession as createSessionRemote,
  deleteProject as deleteProjectRemote,
  deleteSession as deleteSessionRemote,
  isRemoteDataEnabled,
  updateProject as updateProjectRemote,
  updateSession as updateSessionRemote,
} from './remoteData';
import { reducer } from './workspace/reducer';
import { useFileVersionActions } from './workspace/fileVersions';
import { useRemoteSync } from './workspace/remoteSync';
import type { AgUiSource } from './aguiClient';

/** 高频流式更新下的持久化节流间隔：首次变更后最多等待该时间必写一次。 */
export const PERSIST_THROTTLE_MS = 500;
/** 存储失败 / 降级告警的重复提示间隔，避免连续流式失败刷屏，同时不会永久静默。 */
export const STORAGE_WARN_INTERVAL_MS = 15000;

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
  /** 代码面板手动编辑保存：更新文件正文并追加一条 `user` 版本快照。 */
  saveFileContent: (fileId: string, content: string) => Promise<FileVersionMeta>;
}

const WorkspaceContext = createContext<WorkspaceContextValue | null>(null);

export function WorkspaceProvider({ children }: { children: ReactNode }) {
  const [state, dispatch] = useReducer(reducer, undefined, loadState);
  const stateRef = useRef(state);

  const storageWarnedRef = useRef(false);
  const lastStorageWarnAtRef = useRef(0);
  const {
    remoteFallback,
    remoteLoading,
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

  // 在提交后的 effect 中同步 stateRef，避免在 render 期间产生副作用。
  useEffect(() => {
    stateRef.current = state;
  }, [state]);

  // 损坏快照恢复提示只在加载时消费一次。
  useEffect(() => {
    const issue = consumeLoadWarning();
    if (!issue) return;
    toast('本地快照已损坏', {
      description: issue.message,
      duration: 10000,
    });
  }, []);

  const saveTimerRef = useRef<number | null>(null);
  const persist = useCallback(() => {
    const result = saveStateWithStatus(stateRef.current);
    if (result.status === 'saved') {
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
    if (result.status === 'degraded') {
      toast('本地存储空间不足', {
        description: '已自动裁剪历史版本与旧终端输出以继续保存；如需保留完整历史请导出或删除旧会话。',
        duration: 8000,
      });
      return;
    }
    toast('本地存储空间不足', {
      description: '最新会话数据未写入浏览器缓存，请导出或删除旧会话；刷新页面可能丢失未保存改动。',
      duration: 8000,
    });
  }, []);

  // Throttled persistence: streaming deltas arrive every ~30ms, so never reset the timer on each delta.
  // The first change schedules a write within PERSIST_THROTTLE_MS; the latest state is read via stateRef.
  useEffect(() => {
    if (saveTimerRef.current !== null) return;
    saveTimerRef.current = window.setTimeout(() => {
      saveTimerRef.current = null;
      persist();
    }, PERSIST_THROTTLE_MS);
  }, [state, persist]);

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

  const createProject = useCallback((name: string, description: string) => {
    const ts = nowIso();
    const project: Project = {
      id: uid('prj'),
      name: name.trim() || '未命名项目',
      description: description.trim(),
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
        });
        dispatch({ type: 'sync_project', project: saved });
      },
      { entity: 'project', id: project.id, operation: 'create' },
    );
    return project;
  }, [runRemoteWrite]);

  const updateProject = useCallback((id: string, patch: Partial<Project>) => {
    dispatch({ type: 'update_project', id, patch });
    const remotePatch: Partial<Pick<Project, 'name' | 'description'>> = {};
    if (patch.name !== undefined) remotePatch.name = patch.name;
    if (patch.description !== undefined) remotePatch.description = patch.description;
    if (Object.keys(remotePatch).length > 0) {
      runRemoteWrite(
        async () => {
          const saved = await updateProjectRemote(id, remotePatch);
          dispatch({ type: 'sync_project', project: saved });
        },
        { entity: 'project', id, operation: 'update' },
      );
    }
  }, [runRemoteWrite]);

  const deleteProject = useCallback((id: string) => {
    dispatch({ type: 'delete_project', id });
    runRemoteWrite(
      async () => {
        await deleteProjectRemote(id);
      },
      { entity: 'project', id, operation: 'delete' },
    );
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
          dispatch({ type: 'sync_session', session: { ...saved, status } });
        },
        { entity: 'session', id: session.id, operation: 'create' },
      );
      return session;
    },
    [runRemoteWrite],
  );

  const updateSession = useCallback(
    (id: string, patch: Partial<Pick<Session, 'title' | 'status'>>) => {
      dispatch({ type: 'update_session', id, patch });
      runRemoteWrite(
        async () => {
          const saved = await updateSessionRemote(id, patch);
          dispatch({ type: 'sync_session', session: saved });
        },
        { entity: 'session', id, operation: 'update' },
      );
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
    runRemoteWrite(
      async () => {
        await deleteSessionRemote(id);
      },
      { entity: 'session', id, operation: 'delete' },
    );
  }, [runRemoteWrite]);

  const setActiveSession = useCallback((id: string | null) => {
    dispatch({ type: 'set_active_session', id });
  }, []);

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
    [],
  );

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
      saveFileContent,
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
      saveFileContent,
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
