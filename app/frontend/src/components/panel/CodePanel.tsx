import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Loader2 } from 'lucide-react';
import { cn } from '@/lib/utils';
import { setEditorDraftState, setEditorLeaveGuard } from '@/lib/editorLeaveGuard';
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
import { DeleteFileDialog, NewFileDialog, RenameFileDialog } from './code/FileDialogs';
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
  'a[href], button:not([disabled]), input:not([disabled]), textarea:not([disabled]), select:not([disabled]), [contenteditable="true"], [tabindex]:not([tabindex="-1"])';

interface EditorNavigateEvent extends Event {
  navigationType?: string;
  destination?: { url?: string };
}

function confirmDiscard(message: string): boolean {
  if (typeof window === 'undefined' || typeof window.confirm !== 'function') return true;
  return window.confirm(message);
}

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
  onLoadContent,
  onCreateFile,
  onRenameFile,
  onDeleteFile,
}: CodePanelProps) {
  const active = tabs.find((t) => t.id === activeId) ?? tabs[0];
  /** 文件管理弹窗：新建 / 重命名 / 删除（同一时刻最多一个）。 */
  const [fileDialog, setFileDialog] = useState<
    | { kind: 'new' }
    | { kind: 'rename'; file: FileTreeItem }
    | { kind: 'delete'; file: FileTreeItem }
    | null
  >(null);
  const [view, setView] = useState<'source' | 'preview'>('source');
  const [formatted, setFormatted] = useState(false);
  const [wrap, setWrap] = useState(false);
  const [fullscreen, setFullscreen] = useState(false);
  const [editing, setEditing] = useState(false);
  /** 正在编辑的文件 id：外部切换活动文件时据此识别并保留/确认草稿。 */
  const [editingFileId, setEditingFileId] = useState<string | null>(null);
  const [draft, setDraft] = useState('');
  /** 进入编辑态时的文件内容，用于判断用户改动与外部更新冲突。 */
  const [baseline, setBaseline] = useState('');
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  /** 按文件跟踪按需加载正文的状态（loading / loaded / error），loaded 用于空文件避免重复请求。 */
  const [contentLoadById, setContentLoadById] = useState<
    Record<string, { status: 'loading' | 'loaded' | 'error'; error?: string }>
  >({});
  const contentLoadInFlightRef = useRef<Set<string>>(new Set());
  const mountedRef = useRef(true);
  const isMobile = useIsMobileCodePanel();
  const overlayActive = fullscreen || isMobile;
  const panelRef = useRef<HTMLDivElement>(null);
  const fullscreenRef = useRef(fullscreen);
  fullscreenRef.current = fullscreen;
  const onCloseRef = useRef<() => void>(onClose);
  const onSelectRef = useRef(onSelect);
  onSelectRef.current = onSelect;
  const activeIdRef = useRef(active?.id);
  activeIdRef.current = active?.id;
  const prevActiveIdRef = useRef(active?.id);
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

  const requestLoadContent = useCallback(
    (fileId: string) => {
      if (!onLoadContent || contentLoadInFlightRef.current.has(fileId)) return;
      contentLoadInFlightRef.current.add(fileId);
      setContentLoadById((prev) => ({ ...prev, [fileId]: { status: 'loading' } }));
      void (async () => {
        try {
          await onLoadContent(fileId);
          if (!mountedRef.current) return;
          setContentLoadById((prev) => ({ ...prev, [fileId]: { status: 'loaded' } }));
        } catch (err) {
          if (!mountedRef.current) return;
          setContentLoadById((prev) => ({
            ...prev,
            [fileId]: {
              status: 'error',
              error: err instanceof Error && err.message ? err.message : '文件内容加载失败',
            },
          }));
        } finally {
          contentLoadInFlightRef.current.delete(fileId);
        }
      })();
    },
    [onLoadContent],
  );

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  /** 活动文件待加载正文（非流式、声明有正文体积且正文为空），且调用方提供了按需加载回调。 */
  const declaredContentSize = active?.size_bytes === undefined || active.size_bytes > 0;
  const contentPending =
    !!activeFileId && !!active && (active.kind ?? 'file') === 'file' &&
    !active.streaming && active.content === '' && declaredContentSize && !!onLoadContent;
  const activeContentLoad = activeFileId ? contentLoadById[activeFileId] : undefined;
  const contentLoading =
    contentPending && (activeContentLoad === undefined || activeContentLoad.status === 'loading');
  const contentLoadError =
    contentPending && activeContentLoad?.status === 'error'
      ? activeContentLoad.error ?? '文件内容加载失败'
      : null;
  /** 正文尚未可用（加载中或加载失败）：依赖正文的编辑 / 格式化 / 复制 / 下载等操作需禁用。 */
  const contentUnavailable = contentLoading || !!contentLoadError;

  // 内容通过其他途径到达（流式 / 编辑 / 刷新水合）后清除 loaded 标记：
  // 若后续 refreshSession 重新把正文覆盖为空，仍可再次触发按需加载。
  useEffect(() => {
    if (!activeFileId || !active || active.content === '') return;
    setContentLoadById((prev) => {
      if (!(activeFileId in prev)) return prev;
      const next = { ...prev };
      delete next[activeFileId];
      return next;
    });
  }, [activeFileId, active]);

  // 活动文件处于 pending 时自动加载一次；loading / loaded / error 状态不重复请求。
  useEffect(() => {
    if (!activeFileId || !contentPending || !onLoadContent) return;
    if (activeContentLoad) return;
    requestLoadContent(activeFileId);
  }, [activeFileId, contentPending, activeContentLoad, onLoadContent, requestLoadContent]);

  // markdown files default to the source view while streaming; preview is one click away.
  const isMarkdown = active?.language === 'markdown';
  const showPreview = isMarkdown && view === 'preview' && !formatted && !contentUnavailable;
  const formattable = !!active && canFormat(active.language) && !contentUnavailable;
  const displayContent = useMemo(() => {
    if (!active) return '';
    return formatted ? formatCode(active.content, active.language) : active.content;
  }, [active, formatted]);

  const editingActive = editing && !!active && active.id === editingFileId;
  const hasConflict =
    editingActive &&
    !!active &&
    active.content !== baseline &&
    draft !== active.content;
  const dirty = editingActive && !!active && draft !== active.content;
  /**
   * 未保存草稿判定不依赖 active 是否仍指向 editingFileId：
   * 外部切换取消、父组件未能切回原文件或 active 暂时变化时，离开守卫与草稿保护仍需生效。
   */
  const hasUnsavedDraft = editing && draft !== baseline;
  const hasUnsavedDraftRef = useRef(hasUnsavedDraft);
  hasUnsavedDraftRef.current = hasUnsavedDraft;

  const clearEditState = () => {
    editTokenRef.current += 1;
    setEditing(false);
    setEditingFileId(null);
    setDraft('');
    setBaseline('');
    setSaving(false);
    setSaveError(null);
  };

  // 有未保存改动时，离开页面需要浏览器确认。
  useEffect(() => {
    if (!hasUnsavedDraft) return;
    const handleBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', handleBeforeUnload);
    return () => window.removeEventListener('beforeunload', handleBeforeUnload);
  }, [hasUnsavedDraft]);

  // 有未保存草稿时拦截站内链接跳转（侧栏 / 页头链接等）、浏览器前进后退与命令式导航守卫，
  // 并登记草稿状态供工作区快照恢复等操作提前确认。
  useEffect(() => {
    if (!hasUnsavedDraft) return;
    const clearDraftState = setEditorDraftState(true);
    const guard = () => confirmDiscard('当前文件有未保存的修改，确定离开当前页面？');
    const clearGuard = setEditorLeaveGuard(guard);
    const onClick = (event: MouseEvent) => {
      const target = event.target as Element | null;
      const anchor = target?.closest?.('a[href]') as HTMLAnchorElement | null;
      if (!anchor) return;
      const href = anchor.getAttribute('href') ?? '';
      if (!href.startsWith('/') || href.startsWith('#')) return;
      if (!guard()) {
        event.preventDefault();
        event.stopPropagation();
      }
    };
    document.addEventListener('click', onClick, true);
    // Navigation API 在浏览器真正切换历史条目前派发可取消的 navigate 事件；取消后地址栏与草稿均保持不变。
    const navigation = (
      window as unknown as {
        navigation?: {
          addEventListener: (type: 'navigate', listener: (event: EditorNavigateEvent) => void) => void;
          removeEventListener: (type: 'navigate', listener: (event: EditorNavigateEvent) => void) => void;
        };
      }
    ).navigation;
    let clearNavigationGuard: (() => void) | null = null;
    if (navigation) {
      const onNavigate = (event: EditorNavigateEvent) => {
        if (event.navigationType !== 'traverse' || event.defaultPrevented || !event.cancelable) return;
        const destination = event.destination?.url;
        if (destination) {
          try {
            const target = new URL(destination, window.location.href);
            const current = window.location;
            if (
              target.pathname === current.pathname &&
              target.search === current.search &&
              target.hash === current.hash
            ) {
              return;
            }
          } catch {
            // 无法解析目标地址时仍按离开处理。
          }
        }
        if (!guard()) event.preventDefault();
      };
      navigation.addEventListener('navigate', onNavigate);
      clearNavigationGuard = () => navigation.removeEventListener('navigate', onNavigate);
    }
    return () => {
      document.removeEventListener('click', onClick, true);
      clearNavigationGuard?.();
      clearGuard();
      clearDraftState();
    };
  }, [hasUnsavedDraft]);

  // 活动文件变化：区分内部已确认切换与外部（agent / 路由变化）切换，外部切换时确认或回退。
  useEffect(() => {
    const nextId = active?.id;
    const prevId = prevActiveIdRef.current;
    if (nextId === prevId) return;
    prevActiveIdRef.current = nextId;
    if (editingFileId && nextId === editingFileId) return;
    if (hasUnsavedDraft && editingFileId) {
      if (!confirmDiscard('当前文件有未保存的修改，确定放弃并切换？')) {
        if (tabs.some((t) => t.id === editingFileId)) {
          onSelectRef.current(editingFileId);
          return;
        }
        // 原编辑文件已不在当前页签中，无法切回：明确确认后清理编辑态；取消则继续保留草稿保护。
        if (!confirmDiscard('原编辑文件已关闭，无法恢复未保存的修改，确定放弃草稿并继续？')) {
          return;
        }
      }
    }
    editTokenRef.current += 1;
    setView('source');
    setFormatted(false);
    setEditing(false);
    setEditingFileId(null);
    setDraft('');
    setBaseline('');
    setSaving(false);
    setSaveError(null);
  }, [active?.id, editingFileId, hasUnsavedDraft, tabs]);

  // 草稿被手动改成与最新文件内容一致时同步基线，避免残留过期冲突状态。
  useEffect(() => {
    if (editingActive && active && draft === active.content && baseline !== active.content) {
      setBaseline(active.content);
    }
  }, [editingActive, active, draft, baseline]);

  // 文件进入流式写入或变为只读页签时，先确认是否放弃未保存草稿；取消则暂留草稿并只读展示。
  const canEdit =
    !!active &&
    !!onSaveContent &&
    (active.kind ?? 'file') === 'file' &&
    !active.streaming &&
    !contentUnavailable;
  useEffect(() => {
    // 仅在活动文件仍是正在编辑的文件时处理；外部切换取消回退期间 active 暂时变化不得清空草稿。
    if (!editing || !editingFileId || active?.id !== editingFileId) return;
    if (!canEdit) {
      if (
        hasUnsavedDraftRef.current &&
        !confirmDiscard('文件正在更新或不可编辑，确定放弃未保存的修改？')
      ) {
        return;
      }
      editTokenRef.current += 1;
      setEditing(false);
      setEditingFileId(null);
      setDraft('');
      setBaseline('');
      setSaving(false);
      setSaveError(null);
    }
  }, [canEdit, editing, editingFileId, active?.id]);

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
    // oxlint-disable-next-line react/exhaustive-deps
  }, [active?.content]);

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

  const effectiveContent = editingActive ? draft : displayContent;

  const discardEdit = () => {
    clearEditState();
  };

  /** 文件管理操作前保护未保存草稿：有草稿时先确认放弃，取消则中止操作。 */
  const confirmDraftForFileAction = (): boolean => {
    if (!hasUnsavedDraft) return true;
    if (!confirmDiscard('当前文件有未保存的修改，确定放弃并继续文件操作？')) return false;
    discardEdit();
    return true;
  };

  const openNewFileDialog = () => {
    if (!onCreateFile) return;
    if (!confirmDraftForFileAction()) return;
    setFileDialog({ kind: 'new' });
  };

  const openRenameFileDialog = (fileId: string) => {
    if (!onRenameFile) return;
    const file = treeFiles.find((f) => f.id === fileId);
    if (!file || file.streaming) return;
    if (!confirmDraftForFileAction()) return;
    setFileDialog({ kind: 'rename', file });
  };

  const openDeleteFileDialog = (fileId: string) => {
    if (!onDeleteFile) return;
    const file = treeFiles.find((f) => f.id === fileId);
    if (!file || file.streaming) return;
    if (!confirmDraftForFileAction()) return;
    setFileDialog({ kind: 'delete', file });
  };

  const handleClosePanel = () => {
    if (hasUnsavedDraft && !confirmDiscard('当前文件有未保存的修改，确定放弃并关闭？')) return;
    if (hasUnsavedDraft) discardEdit();
    onClose();
  };
  onCloseRef.current = handleClosePanel;

  const handleTreeOpen = (id: string) => {
    if (hasUnsavedDraft && id !== editingFileId && id !== active?.id) {
      if (!confirmDiscard('当前文件有未保存的修改，确定放弃并切换？')) return;
      discardEdit();
    }
    if (onOpenFile) onOpenFile(id);
    else onSelect(id);
  };

  const handleSelect = (id: string) => {
    if (hasUnsavedDraft && id !== editingFileId && id !== active?.id) {
      if (!confirmDiscard('当前文件有未保存的修改，确定放弃并切换？')) return;
      discardEdit();
    }
    onSelect(id);
  };

  const handleCloseTab = (id: string) => {
    if (hasUnsavedDraft && id === editingFileId) {
      if (!confirmDiscard('当前文件有未保存的修改，确定放弃并关闭？')) return;
      discardEdit();
    }
    onCloseTab(id);
  };

  const toggleFormat = () => {
    if (!formattable) return;
    setFormatted((v) => !v);
    if (showPreview) setView('source');
  };

  const startEdit = () => {
    if (!canEdit || !active) return;
    editTokenRef.current += 1;
    setBaseline(active.content);
    setDraft(active.content);
    setEditing(true);
    setEditingFileId(active.id);
    setFormatted(false);
    setView('source');
    setSaveError(null);
    history.closeHistory();
  };

  const cancelEdit = () => {
    if (saving) return;
    discardEdit();
  };

  const reloadLatest = () => {
    discardEdit();
  };

  const saveEdit = async (options?: { skipConflictConfirm?: boolean }) => {
    if (!active || !onSaveContent || !dirty || saving || !canEdit) return;
    if (draft.length > MAX_EDITABLE_FILE_CHARS) {
      setSaveError(`文件内容过大（最多 ${MAX_EDITABLE_FILE_CHARS} 字符）`);
      return;
    }
    if (
      hasConflict &&
      !options?.skipConflictConfirm &&
      !confirmDiscard('文件已被更新，继续保存将覆盖最新内容，确定仍然保存？')
    ) {
      return;
    }
    const fileId = active.id;
    const token = editTokenRef.current;
    setSaving(true);
    setSaveError(null);
    try {
      await onSaveContent(fileId, draft);
      if (editTokenRef.current === token && activeIdRef.current === fileId) {
        clearEditState();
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
          onSelect={handleSelect}
          onCloseTab={handleCloseTab}
        />
        <div className="flex shrink-0">
          <PanelActions
            active={active}
            displayContent={effectiveContent}
            onRun={onRun}
            runBusy={runBusy || editing || contentUnavailable}
            contentUnavailable={contentUnavailable}
            fullscreen={fullscreen}
            onToggleFullscreen={() => setFullscreen((v) => !v)}
            onClose={handleClosePanel}
          />
        </div>
      </div>

      <div className="flex min-h-0 flex-1">
        {(!history.historyOpen || fullscreen) && (
          <FileTree
            files={treeFiles}
            activeId={activeFileId}
            onOpen={handleTreeOpen}
            onCreate={onCreateFile ? openNewFileDialog : undefined}
            onRename={onRenameFile ? openRenameFileDialog : undefined}
            onDelete={onDeleteFile ? openDeleteFileDialog : undefined}
          />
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

              {hasConflict && (
                <div
                  role="status"
                  data-testid="code-panel-conflict"
                  className="flex shrink-0 flex-wrap items-center gap-2 border-b border-[#f59e0b]/30 bg-[#f59e0b]/10 px-3 py-1.5 text-[11.5px] text-[#fbbf24]"
                >
                  <span className="min-w-0 flex-1">文件已被更新，继续保存将覆盖最新内容</span>
                  <button
                    type="button"
                    onClick={reloadLatest}
                    aria-label="重新加载最新内容"
                    title="放弃当前草稿并载入最新文件内容"
                    className="inline-flex h-6 items-center rounded px-2 text-[11px] font-medium text-[#fbbf24] transition-colors hover:bg-white/10"
                  >
                    重新加载最新内容
                  </button>
                  <button
                    type="button"
                    onClick={() => void saveEdit({ skipConflictConfirm: true })}
                    disabled={saving || !canEdit}
                    aria-label="仍然保存"
                    title="确认后用当前草稿覆盖最新内容"
                    className="inline-flex h-6 items-center rounded bg-[#f59e0b] px-2 text-[11px] font-semibold text-black transition-colors hover:bg-[#fbbf24] disabled:opacity-40"
                  >
                    仍然保存
                  </button>
                </div>
              )}

              {/* Editor body */}
              <div
                className="scroll-dark min-h-0 flex-1 overflow-auto"
                data-testid="code-panel-body"
              >
                {contentLoading ? (
                  <div
                    role="status"
                    data-testid="code-panel-content-loading"
                    className="flex h-full items-center justify-center gap-2 text-[13px] text-[#9d9d9d]"
                  >
                    <Loader2 className="h-4 w-4 animate-spin" aria-hidden />
                    正在加载文件内容…
                  </div>
                ) : contentLoadError ? (
                  <div
                    role="alert"
                    data-testid="code-panel-content-error"
                    className="flex h-full flex-col items-center justify-center gap-2 px-4 text-center text-[13px] text-[#f48771]"
                  >
                    <span>文件内容加载失败：{contentLoadError}</span>
                    <button
                      type="button"
                      onClick={() => {
                        if (active?.id) requestLoadContent(active.id);
                      }}
                      aria-label="重试加载文件内容"
                      className="inline-flex h-7 items-center rounded bg-[#3b82f6] px-3 text-[12px] font-semibold text-white transition-colors hover:bg-[#2f6fd8]"
                    >
                      重试
                    </button>
                  </div>
                ) : editingActive && active ? (
                  <CodeEditor
                    value={draft}
                    onChange={setDraft}
                    onSave={() => void saveEdit()}
                    language={active.language}
                    wrap={wrap}
                    readOnly={saving || !canEdit}
                  />
                ) : history.showDiff && history.versionDetail ? (
                  <DiffView
                    compareVersion={history.compareVersion ?? 0}
                    diffResult={history.diffResult}
                    diffStat={history.diffStat}
                    language={active.language}
                    wrap={wrap}
                    onExit={history.exitCompare}
                  />
                ) : showPreview ? (
                  <MarkdownPreview content={active.content} streaming={active.streaming} />
                ) : (
                  <SourceCodeView
                    active={active}
                    displayContent={displayContent}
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
      {fileDialog?.kind === 'new' && (
        <NewFileDialog
          onClose={() => setFileDialog(null)}
          onCreate={async (input) => {
            if (!onCreateFile) return;
            const created = await onCreateFile(input);
            if (created && 'id' in created) {
              if (onOpenFile) onOpenFile(created.id);
              else onSelect(created.id);
            }
          }}
        />
      )}
      {fileDialog?.kind === 'rename' && (
        <RenameFileDialog
          currentPath={fileDialog.file.path}
          onClose={() => setFileDialog(null)}
          onRename={async (input) => {
            if (onRenameFile) await onRenameFile(fileDialog.file.id, input);
          }}
        />
      )}
      {fileDialog?.kind === 'delete' && (
        <DeleteFileDialog
          path={fileDialog.file.path}
          onClose={() => setFileDialog(null)}
          onDelete={async () => {
            if (onDeleteFile) await onDeleteFile(fileDialog.file.id);
            if (editingFileId === fileDialog.file.id) discardEdit();
          }}
        />
      )}
    </div>
  );
}
