import { useCallback, type Dispatch } from 'react';
import type {
  Clarification,
  FileArtifact,
  FileVersion,
  Message,
  ProcessStep,
  Session,
  Task,
  ToolCall,
  WorkspaceState,
} from '../types';
import {
  RemoteError,
  forkSession as forkSessionRemote,
  isRemoteDataEnabled,
  isRemoteUnauthorized,
  markBackendDegraded,
  remoteAuthFailureMessage,
  remoteErrorMessage,
  remoteOperational,
  remoteRejectedTitle,
  type ForkSessionOptions,
} from '../remoteData';
import { nowIso, uid } from '../format';
import type { Action } from './reducer';

interface SessionForkOptions {
  stateRef: { current: WorkspaceState };
  dispatch: Dispatch<Action>;
  notifyRemoteFallback: (reason: string, options?: { title?: string; skipDegrade?: boolean }) => void;
}

const FORK_TITLE_SUFFIX = ' (副本)';
const MAX_SESSION_TITLE_CHARS = 200;

function forkTitle(sourceTitle: string): string {
  const chars = Array.from(sourceTitle.trim());
  const budget = Math.max(0, MAX_SESSION_TITLE_CHARS - FORK_TITLE_SUFFIX.length);
  const base = chars.slice(0, budget).join('').trimEnd() || '新的协作会话';
  return `${base}${FORK_TITLE_SUFFIX}`;
}

/** 分叉归一化：在途消息 / 提问 / 工具 / 任务 / 步骤状态与后端 `fork_session` 保持一致。 */
function normalizeForkMessageStatus(status: Message['status']): Message['status'] {
  return status === 'streaming' ? 'done' : status;
}

function normalizeForkQuestion(question: Clarification | undefined): Clarification | undefined {
  if (!question || question.status !== 'waiting') return question;
  return { ...question, status: 'skipped' };
}

function normalizeForkTool(tool: ToolCall): ToolCall {
  const next: ToolCall = { ...tool };
  // 审批记录不随会话复制，避免副本引用源会话审批。
  delete next.approval_id;
  if (next.status === 'running' || next.status === 'awaiting_approval') next.status = 'error';
  return next;
}

function normalizeForkTools(tools: ToolCall[] | undefined): ToolCall[] | undefined {
  return tools?.map((tool) => normalizeForkTool(tool));
}

function normalizeForkSegments(segments: Message['segments']): Message['segments'] {
  return segments?.map((segment) =>
    segment.type === 'tool' && segment.tool
      ? { ...segment, tool: normalizeForkTool(segment.tool) }
      : segment,
  );
}

function normalizeForkProgressStatus<T extends 'pending' | 'in_progress' | 'done'>(
  status: T,
): T {
  return (status === 'in_progress' ? 'pending' : status) as T;
}

/**
 * 分叉会话动作：远端模式调用 `POST /api/sessions/{id}/fork`（成功后加入 sessions 并切换 active，
 * 业务拒绝直接抛错不回退 mock）；本地演示模式在本地复制会话及其消息 / 任务 / 文件 / 步骤。
 */
