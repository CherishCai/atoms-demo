import type {
  EngineEvent,
  FileArtifact,
  FileVersion,
  Message,
  ProcessStep,
  Project,
  QueuedMessage,
  RunRecord,
  Session,
  SessionStatus,
  Task,
  WorkspaceState,
  WriteApproval,
} from '../types';
import { nowIso } from '../format';
import { applyEngineEvent, upsertApproval } from './events';
import { capFileVersions } from './fileVersions';
import {
  mergeByUpdatedAt,
  mergeFiles,
  mergeMessages,
  mergeRuns,
  openEditorTab,
  settleSessionEntities,
  sortProjects,
  upsertBySeq,
  upsertFile,
} from './helpers';

export { makeLocalFileVersion, nextLocalFileVersion } from './helpers';

export type Action =
  | { type: 'create_project'; project: Project }
  | { type: 'update_project'; id: string; patch: Partial<Project> }
  | { type: 'sync_project'; project: Project }
  | { type: 'delete_project'; id: string }
  | { type: 'set_active_project'; id: string | null }
  | { type: 'create_session'; session: Session }
  | { type: 'update_session'; id: string; patch: Partial<Pick<Session, 'title'>> }
  | { type: 'sync_session'; session: Session; preserveLocal?: boolean }
  | { type: 'delete_session'; id: string }
  | { type: 'set_active_session'; id: string | null }
  | {
      type: 'hydrate_remote';
      projects: Project[];
      sessions: Session[];
      /** 本地仍有待重放 create/update 的项目 id：水合时保留本地乐观实体。 */
      pendingProjectIds?: string[];
      /** 本地仍有待重放 create/update 的会话 id：水合时保留本地乐观实体。 */
      pendingSessionIds?: string[];
      /** 本地待重放删除的项目 id：水合时忽略远端列表中的旧实体。 */
      pendingDeleteProjectIds?: string[];
      /** 本地待重放删除的会话 id：水合时忽略远端列表中的旧实体。 */
      pendingDeleteSessionIds?: string[];
    }
  | {
      type: 'hydrate_session';
      sessionId: string;
      messages: Message[];
      tasks: Task[];
      files: FileArtifact[];
      steps: ProcessStep[];
      runs: RunRecord[];
    }
  | { type: 'add_user_message'; message: Message; session_status: SessionStatus; session_title?: string }
  | { type: 'enqueue_message'; item: QueuedMessage }
  | { type: 'remove_queued'; id: string }
  | { type: 'engine_event'; event: EngineEvent; recordVersions?: boolean }
  | { type: 'apply_file_rollback'; file: FileArtifact; version?: FileVersion }
  | { type: 'apply_file_save'; file: FileArtifact; version?: FileVersion }
  | { type: 'create_file'; file: FileArtifact; version?: FileVersion }
  | { type: 'sync_file'; file: FileArtifact }
  | { type: 'rename_file'; fileId: string; name: string; path: string; language: string }
  | { type: 'delete_file'; fileId: string }
  | {
      type: 'fork_local_session';
      session: Session;
      messages: Message[];
      tasks: Task[];
      files: FileArtifact[];
      versions?: FileVersion[];
      steps: ProcessStep[];
    }
  | { type: 'hydrate_file_content'; file: FileArtifact }
  | { type: 'upsert_approval'; approval: WriteApproval }
  | { type: 'settle_local_approval'; id: string; status: WriteApproval['status']; reason?: string }
  | { type: 'apply_checkpoint_restore'; sessionId: string; files: FileArtifact[]; removedFileIds?: string[] }
  | { type: 'hydrate_approvals'; sessionId: string; approvals: WriteApproval[] }
  | { type: 'hydrate_persisted'; state: WorkspaceState }
  | { type: 'open_file'; sessionId: string; fileId: string }
  | { type: 'close_editor' }
  | { type: 'close_file_tab'; fileId: string }
  | { type: 'set_active_file'; fileId: string }
  | { type: 'clear_terminal'; sessionId?: string }
  | { type: 'interrupt_session'; sessionId: string };

