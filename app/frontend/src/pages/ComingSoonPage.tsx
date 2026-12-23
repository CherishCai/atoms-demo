import { useNavigate, useParams } from 'react-router-dom';
import { ArrowLeft, Construction, Home, Sparkles } from 'lucide-react';
import { AppShell } from '@/components/layout/AppShell';
import { getFeature } from '@/lib/features';
import { Button } from '@/components/ui/button';

/** Deep-linkable "coming soon" page for product entries outside the first version. */
export default function ComingSoonPage() {
  const { feature = '' } = useParams();
  const navigate = useNavigate();
  const item = getFeature(decodeURIComponent(feature));

  return (
    <AppShell>
      <div className="flex min-h-[calc(100vh-180px)] items-center justify-center px-5 py-10">
        <div className="w-full max-w-[480px] rounded-2xl border border-line bg-surface p-7 text-center hero-card-shadow">
          <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-2xl bg-brand-soft text-brand">
            <Construction className="h-5 w-5" aria-hidden />
          </div>
          <span className="mt-4 inline-flex items-center gap-1 rounded-full border border-line bg-canvas px-2.5 py-1 text-[11.5px] font-semibold text-ink-muted">
            <Sparkles className="h-3 w-3 text-brand" aria-hidden />
            即将上线
          </span>
          <h1 className="mt-3 text-[22px] font-extrabold tracking-tight text-ink">{item.title}</h1>
          <p className="mt-2 text-[13.5px] leading-relaxed text-ink-muted">{item.description}</p>
          <p className="mt-4 rounded-xl border border-line bg-canvas px-3.5 py-2.5 text-[12.5px] leading-relaxed text-ink-muted">
            初版本聚焦项目与会话管理、多智能体对话流、过程可视化、任务与文件面板以及数据持久化，这个入口暂未开放。
          </p>
          <div className="mt-5 flex flex-wrap items-center justify-center gap-2">
            <Button
              type="button"
              onClick={() => navigate('/')}
              className="h-9 rounded-full bg-ink px-4 text-[13px] font-semibold text-white hover:bg-brand"
            >
              <Home className="h-4 w-4" aria-hidden />
              返回首页
            </Button>
            <Button
              type="button"
              variant="outline"
              onClick={() => navigate(-1)}
              className="h-9 rounded-full border-line !bg-transparent text-[13px] font-semibold text-ink hover:!bg-secondary"
            >
              <ArrowLeft className="h-4 w-4" aria-hidden />
              返回上一页
            </Button>
          </div>
        </div>
      </div>
    </AppShell>
  );
}
