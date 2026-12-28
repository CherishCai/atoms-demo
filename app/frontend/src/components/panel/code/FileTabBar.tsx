import { useEffect, useRef, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { FileCode2, FileJson, FileText, Hash, Loader2, X } from 'lucide-react';
import { cn } from '@/lib/utils';
import type { CodeTab } from './types';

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

interface FileTabBarProps {
  tabs: CodeTab[];
  activeId: string | undefined;
  onSelect: (id: string) => void;
  onCloseTab: (id: string) => void;
}

/** Horizontal strip of open file tabs with roving tabindex and arrow-key navigation. */
export function FileTabBar({ tabs, activeId, onSelect, onCloseTab }: FileTabBarProps) {
  const focusTimerRef = useRef<number | null>(null);
  useEffect(
    () => () => {
      if (focusTimerRef.current !== null) window.clearTimeout(focusTimerRef.current);
    },
    [],
  );

  const handleTabKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>, currentId: string) => {
    const idx = tabs.findIndex((t) => t.id === currentId);
    if (idx < 0 || tabs.length === 0) return;
    let next: number;
    if (event.key === 'ArrowRight') next = (idx + 1) % tabs.length;
    else if (event.key === 'ArrowLeft') next = (idx - 1 + tabs.length) % tabs.length;
    else if (event.key === 'Home') next = 0;
    else if (event.key === 'End') next = tabs.length - 1;
    else return;
    event.preventDefault();
    const nextId = tabs[next].id;
    onSelect(nextId);
    if (focusTimerRef.current !== null) window.clearTimeout(focusTimerRef.current);
    focusTimerRef.current = window.setTimeout(() => {
      focusTimerRef.current = null;
      document.getElementById(`code-tab-${nextId}`)?.focus();
    }, 0);
  };

  return (
    <div
      className="scroll-thin flex min-w-0 flex-1 items-stretch overflow-x-auto"
      role="tablist"
      aria-label="已打开的文件"
    >
      {tabs.map((tab) => {
        const Icon = iconFor(tab);
        const isActive = activeId === tab.id;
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
              id={`code-tab-${tab.id}`}
              type="button"
              role="tab"
              aria-selected={isActive}
              tabIndex={isActive ? 0 : -1}
              onClick={() => onSelect(tab.id)}
              onKeyDown={(event) => handleTabKeyDown(event, tab.id)}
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
  );
}
