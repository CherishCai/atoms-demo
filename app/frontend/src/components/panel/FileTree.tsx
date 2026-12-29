import { useMemo, useState, type KeyboardEvent } from 'react';
import {
  ChevronDown,
  ChevronRight,
  FileCode2,
  FileJson,
  FileTerminal,
  FileText,
  Folder,
  FolderOpen,
  Loader2,
  Pencil,
  Plus,
  Search,
  Trash2,
} from 'lucide-react';
import { cn } from '@/lib/utils';
import {
  buildFileTree,
  filterFileTree,
  type FileTreeItem,
  type FileTreeNode,
} from '@/lib/fileTree';

interface FileTreeProps {
  files: FileTreeItem[];
  activeId: string | null;
  /** Opens (or focuses) the file in the code panel tabs. */
  onOpen: (id: string) => void;
  /** 文件管理操作（不提供时隐藏对应按钮）。 */
  onCreate?: () => void;
  onRename?: (fileId: string) => void;
  onDelete?: (fileId: string) => void;
}

function FileTypeIcon({ language }: { language: string }) {
  if (language === 'json') return <FileJson className="h-3.5 w-3.5 text-[#dcb67a]" aria-hidden />;
  if (language === 'shell') {
    return <FileTerminal className="h-3.5 w-3.5 text-[#89d185]" aria-hidden />;
  }
  if (language === 'markdown' || language === 'text') {
    return <FileText className="h-3.5 w-3.5 text-[#7aa6da]" aria-hidden />;
  }
  return <FileCode2 className="h-3.5 w-3.5 text-[#7aa6da]" aria-hidden />;
}

/**
 * Dark file explorer shown in the code panel's left rail: folder / file tree built from artifact
 * paths, collapsible folders, search filter and a blue selection highlight for the active file.
 */
