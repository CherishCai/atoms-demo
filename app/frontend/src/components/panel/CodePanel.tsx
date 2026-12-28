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
import { CodeEditor } from './code/CodeEditor';
import { DiffView } from './code/DiffView';
import { FileHistoryPanel } from './code/FileHistoryPanel';
import { useFileHistory } from './code/useFileHistory';
import type { CodePanelProps } from './code/types';

export type { CodeTab } from './code/types';

/** Matches the Tailwind `lg` breakpoint: below it the panel is a fixed overlay covering the page. */
const MOBILE_CODE_PANEL_QUERY = '(max-width: 1023px)';
/** 与后端手动保存上限一致，提交前提前提示避免大内容无效请求。 */
const MAX_EDITABLE_FILE_CHARS = 500_000;

function useIsMobileCodePanel(): boolean {
  const [isMobile, setIsMobile] = useState(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
    return window.matchMedia(MOBILE_CODE_PANEL_QUERY).matches;
  });
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const mql = window.matchMedia(MOBILE_CODE_PANEL_QUERY);
    const onChange = () => setIsMobile(mql.matches);
    onChange();
    if (typeof mql.addEventListener === 'function') {
      mql.addEventListener('change', onChange);
      return () => mql.removeEventListener('change', onChange);
    }
    mql.addListener(onChange);
    return () => mql.removeListener(onChange);
  }, []);
  return isMobile;
}

const FOCUSABLE_SELECTOR =
  'a[href], button:not([disabled]), input:not([disabled]), textarea:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])';

