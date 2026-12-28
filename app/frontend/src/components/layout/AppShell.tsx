import { useCallback, useState, type ReactNode } from 'react';
import { Menu } from 'lucide-react';
import { Sidebar } from './Sidebar';
import { useWorkspaceRemoteStatus } from '@/lib/workspace';

/** Application frame: left navigation and the main content canvas. */
export function AppShell({ children }: { children: ReactNode }) {
  const [collapsed, setCollapsed] = useState(false);
  const [mobileOpen, setMobileOpen] = useState(false);
  const { remoteFallback, remoteFallbackTitle, dismissRemoteFallback } = useWorkspaceRemoteStatus();
  const handleCloseMobile = useCallback(() => setMobileOpen(false), []);
  const handleToggleCollapsed = useCallback(() => setCollapsed((c) => !c), []);

  return (
    <div className="flex h-full min-h-screen flex-col bg-canvas">
      <div className="flex min-h-0 flex-1">
        <Sidebar
          collapsed={collapsed}
          onToggleCollapsed={handleToggleCollapsed}
          mobileOpen={mobileOpen}
          onCloseMobile={handleCloseMobile}
        />

        <div className="relative flex min-w-0 flex-1 flex-col">
          {/* Compact header for mobile */}
          <div className="flex h-12 items-center gap-2 border-b border-line bg-canvas px-3 lg:hidden">
            <button
              type="button"
              onClick={() => setMobileOpen(true)}
              className="flex h-9 w-9 items-center justify-center rounded-lg border border-line bg-surface text-ink"
              aria-label="打开导航"
              aria-expanded={mobileOpen}
              aria-controls="app-sidebar"
            >
              <Menu className="h-4 w-4" aria-hidden />
            </button>
            <span className="text-[15px] font-extrabold tracking-tight text-ink">Atoms</span>
          </div>

          {remoteFallback && (
            <div
              className="mx-4 mt-3 flex flex-wrap items-center gap-2 rounded-xl border border-run/30 bg-run/[0.06] px-3 py-2 sm:mx-6"
              role="status"
              aria-live="polite"
              data-testid="backend-fallback-notice"
            >
              <span className="min-w-0 flex-1 text-[12.5px] leading-relaxed text-ink">
                {remoteFallbackTitle ?? '后端不可用，已回退本地演示'}
                <span className="block text-[11.5px] text-ink-muted">{remoteFallback}</span>
              </span>
              <button
                type="button"
                onClick={dismissRemoteFallback}
                className="inline-flex h-7 shrink-0 items-center rounded-full border border-line bg-surface px-3 text-[12px] font-medium text-ink-muted transition-colors hover:text-ink"
                aria-label="关闭回退提示"
              >
                知道了
              </button>
            </div>
          )}

          <main className="min-h-0 flex-1">{children}</main>
        </div>
      </div>
    </div>
  );
}
