import { useEffect, useRef } from 'react';
import type { Dispatch, SetStateAction } from 'react';
import type { AgUiSource } from '@/lib/aguiClient';
import { attachAgUiSession } from '@/lib/aguiClient';
import {
  classifyRemoteStatus,
  remoteErrorStatusOf,
  remoteRejectionNotice,
} from '@/lib/remoteErrorPolicy';
import { toast } from '@/components/ui/sonner';
import type { EngineEvent, Message } from '@/lib/types';

const MAX_ATTACH_ATTEMPTS = 5;

export interface RunSignal {
  cancelled: boolean;
  id: number;
}

interface UseReattachRunOptions {
  sessionId: string;
  sessionStatus: string | undefined;
  sessionRecordId: string | undefined;
  locationSearch: string;
  signalRef: { current: RunSignal | null };
  runIdRef: { current: number };
  pendingLocalRunRef: { current: boolean };
  messagesRef: { current: Message[] };
  initialRefreshRef: { current: Promise<boolean> | null };
  setActiveRunSessionId: Dispatch<SetStateAction<string | null>>;
  clearActiveRunSession: (targetSessionId: string) => void;
  actualSourceFor: (targetSessionId: string) => AgUiSource;
  rememberSource: (targetSessionId: string, source: AgUiSource) => void;
  setActiveRunMode: (mode: 'remote' | 'mock' | null) => void;
  applyEngineEvent: (
    event: EngineEvent,
    options?: { silent?: boolean; source?: AgUiSource },
  ) => void;
  refreshSession: (sessionId: string) => Promise<boolean>;
  interruptSession: (sessionId: string) => void;
  notifyRemoteFallback: (reason: string, options?: { title?: string; skipDegrade?: boolean }) => void;
}

/**
 * 远端重连循环：会话仍处于 running 且数据源为 remote 时，等待首次刷新完成后
 * 挂载到后端运行流，按游标增量重放并在断线 / 流提前结束时指数退避重连。
 */
