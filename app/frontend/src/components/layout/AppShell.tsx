import { useState, type ReactNode } from 'react';
import { Heart, Menu, Sparkles } from 'lucide-react';
import { Sidebar } from './Sidebar';
import { TopBanner } from './TopBanner';
import { useComingSoon } from '@/components/common/ComingSoon';
import { useWorkspace } from '@/lib/workspace';

/**
 * Application frame: top promo strip, left navigation, and the main content canvas.
 * The plan/upgrade cluster sits in the top-right of the canvas, matching the reference.
 */
export function AppShell({ children, hidePlanCluster = false }: { children: ReactNode; hidePlanCluster?: boolean }) {
  const [collapsed, setCollapsed] = useState(false);
  const [mobileOpen, setMobileOpen] = useState(false);
  const { openComingSoon } = useComingSoon();
  const { remoteFallback, dismissRemoteFallback } = useWorkspace();

  return (
    <div className="flex h-full min-h-screen flex-col bg-canvas">
      <TopBanner onClaim={() => openComingSoon('upgrade')} />

      <div className="flex min-h-0 flex-1">
        <Sidebar
          collapsed={collapsed}
          onToggleCollapsed={() => setCollapsed((c) => !c)}
          mobileOpen={mobileOpen}
          onCloseMobile={() => setMobileOpen(false)}
        />

        <div className="relative flex min-w-0 flex-1 flex-col">
          {/* Compact header for mobile */}
          <div className="flex h-12 items-center gap-2 border-b border-line bg-canvas px-3 lg:hidden">
            <button
              type="button"
              onClick={() => setMobileOpen(true)}
              className="flex h-9 w-9 items-center justify-center rounded-lg border border-line bg-surface text-ink"
              aria-label="打开导航"
            >
              <Menu className="h-4 w-4" aria-hidden />
            </button>
            <span className="text-[15px] font-extrabold tracking-tight text-ink">Atoms</span>
            <button
              type="button"
              onClick={() => openComingSoon('upgrade')}
              className="ml-auto inline-flex h-8 items-center gap-1 rounded-full bg-brand px-3 text-[12px] font-semibold text-white transition-colors hover:bg-brand-deep"
            >
              <Sparkles className="h-3.5 w-3.5" aria-hidden />
              升级 40% 折扣
            </button>
          </div>

          {!hidePlanCluster && (
            <div className="pointer-events-none absolute right-5 top-4 z-20 hidden items-center gap-2 lg:flex">
              <span className="pointer-events-auto inline-flex h-8 items-center rounded-full border border-line bg-surface px-3 text-[12.5px] font-medium text-ink-muted">
                免费计划
              </span>
              <button
                type="button"
                onClick={() => openComingSoon('upgrade')}
                className="pointer-events-auto inline-flex h-8 items-center gap-1.5 rounded-full bg-brand px-3.5 text-[12.5px] font-semibold text-white transition-colors hover:bg-brand-deep"
              >
                升级
                <span className="rounded-full bg-white/20 px-1.5 py-0.5 text-[11px] font-bold">40% 折扣</span>
              </button>
              <button
                type="button"
                onClick={() => openComingSoon('credits')}
                className="pointer-events-auto inline-flex h-8 items-center gap-1.5 rounded-full border border-line bg-surface px-3 text-[12.5px] font-semibold text-ink-muted transition-colors hover:text-brand"
                aria-label="查看算力额度，当前 15"
              >
                <Heart className="h-3.5 w-3.5 text-brand" aria-hidden />
                <span className="font-mono-num">15</span>
              </button>
            </div>
          )}

          {remoteFallback && (
            <div
              className="mx-4 mt-3 flex flex-wrap items-center gap-2 rounded-xl border border-run/30 bg-run/[0.06] px-3 py-2 sm:mx-6"
              role="status"
              aria-live="polite"
              data-testid="backend-fallback-notice"
            >
              <span className="min-w-0 flex-1 text-[12.5px] leading-relaxed text-ink">
                后端不可用，已回退本地演示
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
