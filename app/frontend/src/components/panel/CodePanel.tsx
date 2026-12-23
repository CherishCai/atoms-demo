import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Check,
  ChevronRight,
  Copy,
  Download,
  Eye,
  FileCode2,
  FileJson,
  FileText,
  Hash,
  Loader2,
  PanelRightClose,
  Play,
  Wand2,
  WrapText,
  X,
} from 'lucide-react';
import Markdown from 'markdown-to-jsx';
import { cn } from '@/lib/utils';
import { copyText } from '@/lib/format';
import { languageLabel, TOKEN_COLORS, tokenizeLine } from '@/lib/highlight';
import { canFormat, formatCode } from '@/lib/formatter';
import type { FileTreeItem } from '@/lib/fileTree';
import { FileTree } from '@/components/panel/FileTree';

/** One open tab in the code panel (a deliverable file or a tool-call detail). */
export interface CodeTab {
  id: string;
  name: string;
  path: string;
  language: string;
  content: string;
  /** True while the agent is still writing the file — content updates live. */
  streaming?: boolean;
  /** Tool-call and process-step detail tabs are rendered as read-only documents. */
  kind?: 'file' | 'tool' | 'step';
}

interface CodePanelProps {
  tabs: CodeTab[];
  activeId: string | null;
  onSelect: (id: string) => void;
  onCloseTab: (id: string) => void;
  onClose: () => void;
  /** Runs the active file artifact inside the session's sandbox container. */
  onRun?: (tab: CodeTab) => void;
  /** True while a sandbox run is in flight (disables the run button). */
  runBusy?: boolean;
  /**
   * All deliverable files of the session shown in the file tree (open tabs are merged in).
   * When omitted the tree is built from the open file tabs.
   */
  files?: FileTreeItem[];
  /** Opens a file from the tree (adds a tab and focuses it). Falls back to `onSelect`. */
  onOpenFile?: (id: string) => void;
}

const FILE_ICONS: Record<string, typeof FileText> = {
  markdown: FileText,
  rust: FileCode2,
  typescript: FileCode2,
  javascript: FileCode2,
  json: FileJson,
};

function iconFor(tab: CodeTab) {
  if (tab.kind === 'tool') return Hash;
  return FILE_ICONS[tab.language] ?? FileText;
}

/** Reads the numeric badge (#) shown next to the copy button: line count of the active file. */
function lineCountOf(text: string): number {
  return text ? text.split('\n').length : 0;
}

/**
 * Dark code viewer for agent deliverables: file tree, file tabs, line numbers, syntax
 * highlighting, basic formatting and markdown preview. The active file is read from workspace
 * state, so streaming `file_delta` events show up live while the agent writes.
 */
