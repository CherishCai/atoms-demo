import { Loader2, MessageSquareText } from 'lucide-react';
import { AppShell } from '@/components/layout/AppShell';
import { Button } from '@/components/ui/button';

interface SessionEmptyStateProps {
  loading: boolean;
  onBack: () => void;
}

/** Loading placeholder while hydrating the remote session, or the missing-session empty state. */
export function SessionEmptyState({ loading, onBack }: SessionEmptyStateProps) {
  if (loading) {
    return (
      <AppShell>
        <div className="flex h-full min-h-[420px] flex-col items-center justify-center px-6 text-center">
          <Loader2 className="h-5 w-5 animate-spin text-ink-muted" aria-hidden />
          <p className="mt-3 text-[13.5px] text-ink-muted" role="status" aria-live="polite">
            正在从后端加载会话…
          </p>
        </div>
      </AppShell>
    );
  }
  return (
    <AppShell>
      <div className="flex h-full min-h-[420px] flex-col items-center justify-center px-6 text-center">
        <div className="flex h-12 w-12 items-center justify-center rounded-2xl border border-line bg-surface">
          <MessageSquareText className="h-5 w-5 text-ink-muted" aria-hidden />
        </div>
        <h1 className="mt-4 text-[18px] font-bold text-ink">会话不存在或已被删除</h1>
        <p className="mt-1.5 max-w-[320px] text-[13px] leading-relaxed text-ink-muted">
          这条会话可能已随项目一起删除。你可以返回首页重新发起一次协作。
        </p>
        <Button
          type="button"
          onClick={onBack}
          className="mt-5 rounded-full bg-ink px-5 text-white hover:bg-brand"
        >
          返回首页
        </Button>
      </div>
    </AppShell>
  );
}