export function useSessionFork({ stateRef, dispatch, notifyRemoteFallback }: SessionForkOptions) {
  const forkSession = useCallback(
    async (sessionId: string, options?: ForkSessionOptions): Promise<Session> => {
      if (isRemoteDataEnabled() && remoteOperational()) {
        try {
          const created = await forkSessionRemote(sessionId, options);
          dispatch({ type: 'sync_session', session: created });
          dispatch({ type: 'set_active_session', id: created.id });
          return created;
        } catch (err) {
          if (isRemoteUnauthorized(err)) {
            notifyRemoteFallback(remoteAuthFailureMessage(err), {
              title: remoteRejectedTitle(401),
              skipDegrade: true,
            });
          } else {
            const status = err instanceof RemoteError ? err.status : undefined;
            // 429 / 503 / 4xx 属于业务拒绝：只抛错不回退 mock；网络错误与其它 5xx 才标记降级。
            if (status === undefined || (status >= 500 && status !== 503)) {
              const reason = remoteErrorMessage(err);
              markBackendDegraded(reason);
              notifyRemoteFallback(reason);
            }
          }
          throw err;
        }
      }

      const state = stateRef.current;
      const source = state.sessions.find((s) => s.id === sessionId);
      if (!source) throw new Error('会话不存在');
      if (options?.from_checkpoint_id) {
        throw new Error('仅远端模式支持从快照分叉会话');
      }
      const now = nowIso();
      const session: Session = {
        id: uid('ses'),
        project_id: source.project_id,
        title: forkTitle(source.title),
        status: 'idle',
        created_at: now,
        updated_at: now,
        origin: 'local',
      };
      const sourceMessages = state.messages
        .filter((m) => m.session_id === sessionId)
        .sort((a, b) => a.seq - b.seq);
      let selectedMessages = sourceMessages;
      if (options?.up_to_message_id) {
        const idx = sourceMessages.findIndex((m) => m.id === options.up_to_message_id);
        if (idx < 0) throw new Error('消息不属于源会话');
        selectedMessages = sourceMessages.slice(0, idx + 1);
      }
      const taskIdMap = new Map<string, string>();
      const tasks: Task[] = state.tasks
        .filter((t) => t.session_id === sessionId)
        .map((t) => {
          const id = uid('tsk');
          taskIdMap.set(t.id, id);
          return {
            ...t,
            id,
            session_id: session.id,
            status: normalizeForkProgressStatus(t.status),
            result: t.result,
            created_at: now,
            updated_at: now,
          };
        });
      const messageIdMap = new Map(selectedMessages.map((m) => [m.id, uid('msg')]));
      const messages: Message[] = selectedMessages.map((m) => ({
        id: messageIdMap.get(m.id)!,
        session_id: session.id,
        seq: m.seq,
        role: m.role,
        agent_id: m.agent_id,
        content: m.content,
        status: normalizeForkMessageStatus(m.status),
        kind: m.kind,
        task_ref: m.task_ref ? taskIdMap.get(m.task_ref) : undefined,
        run_ref: m.run_ref,
        question: normalizeForkQuestion(m.question),
        assignment: m.assignment,
        tools: normalizeForkTools(m.tools),
        segments: normalizeForkSegments(m.segments),
        parent_ref: m.parent_ref ? messageIdMap.get(m.parent_ref) : undefined,
        created_at: m.created_at,
      }));
      const fileIdMap = new Map<string, string>();
      const files: FileArtifact[] = state.files
        .filter((f) => f.session_id === sessionId)
        .map((f) => {
          const id = uid('fil');
          fileIdMap.set(f.id, id);
          return {
            ...f,
            id,
            session_id: session.id,
            task_id: f.task_id ? taskIdMap.get(f.task_id) : undefined,
            status: f.status === 'streaming' ? 'done' : f.status,
            created_at: now,
          };
        });
      const versions: FileVersion[] = (state.file_versions ?? [])
        .filter((v) => fileIdMap.has(v.file_id))
        .map((v) => {
          const fileId = fileIdMap.get(v.file_id)!;
          return {
            ...v,
            id: `filv_${fileId}_${v.version}`,
            file_id: fileId,
            session_id: session.id,
          };
        });
      const steps: ProcessStep[] = state.steps
        .filter((s) => s.session_id === sessionId)
        .map((s) => ({
          ...s,
          id: uid('stp'),
          session_id: session.id,
          status: normalizeForkProgressStatus(s.status),
          created_at: now,
          updated_at: now,
        }));
      dispatch({
        type: 'fork_local_session',
        session,
        messages,
        tasks,
        files,
        versions,
        steps,
      });
      return session;
    },
    [dispatch, notifyRemoteFallback, stateRef],
  );

  return { forkSession };
}
