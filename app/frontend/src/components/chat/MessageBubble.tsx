import { useEffect, useRef, useState } from 'react';
import {
  Check,
  CircleAlert,
  Copy,
  Loader2,
  RotateCcw,
  Sparkles,
} from 'lucide-react';
import Markdown from 'markdown-to-jsx';
import type { Message, ProcessStep, QuestionAnswer, ToolCall } from '@/lib/types';
import { AGENT_MAP, agentDisplayName } from '@/lib/agents';
import { copyText, formatTime } from '@/lib/format';
import { cn } from '@/lib/utils';
import { ActivityCard } from './ActivityCard';
import { AgentAvatar } from './AgentAvatar';
import { AssignmentCard } from './AssignmentCard';
import { ClarificationCard } from './ClarificationCard';
import { ToolCallList } from './ToolCallList';

interface MessageBubbleProps {
  message: Message;
  /** Process steps that belong to this message's run (for the activity card). */
  runSteps?: ProcessStep[];
  /** True while the run this activity card belongs to is the active one. */
  runActive?: boolean;
  /** Nested reply rendered under its parent message (indented timeline branch). */
  nested?: boolean;
  onOpenTask?: (taskId: string) => void;
  onResend?: (content: string) => void;
  /** Opens a tool-call detail tab in the code panel. */
  onOpenTool?: (messageId: string, tool: ToolCall) => void;
  /** Answer handler for `kind=question` cards. */
  onAnswerQuestion?: (messageId: string, answer: QuestionAnswer) => void;
}

/** Highlights `@调研` style mentions inside plain-text dispatch messages. */
function renderWithMentions(text: string) {
  // The capturing group makes split() return [plain, mention, plain, mention, ...].
  return text.split(/(@[^\s，。、；：,.;:]+)/g).map((part, i) =>
    i % 2 === 1 ? (
      <span
        key={i}
        className="rounded-md bg-brand-soft px-1 py-0.5 font-semibold text-brand"
      >
        {part}
      </span>
    ) : (
      <span key={i}>{part}</span>
    ),
  );
}

function useCopyState() {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<number | null>(null);
  useEffect(
    () => () => {
      if (timerRef.current) window.clearTimeout(timerRef.current);
    },
    [],
  );
  const copy = async (text: string) => {
    const ok = await copyText(text);
    if (!ok) return;
    setCopied(true);
    if (timerRef.current) window.clearTimeout(timerRef.current);
    timerRef.current = window.setTimeout(() => setCopied(false), 1600);
  };
  return { copied, copy };
}

/** Simulated backend wait: "正在思考 / 等待响应" placeholder shown before the first chunk arrives. */
function WaitingState({ label = '正在思考' }: { label?: string }) {
  return (
    <span
      className="inline-flex items-center gap-2 text-[13px] text-ink-muted"
      data-testid="waiting-state"
    >
      <Loader2 className="h-3.5 w-3.5 animate-spin text-run" aria-hidden />
      {label}
      <span className="inline-flex gap-0.5" aria-hidden>
        <span className="h-1 w-1 animate-bounce rounded-full bg-ink-muted [animation-delay:-0.3s]" />
        <span className="h-1 w-1 animate-bounce rounded-full bg-ink-muted [animation-delay:-0.15s]" />
        <span className="h-1 w-1 animate-bounce rounded-full bg-ink-muted" />
      </span>
    </span>
  );
}

