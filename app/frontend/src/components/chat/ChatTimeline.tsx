import { useEffect, useMemo, useRef } from 'react';
import type { Message, ProcessStep, QuestionAnswer, ToolCall } from '@/lib/types';
import { runKeyOfStep } from '@/lib/demoEngine';
import { MessageBubble } from './MessageBubble';

interface ChatTimelineProps {
  messages: Message[];
  /** All process steps of the session, grouped by run for the activity cards. */
  steps?: ProcessStep[];
  /** Run key of the most recent run, used to show live progress on its activity card. */
  activeRunKey?: string | null;
  running?: boolean;
  onOpenTask?: (taskId: string) => void;
  onResend?: (content: string) => void;
  /** Opens a tool-call detail tab in the code panel. */
  onOpenTool?: (messageId: string, tool: ToolCall) => void;
  onAnswerQuestion?: (messageId: string, answer: QuestionAnswer) => void;
}

/** Scrolling transcript of the session; sticks to the bottom while new content streams in. */
export function ChatTimeline({
  messages,
  steps = [],
  activeRunKey = null,
  running = false,
  onOpenTask,
  onResend,
  onOpenTool,
  onAnswerQuestion,
}: ChatTimelineProps) {
  const endRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const stickRef = useRef(true);

  const stepsByRun = useMemo(() => {
    const map = new Map<string, ProcessStep[]>();
    for (const step of steps) {
      const key = runKeyOfStep(step);
      const group = map.get(key);
      if (group) group.push(step);
      else map.set(key, [step]);
    }
    for (const group of map.values()) group.sort((a, b) => a.seq - b.seq);
    return map;
  }, [steps]);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const onScroll = () => {
      const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
      stickRef.current = distance < 96;
    };
    el.addEventListener('scroll', onScroll, { passive: true });
    return () => el.removeEventListener('scroll', onScroll);
  }, []);

  useEffect(() => {
    if (!stickRef.current) return;
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [messages, steps]);

  if (messages.length === 0) {
    return (
      <div className="flex h-full min-h-[240px] flex-col items-center justify-center px-6 text-center">
        <div className="flex h-12 w-12 items-center justify-center rounded-2xl border border-line bg-surface">
          <svg viewBox="0 0 24 24" className="h-5 w-5 text-ink-muted" aria-hidden>
            <path
              d="M4 6.5A2.5 2.5 0 016.5 4h11A2.5 2.5 0 0120 6.5v7a2.5 2.5 0 01-2.5 2.5H10l-4.2 3.2A.5.5 0 015 18.8V16H6.5A2.5 2.5 0 014 13.5v-7z"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.5"
              strokeLinejoin="round"
            />
          </svg>
        </div>
        <p className="mt-3 text-[14px] font-semibold text-ink">还没有对话</p>
        <p className="mt-1 max-w-[320px] text-[12.5px] leading-relaxed text-ink-muted">
          在下方输入你的需求，主控 Agent 会拆解任务并分派给子 Agent 协作完成。
        </p>
      </div>
    );
  }

  return (
    <div
      ref={scrollRef}
      className="scroll-thin h-full overflow-y-auto px-4 py-5 sm:px-6"
      aria-live="polite"
      aria-label="会话消息时间线"
    >
      <div className="mx-auto flex w-full max-w-[760px] flex-col gap-5">
        {messages.map((m) => (
          <MessageBubble
            key={m.id}
            message={m}
            runSteps={m.run_ref ? stepsByRun.get(m.run_ref) ?? [] : []}
            runActive={running && !!m.run_ref && m.run_ref === activeRunKey}
            nested={!!m.parent_ref && messages.some((p) => p.id === m.parent_ref)}
            onOpenTask={onOpenTask}
            onResend={onResend}
            onOpenTool={onOpenTool}
            onAnswerQuestion={onAnswerQuestion}
          />
        ))}
        <div ref={endRef} aria-hidden />
      </div>
    </div>
  );
}
