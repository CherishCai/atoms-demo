import { useCallback, useEffect, useRef, useState } from 'react';
import {
  CheckCircle2,
  CircleAlert,
  ExternalLink,
  Eye,
  FileText,
  Loader2,
  RefreshCw,
  RotateCw,
  Square,
  X,
} from 'lucide-react';
import {
  fetchPreview,
  mockPreviewHtml,
  previewFrameUrl,
  startPreview,
  stopPreview,
  type PreviewStatus,
} from '@/lib/sandboxClient';
import { cn } from '@/lib/utils';

interface PreviewPanelProps {
  sessionId: string;
  onClose: () => void;
}

const STATUS_META: Record<
  PreviewStatus['status'],
  { label: string; className: string; icon: typeof Eye }
> = {
  idle: { label: '未构建', className: 'bg-white/10 text-[#c5c5c5]', icon: Eye },
  building: { label: '构建中', className: 'bg-[#3b82f6]/20 text-[#7fb3ff]', icon: Loader2 },
  ready: { label: '预览就绪', className: 'bg-[#4ec9b0]/15 text-[#4ec9b0]', icon: CheckCircle2 },
  failed: { label: '构建失败', className: 'bg-[#f14c4c]/15 text-[#f48771]', icon: CircleAlert },
};

function failedStatus(sessionId: string, err: unknown): PreviewStatus {
  return {
    session_id: sessionId,
    status: 'failed',
    kind: '',
    entry: null,
    log: '',
    error: err instanceof Error ? err.message : '预览请求失败',
    runtime: '',
    updated_at: new Date().toISOString(),
  };
}

function idleStatus(sessionId: string): PreviewStatus {
  return {
    session_id: sessionId,
    status: 'idle',
    kind: '',
    entry: null,
    log: '',
    error: null,
    runtime: '',
    updated_at: new Date().toISOString(),
  };
}

function kindLabel(status: PreviewStatus | null): string {
  if (!status) return '';
  if (status.kind === 'mock') return '本地演示';
  if (status.kind === 'react') return 'React · Vite';
  if (status.kind === 'static') return '静态 HTML';
  return '';
}

/**
 * 应用预览面板（路线 A）：打开时自动构建（或复用已构建产物），通过隔离沙箱 iframe 展示
 * React / 静态 HTML 产物；构建失败展示错误原因与日志，可重试或停止清理。
 */
