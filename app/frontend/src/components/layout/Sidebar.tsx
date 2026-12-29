import { useEffect, useMemo, useRef, useState } from 'react';
import { NavLink, useLocation, useNavigate } from 'react-router-dom';
import {
  Bell,
  Clock3,
  FolderKanban,
  Home,
  Layers,
  LogOut,
  PanelLeftClose,
  PanelLeftOpen,
  Plus,
  Search,
  Settings,
  X,
} from 'lucide-react';
import { useAuth } from '@/lib/authContext';
import { cn } from '@/lib/utils';
import { useWorkspaceActions, useWorkspaceProjectsSessions } from '@/lib/workspace';
import { confirmEditorLeave } from '@/lib/editorLeaveGuard';
import { relativeTime } from '@/lib/format';
import { isRemoteDataEnabled } from '@/lib/remoteData';
import { useComingSoon } from '@/components/common/ComingSoon';
import { SearchDialog } from '@/components/layout/SearchDialog';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import {
  WORKSPACE_AVATAR_TEXT,
  WORKSPACE_DISPLAY_NAME,
  WORKSPACE_OWNER_LABEL,
} from '@/components/common/workspaceIdentity';

interface SidebarProps {
  collapsed: boolean;
  onToggleCollapsed: () => void;
  mobileOpen: boolean;
  onCloseMobile: () => void;
}

const NAV_ITEMS = [
  { label: '首页', icon: Home, to: '/', match: (p: string) => p === '/' },
  {
    label: '资源',
    icon: Layers,
    to: '/coming-soon/resources',
    match: (p: string) => p.startsWith('/coming-soon/resources'),
  },
  {
    label: '项目',
    icon: FolderKanban,
    to: '/projects',
    match: (p: string) => p.startsWith('/projects'),
  },
  {
    label: '定时任务',
    icon: Clock3,
    to: '/coming-soon/schedules',
    match: (p: string) => p.startsWith('/coming-soon/schedules'),
  },
];

