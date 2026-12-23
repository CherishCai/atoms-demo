import { useEffect, useState } from 'react';
import { Gift, X } from 'lucide-react';

function pad(n: number) {
  return String(Math.max(0, n)).padStart(2, '0');
}

/** Promo strip from the reference screenshot: announcement + live countdown + CTA. */
export function TopBanner({ onClaim }: { onClaim: () => void }) {
  const [visible, setVisible] = useState(true);
  const [secondsLeft, setSecondsLeft] = useState(8 * 3600 + 16 * 60 + 30 + 25);

  useEffect(() => {
    const t = window.setInterval(() => {
      setSecondsLeft((s) => (s > 0 ? s - 1 : 0));
    }, 1000);
    return () => window.clearInterval(t);
  }, []);

  if (!visible) return null;

  const h = Math.floor(secondsLeft / 3600);
  const m = Math.floor((secondsLeft % 3600) / 60);
  const s = secondsLeft % 60;

  return (
    <div className="relative flex h-11 items-center justify-center gap-3 overflow-hidden bg-brand-deep px-4 text-white">
      <div
        aria-hidden
        className="pointer-events-none absolute inset-0 opacity-40"
        style={{
          backgroundImage:
            'radial-gradient(circle at 12% 40%, rgba(255,255,255,.55) 0 1px, transparent 1.5px), radial-gradient(circle at 78% 30%, rgba(255,255,255,.45) 0 1px, transparent 1.5px), radial-gradient(circle at 45% 75%, rgba(255,255,255,.35) 0 1px, transparent 1.5px), radial-gradient(circle at 92% 70%, rgba(255,255,255,.4) 0 1px, transparent 1.5px)',
          backgroundSize: '120px 40px',
        }}
      />
      <div className="relative flex min-w-0 items-center gap-2.5 text-[13px]">
        <Gift className="hidden h-4 w-4 shrink-0 sm:block" aria-hidden />
        <span className="truncate font-semibold">圣诞限时优惠 · 40% 折扣</span>
        <span className="font-mono-num hidden items-center gap-1 text-[12.5px] font-medium tracking-wide text-white/95 sm:flex">
          <span>{pad(h)}</span>:<span>{pad(m)}</span>:<span>{pad(s)}</span>
        </span>
        <span className="font-mono-num text-[12.5px] font-medium sm:hidden">
          {pad(h)}:{pad(m)}:{pad(s)}
        </span>
        <button
          type="button"
          onClick={onClaim}
          className="ml-1 inline-flex h-7 shrink-0 items-center gap-1 rounded-full bg-white px-3 text-[12.5px] font-semibold text-brand-deep transition-colors hover:bg-brand-soft focus-visible:outline-white"
        >
          领取优惠
          <span aria-hidden>↗</span>
        </button>
      </div>
      <button
        type="button"
        aria-label="关闭优惠横幅"
        onClick={() => setVisible(false)}
        className="absolute right-3 top-1/2 -translate-y-1/2 rounded-full p-1.5 text-white/75 transition-colors hover:bg-white/15 hover:text-white"
      >
        <X className="h-4 w-4" aria-hidden />
      </button>
    </div>
  );
}
