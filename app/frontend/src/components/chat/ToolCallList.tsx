import { memo, useState } from 'react';
import {
  Check,
  ChevronDown,
  CircleAlert,
  Clock,
  FilePen,
  FileText,
  FileCog,
  Loader2,
  Search,
  Terminal,
} from 'lucide-react';
import type { ToolCall } from '@/lib/types';
import { cn } from '@/lib/utils';

const ICONS: Array<{ test: (name: string) => boolean; icon: typeof FileText }> = [
  { test: (n) => n.startsWith('read'), icon: FileText },
  { test: (n) => n.startsWith('write'), icon: FilePen },
  { test: (n) => n.startsWith('update'), icon: FileCog },
  { test: (n) => n.startsWith('run') || n.startsWith('exec'), icon: Terminal },
  { test: (n) => n.startsWith('search') || n.startsWith('lint'), icon: Search },
];

function iconFor(name: string) {
  return ICONS.find((i) => i.test(name))?.icon ?? FileText;
}

interface ToolCallListProps {
  tools: ToolCall[];
  /** Message that owns the tool calls (needed to open a tool detail tab). */
  messageId?: string;
  /** Number of tool cards shown before the "显示 N 个更多" toggle. */
  visibleCount?: number;
  /** Opens the tool call detail in the code panel. */
  onOpenTool?: (messageId: string, tool: ToolCall) => void;
  /** 打开写文件审批详情（ask 模式）。 */
  onOpenApproval?: (approvalId: string) => void;
}

/** Nested tool-invocation tree under an agent message; each card expands to show 入参 / 结果. */
export const ToolCallList = memo(function ToolCallList({ tools, messageId, visibleCount = 3, onOpenTool, onOpenApproval }: ToolCallListProps) {
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [showAll, setShowAll] = useState(false);
  if (tools.length === 0) return null;

  const hidden = Math.max(0, tools.length - visibleCount);
  const shown = showAll || hidden === 0 ? tools : tools.slice(0, visibleCount);

  const toggle = (id: string) => setExpanded((m) => ({ ...m, [id]: !m[id] }));

  return (
    <div className="mt-2.5" data-testid="tool-call-list">
      <ol className="relative space-y-1.5" aria-label="工具调用记录">
        {shown.map((tool, i) => {
          const Icon = iconFor(tool.name);
          const open = !!expanded[tool.id];
          const running = tool.status === 'running';
          const awaiting = tool.status === 'awaiting_approval';
          const failed = tool.status === 'error';
          const isLast = i === shown.length - 1 && hidden === 0;
          return (
            <li key={tool.id} className="relative pl-5" data-tool-status={tool.status}>
              {!isLast && (
                <span
                  aria-hidden
                  className="absolute left-[7px] top-6 h-[calc(100%+2px)] border-l border-dashed border-line"
                />
              )}
              <span
                aria-hidden
                className={cn(
                  'absolute left-0 top-[9px] flex h-3.5 w-3.5 items-center justify-center rounded-full border',
                  running && 'border-run/50 bg-run/10',
                  awaiting && 'border-run/50 bg-run/10',
                  failed && 'border-destructive/40 bg-destructive/10',
                  !running && !awaiting && !failed && 'border-ok/40 bg-ok/10',
                )}
              >
                {running ? (
                  <Loader2 className="h-2.5 w-2.5 animate-spin text-run" />
                ) : awaiting ? (
                  <Clock className="h-2.5 w-2.5 text-run" />
                ) : failed ? (
                  <CircleAlert className="h-2.5 w-2.5 text-destructive" />
                ) : (
                  <Check className="h-2.5 w-2.5 text-ok" />
                )}
              </span>

              {tool.note && (
                <p className="mb-1 whitespace-pre-wrap break-words text-[12.5px] leading-[1.7] text-ink-muted">
                  {tool.note}
                </p>
              )}

              <div className="overflow-hidden rounded-[10px] border border-line bg-canvas">
                <button
                  type="button"
                  onClick={() => toggle(tool.id)}
                  aria-expanded={open}
                  aria-label={`查看 ${tool.action} ${tool.target} 详情`}
                  className="flex w-full items-center gap-2 px-2.5 py-1.5 text-left transition-colors hover:bg-secondary/60"
                >
                  <Icon className="h-3.5 w-3.5 shrink-0 text-ink-muted" aria-hidden />
                  <span className="min-w-0 flex-1 truncate text-[12.5px] text-ink">
                    {tool.action} <span className="text-ink-muted">{tool.target}</span>
                  </span>
                  <span
                    className={cn(
                      'shrink-0 text-[11px]',
                      awaiting ? 'font-semibold text-run' : 'text-ink-muted',
                    )}
                  >
                    {running ? '执行中' : awaiting ? '待审批' : failed ? '失败' : '完成'}
                  </span>
                  <ChevronDown
                    className={cn('h-3.5 w-3.5 shrink-0 text-ink-muted transition-transform', open && 'rotate-180')}
                    aria-hidden
                  />
                </button>
                {tool.approval_id && onOpenApproval && (
                  <div className="border-t border-line px-2.5 py-1.5">
                    <button
                      type="button"
                      onClick={() => tool.approval_id && onOpenApproval(tool.approval_id)}
                      data-testid={`open-approval-${tool.approval_id}`}
                      className="inline-flex items-center gap-1 rounded-md border border-run/30 bg-run/10 px-2 py-0.5 text-[11px] font-semibold text-run transition-colors hover:bg-run/20"
                    >
                      <Clock className="h-3 w-3" aria-hidden />
                      {awaiting ? '查看审批详情' : '查看审批记录'}
                    </button>
                  </div>
                )}
                {open && (
                  <div className="space-y-2 border-t border-line px-2.5 py-2 text-[11.5px]">
                    <div>
                      <p className="font-semibold text-ink-muted">入参 · {tool.name}</p>
                      <pre className="scroll-thin mt-1 overflow-x-auto whitespace-pre-wrap break-all rounded-md bg-secondary px-2 py-1.5 font-mono-num text-[11px] leading-relaxed text-ink">
                        {tool.input ?? '{}'}
                      </pre>
                    </div>
                    <div>
                      <p className="font-semibold text-ink-muted">结果</p>
                      <p className="mt-1 whitespace-pre-wrap break-words leading-relaxed text-ink">
                        {tool.output ?? (running ? '等待返回…' : '已完成')}
                      </p>
                    </div>
                    {messageId && onOpenTool && (
                      <button
                        type="button"
                        onClick={() => onOpenTool(messageId, tool)}
                        className="inline-flex items-center gap-1 rounded-md border border-line bg-surface px-2 py-0.5 text-[11.5px] font-medium text-ink-muted transition-colors hover:border-ink/20 hover:text-ink"
                      >
                        在代码面板查看 →
                      </button>
                    )}
                  </div>
                )}
              </div>
            </li>
          );
        })}
      </ol>
      {hidden > 0 && (
        <button
          type="button"
          onClick={() => setShowAll((v) => !v)}
          className="mt-1.5 ml-auto flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[12px] font-medium text-ink-muted transition-colors hover:bg-secondary hover:text-ink"
        >
          {showAll ? '收起' : `显示 ${hidden} 个更多`}
          <ChevronDown className={cn('h-3.5 w-3.5 transition-transform', showAll && 'rotate-180')} aria-hidden />
        </button>
      )}
    </div>
  );
})
