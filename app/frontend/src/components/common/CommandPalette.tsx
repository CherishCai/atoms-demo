import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ComponentType,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react';
import { useNavigate } from 'react-router-dom';
import { FolderKanban, Home, Search, Settings } from 'lucide-react';
import { useModalFocus } from '@/hooks/useModalFocus';
import { isPaletteShortcut } from '@/lib/shortcuts';
import { cn } from '@/lib/utils';

/** 全局搜索事件：未传入 `onOpenSearch` 时由命令面板派发，侧栏监听后打开搜索弹层。 */
export const OPEN_GLOBAL_SEARCH_EVENT = 'atoms:open-global-search';

export interface CommandPaletteAction {
  id: string;
  label: string;
  /** 右侧辅助说明 / 分组提示。 */
  hint?: string;
  /** 额外搜索关键词（中英文均可）。 */
  keywords?: string[];
  icon?: ComponentType<{ className?: string }>;
  run: () => void;
}

export interface CommandPaletteProps {
  open: boolean;
  onClose: () => void;
  /** 触发全局搜索弹层；未提供时派发 `OPEN_GLOBAL_SEARCH_EVENT`。 */
  onOpenSearch?: () => void;
  /** 追加到内置动作之后的额外命令。 */
  extraActions?: CommandPaletteAction[];
}

/**
 * 命令面板：Cmd/Ctrl+K 打开 / 关闭，支持输入过滤、↑/↓ 选择、Enter 执行、Esc 关闭，
 * 复用 `useModalFocus` 实现焦点陷阱与焦点归还。默认动作：回首页、项目页、连接设置、打开搜索。
 */