export function useReattachRun({
  sessionId,
  sessionStatus,
  sessionRecordId,
  locationSearch,
  signalRef,
  runIdRef,
  pendingLocalRunRef,
  messagesRef,
  initialRefreshRef,
  setActiveRunSessionId,
  clearActiveRunSession,
  actualSourceFor,
  rememberSource,
  setActiveRunMode,
  applyEngineEvent,
  refreshSession,
  interruptSession,
  notifyRemoteFallback,
}: UseReattachRunOptions) {
  const reattachTokenRef = useRef(0);
  const reattachNextTokenRef = useRef(0);

  // Remote refresh / revisit: reattach to the still-running backend loop instead of interrupting it.
  useEffect(() => {
    if (sessionStatus !== 'running' || sessionRecordId !== sessionId) return;
    if (signalRef.current || reattachTokenRef.current !== 0 || pendingLocalRunRef.current) return;
    if (actualSourceFor(sessionId) !== 'remote') return;
    const isNew = new URLSearchParams(locationSearch).get('new') === '1';
    if (isNew) return;

    const token = (reattachNextTokenRef.current += 1);
    reattachTokenRef.current = token;
    runIdRef.current += 1;
    const signal: RunSignal = { cancelled: false, id: runIdRef.current };
    signalRef.current = signal;
    setActiveRunSessionId(sessionId);
    // 重连走远端流式接口，本轮实际数据源固定为 remote。
    rememberSource(sessionId, 'remote');
    setActiveRunMode('remote');
    let disposed = false;
    let retryCancel: (() => void) | null = null;
    const owns = () => reattachTokenRef.current === token;
    const active = () => !disposed && !signal.cancelled && owns();
    const release = () => {
      if (signalRef.current === signal) {
        signalRef.current = null;
        clearActiveRunSession(sessionId);
      }
      if (owns()) reattachTokenRef.current = 0;
    };
    const waitRetry = (ms: number) =>
      new Promise<void>((resolve) => {
        const timer = window.setTimeout(() => {
          retryCancel = null;
          resolve();
        }, ms);
        retryCancel = () => {
          window.clearTimeout(timer);
          retryCancel = null;
          resolve();
        };
      });

    void (async () => {
      await (initialRefreshRef.current ?? Promise.resolve()).catch(() => undefined);
      let attempt = 0;
      let warned = false;
      let cursor: { index: number; runId: string } | undefined;
      while (active()) {
        let replaying = true;
        const sessionMessages = messagesRef.current.filter((m) => m.session_id === sessionId);
        try {
          const result = await attachAgUiSession({
            sessionId,
            existingMessageCount: sessionMessages.length,
            existingMessages: sessionMessages,
            after: cursor?.index,
            afterRunId: cursor?.runId,
            emit: (event) => {
              if (event.type === 'stream_cursor') {
                // 只有游标真正前进或切换到新 run 才算连接取得进展，避免每次重放从头游标导致无限重连。
                const advanced =
                  !cursor || event.index > cursor.index || event.run_id !== cursor.runId;
                cursor = { index: event.index, runId: event.run_id };
                if (advanced) {
                  attempt = 0;
                  warned = false;
                }
                return;
              }
              if (event.type === 'replay_complete') {
                replaying = false;
                return;
              }
              // 仅实时事件代表连接持续恢复；重放阶段的重复事件不重置退避计数。
              if (!replaying) {
                attempt = 0;
                warned = false;
              }
              applyEngineEvent(event, { silent: replaying, source: 'remote' });
            },
            signal,
          });
          if (!active()) return;
          if (result === 'finished') return;
          if (result === 'inactive') {
            const refreshed = await refreshSession(sessionId);
            if (!active()) return;
            if (refreshed) {
              interruptSession(sessionId);
              return;
            }
          } else if (result === 'replayed') {
            // 重放阶段结束不代表运行完成：继续重连；下一次 attach 若返回 204 会刷新会话并按快照收尾。
          } else if (!warned) {
            warned = true;
            toast('输出连接中断，正在重连…');
          }
        } catch (err) {
          if (!active()) return;
          const status = remoteErrorStatusOf(err);
          if (status === 404) {
            const refreshed = await refreshSession(sessionId);
            if (!active()) return;
            if (refreshed) {
              interruptSession(sessionId);
              return;
            }
          } else if (classifyRemoteStatus(status) !== 'degrade') {
            // 401 / 429 / 503 与其它 4xx 统一归类为 auth / business：停止重试并提示，不进入降级重连。
            const notice = remoteRejectionNotice(status!);
            if (notice.kind === 'auth') {
              notifyRemoteFallback(notice.description, {
                title: notice.title,
                skipDegrade: true,
              });
            } else {
              toast(notice.title, { description: notice.description });
            }
            applyEngineEvent({ type: 'error', message: notice.description, session_id: sessionId });
            return;
          } else if (!warned) {
            warned = true;
            toast('输出连接中断，正在重连…', {
              description: err instanceof Error ? err.message : String(err),
            });
          }
        }
        attempt += 1;
        if (attempt >= MAX_ATTACH_ATTEMPTS) {
          toast('输出连接中断，已停止自动重连', {
            description: '请刷新页面或重新发送消息以恢复。',
          });
          applyEngineEvent({
            type: 'error',
            message: '输出连接中断，已停止自动重连',
            session_id: sessionId,
          });
          return;
        }
        const delay = Math.min(400 * 2 ** Math.min(attempt - 1, 4), 4000);
        await waitRetry(delay);
      }
    })().finally(release);

    return () => {
      disposed = true;
      signal.cancelled = true;
      retryCancel?.();
      release();
    };
  }, [
    sessionRecordId,
    sessionStatus,
    sessionId,
    locationSearch,
    signalRef,
    runIdRef,
    pendingLocalRunRef,
    messagesRef,
    initialRefreshRef,
    setActiveRunSessionId,
    clearActiveRunSession,
    actualSourceFor,
    rememberSource,
    setActiveRunMode,
    applyEngineEvent,
    refreshSession,
    interruptSession,
    notifyRemoteFallback,
  ]);
}
