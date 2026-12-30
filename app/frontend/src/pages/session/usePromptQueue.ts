import { useEffect, useRef, useState } from 'react';
import type { AttachmentMeta, QueuedMessage } from '@/lib/types';
import { toast } from '@/components/ui/sonner';

/** 连续出队之间的轻微节流，避免同一 tick 内同时启动多个运行；节流结束后会重新检查并继续排空。 */
export const PROMPT_QUEUE_DRAIN_INTERVAL_MS = 50;

export interface SendPromptOptions {
  /** 真正启动本轮运行（用户消息写入 + 发起运行）时回调；用于队列出队等延迟确认动作。 */
  onLaunch?: () => void;
}

export interface UsePromptQueueOptions {
  sessionId: string;
  running: boolean;
  queued: QueuedMessage[];
  waitingQuestion: unknown;
  sendPrompt: (raw: string, attachments?: AttachmentMeta[], options?: SendPromptOptions) => boolean;
  removeQueued: (id: string) => void;
}

/**
 * 会话排队消息的自动发送：当前运行结束且没有待回答问题后逐条启动；
 * 仅在消息真正启动（sendPrompt 的 onLaunch）时出队，取消 / 切换会话 / 停止不会丢失队列消息。
 */
export function usePromptQueue({
  sessionId,
  running,
  queued,
  waitingQuestion,
  sendPrompt,
  removeQueued,
}: UsePromptQueueOptions) {
  const drainingRef = useRef(false);
  const drainingTimerRef = useRef<number | null>(null);
  // 节流结束后触发一次重检：即使运行在节流窗口内已结束 / 被取消也能继续排空剩余队列。
  const [drainTick, setDrainTick] = useState(0);

  // 切换会话 / 卸载时清理排空节流定时器，避免旧会话回调影响新会话。
  useEffect(
    () => () => {
      if (drainingTimerRef.current !== null) {
        window.clearTimeout(drainingTimerRef.current);
        drainingTimerRef.current = null;
      }
      drainingRef.current = false;
    },
    [sessionId],
  );

  useEffect(() => {
    if (running || drainingRef.current) return;
    const next = queued[0];
    if (!next || waitingQuestion) return;
    drainingRef.current = true;
    const started = sendPrompt(next.content, next.attachments, {
      // 真正启动时才出队：期间切走会话 / 停止运行不会提前丢失队列消息。
      onLaunch: () => removeQueued(next.id),
    });
    if (started) {
      drainingTimerRef.current = window.setTimeout(() => {
        drainingTimerRef.current = null;
        drainingRef.current = false;
        setDrainTick((tick) => tick + 1);
      }, PROMPT_QUEUE_DRAIN_INTERVAL_MS);
    } else {
      // 启动失败时保留队列（不调用 removeQueued），等待会话恢复后重试并提示用户。
      drainingRef.current = false;
      toast('队列消息发送失败', {
        description: '会话尚未就绪或已被删除，消息已保留在队列中。',
      });
    }
  }, [running, queued, waitingQuestion, removeQueued, sendPrompt, drainTick]);
}