/** Renders one timeline entry: user request, agent reply, activity card, question, assignment, or summary. */
export function MessageBubble({
  message,
  runSteps = [],
  runActive = false,
  nested = false,
  onOpenTask,
  onResend,
  onOpenTool,
  onAnswerQuestion,
}: MessageBubbleProps) {
  const isUser = message.role === 'user';
  const agent = message.agent_id ? AGENT_MAP[message.agent_id] : undefined;
  const streaming = message.status === 'streaming';
  const isSummary = message.kind === 'summary';
  const isActivity = message.kind === 'activity';
  const isDispatch = message.kind === 'dispatch';
  const isQuestion = message.kind === 'question';
  const isAssignment = message.kind === 'assignment';
  const tools = message.tools ?? [];
  const { copied, copy } = useCopyState();

  if (isUser) {
    return (
      <div className="animate-fade-up flex justify-end">
        <div className="group max-w-[86%] sm:max-w-[76%]">
          <div className="rounded-[16px] rounded-br-[6px] bg-ink px-4 py-3 text-[14px] leading-[1.75] text-white">
            <p className="whitespace-pre-wrap break-words">{message.content}</p>
          </div>
          <div className="mt-1 flex items-center justify-end gap-1.5 pr-1 text-[11.5px] text-ink-muted">
            <span className="inline-flex items-center gap-1 opacity-100 transition-opacity sm:opacity-0 sm:group-hover:opacity-100 sm:group-focus-within:opacity-100">
              <button
                type="button"
                onClick={() => void copy(message.content)}
                className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 transition-colors hover:bg-secondary hover:text-ink"
                aria-label="复制我的消息"
              >
                {copied ? <Check className="h-3 w-3 text-ok" aria-hidden /> : <Copy className="h-3 w-3" aria-hidden />}
                {copied ? '已复制' : '复制'}
              </button>
              {onResend && (
                <button
                  type="button"
                  onClick={() => onResend(message.content)}
                  className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 transition-colors hover:bg-secondary hover:text-ink"
                  aria-label="重新发送这条消息"
                >
                  <RotateCcw className="h-3 w-3" aria-hidden />
                  重新发送
                </button>
              )}
            </span>
            <span>
              你 · {formatTime(message.created_at)}
            </span>
          </div>
        </div>
      </div>
    );
  }

  if (message.role === 'system') {
    return (
      <div className="flex justify-center">
        <span className="rounded-full border border-line bg-surface px-3 py-1 text-[12px] text-ink-muted">
          {message.content}
        </span>
      </div>
    );
  }

  if (isActivity) {
    return (
      <div className="animate-fade-up flex gap-2.5">
        <AgentAvatar agentId={message.agent_id ?? 'lead'} size="lg" className="mt-0.5" />
        <div className="min-w-0 flex-1">
          <div className="mb-1.5 flex flex-wrap items-center gap-x-2 gap-y-1">
            <span className="text-[13px] font-bold text-ink">
              {agentDisplayName(message.agent_id ?? 'lead')}
            </span>
            <span className="text-[11.5px] text-ink-muted">
              {formatTime(message.created_at)}
            </span>
          </div>
          <ActivityCard steps={runSteps} running={runActive} />
        </div>
      </div>
    );
  }

  const bubbleClass = cn(
    'rounded-[16px] rounded-tl-[6px] border px-4 py-3 text-[14px] leading-[1.75] text-ink',
    isSummary
      ? 'border-brand/20 bg-brand-soft/60'
      : isAssignment
        ? 'border-transparent bg-transparent p-0'
        : 'border-line bg-surface',
  );

  return (
    <div className={cn('animate-fade-up flex gap-2.5', nested && 'ml-7')} data-nested={nested || undefined}>
      {message.agent_id && <AgentAvatar agentId={message.agent_id} size="lg" className="mt-0.5" />}
      <div className="min-w-0 flex-1">
        <div className="mb-1.5 flex flex-wrap items-center gap-x-2 gap-y-1">
          <span className="text-[13px] font-bold text-ink">
            {agent?.personName ? (
              <>
                {agent.name}
                <span className="ml-1 font-medium text-ink-muted">{agent.personName}</span>
              </>
            ) : (
              agent?.name ?? 'Agent'
            )}
          </span>
          <span className="rounded-full bg-secondary px-1.5 py-0.5 text-[10.5px] font-semibold text-ink-muted">
            {agent?.role ?? 'Assistant'}
          </span>
          {isSummary && (
            <span className="inline-flex items-center gap-1 rounded-full bg-brand-soft px-1.5 py-0.5 text-[10.5px] font-semibold text-brand">
              <Sparkles className="h-3 w-3" aria-hidden />
              汇总
            </span>
          )}
          {isQuestion && (
            <span className="inline-flex items-center gap-1 rounded-full bg-brand-soft px-1.5 py-0.5 text-[10.5px] font-semibold text-brand">
              工作流程
            </span>
          )}
          {isAssignment && (
            <span className="rounded-full bg-brand-soft px-1.5 py-0.5 text-[10.5px] font-semibold text-brand">
              任务指派
            </span>
          )}
          {nested && (
            <span className="rounded-full bg-secondary px-1.5 py-0.5 text-[10.5px] font-medium text-ink-muted">
              子任务回复
            </span>
          )}
          <span className="text-[11.5px] text-ink-muted">{formatTime(message.created_at)}</span>
          {streaming && (
            <span className="inline-flex items-center gap-1 text-[11.5px] font-medium text-run">
              <Loader2 className="h-3 w-3 animate-spin" aria-hidden />
              {tools.some((t) => t.status === 'running') ? '调用工具中' : '输出中'}
            </span>
          )}
          {message.status === 'error' && (
            <span className="inline-flex items-center gap-1 text-[11.5px] font-medium text-destructive">
              <CircleAlert className="h-3 w-3" aria-hidden />
              输出中断
            </span>
          )}
          {message.status === 'done' && !streaming && (
            <span className="inline-flex items-center gap-1 text-[11.5px] text-ok">
              <Check className="h-3 w-3" aria-hidden />
              已完成
            </span>
          )}
        </div>

        <div className={bubbleClass}>
          {isAssignment && message.assignment ? (
            <AssignmentCard assignment={message.assignment} onOpenTask={onOpenTask} />
          ) : (
            <>
              <div className="prose-chat break-words">
                {isDispatch ? (
                  message.content ? (
                    <p className="whitespace-pre-wrap break-words">{renderWithMentions(message.content)}</p>
                  ) : (
                    <WaitingState />
                  )
                ) : message.content ? (
                  <Markdown
                    options={{
                      forceBlock: true,
                      overrides: {
                        p: { component: 'p', props: { className: 'whitespace-pre-wrap break-words [&:not(:first-child)]:mt-2' } },
                        ol: { component: 'ol', props: { className: 'my-2 list-decimal space-y-1 pl-5' } },
                        ul: { component: 'ul', props: { className: 'my-2 list-disc space-y-1 pl-5' } },
                        li: { component: 'li', props: { className: 'leading-[1.7]' } },
                        strong: { component: 'strong', props: { className: 'font-semibold text-ink' } },
                        code: { component: 'code', props: { className: 'rounded bg-secondary px-1 py-0.5 font-mono-num text-[12.5px]' } },
                        a: { component: 'a', props: { className: 'text-brand underline underline-offset-2' } },
                      },
                    }}
                  >
                    {message.content}
                  </Markdown>
                ) : isQuestion ? null : (
                  <WaitingState
                    label={tools.some((t) => t.status === 'running') ? '调用工具中，等待返回' : '正在思考'}
                  />
                )}
                {streaming && message.content && <span className="stream-caret" aria-hidden />}
              </div>

              {tools.length > 0 && (
                <ToolCallList tools={tools} messageId={message.id} onOpenTool={onOpenTool} />
              )}

              {isQuestion && message.question && (
                <div className="mt-3">
                  <ClarificationCard
                    question={message.question}
                    onAnswer={(a) => onAnswerQuestion?.(message.id, a)}
                  />
                </div>
              )}
              {isQuestion && message.question?.status === 'waiting' && (
                <div className="mt-2 flex items-center gap-1.5 text-[12px] font-medium text-brand">
                  <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden />
                  Mike 正在等待回答
                </div>
              )}

              <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
                {message.task_ref && !streaming && onOpenTask && (
                  <button
                    type="button"
                    onClick={() => message.task_ref && onOpenTask(message.task_ref)}
                    className="inline-flex h-7 items-center rounded-full border border-line bg-surface px-2.5 text-[12px] font-medium text-ink-muted transition-colors hover:border-ink/20 hover:text-ink"
                  >
                    查看关联任务 →
                  </button>
                )}
                {!streaming && message.content && (
                  <button
                    type="button"
                    onClick={() => void copy(message.content)}
                    className="inline-flex h-7 items-center gap-1 rounded-full border border-line bg-surface px-2.5 text-[12px] font-medium text-ink-muted transition-colors hover:border-ink/20 hover:text-ink"
                    aria-label="复制这条回复"
                  >
                    {copied ? (
                      <Check className="h-3 w-3 text-ok" aria-hidden />
                    ) : (
                      <Copy className="h-3 w-3" aria-hidden />
                    )}
                    {copied ? '已复制' : '复制'}
                  </button>
                )}
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
