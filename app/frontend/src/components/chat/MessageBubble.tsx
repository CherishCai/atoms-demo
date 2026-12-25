import { memo, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import {
  Check,
  ChevronDown,
  ChevronRight,
  CircleAlert,
  Copy,
  Loader2,
  RotateCcw,
  Sparkles,
} from 'lucide-react';
import Markdown from 'markdown-to-jsx';
import type { Message, MessageSegment, ProcessStep, QuestionAnswer, ToolCall } from '@/lib/types';
import { AGENT_MAP, agentDisplayName } from '@/lib/agents';
import { resolveMessageSegments } from '@/lib/messageSegments';
import { copyText, formatTime } from '@/lib/format';
import { languageLabel, TOKEN_COLORS, tokenizeLine } from '@/lib/highlight';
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

/** Collapsible thinking block; auto-collapses once the model moves on to a message or tool. */
function ThinkingBlock({ content, active }: { content: string; active: boolean }) {
  const [open, setOpen] = useState(active);
  const prevActiveRef = useRef(active);
  useEffect(() => {
    if (prevActiveRef.current && !active) setOpen(false);
    prevActiveRef.current = active;
  }, [active]);
  const preview = content.trim().replace(/\s+/g, ' ').slice(0, 56);
  return (
    <div className="mt-2 first:mt-0" data-testid="thinking-block" data-active={active || undefined}>
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        className="inline-flex max-w-full items-center gap-1 rounded-md px-1 py-0.5 text-[12px] font-medium text-ink-muted transition-colors hover:bg-secondary hover:text-ink"
      >
        {active ? (
          <Loader2 className="h-3 w-3 shrink-0 animate-spin text-run" aria-hidden />
        ) : open ? (
          <ChevronDown className="h-3.5 w-3.5 shrink-0" aria-hidden />
        ) : (
          <ChevronRight className="h-3.5 w-3.5 shrink-0" aria-hidden />
        )}
        <span>{active ? '正在思考' : '思考过程'}</span>
        {!open && preview && (
          <span className="truncate text-[11.5px] text-ink-muted/80">
            {preview}
            {content.trim().length > preview.length ? '…' : ''}
          </span>
        )}
      </button>
      {open && (
        <div
          data-testid="thinking-content"
          className="mt-1.5 whitespace-pre-wrap break-words rounded-[10px] border border-line bg-canvas px-3 py-2 text-[12.5px] leading-[1.7] text-ink-muted"
        >
          {content}
        </div>
      )}
    </div>
  );
}

const LANGUAGE_ALIASES: Record<string, string> = {
  ts: 'typescript',
  tsx: 'typescript',
  js: 'javascript',
  jsx: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  rs: 'rust',
  py: 'python',
  sh: 'shell',
  bash: 'shell',
  zsh: 'shell',
  shellscript: 'shell',
  yml: 'yaml',
  md: 'markdown',
  htm: 'html',
  xml: 'html',
  svg: 'html',
  jsonc: 'json',
  json5: 'json',
};

function normalizeLanguage(raw?: string): string {
  const lang = (raw ?? '').trim().toLowerCase();
  if (!lang) return 'text';
  return LANGUAGE_ALIASES[lang] ?? lang;
}

function collectText(node: ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(collectText).join('');
  if (node && typeof node === 'object' && 'props' in node) {
    const props = (node as { props?: { children?: ReactNode } }).props;
    return collectText(props?.children);
  }
  return '';
}

function findLanguage(node: ReactNode): string {
  if (Array.isArray(node)) {
    for (const child of node) {
      const lang = findLanguage(child);
      if (lang) return lang;
    }
    return '';
  }
  if (node && typeof node === 'object' && 'props' in node) {
    const props = (node as { props?: { className?: string; children?: ReactNode } }).props;
    const match = /(?:^|\s)(?:lang|language)-([\w+#.-]+)/.exec(props?.className ?? '');
    if (match) return normalizeLanguage(match[1]);
    return findLanguage(props?.children);
  }
  return '';
}

/** Fenced code block with per-language syntax highlighting and copy action. */
function CodeBlock({ language, code }: { language: string; code: string }) {
  const { copied, copy } = useCopyState();
  const lines = useMemo(() => code.replace(/\n$/, '').split('\n'), [code]);
  return (
    <div
      className="my-2 overflow-hidden rounded-[12px] border border-line bg-[#1e1e1e]"
      data-testid="code-block"
      data-language={language}
    >
      <div className="flex items-center justify-between border-b border-black/40 bg-[#252526] px-3 py-1.5">
        <span className="font-mono-num text-[11px] font-medium text-[#c5c5c5]">
          {languageLabel(language)}
        </span>
        <button
          type="button"
          onClick={() => void copy(code)}
          className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11.5px] text-[#c5c5c5] transition-colors hover:bg-white/10 hover:text-white"
          aria-label="复制代码"
        >
          {copied ? (
            <Check className="h-3 w-3 text-[#4ec9b0]" aria-hidden />
          ) : (
            <Copy className="h-3 w-3" aria-hidden />
          )}
          {copied ? '已复制' : '复制'}
        </button>
      </div>
      <pre className="scroll-dark overflow-x-auto px-3 py-2.5 font-mono-num text-[12.5px] leading-[1.65] text-[#d4d4d4]">
        <code>
          {lines.map((line, i) => (
            <span key={i} className="block whitespace-pre">
              {line ? (
                tokenizeLine(line, language).map((tok, j) => (
                  <span key={j} style={{ color: TOKEN_COLORS[tok.kind] }}>
                    {tok.text}
                  </span>
                ))
              ) : (
                '\u00a0'
              )}
            </span>
          ))}
        </code>
      </pre>
    </div>
  );
}

function PreBlock({ children }: { children?: ReactNode }) {
  const language = findLanguage(children) || 'text';
  const code = collectText(children);
  return <CodeBlock language={language} code={code} />;
}

function InlineCode({ className, children }: { className?: string; children?: ReactNode }) {
  return (
    <code
      className={cn(
        'rounded bg-secondary px-1 py-0.5 font-mono-num text-[12.5px]',
        className,
      )}
    >
      {children}
    </code>
  );
}

function MarkdownContent({ content }: { content: string }) {
  return (
    <Markdown
      options={{
        forceBlock: true,
        overrides: {
          p: { component: 'p', props: { className: 'whitespace-pre-wrap break-words [&:not(:first-child)]:mt-2' } },
          ol: { component: 'ol', props: { className: 'my-2 list-decimal space-y-1 pl-5' } },
          ul: { component: 'ul', props: { className: 'my-2 list-disc space-y-1 pl-5' } },
          li: { component: 'li', props: { className: 'leading-[1.7]' } },
          strong: { component: 'strong', props: { className: 'font-semibold text-ink' } },
          code: { component: InlineCode },
          pre: { component: PreBlock },
          a: { component: 'a', props: { className: 'text-brand underline underline-offset-2' } },
        },
      }}
    >
      {content}
    </Markdown>
  );
}

/** Renders thinking / message / tool segments in chronological order. */
function MessageOutput({
  message,
  segments,
  streaming,
  tools,
  hideWaiting,
  onOpenTool,
}: {
  message: Message;
  segments: MessageSegment[];
  streaming: boolean;
  tools: ToolCall[];
  hideWaiting?: boolean;
  onOpenTool?: (messageId: string, tool: ToolCall) => void;
}) {
  const [showAllProcess, setShowAllProcess] = useState(false);
  const lastSegment = segments[segments.length - 1];
  const hasFinalSegment =
    !!lastSegment && lastSegment.type === 'message' && !!lastSegment.content;
  /** The trailing in-progress thinking / tool segment stays visible outside the collapsed process. */
  const activePinned =
    !hasFinalSegment &&
    lastSegment &&
    ((streaming && lastSegment.type !== 'message') ||
      (lastSegment.type === 'tool' && lastSegment.tool?.status === 'running'))
      ? lastSegment
      : null;
  const processSegments =
    hasFinalSegment || activePinned ? segments.slice(0, -1) : segments;
  const finalSegment = hasFinalSegment ? lastSegment : null;
  const toolCount = processSegments.filter((s) => s.type === 'tool').length;
  let visibleProcessCount = processSegments.length;
  if (toolCount > 3) {
    let seen = 0;
    for (let i = 0; i < processSegments.length; i += 1) {
      if (processSegments[i].type === 'tool') {
        seen += 1;
        if (seen === 3) {
          visibleProcessCount = i + 1;
          break;
        }
      }
    }
  }
  const visibleProcess = processSegments.slice(0, visibleProcessCount);
  const hiddenProcess = processSegments.slice(visibleProcessCount);
  const runningTool = tools.some((t) => t.status === 'running');
  const hasVisibleSegment = segments.some(
    (s) => (s.type !== 'tool' && !!s.content?.trim()) || (s.type === 'tool' && !!s.tool),
  );
  const renderSegment = (segment: MessageSegment) => {
    if (segment.type === 'thinking') {
      return (
        <ThinkingBlock
          key={segment.id}
          content={segment.content ?? ''}
          active={streaming && segment === lastSegment}
        />
      );
    }
    if (segment.type === 'tool') {
      if (!segment.tool) return null;
      return (
        <ToolCallList
          key={segment.id}
          tools={[segment.tool]}
          messageId={message.id}
          onOpenTool={onOpenTool}
        />
      );
    }
    if (!segment.content) return null;
    return (
      <div key={segment.id} className="mt-2 first:mt-0">
        <MarkdownContent content={segment.content} />
        {streaming && segment === lastSegment && <span className="stream-caret" aria-hidden />}
      </div>
    );
  };
  return (
    <div className="prose-chat break-words">
      {visibleProcess.map(renderSegment)}
      {showAllProcess && hiddenProcess.map(renderSegment)}
      {activePinned && renderSegment(activePinned)}
      {hiddenProcess.length > 0 && (
        <button
          type="button"
          data-testid="process-toggle"
          onClick={() => setShowAllProcess((v) => !v)}
          aria-expanded={showAllProcess}
          className="mt-1.5 flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[12px] font-medium text-ink-muted transition-colors hover:bg-secondary hover:text-ink"
        >
          {showAllProcess ? '收起' : `显示 ${hiddenProcess.length} 个更多`}
          <ChevronDown
            className={cn('h-3.5 w-3.5 transition-transform', showAllProcess && 'rotate-180')}
            aria-hidden
          />
        </button>
      )}
      {finalSegment && renderSegment(finalSegment)}
      {streaming && !hasVisibleSegment && !hideWaiting && (
        <WaitingState label={runningTool ? '调用工具中，等待返回' : '正在思考'} />
      )}
    </div>
  );
}

/** Renders one timeline entry: user request, agent reply, activity card, question, assignment, or summary. */
function MessageBubbleComponent({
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
  const segments = resolveMessageSegments(message);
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
              {segments[segments.length - 1]?.type === 'thinking'
                ? '思考中'
                : tools.some((t) => t.status === 'running')
                  ? '调用工具中'
                  : '输出中'}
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
              {isDispatch ? (
                segments.some((s) => s.type === 'message' && s.content) ? (
                  segments.map((segment) =>
                    segment.type === 'message' && segment.content ? (
                      <p key={segment.id} className="whitespace-pre-wrap break-words">
                        {renderWithMentions(segment.content)}
                      </p>
                    ) : segment.type === 'tool' && segment.tool ? (
                      <ToolCallList
                        key={segment.id}
                        tools={[segment.tool]}
                        messageId={message.id}
                        onOpenTool={onOpenTool}
                      />
                    ) : null,
                  )
                ) : streaming ? (
                  <div className="prose-chat break-words">
                    <WaitingState />
                  </div>
                ) : null
              ) : (
                <MessageOutput
                  message={message}
                  segments={segments}
                  streaming={streaming}
                  tools={tools}
                  hideWaiting={isQuestion}
                  onOpenTool={onOpenTool}
                />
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

export const MessageBubble = memo(MessageBubbleComponent);