function focusableIn(root: HTMLElement | null): HTMLElement[] {
  if (!root) return [];
  return Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter((el) => {
    if (el.tabIndex < 0) return false;
    if (el.closest('[hidden]') || el.closest('[aria-hidden="true"]')) return false;
    const style = window.getComputedStyle(el);
    return style.display !== 'none' && style.visibility !== 'hidden';
  });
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
  onListVersions,
  onGetVersion,
  onRollbackVersion,
  onSaveContent,
}: CodePanelProps) {
  const active = tabs.find((t) => t.id === activeId) ?? tabs[0];
  const [view, setView] = useState<'source' | 'preview'>('source');
  const [formatted, setFormatted] = useState(false);
  const [wrap, setWrap] = useState(false);
  const [fullscreen, setFullscreen] = useState(false);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const isMobile = useIsMobileCodePanel();
  const overlayActive = fullscreen || isMobile;
  const panelRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const fullscreenRef = useRef(fullscreen);
  fullscreenRef.current = fullscreen;
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const activeIdRef = useRef(active?.id);
  activeIdRef.current = active?.id;
  /** 编辑会话令牌：切换文件 / 重新进入或取消编辑后自增，用于丢弃异步保存的过期回调。 */
  const editTokenRef = useRef(0);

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
    editTokenRef.current += 1;
    setView('source');
    setFormatted(false);
    setEditing(false);
    setDraft('');
    setSaving(false);
    setSaveError(null);
  }, [active?.id]);

  // 文件进入流式写入或切换为只读页签时，放弃编辑态，避免覆盖模型输出。
  const canEdit =
    !!active &&
    !!onSaveContent &&
    (active.kind ?? 'file') === 'file' &&
    !active.streaming;
  useEffect(() => {
    if (!canEdit && editing) {
      editTokenRef.current += 1;
      setEditing(false);
      setDraft('');
      setSaving(false);
      setSaveError(null);
    }
  }, [canEdit, editing]);

  // Fullscreen and the narrow-view overlay behave as a modal dialog: Esc exits,
  // Tab stays inside the panel, and focus returns to the previous control on close.
  useEffect(() => {
    if (!overlayActive) return;
    const el = panelRef.current;
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const initial = focusableIn(el)[0] ?? el;
    initial?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        // 捕获阶段处理并阻止其它 Esc 监听（例如底部停靠区全屏）同时触发。
        e.stopImmediatePropagation();
        if (fullscreenRef.current) setFullscreen(false);
        else onCloseRef.current?.();
        return;
      }
      if (e.key !== 'Tab') return;
      const items = focusableIn(el);
      if (items.length === 0) {
        e.preventDefault();
        el?.focus();
        return;
      }
      const first = items[0];
      const last = items[items.length - 1];
      const active = document.activeElement;
      const outside = !(active instanceof Node) || !el?.contains(active);
      if (e.shiftKey && (outside || active === first)) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && (outside || active === last)) {
        e.preventDefault();
        first.focus();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => {
      window.removeEventListener('keydown', onKey, true);
      if (previous && previous.isConnected) previous.focus();
    };
  }, [overlayActive]);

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

  const dirty = editing && !!active && draft !== active.content;
  const effectiveContent = editing ? draft : displayContent;

  const handleTreeOpen = (id: string) => {
    if (onOpenFile) onOpenFile(id);
    else onSelect(id);
  };

  const toggleFormat = () => {
    if (!formattable) return;
    setFormatted((v) => !v);
    if (showPreview) setView('source');
  };

  const startEdit = () => {
    if (!canEdit || !active) return;
    editTokenRef.current += 1;
    setDraft(active.content);
    setEditing(true);
    setFormatted(false);
    setView('source');
    setSaveError(null);
    history.closeHistory();
  };

  const cancelEdit = () => {
    if (saving) return;
    editTokenRef.current += 1;
    setEditing(false);
    setDraft('');
    setSaveError(null);
  };

  const saveEdit = async () => {
    if (!active || !onSaveContent || !dirty || saving) return;
    if (draft.length > MAX_EDITABLE_FILE_CHARS) {
      setSaveError(`文件内容过大（最多 ${MAX_EDITABLE_FILE_CHARS} 字符）`);
      return;
    }
    const fileId = active.id;
    const token = editTokenRef.current;
    setSaving(true);
    setSaveError(null);
    try {
      await onSaveContent(fileId, draft);
      if (editTokenRef.current === token && activeIdRef.current === fileId) {
        setEditing(false);
        setDraft('');
      }
    } catch (err) {
      if (editTokenRef.current === token && activeIdRef.current === fileId) {
        setSaveError(err instanceof Error ? err.message : '保存失败');
      }
    } finally {
      if (editTokenRef.current === token) {
        setSaving(false);
      }
    }
  };

  return (
    <div
      ref={panelRef}
      className={cn(
        'relative flex h-full min-h-0 flex-col bg-[#1e1e1e] text-[#d4d4d4]',
        fullscreen && 'fixed inset-0 z-[60] h-screen w-screen',
      )}
      data-testid="code-panel"
      data-fullscreen={fullscreen ? 'true' : 'false'}
      data-overlay={overlayActive ? 'true' : 'false'}
      role={overlayActive ? 'dialog' : undefined}
      aria-modal={overlayActive ? true : undefined}
      aria-label="代码面板"
      tabIndex={overlayActive ? -1 : undefined}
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
          displayContent={effectiveContent}
          onRun={onRun}
          runBusy={runBusy || editing}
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
                displayContent={effectiveContent}
                formatted={formatted}
                wrap={wrap}
                view={view}
                historyOpen={history.historyOpen}
                showHistory={!!onListVersions && (active.kind ?? 'file') === 'file'}
                formattable={formattable}
                canEdit={canEdit}
                editing={editing}
                dirty={dirty}
                saving={saving}
                saveError={saveError}
                onStartEdit={startEdit}
                onSaveEdit={() => void saveEdit()}
                onCancelEdit={cancelEdit}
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
                {editing && active ? (
                  <CodeEditor
                    value={draft}
                    onChange={setDraft}
                    onSave={() => void saveEdit()}
                    wrap={wrap}
                    readOnly={saving}
                  />
                ) : history.showDiff && history.versionDetail ? (
                  <DiffView
                    compareVersion={history.compareVersion ?? 0}
                    diffResult={history.diffResult}
                    diffStat={history.diffStat}
                    wrap={wrap}
                    onExit={history.exitCompare}
                  />
                ) : showPreview ? (
                  <MarkdownPreview content={active.content} streaming={active.streaming} />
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