export function Sidebar({ collapsed, onToggleCollapsed, mobileOpen, onCloseMobile }: SidebarProps) {
  const { projects, sessions, active_project_id } = useWorkspaceProjectsSessions();
  const { setActiveSession, setActiveProject } = useWorkspaceActions();
  const { authEnabled, username, logout } = useAuth();
  const { openComingSoon } = useComingSoon();
  const navigate = useNavigate();
  const location = useLocation();
  const [searchOpen, setSearchOpen] = useState(false);
  const globalSearchEnabled = isRemoteDataEnabled();

  useEffect(() => {
    onCloseMobile();
    // oxlint-disable-next-line react/exhaustive-deps
  }, [location.pathname]);

  const asideRef = useRef<HTMLElement>(null);
  useEffect(() => {
    if (!mobileOpen) return;
    const el = asideRef.current;
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const focusables = () =>
      el
        ? Array.from(
            el.querySelectorAll<HTMLElement>(
              'a[href], button:not([disabled]), input:not([disabled]), [tabindex]:not([tabindex="-1"])',
            ),
          )
        : [];
    el?.querySelector<HTMLElement>('[data-sidebar-close]')?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onCloseMobile();
        return;
      }
      if (e.key !== 'Tab') return;
      const items = focusables();
      if (items.length === 0) return;
      const first = items[0];
      const last = items[items.length - 1];
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
      previous?.focus();
    };
  }, [mobileOpen, onCloseMobile]);

  const activeProject = projects.find((p) => p.id === active_project_id) ?? projects[0];
  const projectSessionCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const s of sessions) {
      counts.set(s.project_id, (counts.get(s.project_id) ?? 0) + 1);
    }
    return counts;
  }, [sessions]);
  const projectSessions = useMemo(
    () => (activeProject ? sessions.filter((s) => s.project_id === activeProject.id) : []),
    [sessions, activeProject],
  );
  const recentSessions = useMemo(
    () => [...sessions].sort((a, b) => (a.updated_at < b.updated_at ? 1 : -1)).slice(0, 6),
    [sessions],
  );

  const go = (path: string) => {
    if (!confirmEditorLeave()) return;
    navigate(path);
  };

  const openSession = (id: string) => {
    const targetPath = `/sessions/${id}`;
    if (location.pathname === targetPath) {
      setActiveSession(id);
      return;
    }
    if (!confirmEditorLeave()) return;
    setActiveSession(id);
    navigate(targetPath);
  };

  const openSearchResult = (sessionId: string) => {
    const targetPath = `/sessions/${sessionId}`;
    // 目标即当前会话时不触发离开守卫。
    if (location.pathname !== targetPath && !confirmEditorLeave()) return;
    const target = sessions.find((s) => s.id === sessionId);
    if (target) setActiveProject(target.project_id);
    setActiveSession(sessionId);
    setSearchOpen(false);
    navigate(targetPath);
  };

  return (
    <>
      {mobileOpen && (
        <div
          className="fixed inset-0 z-40 bg-ink/35 backdrop-blur-[1px] lg:hidden"
          onClick={onCloseMobile}
          aria-hidden
        />
      )}
      <aside
        ref={asideRef}
        id="app-sidebar"
        className={cn(
          'fixed inset-y-0 left-0 z-50 flex w-[264px] shrink-0 flex-col border-r border-line bg-sidebar transition-transform duration-200 ease-out lg:static lg:z-auto lg:visible lg:translate-x-0',
          mobileOpen ? 'translate-x-0' : '-translate-x-full invisible',
          collapsed ? 'lg:w-[68px]' : 'lg:w-[264px]',
        )}
        role={mobileOpen ? 'dialog' : undefined}
        aria-modal={mobileOpen ? true : undefined}
        aria-label="侧边导航"
      >
        {/* Brand */}
        <div
          className={cn(
            'flex h-14 items-center gap-2 px-4',
            collapsed && 'lg:h-auto lg:flex-col lg:justify-center lg:gap-2 lg:px-0 lg:py-2.5',
          )}
        >
          <button
            type="button"
            onClick={() => go('/')}
            className={cn(
              'flex shrink-0 items-center gap-2 rounded-lg px-1 py-1 text-ink',
              collapsed && 'lg:px-0 lg:py-0',
            )}
            aria-label="返回首页"
          >
            <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-[9px] bg-ink text-white">
              <svg viewBox="0 0 24 24" className="h-4 w-4" aria-hidden>
                <path
                  d="M12 3l7 4v10l-7 4-7-4V7l7-4z"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.8"
                  strokeLinejoin="round"
                />
                <circle cx="12" cy="12" r="2.4" fill="currentColor" />
              </svg>
            </span>
            <span className={cn('text-[17px] font-extrabold tracking-tight', collapsed && 'lg:hidden')}>
              Atoms
            </span>
          </button>
          <div className={cn('ml-auto flex items-center gap-1', collapsed && 'lg:hidden')}>
            <button
              type="button"
              className="hidden h-8 w-8 items-center justify-center rounded-lg text-ink-muted transition-colors hover:bg-sidebar-accent hover:text-ink lg:flex"
              onClick={onToggleCollapsed}
              aria-label="收起侧边栏"
            >
              <PanelLeftClose className="h-4 w-4" aria-hidden />
            </button>
            <button
              type="button"
              data-sidebar-close
              className="flex h-8 w-8 items-center justify-center rounded-lg text-ink-muted transition-colors hover:bg-sidebar-accent hover:text-ink lg:hidden"
              onClick={onCloseMobile}
              aria-label="关闭侧边栏"
            >
              <X className="h-4 w-4" aria-hidden />
            </button>
          </div>
          {collapsed && (
            <button
              type="button"
              className="hidden h-7 w-7 shrink-0 items-center justify-center rounded-lg text-ink-muted hover:bg-sidebar-accent hover:text-ink lg:flex"
              onClick={onToggleCollapsed}
              aria-label="展开侧边栏"
            >
              <PanelLeftOpen className="h-4 w-4" aria-hidden />
            </button>
          )}
        </div>

        {/* Workspace switcher */}
        <div className={cn('px-3 pb-2', collapsed && 'lg:px-2')}>
          <button
            type="button"
            onClick={() => openComingSoon('workspace')}
            className={cn(
              'flex w-full items-center gap-2 rounded-xl px-2 py-2 text-left transition-colors hover:bg-sidebar-accent',
              collapsed && 'lg:justify-center lg:px-0',
            )}
          >
            <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-ink text-[11px] font-bold text-white">
              {WORKSPACE_AVATAR_TEXT}
            </span>
            <span className={cn('min-w-0 flex-1 truncate text-[13px] font-semibold text-ink', collapsed && 'lg:hidden')}>
              {WORKSPACE_DISPLAY_NAME}
            </span>
            <svg
              viewBox="0 0 16 16"
              className={cn('h-3.5 w-3.5 shrink-0 text-ink-muted', collapsed && 'lg:hidden')}
              aria-hidden
            >
              <path d="M4 6l4 4 4-4" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
            </svg>
          </button>
        </div>

        {/* 全局搜索入口（仅远端模式提供；本地 mock 无后端搜索能力） */}
        {globalSearchEnabled && (
          <div className={cn('px-3 pb-2', collapsed && 'lg:px-2')}>
            <button
              type="button"
              onClick={() => setSearchOpen(true)}
              aria-label="全局搜索"
              title="全局搜索消息与文件"
              className={cn(
                'flex w-full items-center gap-2 rounded-xl border border-line bg-surface px-2.5 py-1.5 text-left text-[12.5px] text-ink-muted transition-colors hover:border-ink/20 hover:text-ink',
                collapsed && 'lg:justify-center lg:px-0',
              )}
            >
              <Search className="h-3.5 w-3.5 shrink-0" aria-hidden />
              <span className={cn('truncate', collapsed && 'lg:hidden')}>搜索消息与文件…</span>
            </button>
          </div>
        )}

        {/* Nav */}
        <nav className={cn('space-y-0.5 px-3', collapsed && 'lg:px-2')} aria-label="主导航">
          {NAV_ITEMS.map((item) => {
            const active = item.match(location.pathname);
            const Icon = item.icon;
            const link = (
              <NavLink
                key={item.label}
                to={item.to}
                className={cn(
                  'flex h-9 items-center gap-2.5 rounded-lg px-2.5 text-[13.5px] font-medium transition-colors',
                  active
                    ? 'bg-sidebar-accent text-ink'
                    : 'text-ink-muted hover:bg-sidebar-accent/70 hover:text-ink',
                  collapsed && 'lg:justify-center lg:px-0',
                )}
              >
                <Icon className="h-[17px] w-[17px] shrink-0" aria-hidden />
                <span className={cn(collapsed && 'lg:hidden')}>{item.label}</span>
              </NavLink>
            );
            return collapsed ? (
              <Tooltip key={item.label}>
                <TooltipTrigger asChild>{link}</TooltipTrigger>
                <TooltipContent side="right">{item.label}</TooltipContent>
              </Tooltip>
            ) : (
              link
            );
          })}
        </nav>

        <div className="mt-5 flex-1 overflow-y-auto px-3 pb-4 scroll-thin lg:mt-4">
          {/* Projects group */}
          <div className={cn(collapsed && 'lg:hidden')}>
            <div className="flex items-center justify-between px-2.5 pb-1.5">
              <span className="text-[11.5px] font-semibold tracking-wide text-ink-muted">项目</span>
              <button
                type="button"
                onClick={() => go('/projects?new=1')}
                className="flex h-6 w-6 items-center justify-center rounded-md text-ink-muted transition-colors hover:bg-sidebar-accent hover:text-ink"
                aria-label="新建项目"
              >
                <Plus className="h-3.5 w-3.5" aria-hidden />
              </button>
            </div>
            {projects.length === 0 ? (
              <p className="px-2.5 py-1 text-[12.5px] text-ink-muted">尚无项目</p>
            ) : (
              <ul className="space-y-0.5">
                {projects.map((p) => {
                  const isActive = p.id === activeProject?.id;
                  return (
                    <li key={p.id}>
                      <button
                        type="button"
                        onClick={() => {
                          if (!confirmEditorLeave()) return;
                          setActiveProject(p.id);
                          navigate('/projects');
                        }}
                        className={cn(
                          'flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[13px] transition-colors',
                          isActive
                            ? 'bg-sidebar-accent font-semibold text-ink'
                            : 'text-ink-muted hover:bg-sidebar-accent/70 hover:text-ink',
                        )}
                        title={p.description || p.name}
                      >
                        <FolderKanban className="h-3.5 w-3.5 shrink-0 opacity-70" aria-hidden />
                        <span className="truncate">{p.name}</span>
                        <span className="ml-auto font-mono-num text-[11px] text-ink-muted">
                          {projectSessionCounts.get(p.id) ?? 0}
                        </span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
            <p className="px-2.5 pt-1.5 text-[12px] text-ink-muted/85">
              {activeProject
                ? `当前项目 ${projectSessions.length} 个会话`
                : '选择一个项目开始协作'}
            </p>
          </div>

          {/* Recent sessions */}
          <div className={cn('mt-4', collapsed && 'lg:hidden')}>
            <div className="px-2.5 pb-1.5">
              <span className="text-[11.5px] font-semibold tracking-wide text-ink-muted">最近</span>
            </div>
            {recentSessions.length === 0 ? (
              <p className="px-2.5 py-1 text-[12.5px] text-ink-muted">尚无聊天记录</p>
            ) : (
              <ul className="space-y-0.5">
                {recentSessions.map((s) => {
                  const active = location.pathname === `/sessions/${s.id}`;
                  return (
                    <li key={s.id}>
                      <button
                        type="button"
                        onClick={() => openSession(s.id)}
                        className={cn(
                          'flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[13px] transition-colors',
                          active
                            ? 'bg-sidebar-accent font-semibold text-ink'
                            : 'text-ink-muted hover:bg-sidebar-accent/70 hover:text-ink',
                        )}
                      >
                        <span
                          className={cn(
                            'h-1.5 w-1.5 shrink-0 rounded-full',
                            s.status === 'running' ? 'bg-run' : 'bg-ok/70',
                          )}
                          aria-hidden
                        />
                        <span className="truncate">{s.title}</span>
                        <span className="ml-auto shrink-0 text-[11px] text-ink-muted">
                          {relativeTime(s.updated_at)}
                        </span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        </div>

        {/* Footer */}
        <div className={cn('border-t border-line px-3 py-3', collapsed && 'lg:px-2')}>
          <div className={cn('flex items-center gap-2', collapsed && 'lg:flex-col')}>
            <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-brand-soft text-[12px] font-bold text-brand">
              {WORKSPACE_AVATAR_TEXT}
            </span>
            <span className={cn('min-w-0 flex-1 truncate text-[13px] font-medium text-ink', collapsed && 'lg:hidden')}>
              {WORKSPACE_OWNER_LABEL}
            </span>
            <button
              type="button"
              onClick={() => go('/settings')}
              className={cn(
                'flex h-8 w-8 items-center justify-center rounded-lg text-ink-muted transition-colors hover:bg-sidebar-accent hover:text-ink',
                location.pathname.startsWith('/settings') && 'bg-sidebar-accent text-ink',
              )}
              aria-label="连接设置"
              aria-current={location.pathname.startsWith('/settings') ? 'page' : undefined}
            >
              <Settings className="h-4 w-4" aria-hidden />
            </button>
            <button
              type="button"
              onClick={() => openComingSoon('notifications')}
              className="relative flex h-8 w-8 items-center justify-center rounded-lg text-ink-muted transition-colors hover:bg-sidebar-accent hover:text-ink"
              aria-label="通知"
            >
              <Bell className="h-4 w-4" aria-hidden />
              <span className="absolute right-1.5 top-1.5 h-1.5 w-1.5 rounded-full bg-brand" aria-hidden />
            </button>
            {authEnabled && (
              <button
                type="button"
                onClick={() => {
                  if (!confirmEditorLeave()) return;
                  void logout();
                }}
                className="flex h-8 w-8 items-center justify-center rounded-lg text-ink-muted transition-colors hover:bg-sidebar-accent hover:text-ink"
                aria-label="退出登录"
                title={username ? `退出登录（${username}）` : '退出登录'}
              >
                <LogOut className="h-4 w-4" aria-hidden />
              </button>
            )}
          </div>
        </div>
      </aside>
      {globalSearchEnabled && searchOpen && (
        <SearchDialog onClose={() => setSearchOpen(false)} onSelectSession={openSearchResult} />
      )}
    </>
  );
}