export function reducer(state: WorkspaceState, action: Action): WorkspaceState {
  switch (action.type) {
    case 'create_project':
      return {
        ...state,
        projects: sortProjects([action.project, ...state.projects]),
        active_project_id: action.project.id,
      };
    case 'update_project':
      return {
        ...state,
        projects: sortProjects(
          state.projects.map((p) =>
            p.id === action.id ? { ...p, ...action.patch, updated_at: nowIso() } : p,
          ),
        ),
      };
    case 'sync_project': {
      const exists = state.projects.some((p) => p.id === action.project.id);
      const projects = exists
        ? state.projects.map((p) =>
            p.id === action.project.id
              ? { ...action.project, origin: p.origin ?? action.project.origin }
              : p,
          )
        : [{ ...action.project, origin: action.project.origin ?? 'remote' }, ...state.projects];
      return {
        ...state,
        projects: sortProjects(projects),
      };
    }
    case 'delete_project': {
      const sessionIds = new Set(
        state.sessions.filter((s) => s.project_id === action.id).map((s) => s.id),
      );
      const projects = state.projects.filter((p) => p.id !== action.id);
      const active_project_id =
        state.active_project_id === action.id
          ? projects[0]?.id ?? null
          : state.active_project_id;
      return {
        ...state,
        projects,
        sessions: state.sessions.filter((s) => s.project_id !== action.id),
        messages: state.messages.filter((m) => !sessionIds.has(m.session_id)),
        tasks: state.tasks.filter((t) => !sessionIds.has(t.session_id)),
        files: state.files.filter((f) => !sessionIds.has(f.session_id)),
        file_versions: (state.file_versions ?? []).filter((v) => !sessionIds.has(v.session_id)),
        write_approvals: (state.write_approvals ?? []).filter(
          (a) => !sessionIds.has(a.session_id),
        ),
        steps: state.steps.filter((s) => !sessionIds.has(s.session_id)),
        queued: state.queued.filter((q) => !sessionIds.has(q.session_id)),
        runs: (state.runs ?? []).filter((r) => !sessionIds.has(r.session_id)),
        terminal: (state.terminal ?? []).filter(
          (line) => !line.session_id || !sessionIds.has(line.session_id),
        ),
        editor:
          state.editor && sessionIds.has(state.editor.session_id) ? null : state.editor ?? null,
        active_project_id,
        active_session_id:
          state.active_session_id && sessionIds.has(state.active_session_id)
            ? null
            : state.active_session_id,
      };
    }
    case 'set_active_project':
      return { ...state, active_project_id: action.id };
    case 'create_session':
      return {
        ...state,
        sessions: [action.session, ...state.sessions],
        active_session_id: action.session.id,
      };
    case 'update_session':
      return {
        ...state,
        sessions: state.sessions.map((s) =>
          s.id === action.id ? { ...s, ...action.patch, updated_at: nowIso() } : s,
        ),
      };
    case 'sync_session': {
      const exists = state.sessions.some((s) => s.id === action.session.id);
      const sessions = exists
        ? state.sessions.map((s) =>
            s.id === action.session.id
              ? {
                  ...action.session,
                  // 创建回调补发期间本地可能已推进状态 / 标题（例如 ?new=1 已开始运行或标题已生成），
                  // 仅在该场景保留本地演进，避免被创建时旧快照重置。
                  ...(action.preserveLocal ? { title: s.title, status: s.status } : {}),
                  origin: s.origin ?? action.session.origin,
                }
              : s,
          )
        : [{ ...action.session, origin: action.session.origin ?? 'remote' }, ...state.sessions];
      return { ...state, sessions };
    }
    case 'hydrate_remote': {
      // 远端数据为权威：同一远端列表里已删除的 remote 来源项目/会话被移除；
      // 本地演示数据（origin !== 'remote'）始终保留，避免连接远端后本地数据被清空。
      // 对仍有未完成写操作的实体做保护：待重放创建/更新的保留本地乐观版本，
      // 待重放删除的不允许被远端旧列表复活，避免恢复水合先删后补导致本地丢失。
      const pendingProjects = new Set(action.pendingProjectIds ?? []);
      const pendingSessions = new Set(action.pendingSessionIds ?? []);
      const pendingDeleteProjects = new Set(action.pendingDeleteProjectIds ?? []);
      const pendingDeleteSessions = new Set(action.pendingDeleteSessionIds ?? []);
      const localProjectById = new Map(state.projects.map((project) => [project.id, project]));
      const localSessionById = new Map(state.sessions.map((session) => [session.id, session]));

      const remoteProjects = action.projects
        .filter((project) => !pendingDeleteProjects.has(project.id))
        .map((project) => {
          if (pendingProjects.has(project.id)) {
            const local = localProjectById.get(project.id);
            if (local) return { ...local, origin: local.origin ?? 'remote' };
          }
          return { ...project, origin: 'remote' as const };
        });
      const remoteProjectIds = new Set(remoteProjects.map((project) => project.id));
      const localProjects = state.projects.filter((project) => {
        if (pendingDeleteProjects.has(project.id)) return false;
        if (remoteProjectIds.has(project.id)) return false;
        return pendingProjects.has(project.id) || project.origin !== 'remote';
      });
      const projects = sortProjects([...localProjects, ...remoteProjects]);

      const remoteSessions = action.sessions
        .filter(
          (session) =>
            !pendingDeleteSessions.has(session.id) &&
            !pendingDeleteProjects.has(session.project_id),
        )
        .map((session) => {
          if (pendingSessions.has(session.id)) {
            const local = localSessionById.get(session.id);
            if (local) return { ...local, origin: local.origin ?? 'remote' };
          }
          return { ...session, origin: 'remote' as const };
        });
      const remoteSessionIds = new Set(remoteSessions.map((session) => session.id));
      const localSessions = state.sessions.filter((session) => {
        if (pendingDeleteSessions.has(session.id)) return false;
        if (pendingDeleteProjects.has(session.project_id)) return false;
        if (remoteSessionIds.has(session.id)) return false;
        return pendingSessions.has(session.id) || session.origin !== 'remote';
      });
      const sessions = [...localSessions, ...remoteSessions];

      // 仅移除本端已从远端删除的 remote 会话的附属实体；本地演示会话的实体保留。
      const keptSessionIds = new Set(sessions.map((session) => session.id));
      const removedIds = new Set(
        state.sessions
          .filter(
            (session) =>
              !keptSessionIds.has(session.id) &&
              (session.origin === 'remote' || pendingDeleteSessions.has(session.id)),
          )
          .map((session) => session.id),
      );
      const keepBySession = <T extends { session_id: string }>(list: T[]) =>
        removedIds.size === 0 ? list : list.filter((item) => !removedIds.has(item.session_id));

      const projectIds = new Set(projects.map((p) => p.id));
      const sessionIds = new Set(sessions.map((s) => s.id));
      const active_project_id =
        state.active_project_id && projectIds.has(state.active_project_id)
          ? state.active_project_id
          : projects[0]?.id ?? null;
      const active_session_id =
        state.active_session_id && sessionIds.has(state.active_session_id)
          ? state.active_session_id
          : null;
      return {
        ...state,
        projects,
        sessions,
        messages: keepBySession(state.messages),
        tasks: keepBySession(state.tasks),
        files: keepBySession(state.files),
        file_versions: keepBySession(state.file_versions ?? []),
        write_approvals: keepBySession(state.write_approvals ?? []),
        steps: keepBySession(state.steps),
        queued: keepBySession(state.queued),
        runs: keepBySession(state.runs ?? []),
        editor:
          state.editor && removedIds.has(state.editor.session_id) ? null : (state.editor ?? null),
        active_project_id,
        active_session_id,
      };
    }
    case 'hydrate_session': {
      const { sessionId } = action;
      // 按 id/seq 合并而不是整段替换：保留本地乐观消息、流式输出与快照中尚未包含的实体。
      const messages = mergeMessages(
        state.messages.filter((m) => m.session_id === sessionId),
        action.messages,
      );
      const tasks = mergeByUpdatedAt(
        state.tasks.filter((t) => t.session_id === sessionId),
        action.tasks,
      );
      const files = mergeFiles(
        state.files.filter((f) => f.session_id === sessionId),
        action.files,
      );
      const steps = mergeByUpdatedAt(
        state.steps.filter((s) => s.session_id === sessionId),
        action.steps,
      );
      const runs = mergeRuns(
        (state.runs ?? []).filter((r) => r.session_id === sessionId),
        action.runs,
      );
      const fileIds = new Set(files.map((f) => f.id));
      const editor =
        state.editor && state.editor.session_id === sessionId
          ? (() => {
              const tabs = state.editor.tabs.filter((id) => fileIds.has(id));
              if (tabs.length === 0) return null;
              const active =
                state.editor.active_file_id && fileIds.has(state.editor.active_file_id)
                  ? state.editor.active_file_id
                  : tabs[0];
              return { ...state.editor, tabs, active_file_id: active };
            })()
          : state.editor ?? null;
      return {
        ...state,
        messages: [...state.messages.filter((m) => m.session_id !== sessionId), ...messages],
        tasks: [...state.tasks.filter((t) => t.session_id !== sessionId), ...tasks],
        files: [...state.files.filter((f) => f.session_id !== sessionId), ...files],
        // 保留该会话本地缓存的文件版本快照：远端 hydrate_session 只返回消息/任务/文件/步骤/运行记录。
        file_versions: state.file_versions ?? [],
        write_approvals: state.write_approvals ?? [],
        steps: [...state.steps.filter((s) => s.session_id !== sessionId), ...steps],
        runs: [...(state.runs ?? []).filter((r) => r.session_id !== sessionId), ...runs],
        editor,
      };
    }
    case 'delete_session': {
      const sessions = state.sessions.filter((s) => s.id !== action.id);
      return {
        ...state,
        sessions,
        messages: state.messages.filter((m) => m.session_id !== action.id),
        tasks: state.tasks.filter((t) => t.session_id !== action.id),
        files: state.files.filter((f) => f.session_id !== action.id),
        file_versions: (state.file_versions ?? []).filter((v) => v.session_id !== action.id),
        write_approvals: (state.write_approvals ?? []).filter((a) => a.session_id !== action.id),
        steps: state.steps.filter((s) => s.session_id !== action.id),
        queued: state.queued.filter((q) => q.session_id !== action.id),
        runs: (state.runs ?? []).filter((r) => r.session_id !== action.id),
        terminal: (state.terminal ?? []).filter((line) => line.session_id !== action.id),
        editor: state.editor?.session_id === action.id ? null : state.editor ?? null,
        active_session_id:
          state.active_session_id === action.id ? null : state.active_session_id,
      };
    }
    case 'set_active_session':
      return { ...state, active_session_id: action.id };
    case 'add_user_message': {
      const message = action.message;
      return {
        ...state,
        messages: upsertBySeq<Message>(state.messages, message),
        sessions: state.sessions.map((s) =>
          s.id === message.session_id
            ? {
                ...s,
                status: action.session_status,
                updated_at: nowIso(),
                title: action.session_title ?? s.title,
              }
            : s,
        ),
      };
    }
    case 'enqueue_message':
      return { ...state, queued: [...state.queued, action.item] };
    case 'remove_queued':
      return { ...state, queued: state.queued.filter((q) => q.id !== action.id) };
    case 'engine_event':
      return applyEngineEvent(state, action.event, action.recordVersions ?? false);
    case 'apply_file_rollback': {
      const versions = state.file_versions ?? [];
      const nextVersions =
        action.version && !versions.some((v) => v.id === action.version!.id)
          ? capFileVersions([...versions, action.version], action.version.file_id)
          : versions;
      return {
        ...state,
        files: upsertFile(state.files, action.file),
        file_versions: nextVersions,
      };
    }
    case 'apply_file_save': {
      const versions = state.file_versions ?? [];
      const nextVersions =
        action.version && !versions.some((v) => v.id === action.version!.id)
          ? capFileVersions([...versions, action.version], action.version.file_id)
          : versions;
      return {
        ...state,
        files: upsertFile(state.files, action.file),
        file_versions: nextVersions,
      };
    }
    case 'create_file': {
      const versions = state.file_versions ?? [];
      const nextVersions =
        action.version && !versions.some((v) => v.id === action.version!.id)
          ? capFileVersions([...versions, action.version], action.version.file_id)
          : versions;
      return {
        ...state,
        files: upsertFile(state.files, action.file),
        file_versions: nextVersions,
      };
    }
    case 'sync_file': {
      const existing = state.files.find((f) => f.id === action.file.id);
      // 元数据形式返回（正文为空且大小未变）时保留本地已加载正文，避免重命名等操作清空内容。
      const merged =
        existing &&
        action.file.content === '' &&
        existing.content !== '' &&
        action.file.size_bytes === existing.size_bytes
          ? { ...action.file, content: existing.content }
          : action.file;
      return { ...state, files: upsertFile(state.files, merged) };
    }
    case 'rename_file':
      return {
        ...state,
        files: state.files.map((f) =>
          f.id === action.fileId
            ? { ...f, name: action.name, path: action.path, language: action.language }
            : f,
        ),
      };
    case 'delete_file': {
      const file = state.files.find((f) => f.id === action.fileId);
      if (!file) return state;
      let editor = state.editor;
      if (editor) {
        const removedIdx = editor.tabs.indexOf(action.fileId);
        const tabs = editor.tabs.filter((id) => id !== action.fileId);
        if (tabs.length === 0) {
          editor = null;
        } else {
          const active =
            editor.active_file_id === action.fileId
              ? tabs[Math.min(Math.max(removedIdx, 0), tabs.length - 1)]
              : editor.active_file_id;
          editor = { ...editor, tabs, active_file_id: active };
        }
      }
      return {
        ...state,
        files: state.files.filter((f) => f.id !== action.fileId),
        file_versions: (state.file_versions ?? []).filter((v) => v.file_id !== action.fileId),
        editor,
      };
    }
    case 'fork_local_session':
      return {
        ...state,
        sessions: [action.session, ...state.sessions],
        messages: [...state.messages, ...action.messages],
        tasks: [...state.tasks, ...action.tasks],
        files: [...state.files, ...action.files],
        file_versions: [...(state.file_versions ?? []), ...(action.versions ?? [])],
        steps: [...state.steps, ...action.steps],
        active_session_id: action.session.id,
      };
    case 'upsert_approval':
      return {
        ...state,
        write_approvals: upsertApproval(state.write_approvals ?? [], action.approval),
      };
    case 'settle_local_approval': {
      const decided_at = nowIso();
      return {
        ...state,
        write_approvals: (state.write_approvals ?? []).map((a) =>
          a.id === action.id && a.status === 'pending'
            ? {
                ...a,
                status: action.status,
                reason: action.reason ?? a.reason,
                decided_at: a.decided_at ?? decided_at,
                decided_by: a.decided_by || 'system',
              }
            : a,
        ),
      };
    }
    case 'apply_checkpoint_restore': {
      const restoredById = new Map(action.files.map((f) => [f.id, f]));
      const removed = new Set(action.removedFileIds ?? []);
      const currentForSession = state.files.filter((f) => f.session_id === action.sessionId);
      const merged: FileArtifact[] = [];
      for (const file of currentForSession) {
        if (removed.has(file.id)) continue;
        const restored = restoredById.get(file.id);
        merged.push(restored ?? file);
        if (restored) restoredById.delete(file.id);
      }
      for (const file of action.files) {
        if (restoredById.has(file.id) && !merged.some((f) => f.id === file.id)) {
          merged.push(file);
        }
      }
      const fileIds = new Set(merged.map((f) => f.id));
      let editor = state.editor;
      if (editor && editor.session_id === action.sessionId) {
        const tabs = editor.tabs.filter((id) => fileIds.has(id));
        if (tabs.length === 0) {
          editor = null;
        } else {
          const active =
            editor.active_file_id && fileIds.has(editor.active_file_id)
              ? editor.active_file_id
              : tabs[0];
          editor = { ...editor, tabs, active_file_id: active };
        }
      }
      const restoredIds = new Set(action.files.map((f) => f.id));
      return {
        ...state,
        files: [...state.files.filter((f) => f.session_id !== action.sessionId), ...merged],
        file_versions: (state.file_versions ?? []).filter((v) => !restoredIds.has(v.file_id)),
        editor,
      };
    }
    case 'hydrate_approvals': {
      const localForSession = (state.write_approvals ?? []).filter(
        (a) => a.session_id === action.sessionId,
      );
      // Server records are authoritative after refresh/reconnect (including pending -> pending
      // or pending -> terminal transitions); keep only local pending records not yet listed.
      const remoteIds = new Set(action.approvals.map((a) => a.id));
      const localOnly = localForSession.filter((a) => !remoteIds.has(a.id) && a.status === 'pending');
      const others = (state.write_approvals ?? []).filter(
        (a) => a.session_id !== action.sessionId,
      );
      return { ...state, write_approvals: [...others, ...action.approvals, ...localOnly] };
    }
    case 'hydrate_file_content': {
      const existing = state.files.find((f) => f.id === action.file.id);
      // 目标文件已被删除（或会话已删除）时忽略晚到的正文响应，避免复活已删文件。
      if (!existing) return state;
      // 本地仍在流式写入或已经有正文（例如已加载 / 本地编辑）时不回退为远端快照。
      if (existing.status === 'streaming' || existing.content !== '') return state;
      const hydrated: FileArtifact = {
        ...existing,
        ...action.file,
        id: existing.id,
        session_id: existing.session_id,
      };
      return { ...state, files: upsertFile(state.files, hydrated) };
    }
    case 'hydrate_persisted':
      // 异步 IndexedDB 快照水合：仅在启动竞态检查通过后替换初始加载状态。
      return action.state;
    case 'open_file':
      return openEditorTab(state, action.sessionId, action.fileId);
    case 'close_editor':
      return { ...state, editor: null };
    case 'close_file_tab': {
      const editor = state.editor;
      if (!editor) return state;
      const removedIdx = editor.tabs.indexOf(action.fileId);
      const tabs = editor.tabs.filter((id) => id !== action.fileId);
      if (tabs.length === 0) return { ...state, editor: null };
      const active =
        editor.active_file_id === action.fileId
          ? tabs[Math.min(Math.max(removedIdx, 0), tabs.length - 1)]
          : editor.active_file_id;
      return { ...state, editor: { ...editor, tabs, active_file_id: active } };
    }
    case 'set_active_file': {
      const editor = state.editor;
      if (!editor || !editor.tabs.includes(action.fileId)) return state;
      return { ...state, editor: { ...editor, active_file_id: action.fileId } };
    }
    case 'clear_terminal':
      return action.sessionId
        ? {
            ...state,
            // 同时清理旧版本遗留的无归属终端行，避免它们无法清除且跨会话可见。
            terminal: (state.terminal ?? []).filter(
              (line) => Boolean(line.session_id) && line.session_id !== action.sessionId,
            ),
          }
        : { ...state, terminal: [] };
    case 'interrupt_session': {
      const now = nowIso();
      return {
        ...state,
        ...settleSessionEntities(state, now, {
          sessionId: action.sessionId,
          messageStatus: 'done',
          skipWaitingQuestions: true,
          settleTasksAndSteps: true,
          approvalReason: '运行已中断',
        }),
        sessions: state.sessions.map((s) =>
          s.id === action.sessionId ? { ...s, status: 'done', updated_at: now } : s,
        ),
      };
    }
    default:
      return state;
  }
}
