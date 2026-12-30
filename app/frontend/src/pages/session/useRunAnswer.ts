import { useCallback, useRef } from 'react';
import type { Clarification, QuestionAnswer } from '@/lib/types';
import { answerQuestion } from '@/lib/remoteData';
import { toast } from '@/components/ui/sonner';

/** 提问等待所属的运行标识（与 useSessionRun 的 RunSignal 兼容）。 */
export interface RunAnswerOwner {
  cancelled: boolean;
  id: number;
}

interface PendingAnswer {
  question: Clarification;
  resolve: (answer: QuestionAnswer) => void;
  owner?: RunAnswerOwner;
}

interface UseRunAnswerOptions {
  sessionId: string;
  actualSourceFor: (sessionId: string) => 'remote' | 'mock';
}

/**
 * 会话运行中的提问作答管理：本地 / mock 运行通过 `requestAnswer` 挂起等待并 resolve，
 * 远端运行通过 `POST /api/questions/{id}/answer` 提交；结束 / 停止时按运行归属安全释放。
 */
export function useRunAnswer({ sessionId, actualSourceFor }: UseRunAnswerOptions) {
  const answerRef = useRef<PendingAnswer | null>(null);

  /** 为一轮运行挂起提问等待；同一时刻仅保留最新一轮的等待。 */
  const requestAnswer = useCallback(
    (question: Clarification, owner?: RunAnswerOwner): Promise<QuestionAnswer> =>
      new Promise<QuestionAnswer>((resolve) => {
        answerRef.current = { question, resolve, owner };
      }),
    [],
  );

  /** 仅释放属于指定运行的挂起提问（运行结束 / 被新一轮取代时使用）。 */
  const releaseAnswerForOwner = useCallback((owner: RunAnswerOwner) => {
    const pending = answerRef.current;
    if (!pending || pending.owner !== owner) return;
    answerRef.current = null;
    pending.resolve({ skip: true });
  }, []);

  /** 停止会话时释放挂起提问：未绑定归属或归属为被停止运行的等待一并跳过。 */
  const releaseAnswerForStop = useCallback((owner: RunAnswerOwner | null) => {
    const pending = answerRef.current;
    if (!pending) return;
    if (pending.owner !== undefined && pending.owner !== owner) return;
    answerRef.current = null;
    pending.resolve({ skip: true });
  }, []);

  /** 卸载 / 切换会话时释放任意挂起提问。 */
  const releaseAnyAnswer = useCallback(() => {
    const pending = answerRef.current;
    if (!pending) return;
    answerRef.current = null;
    pending.resolve({ skip: true });
  }, []);

  /** 处理用户作答：远端模式提交接口，本地 / mock 运行解析挂起等待。 */
  const handleAnswerQuestion = useCallback(
    (messageId: string, answer: QuestionAnswer) => {
      // 按本轮实际数据源判断：远端端点配置存在但本轮已回退 mock 时，提问由本地 answerRef 持有。
      if (actualSourceFor(sessionId) === 'remote') {
        // 远端模式由后端持有等待中的提问：提交回答后等待 question_update 事件同步状态；
        // 倒计时到点由后端定时器自动按默认选项继续，这里不重复提交 expired。
        if (answer.expired) return;
        void answerQuestion(messageId, answer).catch((err) => {
          toast('提交回答失败', {
            description: err instanceof Error ? err.message : String(err),
          });
        });
        return;
      }
      const pending = answerRef.current;
      if (!pending) return;
      answerRef.current = null;
      pending.resolve(answer);
    },
    [actualSourceFor, sessionId],
  );

  return {
    requestAnswer,
    releaseAnswerForOwner,
    releaseAnswerForStop,
    releaseAnyAnswer,
    handleAnswerQuestion,
  };
}
