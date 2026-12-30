import { useCallback, type Dispatch } from 'react';
import type {
  FileArtifact,
  FileVersion,
  Message,
  ProcessStep,
  Session,
  Task,
  WorkspaceState,
} from '../types';
import {
  forkSession as forkSessionRemote,
  isRemoteDataEnabled,
  remoteOperational,
  type ForkSessionOptions,
} from '../remoteData';
import { nowIso, uid } from '../format';
import { compareSeqAsc } from '../sort';
import { capFileVersions } from './fileVersions';
import { makeLocalFileVersion, nextLocalFileVersion } from './helpers';
import { cloneForkMessage, normalizeForkProgressStatus } from './forkNormalize';
import type { Action } from './reducer';
import { handleRemoteFailure } from './remoteFailure';

interface SessionForkOptions {
  stateRef: { current: WorkspaceState };
  dispatch: Dispatch<Action>;
  notifyRemoteFallback: (reason: string, options?: { title?: string; skipDegrade?: boolean }) => void;
}

const FORK_TITLE_SUFFIX = ' (副本)';
const MAX_SESSION_TITLE_CHARS = 200;

/**
 * 副本运行 id 映射：保留 `tsk_<runId>_<n>` / `stp_<runId>_<key>` 约定，
 * 仅为每组旧运行分配新的 runId，确保与续跑（`tsk_${latestRunKey}_`）匹配且不与源会话 id 冲突。
 */
function parseTaskRun(id: string): { runId: string; suffix: string } | null {
  const match = /^tsk_(.+)_(\d+)$/.exec(id);
  return match ? { runId: match[1]!, suffix: match[2]! } : null;
}

function parseStepRun(id: string): { runId: string; key: string } | null {
  const match = /^stp_(.+)_([^_]+)$/.exec(id);
  return match ? { runId: match[1]!, key: match[2]! } : null;
}

function forkTitle(sourceTitle: string): string {
  const chars = Array.from(sourceTitle.trim());
  const budget = Math.max(0, MAX_SESSION_TITLE_CHARS - FORK_TITLE_SUFFIX.length);
  const base = chars.slice(0, budget).join('').trimEnd() || '新的协作会话';
  return `${base}${FORK_TITLE_SUFFIX}`;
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
          // 429 / 503 / 4xx 属于业务拒绝：只抛错不回退 mock；401 走鉴权提示；网络错误与其它 5xx 标记降级。
          handleRemoteFailure(err, notifyRemoteFallback);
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
        .sort(compareSeqAsc);
      let selectedMessages = sourceMessages;
      if (options?.up_to_message_id) {
        const idx = sourceMessages.findIndex((m) => m.id === options.up_to_message_id);
        if (idx < 0) throw new Error('消息不属于源会话');
        selectedMessages = sourceMessages.slice(0, idx + 1);
      }
      const forkRunIds = new Map<string, string>();
      const mapForkRunId = (oldRunId: string): string => {
        let mapped = forkRunIds.get(oldRunId);
        if (!mapped) {
          mapped = uid('run');
          forkRunIds.set(oldRunId, mapped);
        }
        return mapped;
      };
      const taskFallbackIndex = new Map<string, number>();
      const taskIdMap = new Map<string, string>();
      const tasks: Task[] = state.tasks
        .filter((t) => t.session_id === sessionId)
        .map((t) => {
          const parsed = parseTaskRun(t.id);
          let runId: string;
          let suffix: string;
          if (parsed) {
            runId = parsed.runId;
            suffix = parsed.suffix;
          } else {
            runId = t.id.startsWith('tsk_') ? t.id.slice(4) : t.id;
            suffix = String((taskFallbackIndex.get(runId) ?? 0) + 1);
            taskFallbackIndex.set(runId, Number(suffix));
          }
          const id = `tsk_${mapForkRunId(runId)}_${suffix}`;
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
      const messages: Message[] = selectedMessages.map((m) =>
        cloneForkMessage(m, {
          id: messageIdMap.get(m.id)!,
          sessionId: session.id,
          taskIdMap,
          messageIdMap,
        }),
      );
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
      // 与后端一致：为每个副本文件追加一条 `fork` 初始版本记录，便于后续 diff / 回滚；
      // 追加后按本地版本上限裁剪，避免副本文件版本数超过 MAX_LOCAL_FILE_VERSIONS。
      let cappedVersions = versions;
      for (const file of files) {
        const versionsForFile = cappedVersions.filter((v) => v.file_id === file.id);
        const forkVersion = makeLocalFileVersion(
          file,
          nextLocalFileVersion(versionsForFile, file.id),
          file.content,
          file.size_bytes,
          'fork',
          '分叉创建初始版本',
        );
        cappedVersions = capFileVersions([...cappedVersions, forkVersion], file.id);
      }
      const stepFallbackKey = new Map<string, number>();
      const steps: ProcessStep[] = state.steps
        .filter((s) => s.session_id === sessionId)
        .map((s) => {
          const parsed = parseStepRun(s.id);
          let runId: string;
          let key: string;
          if (parsed) {
            runId = parsed.runId;
            key = parsed.key;
          } else {
            runId = s.id.startsWith('stp_') ? s.id.slice(4) : s.id;
            const nextIndex = (stepFallbackKey.get(runId) ?? 0) + 1;
            stepFallbackKey.set(runId, nextIndex);
            key = s.key ?? `step${nextIndex}`;
          }
          return {
            ...s,
            id: `stp_${mapForkRunId(runId)}_${key}`,
            session_id: session.id,
            status: normalizeForkProgressStatus(s.status),
            created_at: now,
            updated_at: now,
          };
        });
      dispatch({
        type: 'fork_local_session',
        session,
        messages,
        tasks,
        files,
        versions: cappedVersions,
        steps,
      });
      return session;
    },
    [dispatch, notifyRemoteFallback, stateRef],
  );

  return { forkSession };
}
