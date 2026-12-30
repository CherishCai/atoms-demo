import { useCallback, useState } from 'react';
import type { NavigateFunction } from 'react-router-dom';
import type { Session } from '@/lib/types';
import { confirmEditorLeave } from '@/lib/editorLeaveGuard';
import { toast } from '@/components/ui/sonner';

interface UseSessionForkActionsOptions {
  sessionId: string;
  navigate: NavigateFunction;
  forkSession: (
    sessionId: string,
    options?: { up_to_message_id?: string; from_checkpoint_id?: string },
  ) => Promise<Session>;
  /** 从快照抽屉发起分叉并成功跳转后回调（用于关闭抽屉）。 */
  closeCheckpoint: () => void;
}

/** 会话分叉动作：普通分叉与从快照分叉，成功后跳转到副本会话。 */
export function useSessionForkActions({
  sessionId,
  navigate,
  forkSession,
  closeCheckpoint,
}: UseSessionForkActionsOptions) {
  const [forking, setForking] = useState(false);

  const handleFork = useCallback(async () => {
    if (forking) return;
    if (!confirmEditorLeave()) return;
    setForking(true);
    try {
      const forked = await forkSession(sessionId);
      toast('会话已分叉', { description: forked.title });
      navigate(`/sessions/${forked.id}`);
    } catch (err) {
      toast('分叉会话失败', {
        description: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setForking(false);
    }
  }, [forking, forkSession, sessionId, navigate]);

  const handleForkFromCheckpoint = useCallback(
    async (srcSessionId: string, checkpointId: string) => {
      // 草稿保护已在 CheckpointDrawer 触发分叉前确认。
      const forked = await forkSession(srcSessionId, { from_checkpoint_id: checkpointId });
      closeCheckpoint();
      toast('已从快照分叉会话', { description: forked.title });
      navigate(`/sessions/${forked.id}`);
    },
    [closeCheckpoint, forkSession, navigate],
  );

  return { forking, handleFork, handleForkFromCheckpoint };
}
