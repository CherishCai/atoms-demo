import { useEffect, useMemo, useRef, useState } from 'react';
import { cn } from '@/lib/utils';
import { canFormat, formatCode } from '@/lib/formatter';
import type { FileTreeItem } from '@/lib/fileTree';
import { FileTree } from '@/components/panel/FileTree';
import { FileTabBar } from './code/FileTabBar';
import { PanelActions } from './code/PanelActions';
import { EditorToolbar } from './code/EditorToolbar';
import { SourceCodeView } from './code/SourceCodeView';
import { MarkdownPreview } from './code/MarkdownPreview';
import { DiffView } from './code/DiffView';
import { FileHistoryPanel } from './code/FileHistoryPanel';
import { useFileHistory } from './code/useFileHistory';
import type { CodePanelProps } from './code/types';

export type { CodeTab } from './code/types';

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
  onListVersions,
  onGetVersion,
  onRollbackVersion,
}: CodePanelProps) {
  const active = tabs.find((t) => t.id === activeId) ?? tabs[0];
  const [view, setView] = useState<'source' | 'preview'>('source');
  const [formatted, setFormatted] = useState(false);
  const [wrap, setWrap] = useState(false);
  const [fullscreen, setFullscreen] = useState(false);
  const scrollRef = useRef<HTMLDivElement>(null);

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
    if (!fullscreen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        setFullscreen(false);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [fullscreen]);

  useEffect(() => {
    if (!formatted) return;
    // Streaming appends invalidate the formatted snapshot.
    setFormatted(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active?.content]);

  // Follow the write cursor while the agent streams a file.
  const streamingLen = active?.streaming && !formatted ? displayContent.length : -1;
  useEffect(() => {
    if (streamingLen < 0) return;
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [streamingLen]);

  const history = useFileHistory({
    active,
    onListVersions,
    onGetVersion,
    onRollbackVersion,
    onCompareLoaded: () => {
      setFormatted(false);
      setView('source');
    },
  });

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
      className={cn(
        'relative flex h-full min-h-0 flex-col bg-[#1e1e1e] text-[#d4d4d4]',
        fullscreen && 'fixed inset-0 z-[60] h-screen w-screen',
      )}
      data-testid="code-panel"
      data-fullscreen={fullscreen ? 'true' : 'false'}
      aria-label="代码面板"
    >
      {/* Tab bar */}
      <div className="flex h-10 shrink-0 items-stretch border-b border-black/50 bg-[#252526]">
        <FileTabBar
          tabs={tabs}
          activeId={active?.id}
          onSelect={onSelect}
          onCloseTab={onCloseTab}
        />
        <PanelActions
          active={active}
          displayContent={displayContent}
          onRun={onRun}
          runBusy={runBusy}
          fullscreen={fullscreen}
          onToggleFullscreen={() => setFullscreen((v) => !v)}
          onClose={onClose}
        />
      </div>

      <div className="flex min-h-0 flex-1">
        {(!history.historyOpen || fullscreen) && (
          <FileTree files={treeFiles} activeId={activeFileId} onOpen={handleTreeOpen} />
        )}

        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          {active ? (
            <>
              <EditorToolbar
                active={active}
                displayContent={displayContent}
                formatted={formatted}
                wrap={wrap}
                view={view}
                historyOpen={history.historyOpen}
                showHistory={!!onListVersions && (active.kind ?? 'file') === 'file'}
                formattable={formattable}
                onToggleHistory={() => void history.toggleHistory()}
                onToggleFormat={toggleFormat}
                onToggleWrap={() => setWrap((v) => !v)}
                onSelectSource={() => setView('source')}
                onSelectPreview={() => {
                  setFormatted(false);
                  setView('preview');
                }}
              />

              {/* Editor body */}
              <div
                ref={scrollRef}
                className="scroll-dark min-h-0 flex-1 overflow-auto"
                data-testid="code-panel-body"
              >
                {history.showDiff && history.versionDetail ? (
                  <DiffView
                    compareVersion={history.compareVersion ?? 0}
                    diffResult={history.diffResult}
                    diffStat={history.diffStat}
                    wrap={wrap}
                    onExit={history.exitCompare}
                  />
                ) : showPreview ? (
                  <MarkdownPreview content={active.content} />
                ) : (
                  <SourceCodeView
                    active={active}
                    displayContent={displayContent}
                    lines={lines}
                    wrap={wrap}
                    formatted={formatted}
                  />
                )}
              </div>
            </>
          ) : (
            <div className="flex flex-1 items-center justify-center text-[13px] text-[#9d9d9d]">
              选择一个文件查看内容
            </div>
          )}
        </div>

        {history.historyOpen && active && (active.kind ?? 'file') === 'file' && (
          <FileHistoryPanel
            active={active}
            versions={history.versions}
            versionsLoading={history.versionsLoading}
            versionsError={history.versionsError}
            compareVersion={history.compareVersion}
            confirmRollback={history.confirmRollback}
            rollbackBusy={history.rollbackBusy}
            versionLoading={history.versionLoading}
            onClose={() => void history.toggleHistory()}
            onToggleCompare={(version) => void history.toggleCompare(version)}
            onSetConfirmRollback={history.setConfirmRollback}
            onRollback={(version) => void history.doRollback(version)}
          />
        )}
      </div>
    </div>
  );
}