export function PreviewPanel({ sessionId, onClose }: PreviewPanelProps) {
  const [status, setStatus] = useState<PreviewStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [frameKey, setFrameKey] = useState(0);
  const [logOpen, setLogOpen] = useState(false);
  const sessionRef = useRef(sessionId);
  sessionRef.current = sessionId;
  /** 请求代次：任何取消/切换/重建都会递增，旧响应据此被丢弃。 */
  const generationRef = useRef(0);
  const controllersRef = useRef<Set<AbortController>>(new Set());
  /** 当前进行中的 startPreview 归属，用于并发守卫与旧请求收尾隔离。 */
  const buildOwnerRef = useRef<object | null>(null);

  const abortActiveRequests = useCallback(() => {
    for (const controller of controllersRef.current) controller.abort();
    controllersRef.current.clear();
  }, []);

  const createController = useCallback(() => {
    const controller = new AbortController();
    controllersRef.current.add(controller);
    return controller;
  }, []);

  const releaseController = useCallback((controller: AbortController) => {
    controllersRef.current.delete(controller);
  }, []);

  const isCurrent = useCallback(
    (generation: number, targetSession: string) =>
      generationRef.current === generation && sessionRef.current === targetSession,
    [],
  );

  const cancelPendingRequests = useCallback(() => {
    generationRef.current += 1;
    abortActiveRequests();
    buildOwnerRef.current = null;
  }, [abortActiveRequests]);

  const runBuild = useCallback(
    async (targetSession: string) => {
      // 并发守卫：已有构建启动请求在途时不重复发起。
      if (buildOwnerRef.current) return;
      const owner = {};
      buildOwnerRef.current = owner;
      generationRef.current += 1;
      const generation = generationRef.current;
      abortActiveRequests();
      const controller = createController();
      setBusy(true);
      setLogOpen(false);
      setStatus({
        session_id: targetSession,
        status: 'building',
        kind: '',
        entry: null,
        log: '',
        error: null,
        runtime: '',
        updated_at: new Date().toISOString(),
      });
      try {
        const next = await startPreview(targetSession, { signal: controller.signal });
        if (!isCurrent(generation, targetSession)) return;
        setStatus(next);
        if (next.status === 'ready') setFrameKey((key) => key + 1);
      } catch (err) {
        if (!isCurrent(generation, targetSession)) return;
        setStatus(failedStatus(targetSession, err));
      } finally {
        releaseController(controller);
        if (buildOwnerRef.current === owner) buildOwnerRef.current = null;
        if (isCurrent(generation, targetSession)) setBusy(false);
      }
    },
    [abortActiveRequests, createController, isCurrent, releaseController],
  );

  // POST /preview 立即返回 building，后台构建完成前轮询状态。
  useEffect(() => {
    if (status?.status !== 'building') return;
    const generation = generationRef.current;
    const targetSession = sessionId;
    let cancelled = false;
    let timer: number | undefined;
    let failures = 0;
    const poll = async () => {
      if (cancelled || !isCurrent(generation, targetSession)) return;
      const controller = createController();
      try {
        const current = await fetchPreview(targetSession, { signal: controller.signal });
        if (cancelled || !isCurrent(generation, targetSession)) return;
        failures = 0;
        setStatus(current);
        if (current.status === 'building') {
          timer = window.setTimeout(() => void poll(), 1500);
          return;
        }
        setBusy(false);
        if (current.status === 'ready') setFrameKey((key) => key + 1);
      } catch (err) {
        if (cancelled || !isCurrent(generation, targetSession)) return;
        failures += 1;
        if (failures < 3) {
          timer = window.setTimeout(() => void poll(), 1500);
          return;
        }
        setBusy(false);
        setStatus(failedStatus(targetSession, err));
      } finally {
        releaseController(controller);
      }
    };
    timer = window.setTimeout(() => void poll(), 1500);
    return () => {
      cancelled = true;
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [status?.status, sessionId, createController, isCurrent, releaseController]);

  useEffect(() => {
    generationRef.current += 1;
    const generation = generationRef.current;
    abortActiveRequests();
    buildOwnerRef.current = null;
    let cancelled = false;
    setStatus(null);
    setBusy(false);
    setLogOpen(false);
    setFrameKey((key) => key + 1);
    const controller = createController();
    const load = async () => {
      try {
        const current = await fetchPreview(sessionId, { signal: controller.signal });
        if (cancelled || !isCurrent(generation, sessionId)) return;
        if (current.status === 'idle') {
          void runBuild(sessionId);
          return;
        }
        setStatus(current);
      } catch (err) {
        if (!cancelled && isCurrent(generation, sessionId)) {
          setStatus(failedStatus(sessionId, err));
        }
      } finally {
        releaseController(controller);
      }
    };
    void load();
    return () => {
      cancelled = true;
      // 切换会话或卸载时取消当前请求并让旧响应失效。
      generationRef.current += 1;
      abortActiveRequests();
      buildOwnerRef.current = null;
    };
  }, [
    sessionId,
    runBuild,
    abortActiveRequests,
    createController,
    isCurrent,
    releaseController,
  ]);

  const effectiveStatus: PreviewStatus['status'] = busy
    ? 'building'
    : status?.status ?? 'building';
  const meta = STATUS_META[effectiveStatus];
  const StatusIcon = meta.icon;
  const ready = status?.status === 'ready' && !busy;
  const isMock = status?.kind === 'mock';
  const frameUrl = ready && !isMock ? previewFrameUrl(sessionId) : undefined;
  const kind = kindLabel(status);
  const runtimeLabel =
    status?.runtime && status.runtime !== 'mock' && status.kind !== 'mock' ? status.runtime : '';
  const log = status?.log ?? '';

  const handleStop = async () => {
    // 停止会使所有在途构建/轮询响应失效。
    cancelPendingRequests();
    const generation = generationRef.current;
    const targetSession = sessionId;
    const controller = createController();
    setBusy(true);
    try {
      await stopPreview(targetSession, { signal: controller.signal });
      if (!isCurrent(generation, targetSession)) return;
      setStatus(idleStatus(targetSession));
    } catch (err) {
      if (!isCurrent(generation, targetSession)) return;
      setStatus(failedStatus(targetSession, err));
    } finally {
      releaseController(controller);
      if (isCurrent(generation, targetSession)) setBusy(false);
    }
  };

  const openExternal = () => {
    if (!ready || isMock) return;
    window.open(previewFrameUrl(sessionId), '_blank', 'noopener,noreferrer');
  };

  return (
    <div
      className="flex h-full min-h-0 flex-col bg-[#1e1e1e] text-[#d4d4d4]"
      data-testid="preview-panel"
    >
      <div className="flex shrink-0 flex-wrap items-center gap-x-2 gap-y-1 border-b border-black/50 bg-[#252526] px-3 py-1.5 text-[12px]">
        <span className="inline-flex items-center gap-1.5 font-semibold text-[#f3f3f3]">
          <Eye className="h-3.5 w-3.5 text-[#4ec9b0]" aria-hidden />
          应用预览
        </span>
        <span
          className={cn(
            'inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium',
            meta.className,
          )}
          data-testid="preview-status"
        >
          <StatusIcon
            className={cn('h-3 w-3', effectiveStatus === 'building' && 'animate-spin')}
            aria-hidden
          />
          {effectiveStatus === 'building' ? '构建中…' : meta.label}
        </span>
        {(kind || runtimeLabel) && (
          <span className="inline-flex items-center gap-1 rounded-full border border-white/10 px-2 py-0.5 font-mono-num text-[11px] text-[#c5c5c5]">
            {[kind, runtimeLabel].filter(Boolean).join(' · ')}
          </span>
        )}
        <span className="ml-auto flex items-center gap-1">
          <button
            type="button"
            onClick={() => setFrameKey((key) => key + 1)}
            disabled={!ready}
            className="flex h-7 w-7 items-center justify-center rounded text-[#c5c5c5] transition-colors hover:bg-white/10 hover:text-white disabled:opacity-40"
            aria-label="刷新预览"
            title="刷新预览"
          >
            <RefreshCw className="h-3.5 w-3.5" aria-hidden />
          </button>
          <button
            type="button"
            onClick={openExternal}
            disabled={!ready || isMock}
            className="flex h-7 w-7 items-center justify-center rounded text-[#c5c5c5] transition-colors hover:bg-white/10 hover:text-white disabled:opacity-40"
            aria-label="新窗口打开预览"
            title="新窗口打开预览"
          >
            <ExternalLink className="h-3.5 w-3.5" aria-hidden />
          </button>
          <button
            type="button"
            onClick={() => void runBuild(sessionId)}
            disabled={busy || effectiveStatus === 'building'}
            className="flex h-7 items-center gap-1 rounded px-2 text-[11.5px] text-[#c5c5c5] transition-colors hover:bg-white/10 hover:text-white disabled:opacity-40"
            aria-label="重新构建预览"
          >
            <RotateCw className="h-3 w-3" aria-hidden />
            重新构建
          </button>
          <button
            type="button"
            onClick={() => void handleStop()}
            disabled={busy || !status || status.status === 'idle' || status.status === 'building'}
            className="flex h-7 items-center gap-1 rounded px-2 text-[11.5px] text-[#c5c5c5] transition-colors hover:bg-white/10 hover:text-white disabled:opacity-40"
            aria-label="停止预览"
          >
            <Square className="h-3 w-3" aria-hidden />
            停止
          </button>
          <button
            type="button"
            onClick={onClose}
            className="flex h-7 w-7 items-center justify-center rounded text-[#c5c5c5] transition-colors hover:bg-white/10 hover:text-white"
            aria-label="关闭预览面板"
          >
            <X className="h-4 w-4" aria-hidden />
          </button>
        </span>
      </div>

      <div className="relative min-h-0 flex-1 bg-[#1e1e1e]">
        {effectiveStatus === 'building' && (
          <div className="flex h-full flex-col items-center justify-center gap-2 px-6 text-center">
            <Loader2 className="h-6 w-6 animate-spin text-[#7fb3ff]" aria-hidden />
            <p className="text-[13px] font-medium text-[#f3f3f3]">正在构建应用预览…</p>
            <p className="max-w-[380px] text-[12px] leading-relaxed text-[#9d9d9d]">
              React 场景会在沙箱内执行 npm install 与 vite build（首次需联网下载依赖），请稍候。
            </p>
          </div>
        )}

        {!busy && effectiveStatus === 'idle' && (
          <div className="flex h-full flex-col items-center justify-center gap-3 px-6 text-center">
            <Eye className="h-6 w-6 text-[#9d9d9d]" aria-hidden />
            <p className="text-[13px] text-[#c5c5c5]">尚未构建预览</p>
            <button
              type="button"
              onClick={() => void runBuild(sessionId)}
              className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-[#3b82f6] px-3 text-[12.5px] font-semibold text-white transition-colors hover:bg-[#2f6fe0]"
            >
              <RotateCw className="h-3.5 w-3.5" aria-hidden />
              开始预览
            </button>
          </div>
        )}

        {!busy && effectiveStatus === 'failed' && (
          <div className="flex h-full flex-col items-center justify-center gap-3 overflow-auto px-6 py-6 text-center">
            <CircleAlert className="h-6 w-6 text-[#f48771]" aria-hidden />
            <p className="max-w-[520px] whitespace-pre-wrap break-words text-[13px] font-medium text-[#f3f3f3]">
              {status?.error ?? '预览构建失败'}
            </p>
            {log && (
              <pre className="max-h-[42%] w-full max-w-[640px] overflow-auto rounded-lg border border-white/10 bg-[#141414] p-3 text-left text-[11px] leading-relaxed text-[#c5c5c5]">
                {log}
              </pre>
            )}
            <button
              type="button"
              onClick={() => void runBuild(sessionId)}
              className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-[#3b82f6] px-3 text-[12.5px] font-semibold text-white transition-colors hover:bg-[#2f6fe0]"
            >
              <RotateCw className="h-3.5 w-3.5" aria-hidden />
              重试构建
            </button>
          </div>
        )}

        {ready && (
          <iframe
            key={`${sessionId}-${frameKey}`}
            src={frameUrl}
            srcDoc={isMock ? mockPreviewHtml() : undefined}
            title="应用预览"
            data-testid="preview-frame"
            sandbox="allow-scripts allow-forms allow-modals"
            className="h-full w-full border-0 bg-white"
          />
        )}
      </div>

      {log && effectiveStatus !== 'failed' && (
        <div className="shrink-0 border-t border-black/50 bg-[#1b1b1b]">
          <button
            type="button"
            onClick={() => setLogOpen((open) => !open)}
            aria-expanded={logOpen}
            className="flex w-full items-center gap-1.5 px-3 py-1 text-left text-[11.5px] text-[#9d9d9d] transition-colors hover:text-white"
          >
            <FileText className="h-3 w-3" aria-hidden />
            构建日志
            <span className="ml-auto">{logOpen ? '收起' : '展开'}</span>
          </button>
          {logOpen && (
            <pre className="max-h-36 overflow-auto px-3 pb-2 text-[11px] leading-relaxed text-[#c5c5c5]">
              {log}
            </pre>
          )}
        </div>
      )}
    </div>
  );
}
