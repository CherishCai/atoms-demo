import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { Message, ProcessStep, QuestionAnswer, ToolCall } from '@/lib/types';
import { runKeyOfStep } from '@/lib/demoEngine';
import { MessageBubble } from './MessageBubble';

const EMPTY_STEPS: ProcessStep[] = [];

/** 超过该条数后启用窗口化渲染，避免长会话一次性挂载全部消息节点。 */
const VIRTUALIZE_MESSAGE_THRESHOLD = 40;
/** 消息项间距（Tailwind gap-5 = 20px）。 */
const ITEM_GAP = 20;
/** 未测量消息的估算高度（与 .timeline-item 的 contain-intrinsic-size 保持一致）。 */
const ITEM_ESTIMATE_HEIGHT = 140;
/** 视口上下额外渲染的缓冲像素。 */
const OVERSCAN_PX = 240;
/** 容器尚未布局（如首帧/jsdom）时使用的视口高度回退值。 */
const DEFAULT_VIEWPORT_HEIGHT = 600;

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
  /** 打开写文件审批详情（ask 模式）。 */
  onOpenApproval?: (approvalId: string) => void;
  onAnswerQuestion?: (messageId: string, answer: QuestionAnswer) => void;
}

/** Scrolling transcript of the session; sticks to the bottom while new content streams in. */
export const ChatTimeline = memo(function ChatTimeline({
  messages,
  steps = EMPTY_STEPS,
  activeRunKey = null,
  running = false,
  onOpenTask,
  onResend,
  onOpenTool,
  onOpenApproval,
  onAnswerQuestion,
}: ChatTimelineProps) {
  const endRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const stickRef = useRef(true);
  /** 已渲染消息的实测高度（含内容，不含间距）；未测量时使用估算高度。 */
  const measuredRef = useRef<Map<string, number>>(new Map());
  const [measureVersion, setMeasureVersion] = useState(0);
  const [viewport, setViewport] = useState({ top: 0, height: 0 });

  // 没有正文 / 工具 / 分段 / 卡片载荷的已完成 Agent 消息（如提问卡片之前的空占位）不渲染。
  const visibleMessages = useMemo(
    () =>
      messages.filter((m) => {
        if (m.role !== 'agent' || m.status !== 'done') return true;
        if (m.kind === 'activity' || m.kind === 'question' || m.kind === 'assignment') return true;
        if (m.question || m.assignment) return true;
        const hasText = Boolean(m.content.trim());
        const hasTools = (m.tools?.length ?? 0) > 0;
        const hasSegments = m.segments?.some((s) => Boolean(s.tool) || Boolean(s.content?.trim())) ?? false;
        return hasText || hasTools || hasSegments;
      }),
    [messages],
  );
  const hasMessages = visibleMessages.length > 0;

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
    // 空会话时滚动容器尚未挂载；首条消息出现后必须重新绑定监听，否则用户上滚也无法停止 sticky 滚动。
    if (!hasMessages) return;
    const el = scrollRef.current;
    if (!el) return;
    let frame: number | null = null;
    const syncViewport = () => {
      const next = { top: el.scrollTop, height: el.clientHeight };
      setViewport((prev) =>
        prev.top === next.top && prev.height === next.height ? prev : next,
      );
    };
    const onScroll = () => {
      const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
      stickRef.current = distance < 96;
      if (frame !== null) return;
      frame = window.requestAnimationFrame(() => {
        frame = null;
        syncViewport();
      });
    };
    el.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      el.removeEventListener('scroll', onScroll);
      if (frame !== null) window.cancelAnimationFrame(frame);
    };
  }, [hasMessages]);

  // 在绘制前滚动到底部并同步视口窗口，避免长会话先闪出顶部窗口再跳到末尾。
  // 实测高度更新会改变总高度，因此也依赖 measureVersion，在测量后重新对齐底部。
  useLayoutEffect(() => {
    if (!stickRef.current) return;
    const el = scrollRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
    const next = { top: el.scrollTop, height: el.clientHeight };
    setViewport((prev) => (prev.top === next.top && prev.height === next.height ? prev : next));
  }, [messages, steps, measureVersion]);

  const offsets = useMemo(() => {
    const list = new Array<number>(visibleMessages.length + 1);
    list[0] = 0;
    for (let i = 0; i < visibleMessages.length; i += 1) {
      const id = visibleMessages[i]?.id ?? '';
      const measured = measuredRef.current.get(id);
      const height = measured ?? ITEM_ESTIMATE_HEIGHT;
      list[i + 1] = list[i]! + height + ITEM_GAP;
    }
    return list;
    // measureVersion 用于在实测高度更新后重建偏移表。
    // oxlint-disable-next-line react/exhaustive-deps
  }, [visibleMessages, measureVersion]);
  const totalHeight = visibleMessages.length > 0 ? offsets[visibleMessages.length]! - ITEM_GAP : 0;

  const virtualized = visibleMessages.length > VIRTUALIZE_MESSAGE_THRESHOLD;
  const { start, end } = useMemo(() => {
    if (!virtualized) return { start: 0, end: visibleMessages.length };
    const count = visibleMessages.length;
    const height = viewport.height > 0 ? viewport.height : DEFAULT_VIEWPORT_HEIGHT;
    const maxTop = Math.max(0, totalHeight - height);
    const top = Math.max(0, Math.min(viewport.top, maxTop));
    let first = 0;
    while (first < count && offsets[first + 1]! <= top - OVERSCAN_PX) first += 1;
    let last = first;
    const limit = top + height + OVERSCAN_PX;
    while (last < count && offsets[last]! < limit) last += 1;
    if (last <= first) last = Math.min(count, first + 1);
    return { start: first, end: last };
  }, [virtualized, visibleMessages.length, viewport.height, viewport.top, totalHeight, offsets]);

  // 仅当可见消息成员变化（增删/替换）时重建观察器；内容流式增量只改同一条消息，不触发重绑。
  const visibleIdKey = useMemo(
    () => visibleMessages.map((m) => m.id).join('\u0000'),
    [visibleMessages],
  );

  // 实测当前渲染项的 DOM 高度，修正窗口边界与占位高度；仅在高度变化时触发重渲染。
  // 同时监听容器与消息项尺寸变化（窗口缩放、卡片折叠/展开），避免高度缓存过期。
  useLayoutEffect(() => {
    if (!virtualized) return;
    const container = scrollRef.current;
    const root = endRef.current?.parentElement;
    if (!root || !container) return;
    let frame: number | null = null;
    const measure = () => {
      let changed = false;
      const nodes = root.querySelectorAll<HTMLElement>('[data-message-id]');
      nodes.forEach((node) => {
        const id = node.getAttribute('data-message-id');
        if (!id) return;
        const height = Math.round(node.getBoundingClientRect().height);
        if (height <= 0) return;
        const rounded = Math.max(1, height);
        if (measuredRef.current.get(id) !== rounded) {
          measuredRef.current.set(id, rounded);
          changed = true;
        }
      });
      if (changed) setMeasureVersion((v) => v + 1);
      const next = { top: container.scrollTop, height: container.clientHeight };
      setViewport((prev) => (prev.top === next.top && prev.height === next.height ? prev : next));
      if (stickRef.current) container.scrollTop = container.scrollHeight;
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => {
      if (frame !== null) return;
      frame = window.requestAnimationFrame(() => {
        frame = null;
        measure();
      });
    });
    observer.observe(container);
    root.querySelectorAll<HTMLElement>('[data-message-id]').forEach((node) => observer.observe(node));
    return () => {
      if (frame !== null) window.cancelAnimationFrame(frame);
      observer.disconnect();
    };
    // 内容流式增长由 ResizeObserver 触发重测；仅在窗口边界或可见成员变化时重建观察器。
    // oxlint-disable-next-line react/exhaustive-deps
  }, [virtualized, visibleIdKey, start, end]);

  useLayoutEffect(() => {
    if (!virtualized) return;
    const el = scrollRef.current;
    if (!el) return;
    const next = { top: el.scrollTop, height: el.clientHeight };
    setViewport((prev) => (prev.top === next.top && prev.height === next.height ? prev : next));
  }, [virtualized]);

  const visibleIds = useMemo(() => new Set(visibleMessages.map((m) => m.id)), [visibleMessages]);

  // 仅播报最终完成的回复，避免流式 token 触发屏幕阅读器反复朗读。
  const announcement = useMemo(() => {
    if (running) return '';
    const last = [...visibleMessages]
      .reverse()
      .find(
        (m) =>
          m.role === 'agent' &&
          m.status === 'done' &&
          m.content.trim() &&
          m.kind !== 'activity' &&
          m.kind !== 'question' &&
          m.kind !== 'assignment',
      );
    return last ? `最新回复已完成（第 ${last.seq} 条）` : '';
  }, [visibleMessages, running]);

  if (!hasMessages) {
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

  const topSpacer = virtualized && start > 0 ? Math.max(0, offsets[start]! - ITEM_GAP) : 0;
  const bottomSpacer =
    virtualized && end < visibleMessages.length ? Math.max(0, totalHeight - offsets[end]!) : 0;
  const renderedMessages = virtualized ? visibleMessages.slice(start, end) : visibleMessages;

  return (
    <>
      <div className="sr-only" role="status" aria-live="polite" aria-atomic="true">
        {announcement}
      </div>
      <div
        ref={scrollRef}
        className="scroll-thin h-full overflow-y-auto px-4 py-5 sm:px-6"
        aria-label="会话消息时间线"
        data-virtualized={virtualized ? 'true' : 'false'}
      >
        <div className="mx-auto flex w-full max-w-[760px] flex-col gap-5">
          {topSpacer > 0 && (
            <div data-testid="timeline-spacer-top" aria-hidden style={{ height: topSpacer }} />
          )}
          {renderedMessages.map((m) => (
            <div key={m.id} className="timeline-item" data-message-id={m.id}>
              <MessageBubble
                message={m}
                runSteps={m.run_ref ? stepsByRun.get(m.run_ref) ?? EMPTY_STEPS : EMPTY_STEPS}
                runActive={running && !!m.run_ref && m.run_ref === activeRunKey}
                nested={!!m.parent_ref && visibleIds.has(m.parent_ref)}
                onOpenTask={onOpenTask}
                onResend={onResend}
                onOpenTool={onOpenTool}
                onOpenApproval={onOpenApproval}
                onAnswerQuestion={onAnswerQuestion}
              />
            </div>
          ))}
          {bottomSpacer > 0 && (
            <div
              data-testid="timeline-spacer-bottom"
              aria-hidden
              style={{ height: bottomSpacer }}
            />
          )}
          <div ref={endRef} aria-hidden />
        </div>
      </div>
    </>
  );
})
