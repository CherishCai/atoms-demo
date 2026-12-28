import { memo, useState } from 'react';
import { ChevronDown } from 'lucide-react';
import type { Message, MessageSegment, ToolCall } from '@/lib/types';
import { cn } from '@/lib/utils';
import { ToolCallList } from '../ToolCallList';
import { toolListOf } from '../toolListOf';
import { MarkdownContent } from './MarkdownContent';
import { ThinkingBlock, WaitingState } from './Thinking';

/** Renders thinking / message / tool segments in chronological order. */
export const MessageOutput = memo(function MessageOutput({
  message,
  segments,
  streaming,
  tools,
  hideWaiting,
  onOpenTool,
  onOpenApproval,
}: {
  message: Message;
  segments: MessageSegment[];
  streaming: boolean;
  tools: ToolCall[];
  hideWaiting?: boolean;
  onOpenTool?: (messageId: string, tool: ToolCall) => void;
  onOpenApproval?: (approvalId: string) => void;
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
      (lastSegment.type === 'tool' &&
        (lastSegment.tool?.status === 'running' ||
          lastSegment.tool?.status === 'awaiting_approval')))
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
  const runningTool = tools.some(
    (t) => t.status === 'running' || t.status === 'awaiting_approval',
  );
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
          tools={toolListOf(segment.tool)}
          messageId={message.id}
          onOpenTool={onOpenTool}
          onOpenApproval={onOpenApproval}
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
})