export function CodePanel({
  tabs,
  activeId,
  onSelect,
  onCloseTab,
  onClose,
  onRun,
  runBusy,
  files,
  onOpenFile,
}: CodePanelProps) {
  const active = tabs.find((t) => t.id === activeId) ?? tabs[0];
  const [copied, setCopied] = useState(false);
  const [view, setView] = useState<'source' | 'preview'>('source');
  const [formatted, setFormatted] = useState(false);
  const [wrap, setWrap] = useState(false);
  const scrollRef = useRef<HTMLDivElement>(null);
  const copyTimer = useRef<number | null>(null);

  // Files for the tree: session deliverables merged with open file tabs (tool / step tabs excluded).
  const treeFiles = useMemo<FileTreeItem[]>(() => {
    const source: FileTreeItem[] = files?.length
      ? files
      : tabs
          .filter((t) => (t.kind ?? 'file') === 'file')
          .map((t) => ({
            id: t.id,
            name: t.name,
            path: t.path,
            language: t.language,
            streaming: t.streaming,
          }));
    const merged = [...source];
    for (const tab of tabs) {
      if ((tab.kind ?? 'file') !== 'file') continue;
      if (!merged.some((f) => f.id === tab.id)) {
        merged.push({
          id: tab.id,
          name: tab.name,
          path: tab.path,
          language: tab.language,
          streaming: tab.streaming,
        });
      }
    }
    return merged;
  }, [files, tabs]);

  const activeFileId = active && (active.kind ?? 'file') === 'file' ? active.id : null;

  // markdown files default to the source view while streaming; preview is one click away.
  const isMarkdown = active?.language === 'markdown';
  const showPreview = isMarkdown && view === 'preview' && !formatted;
  const formattable = !!active && canFormat(active.language);
  const displayContent = useMemo(() => {
    if (!active) return '';
    return formatted ? formatCode(active.content, active.language) : active.content;
  }, [active, formatted]);
  const lines = useMemo(() => (active ? displayContent.split('\n') : []), [active, displayContent]);

  useEffect(() => {
    setView('source');
    setFormatted(false);
  }, [active?.id]);

  useEffect(() => {
    if (!formatted) return;
    // Streaming appends invalidate the formatted snapshot.
    setFormatted(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active?.content]);

  useEffect(
    () => () => {
      if (copyTimer.current) window.clearTimeout(copyTimer.current);
    },
    [],
  );

  // Follow the write cursor while the agent streams a file.
  const streamingLen = active?.streaming && !formatted ? displayContent.length : -1;
  useEffect(() => {
    if (streamingLen < 0) return;
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [streamingLen]);

  const handleCopy = async () => {
    if (!active) return;
    const ok = await copyText(displayContent);
    if (!ok) return;
    setCopied(true);
    if (copyTimer.current) window.clearTimeout(copyTimer.current);
    copyTimer.current = window.setTimeout(() => setCopied(false), 1600);
  };

  const handleDownload = () => {
    if (!active) return;
    const blob = new Blob([displayContent], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = active.name;
    a.click();
    URL.revokeObjectURL(url);
  };

  const handleTreeOpen = (id: string) => {
    if (onOpenFile) onOpenFile(id);
    else onSelect(id);
  };

  const toggleFormat = () => {
    if (!formattable) return;
    setFormatted((v) => !v);
    if (showPreview) setView('source');
  };

  return (
    <div
      className="flex h-full min-h-0 flex-col bg-[#1e1e1e] text-[#d4d4d4]"
      data-testid="code-panel"
      aria-label="代码面板"
    >
      {/* Tab bar */}
      <div className="flex h-10 shrink-0 items-stretch border-b border-black/50 bg-[#252526]">
        <div
          className="scroll-thin flex min-w-0 flex-1 items-stretch overflow-x-auto"
          role="tablist"
          aria-label="已打开的文件"
        >
          {tabs.map((tab) => {
            const Icon = iconFor(tab);
            const isActive = active?.id === tab.id;
            return (
              <div
                key={tab.id}
                className={cn(
                  'group relative flex h-full min-w-0 max-w-[220px] shrink-0 items-center gap-1.5 border-r border-black/50 pl-3 pr-1.5 text-[12.5px]',
                  isActive ? 'bg-[#1e1e1e] text-[#f3f3f3]' : 'text-[#9d9d9d] hover:bg-[#2a2d2e]',
                )}
              >
                {isActive && (
                  <span
                    aria-hidden
                    className="pointer-events-none absolute inset-x-0 top-0 h-[2px] bg-[#3b82f6]"
                  />
                )}
                <button
                  type="button"
                  role="tab"
                  aria-selected={isActive}
                  onClick={() => onSelect(tab.id)}
                  className="flex min-w-0 flex-1 items-center gap-1.5 py-1 text-left"
                  title={tab.path}
                >
                  <Icon className="h-3.5 w-3.5 shrink-0 opacity-80" aria-hidden />
                  <span className="truncate font-medium">{tab.name}</span>
                  {tab.streaming && (
                    <Loader2 className="h-3 w-3 shrink-0 animate-spin text-[#3b82f6]" aria-hidden />
                  )}
                </button>
                <button
                  type="button"
                  onClick={() => onCloseTab(tab.id)}
                  aria-label={`关闭 ${tab.name}`}
                  className="flex h-5 w-5 shrink-0 items-center justify-center rounded text-[#9d9d9d] transition-colors hover:bg-white/10 hover:text-white"
                >
                  <X className="h-3.5 w-3.5" aria-hidden />
                </button>
              </div>
            );
          })}
        </div>
        <div className="flex shrink-0 items-center gap-0.5 border-l border-black/50 px-1.5">
          {onRun && active && (
            <button
              type="button"
              onClick={() => onRun(active)}
              disabled={runBusy || active.streaming}
              className="flex h-7 items-center gap-1 rounded bg-[#3b82f6] px-2 text-[12px] font-semibold text-white transition-colors hover:bg-[#2f6fd8] disabled:opacity-40"
              aria-label="运行当前文件"
              title="在沙箱容器内运行当前产物"
            >
              {runBusy ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden />
              ) : (
                <Play className="h-3.5 w-3.5" aria-hidden />
              )}
              <span className="hidden sm:inline">运行</span>
            </button>
          )}
          <button
            type="button"
            onClick={() => void handleCopy()}
            className="flex h-7 items-center gap-1 rounded px-1.5 text-[12px] text-[#c5c5c5] transition-colors hover:bg-white/10 hover:text-white"
            aria-label="复制文件内容"
          >
            {copied ? (
              <Check className="h-3.5 w-3.5 text-[#4ec9b0]" aria-hidden />
            ) : (
              <Copy className="h-3.5 w-3.5" aria-hidden />
            )}
            <span className="hidden sm:inline">{copied ? '已复制' : '复制'}</span>
          </button>
          <button
            type="button"
            onClick={handleDownload}
            className="flex h-7 items-center gap-1 rounded px-1.5 text-[12px] text-[#c5c5c5] transition-colors hover:bg-white/10 hover:text-white"
            aria-label="下载当前文件"
          >
            <Download className="h-3.5 w-3.5" aria-hidden />
            <span className="hidden sm:inline">下载</span>
          </button>
          <button
            type="button"
            onClick={onClose}
            className="flex h-7 w-7 items-center justify-center rounded text-[#c5c5c5] transition-colors hover:bg-white/10 hover:text-white"
            aria-label="关闭代码面板"
          >
            <PanelRightClose className="h-4 w-4" aria-hidden />
          </button>
        </div>
      </div>

      <div className="flex min-h-0 flex-1">
        <FileTree files={treeFiles} activeId={activeFileId} onOpen={handleTreeOpen} />

        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          {active ? (
            <>
              {/* Breadcrumb / meta row */}
              <div className="flex shrink-0 flex-wrap items-center gap-x-2 gap-y-1 border-b border-black/40 bg-[#1e1e1e] px-3 py-1.5 text-[11.5px] text-[#9d9d9d]">
                <span className="flex min-w-0 items-center gap-1 font-mono-num">
                  {active.path.split('/').map((part, i, arr) => (
                    <span key={`${part}-${i}`} className="flex items-center gap-1">
                      <span className={cn(i === arr.length - 1 && 'text-[#dcdcdc]')}>{part}</span>
                      {i < arr.length - 1 && <ChevronRight className="h-3 w-3" aria-hidden />}
                    </span>
                  ))}
                </span>
                <span className="rounded bg-white/[0.06] px-1.5 py-0.5 text-[10.5px] font-medium text-[#c5c5c5]">
                  {languageLabel(active.language)}
                </span>
                {active.streaming ? (
                  <span className="inline-flex items-center gap-1 rounded-full bg-[#3b82f6]/20 px-2 py-0.5 text-[11px] font-medium text-[#7fb3ff]">
                    <Loader2 className="h-3 w-3 animate-spin" aria-hidden />
                    正在生成…
                  </span>
                ) : (
                  <span className="inline-flex items-center gap-1 rounded-full bg-white/[0.06] px-2 py-0.5 text-[11px]">
                    {lineCountOf(displayContent)} 行
                  </span>
                )}
                <div className="ml-auto flex items-center gap-1">
                  {formattable && (
                    <button
                      type="button"
                      onClick={toggleFormat}
                      aria-label="格式化代码"
                      aria-pressed={formatted}
                      title="统一缩进与空白（JSON 美化 / Markdown 规范化 / 代码缩进整理）"
                      className={cn(
                        'inline-flex h-6 items-center gap-1 rounded px-1.5 text-[11px] font-medium transition-colors',
                        formatted
                          ? 'bg-[#3b82f6] text-white'
                          : 'text-[#c5c5c5] hover:bg-white/10 hover:text-white',
                      )}
                    >
                      <Wand2 className="h-3 w-3" aria-hidden />
                      格式化
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => setWrap((v) => !v)}
                    aria-label="自动换行"
                    aria-pressed={wrap}
                    title="自动换行"
                    className={cn(
                      'inline-flex h-6 w-6 items-center justify-center rounded transition-colors',
                      wrap
                        ? 'bg-[#3b82f6] text-white'
                        : 'text-[#c5c5c5] hover:bg-white/10 hover:text-white',
                    )}
                  >
                    <WrapText className="h-3 w-3" aria-hidden />
                  </button>
                  <span className="ml-1 inline-flex items-center gap-1 font-mono-num" aria-label="行数">
                    <Hash className="h-3 w-3" aria-hidden />
                    {lineCountOf(displayContent)}
                  </span>
                </div>
                {isMarkdown && (
                  <div className="flex items-center rounded-md border border-white/10 p-0.5 text-[11px]">
                    <button
                      type="button"
                      onClick={() => setView('source')}
                      aria-pressed={view === 'source'}
                      className={cn(
                        'rounded px-2 py-0.5 font-medium transition-colors',
                        view === 'source' ? 'bg-[#3b82f6] text-white' : 'text-[#c5c5c5] hover:text-white',
                      )}
                    >
                      源码
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setFormatted(false);
                        setView('preview');
                      }}
                      aria-pressed={view === 'preview'}
                      className={cn(
                        'inline-flex items-center gap-1 rounded px-2 py-0.5 font-medium transition-colors',
                        view === 'preview' ? 'bg-[#3b82f6] text-white' : 'text-[#c5c5c5] hover:text-white',
                      )}
                    >
                      <Eye className="h-3 w-3" aria-hidden />
                      预览
                    </button>
                  </div>
                )}
              </div>

              {/* Editor body */}
              <div
                ref={scrollRef}
                className="scroll-dark min-h-0 flex-1 overflow-auto"
                data-testid="code-panel-body"
              >
                {showPreview ? (
                  <div className="prose-code mx-auto max-w-[760px] px-5 py-4 text-[13.5px] leading-[1.8] text-[#dcdcdc]">
                    {active.content ? (
                      <Markdown
                        options={{
                          forceBlock: true,
                          overrides: {
                            h1: { component: 'h1', props: { className: 'mb-2 mt-1 text-[20px] font-bold text-white' } },
                            h2: { component: 'h2', props: { className: 'mb-1.5 mt-4 text-[16px] font-bold text-[#dcdcaa]' } },
                            h3: { component: 'h3', props: { className: 'mb-1 mt-3 text-[14px] font-semibold text-[#9cdcfe]' } },
                            p: { component: 'p', props: { className: 'my-1.5 text-[#d4d4d4]' } },
                            ul: { component: 'ul', props: { className: 'my-1.5 list-disc space-y-1 pl-5' } },
                            ol: { component: 'ol', props: { className: 'my-1.5 list-decimal space-y-1 pl-5' } },
                            li: { component: 'li', props: { className: 'leading-[1.7]' } },
                            strong: { component: 'strong', props: { className: 'font-semibold text-white' } },
                            code: {
                              component: 'code',
                              props: { className: 'rounded bg-white/10 px-1 py-0.5 font-mono-num text-[12px] text-[#ce9178]' },
                            },
                            pre: { component: 'pre', props: { className: 'my-2 overflow-x-auto rounded-lg bg-black/40 p-3 font-mono-num text-[12px]' } },
                            table: { component: 'table', props: { className: 'my-2 w-full border-collapse text-[12.5px]' } },
                            th: {
                              component: 'th',
                              props: { className: 'border border-white/10 bg-white/[0.06] px-2 py-1 text-left font-semibold text-white' },
                            },
                            td: { component: 'td', props: { className: 'border border-white/10 px-2 py-1' } },
                            blockquote: { component: 'blockquote', props: { className: 'border-l-2 border-white/20 pl-3 text-[#9d9d9d]' } },
                          },
                        }}
                      >
                        {active.content}
                      </Markdown>
                    ) : (
                      <p className="text-[13px] text-[#9d9d9d]">正在写入文件…</p>
                    )}
                  </div>
                ) : (
                  <div
                    className={cn('py-2 font-mono-num text-[12.5px] leading-[1.6]', !wrap && 'min-w-max')}
                    data-wrap={wrap ? 'on' : 'off'}
                    data-formatted={formatted ? 'true' : 'false'}
                  >
                    {displayContent === '' && active.streaming && (
                      <div className="px-4 py-1 text-[12px] text-[#9d9d9d]" data-testid="code-panel-streaming">
                        正在写入文件…
                      </div>
                    )}
                    {(displayContent === '' ? [] : lines).map((line, i) => (
                      <div key={i} className="flex hover:bg-white/[0.03]" data-line-number={i + 1}>
                        <span
                          className="w-11 shrink-0 select-none pr-3 text-right text-[#6e7681]"
                          aria-hidden
                        >
                          {i + 1}
                        </span>
                        <code className={cn('pr-6', wrap ? 'whitespace-pre-wrap break-words' : 'whitespace-pre')}>
                          {tokenizeLine(line, active.language).map((tok, j) => (
                            <span key={j} style={{ color: TOKEN_COLORS[tok.kind] }}>
                              {tok.text}
                            </span>
                          ))}
                          {line === '' ? ' ' : null}
                        </code>
                      </div>
                    ))}
                    {active.streaming && displayContent !== '' && (
                      <span className="stream-caret-dark" aria-hidden />
                    )}
                  </div>
                )}
              </div>
            </>
          ) : (
            <div className="flex flex-1 items-center justify-center text-[13px] text-[#9d9d9d]">
              选择一个文件查看内容
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
