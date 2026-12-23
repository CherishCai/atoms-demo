import { createContext, useCallback, useContext, useMemo, useState, type ReactNode } from 'react';
import { useNavigate } from 'react-router-dom';
import { Construction, Sparkles } from 'lucide-react';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { getFeature } from '@/lib/features';

interface ComingSoonContextValue {
  /** Opens the "coming soon" dialog for a feature key from COMING_SOON. */
  openComingSoon: (key: string) => void;
  /** Opens the placeholder page for a feature key (deep-linkable). */
  goComingSoon: (key: string) => void;
}

const ComingSoonContext = createContext<ComingSoonContextValue | null>(null);

export function ComingSoonProvider({ children }: { children: ReactNode }) {
  const [featureKey, setFeatureKey] = useState<string | null>(null);
  const navigate = useNavigate();

  const openComingSoon = useCallback((key: string) => setFeatureKey(key), []);
  const goComingSoon = useCallback(
    (key: string) => navigate(`/coming-soon/${encodeURIComponent(key)}`),
    [navigate],
  );

  const value = useMemo<ComingSoonContextValue>(
    () => ({ openComingSoon, goComingSoon }),
    [openComingSoon, goComingSoon],
  );

  const feature = featureKey ? getFeature(featureKey) : null;

  return (
    <ComingSoonContext.Provider value={value}>
      {children}
      <Dialog open={featureKey !== null} onOpenChange={(open) => !open && setFeatureKey(null)}>
        <DialogContent className="max-w-md rounded-2xl border-line bg-surface">
          {feature && (
            <>
              <DialogHeader className="text-left">
                <div className="mb-2 flex h-11 w-11 items-center justify-center rounded-xl bg-brand-soft text-brand">
                  <Construction className="h-5 w-5" aria-hidden />
                </div>
                <DialogTitle className="text-[18px] font-bold text-ink">
                  {feature.title}
                </DialogTitle>
                <DialogDescription className="text-[14px] leading-relaxed text-ink-muted">
                  {feature.description}
                </DialogDescription>
              </DialogHeader>
              <div className="flex items-center gap-2 rounded-xl border border-line bg-canvas px-3.5 py-2.5 text-[13px] text-ink-muted">
                <Sparkles className="h-4 w-4 shrink-0 text-brand" aria-hidden />
                <span>该功能暂未开放，将在后续版本上线。</span>
              </div>
              <DialogFooter>
                <Button
                  type="button"
                  onClick={() => setFeatureKey(null)}
                  className="rounded-full bg-ink px-5 text-white hover:bg-brand"
                >
                  知道了
                </Button>
              </DialogFooter>
            </>
          )}
        </DialogContent>
      </Dialog>
    </ComingSoonContext.Provider>
  );
}

export function useComingSoon(): ComingSoonContextValue {
  const ctx = useContext(ComingSoonContext);
  if (!ctx) throw new Error('useComingSoon must be used inside ComingSoonProvider');
  return ctx;
}
