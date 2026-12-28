import { Link } from 'react-router-dom';
import { Compass, Home } from 'lucide-react';
import { AppShell } from '@/components/layout/AppShell';

/** 404 fallback rendered inside the app shell for unknown routes. */
export default function NotFoundPage() {
  return (
    <AppShell>
      <div className="flex min-h-[calc(100vh-180px)] items-center justify-center px-5 py-10">
        <div
          className="w-full max-w-[480px] rounded-2xl border border-line bg-surface p-7 text-center hero-card-shadow"
          data-testid="not-found-page"
        >
          <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-2xl bg-brand-soft text-brand">
            <Compass className="h-5 w-5" aria-hidden />
          </div>
          <span className="mt-4 inline-flex items-center gap-1 rounded-full border border-line bg-canvas px-2.5 py-1 text-[11.5px] font-semibold text-ink-muted">
            404
          </span>
          <h1 className="mt-3 text-[22px] font-extrabold tracking-tight text-ink">页面不存在</h1>
          <p className="mt-2 text-[13.5px] leading-relaxed text-ink-muted">
            你访问的地址不存在或已被移动，请检查链接是否正确，或返回首页继续使用 Atoms。
          </p>
          <div className="mt-5 flex flex-wrap items-center justify-center gap-2">
            <Link
              to="/"
              className="inline-flex h-9 items-center gap-1.5 rounded-full bg-ink px-4 text-[13px] font-semibold text-white transition-colors hover:bg-brand"
            >
              <Home className="h-4 w-4" aria-hidden />
              返回首页
            </Link>
          </div>
        </div>
      </div>
    </AppShell>
  );
}