export function FileTree({ files, activeId, onOpen, onCreate, onRename, onDelete }: FileTreeProps) {
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set());
  const [query, setQuery] = useState('');
  const [focusedPath, setFocusedPath] = useState('');
  const activeFile = files.find((file) => file.id === activeId) ?? null;
  const hasActions = Boolean(onCreate || onRename || onDelete);

  const tree = useMemo(() => buildFileTree(files), [files]);
  const visible = useMemo(() => filterFileTree(tree, query), [tree, query]);
  const searching = query.trim().length > 0;

  const toggleFolder = (path: string) => {
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  };

  const visiblePaths = useMemo(() => {
    const paths: string[] = [];
    const walk = (nodes: FileTreeNode[]) => {
      for (const node of nodes) {
        paths.push(node.path);
        if (node.type === 'folder' && (searching || !collapsed.has(node.path))) {
          walk(node.children);
        }
      }
    };
    walk(visible);
    return paths;
  }, [visible, searching, collapsed]);
  // 焦点路径因搜索 / 折叠 / 文件删除失效时回退到首个可见节点，保证文件树始终有可 Tab 进入的入口。
  const tabbablePath = visiblePaths.includes(focusedPath) ? focusedPath : (visiblePaths[0] ?? '');

  const renderNodes = (nodes: FileTreeNode[], depth: number) =>
    nodes.map((node) => {
      const padding = 8 + depth * 12;
      if (node.type === 'folder') {
        const open = searching || !collapsed.has(node.path);
        return (
          <li key={`dir:${node.path}`} role="treeitem" aria-expanded={open}>
            <button
              type="button"
              onClick={() => toggleFolder(node.path)}
              tabIndex={tabbablePath === node.path ? 0 : -1}
              onFocus={() => setFocusedPath(node.path)}
              data-tree-path={node.path}
              className="flex h-7 w-full items-center gap-1 pr-2 text-left text-[12.5px] text-[#d4d4d4] transition-colors hover:bg-white/[0.06]"
              style={{ paddingLeft: padding }}
              aria-expanded={open}
              aria-label={`${open ? '收起' : '展开'}目录 ${node.name}`}
              title={node.path}
            >
              {open ? (
                <ChevronDown className="h-3.5 w-3.5 shrink-0 text-[#9d9d9d]" aria-hidden />
              ) : (
                <ChevronRight className="h-3.5 w-3.5 shrink-0 text-[#9d9d9d]" aria-hidden />
              )}
              {open ? (
                <FolderOpen className="h-3.5 w-3.5 shrink-0 text-[#dcb67a]" aria-hidden />
              ) : (
                <Folder className="h-3.5 w-3.5 shrink-0 text-[#dcb67a]" aria-hidden />
              )}
              <span className="truncate font-medium">{node.name}</span>
            </button>
            {open && (
              <ul role="group" className="m-0 list-none p-0">
                {renderNodes(node.children, depth + 1)}
              </ul>
            )}
          </li>
        );
      }
      const file = node.file!;
      const active = file.id === activeId;
      return (
        <li key={`file:${file.id}`} role="treeitem" aria-selected={active}>
          <button
            type="button"
            onClick={() => onOpen(file.id)}
            className={cn(
              'flex h-7 w-full items-center gap-1.5 pr-2 text-left text-[12.5px] transition-colors',
              active
                ? 'bg-[#2d4686] text-white'
                : 'text-[#c8c8c8] hover:bg-white/[0.06] hover:text-white',
            )}
            style={{ paddingLeft: padding + 16 }}
            aria-label={`打开文件 ${file.path}`}
            aria-current={active ? 'true' : undefined}
            title={file.path}
            tabIndex={tabbablePath === node.path ? 0 : -1}
            onFocus={() => setFocusedPath(node.path)}
            data-tree-path={node.path}
          >
            <FileTypeIcon language={file.language} />
            <span className="truncate">{node.name}</span>
            {file.streaming && (
              <Loader2 className="ml-auto h-3 w-3 shrink-0 animate-spin text-[#7fb3ff]" aria-hidden />
            )}
          </button>
        </li>
      );
    });

  const handleTreeKeyDown = (event: KeyboardEvent<HTMLUListElement>) => {
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
    const buttons = Array.from(
      event.currentTarget.querySelectorAll<HTMLButtonElement>('button'),
    );
    const idx = buttons.indexOf(document.activeElement as HTMLButtonElement);
    if (idx < 0) return;
    event.preventDefault();
    let next: number;
    if (event.key === 'ArrowDown') next = (idx + 1) % buttons.length;
    else if (event.key === 'ArrowUp') next = (idx - 1 + buttons.length) % buttons.length;
    else if (event.key === 'Home') next = 0;
    else next = buttons.length - 1;
    const target = buttons[next];
    target?.focus();
    const path = target?.getAttribute('data-tree-path');
    if (path) setFocusedPath(path);
  };

  return (
    <div
      className="flex h-full min-h-0 w-[196px] shrink-0 flex-col border-r border-black/50 bg-[#181818]"
      data-testid="file-tree"
      aria-label="文件目录树"
    >
      <div className="flex shrink-0 items-center gap-1.5 border-b border-black/40 px-2 py-2">
        <Search className="h-3.5 w-3.5 shrink-0 text-[#8a8a8a]" aria-hidden />
        <input
          type="search"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="搜索文件"
          aria-label="搜索文件"
          className="w-full min-w-0 bg-transparent text-[12px] text-[#e0e0e0] outline-hidden placeholder:text-[#7a7a7a]"
        />
      </div>
      {hasActions && (
        <div className="flex shrink-0 items-center gap-1 border-b border-black/40 px-2 py-1.5">
          {onCreate && (
            <button
              type="button"
              onClick={onCreate}
              aria-label="新建文件"
              title="新建文件"
              className="inline-flex h-6 items-center gap-1 rounded px-1.5 text-[11.5px] font-medium text-[#c5c5c5] transition-colors hover:bg-white/10 hover:text-white"
            >
              <Plus className="h-3 w-3" aria-hidden />
              新建
            </button>
          )}
          {onRename && activeFile && (
            <button
              type="button"
              onClick={() => onRename(activeFile.id)}
              disabled={activeFile.streaming}
              aria-label={`重命名文件 ${activeFile.name}`}
              title={activeFile.streaming ? '文件正在写入，暂不可重命名' : '重命名当前文件'}
              className="inline-flex h-6 items-center gap-1 rounded px-1.5 text-[11.5px] font-medium text-[#c5c5c5] transition-colors hover:bg-white/10 hover:text-white disabled:cursor-not-allowed disabled:opacity-40"
            >
              <Pencil className="h-3 w-3" aria-hidden />
              重命名
            </button>
          )}
          {onDelete && activeFile && (
            <button
              type="button"
              onClick={() => onDelete(activeFile.id)}
              disabled={activeFile.streaming}
              aria-label={`删除文件 ${activeFile.name}`}
              title={activeFile.streaming ? '文件正在写入，暂不可删除' : '删除当前文件'}
              className="ml-auto inline-flex h-6 items-center gap-1 rounded px-1.5 text-[11.5px] font-medium text-[#c5c5c5] transition-colors hover:bg-destructive/20 hover:text-[#f48771] disabled:cursor-not-allowed disabled:opacity-40"
            >
              <Trash2 className="h-3 w-3" aria-hidden />
              删除
            </button>
          )}
        </div>
      )}
      <div className="scroll-dark min-h-0 flex-1 overflow-auto py-1">
        {visible.length === 0 ? (
          <p className="px-3 py-4 text-center text-[12px] text-[#8a8a8a]">没有匹配的文件</p>
        ) : (
          <ul role="tree" aria-label="工作区文件" onKeyDown={handleTreeKeyDown} className="m-0 list-none p-0">
            {renderNodes(visible, 0)}
          </ul>
        )}
      </div>
    </div>
  );
}
