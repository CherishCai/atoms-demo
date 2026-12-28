import { memo, useEffect, useMemo, useRef, useState } from 'react';
import type { RefObject } from 'react';
import { cn } from '@/lib/utils';
import { TOKEN_COLORS, tokenizeLine } from '@/lib/highlight';
import type { CodeTab } from './types';

/** 超过该行数且非自动换行/非流式时启用窗口化渲染，避免一次挂载数万行 DOM。 */
const VIRTUALIZE_LINE_THRESHOLD = 400;
/** 与 `leading-[1.6]` + `text-[12.5px]` 一致的固定行高估算（px）。 */
const LINE_HEIGHT = 20;
/** 视口上下额外渲染的缓冲行数。 */
const OVERSCAN_LINES = 8;
/** 容器尚未布局（如首帧/jsdom）时使用的视口高度回退值。 */
const DEFAULT_VIEWPORT_HEIGHT = 480;

interface LineRange {
  start: number;
  end: number;
}

function computeLineRange(
  scrollTop: number,
  viewportHeight: number,
  totalLines: number,
): LineRange {
  if (totalLines <= 0) return { start: 0, end: 0 };
  const height = viewportHeight > 0 ? viewportHeight : DEFAULT_VIEWPORT_HEIGHT;
  const totalHeight = totalLines * LINE_HEIGHT;
  const maxTop = Math.max(0, totalHeight - height);
  const clampedTop = Math.max(0, Math.min(scrollTop, maxTop));
  const firstVisible = Math.floor(clampedTop / LINE_HEIGHT);
  const start = Math.max(0, firstVisible - OVERSCAN_LINES);
  const count = Math.ceil(height / LINE_HEIGHT) + OVERSCAN_LINES * 2;
  return { start, end: Math.min(totalLines, start + count) };
}

interface SourceLineProps {
  line: string;
  index: number;
  language: string;
  wrap: boolean;
  highlight: boolean;
}

const SourceLine = memo(function SourceLine({
  line,
  index,
  language,
  wrap,
  highlight,
}: SourceLineProps) {
  const tokens = useMemo(
    () => (highlight && line ? tokenizeLine(line, language) : null),
    [highlight, line, language],
  );
  return (
    <div className="flex hover:bg-white/[0.03]" data-line-number={index + 1}>
      <span className="w-11 shrink-0 select-none pr-3 text-right text-[#6e7681]" aria-hidden>
        {index + 1}
      </span>
      <code className={cn('pr-6', wrap ? 'whitespace-pre-wrap break-words' : 'whitespace-pre')}>
        {tokens
          ? tokens.map((tok, j) => (
              <span key={j} style={{ color: TOKEN_COLORS[tok.kind] }}>
                {tok.text}
              </span>
            ))
          : line}
        {line === '' ? ' ' : null}
      </code>
    </div>
  );
});

interface SourceCodeViewProps {
  active: CodeTab;
  displayContent: string;
  lines: string[];
  wrap: boolean;
  formatted: boolean;
  /** 外部滚动容器（CodePanel 的 body）；未传入时退回到最近的父级元素。 */
  scrollContainerRef?: RefObject<HTMLDivElement | null>;
}

/** Line-numbered, syntax-highlighted source view for the active tab. */
export const SourceCodeView = memo(function SourceCodeView({
  active,
  displayContent,
  lines,
  wrap,
  formatted,
  scrollContainerRef,
}: SourceCodeViewProps) {
  // Streaming deltas re-render on every tick; render plain lines until the file settles,
  // then switch to cached per-line syntax highlighting.
  const highlight = !active.streaming;
  const totalLines = displayContent === '' ? 0 : lines.length;
  const windowed =
    !wrap && !active.streaming && displayContent !== '' && totalLines > VIRTUALIZE_LINE_THRESHOLD;
  const rootRef = useRef<HTMLDivElement>(null);
  const [viewport, setViewport] = useState({ top: 0, height: 0 });

  const range = useMemo<LineRange>(() => {
    if (!windowed) return { start: 0, end: totalLines };
    return computeLineRange(viewport.top, viewport.height, totalLines);
  }, [windowed, viewport.top, viewport.height, totalLines]);

  useEffect(() => {
    if (!windowed) return;
    const el =
      scrollContainerRef?.current ??
      (rootRef.current?.parentElement as HTMLDivElement | null | undefined);
    if (!el) return;
    let frame: number | null = null;
    const sync = () => {
      const next = { top: el.scrollTop, height: el.clientHeight };
      setViewport((prev) =>
        prev.top === next.top && prev.height === next.height ? prev : next,
      );
    };
    // 首次启用窗口化（切换文件 / 退出换行等）时同步当前滚动位置。
    sync();
    const onScroll = () => {
      if (frame !== null) return;
      frame = window.requestAnimationFrame(() => {
        frame = null;
        sync();
      });
    };
    const onResize = () => {
      if (frame !== null) return;
      frame = window.requestAnimationFrame(() => {
        frame = null;
        sync();
      });
    };
    el.addEventListener('scroll', onScroll, { passive: true });
    window.addEventListener('resize', onResize, { passive: true });
    return () => {
      el.removeEventListener('scroll', onScroll);
      window.removeEventListener('resize', onResize);
      if (frame !== null) window.cancelAnimationFrame(frame);
    };
  }, [windowed, scrollContainerRef, totalLines]);

  const topSpacer = windowed && range.start > 0 ? range.start * LINE_HEIGHT : 0;
  const bottomSpacer = windowed ? Math.max(0, (totalLines - range.end) * LINE_HEIGHT) : 0;
  const renderedLines = windowed
    ? lines.slice(range.start, range.end)
    : displayContent === ''
      ? []
      : lines;

  return (
    <div
      ref={rootRef}
      className={cn('py-2 font-mono-num text-[12.5px] leading-[1.6]', !wrap && 'min-w-max')}
      data-wrap={wrap ? 'on' : 'off'}
      data-formatted={formatted ? 'true' : 'false'}
      data-virtualized={windowed ? 'true' : 'false'}
      data-virtualized-start={windowed ? range.start : undefined}
      data-virtualized-end={windowed ? range.end : undefined}
    >
      {displayContent === '' && active.streaming && (
        <div className="px-4 py-1 text-[12px] text-[#9d9d9d]" data-testid="code-panel-streaming">
          正在写入文件…
        </div>
      )}
      {topSpacer > 0 && (
        <div data-testid="source-spacer-top" aria-hidden style={{ height: topSpacer }} />
      )}
      {renderedLines.map((line, i) => {
        const index = windowed ? range.start + i : i;
        return (
          <SourceLine
            key={index}
            line={line}
            index={index}
            language={active.language}
            wrap={wrap}
            highlight={highlight}
          />
        );
      })}
      {bottomSpacer > 0 && (
        <div data-testid="source-spacer-bottom" aria-hidden style={{ height: bottomSpacer }} />
      )}
      {active.streaming && displayContent !== '' && (
        <span className="stream-caret-dark" aria-hidden />
      )}
    </div>
  );
});