export function CommandPalette({
  open,
  onClose,
  onOpenSearch,
  extraActions,
}: CommandPaletteProps) {
  const navigate = useNavigate();
  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);

  const containerRef = useModalFocus<HTMLDivElement>({
    open,
    onClose,
    initialFocusRef: inputRef,
  });

  // 内嵌场景由上层直接传入 onOpenSearch，仅独立场景派发全局事件，避免重复触发。
  const triggerSearch = useCallback(() => {
    if (onOpenSearch) {
      onOpenSearch();
      return;
    }
    window.dispatchEvent(new CustomEvent(OPEN_GLOBAL_SEARCH_EVENT));
  }, [onOpenSearch]);

  const actions = useMemo<CommandPaletteAction[]>(() => {
    const builtin: CommandPaletteAction[] = [
      {
        id: 'home',
        label: '回首页',
        hint: '首页',
        keywords: ['home', 'index', '首页'],
        icon: Home,
        run: () => navigate('/'),
      },
      {
        id: 'projects',
        label: '项目页',
        hint: '项目',
        keywords: ['projects', 'project', '项目'],
        icon: FolderKanban,
        run: () => navigate('/projects'),
      },
      {
        id: 'settings',
        label: '连接设置',
        hint: '设置',
        keywords: ['settings', 'connection', 'token', '连接', '设置'],
        icon: Settings,
        run: () => navigate('/settings'),
      },
      {
        id: 'search',
        label: '打开搜索',
        hint: '搜索消息与文件',
        keywords: ['search', 'find', '搜索', '查找'],
        icon: Search,
        run: triggerSearch,
      },
    ];
    return extraActions && extraActions.length > 0 ? [...builtin, ...extraActions] : builtin;
  }, [extraActions, navigate, triggerSearch]);

  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase();
    if (!needle) return actions;
    return actions.filter((action) =>
      [action.label, action.hint ?? '', ...(action.keywords ?? [])].some((text) =>
        text.toLowerCase().includes(needle),
      ),
    );
  }, [actions, query]);

  // 打开时重置过滤与选中项。
  useEffect(() => {
    if (!open) return;
    setQuery('');
    setActiveIndex(0);
  }, [open]);

  // 打开状态下再次按 Cmd/Ctrl+K 关闭面板（IME 组合输入与长按重复不拦截）。
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (!isPaletteShortcut(event)) return;
      event.preventDefault();
      onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onClose]);

  const runAction = useCallback(
    (action: CommandPaletteAction) => {
      onClose();
      action.run();
    },
    [onClose],
  );

  const safeActiveIndex = filtered.length === 0 ? 0 : Math.min(activeIndex, filtered.length - 1);
  const activeAction = filtered[safeActiveIndex];

  const handleDialogKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      if (filtered.length === 0) return;
      setActiveIndex((index) => (index + 1) % filtered.length);
      return;
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault();
      if (filtered.length === 0) return;
      setActiveIndex((index) => (index - 1 + filtered.length) % filtered.length);
      return;
    }
    if (event.key === 'Enter') {
      // 焦点在选项按钮上时交给原生 click，避免重复执行。
      if (event.target instanceof HTMLElement && event.target.closest('button')) return;
      if (filtered.length === 0) return;
      event.preventDefault();
      const action = filtered[safeActiveIndex] ?? filtered[0];
      if (action) runAction(action);
    }
  };

  if (!open) return null;

  return (
    <div
      ref={containerRef}
      tabIndex={-1}
      role="dialog"
      aria-modal="true"
      aria-label="命令面板"
      data-testid="command-palette"
      className="fixed inset-0 z-[85] flex items-start justify-center bg-black/45 p-4 pt-[12vh]"
      onKeyDown={handleDialogKeyDown}
    >
      <div className="flex max-h-[74vh] w-full max-w-lg flex-col overflow-hidden rounded-2xl border border-line bg-surface shadow-2xl">
        <div className="flex items-center gap-2 border-b border-line px-4 py-3">
          <Search className="h-4 w-4 shrink-0 text-ink-muted" aria-hidden />
          <input
            ref={inputRef}
            value={query}
            onChange={(event) => {
              setQuery(event.target.value);
              setActiveIndex(0);
            }}
            placeholder="输入命令或搜索动作…"
            role="combobox"
            aria-label="命令搜索"
            aria-autocomplete="list"
            aria-haspopup="listbox"
            aria-expanded={filtered.length > 0}
            aria-controls="command-palette-list"
            aria-activedescendant={
              activeAction ? `command-option-${activeAction.id}` : undefined
            }
            maxLength={120}
            className="h-9 min-w-0 flex-1 rounded-lg border border-line bg-canvas px-3 text-[13px] text-ink outline-none focus:border-ink/30"
          />
          <kbd className="hidden shrink-0 rounded-md border border-line bg-canvas px-1.5 py-0.5 text-[10.5px] font-medium text-ink-muted sm:inline-block">
            Esc
          </kbd>
        </div>

        <div className="scroll-thin min-h-0 flex-1 overflow-auto px-2 py-2">
          {filtered.length === 0 ? (
            <p className="py-6 text-center text-[12.5px] text-ink-muted">没有匹配的命令</p>
          ) : (
            <ul
              id="command-palette-list"
              role="listbox"
              aria-label="可用命令"
              className="space-y-1"
            >
              {filtered.map((action, index) => {
                const Icon = action.icon;
                const active = index === safeActiveIndex;
                return (
                  <li key={action.id} role="presentation">
                    <button
                      type="button"
                      id={`command-option-${action.id}`}
                      role="option"
                      aria-selected={active}
                      tabIndex={-1}
                      onMouseEnter={() => setActiveIndex(index)}
                      onClick={() => runAction(action)}
                      aria-label={action.label}
                      data-active={active ? 'true' : undefined}
                      className={cn(
                        'flex w-full items-center gap-2.5 rounded-xl px-3 py-2 text-left text-[13px] transition-colors',
                        active
                          ? 'bg-secondary text-ink'
                          : 'text-ink-muted hover:bg-secondary/70 hover:text-ink',
                      )}
                    >
                      {Icon && <Icon className="h-4 w-4 shrink-0" aria-hidden />}
                      <span className="min-w-0 flex-1 truncate font-medium text-ink">
                        {action.label}
                      </span>
                      {action.hint && (
                        <span className="shrink-0 truncate text-[11px] text-ink-muted">
                          {action.hint}
                        </span>
                      )}
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </div>

        <div className="flex items-center gap-3 border-t border-line px-4 py-2 text-[11px] text-ink-muted">
          <span>↑↓ 选择</span>
          <span>Enter 执行</span>
          <span>Esc 关闭</span>
        </div>
      </div>
    </div>
  );
}
