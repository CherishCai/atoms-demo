import { History, Loader2, RotateCcw, X } from 'lucide-react';
import { cn } from '@/lib/utils';
import { formatTime } from '@/lib/format';
import type { FileVersionMeta } from '@/lib/types';
import type { CodeTab } from './types';

const SOURCE_LABELS: Record<string, string> = {
  api: '接口创建',
  model: '模型生成',
  tool: '工具修改',
  user: '手动编辑',
  rollback: '回滚',
  recovery: '中断回收',
  restore: '快照恢复',
  initial: '初始版本',
  upload: '上传附件',
};

interface FileHistoryPanelProps {
  active: CodeTab;
  versions: FileVersionMeta[];
  versionsLoading: boolean;
  versionsError: string | null;
  compareVersion: number | null;
  confirmRollback: number | null;
  rollbackBusy: boolean;
  versionLoading: boolean;
  onClose: () => void;
  onToggleCompare: (version: number) => void;
  onSetConfirmRollback: (version: number | null) => void;
  onRollback: (version: number) => void;
}

/** Right-hand drawer listing file versions with compare and inline rollback confirmation. */
export function FileHistoryPanel({
  active,
  versions,
  versionsLoading,
  versionsError,
  compareVersion,
  confirmRollback,
  rollbackBusy,
  versionLoading,
  onClose,
  onToggleCompare,
  onSetConfirmRollback,
  onRollback,
}: FileHistoryPanelProps) {
  return (
    <aside
      data-testid="file-history-panel"
      aria-label="文件版本历史"
      className="flex w-[248px] shrink-0 flex-col border-l border-black/50 bg-[#252526] max-sm:absolute max-sm:inset-y-0 max-sm:right-0 max-sm:z-30 max-sm:w-[82%] max-sm:shadow-2xl xl:w-[292px]"
    >
      <div className="flex h-9 shrink-0 items-center justify-between border-b border-black/40 px-2.5 text-[12px] font-semibold text-[#dcdcdc]">
        <span className="inline-flex items-center gap-1">
          <History className="h-3.5 w-3.5" aria-hidden />
          历史版本
        </span>
        <button
          type="button"
          onClick={onClose}
          aria-label="关闭历史版本"
          className="flex h-6 w-6 items-center justify-center rounded text-[#9d9d9d] transition-colors hover:bg-white/10 hover:text-white"
        >
          <X className="h-3.5 w-3.5" aria-hidden />
        </button>
      </div>
      <div className="scroll-dark min-h-0 flex-1 overflow-auto p-2 text-[11.5px]">
        {versionsLoading && (
          <div className="flex items-center gap-1.5 px-1 py-2 text-[#9d9d9d]">
            <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden />
            正在加载版本…
          </div>
        )}
        {!versionsLoading && versionsError && (
          <div
            role="alert"
            className="mb-2 rounded border border-[#f48771]/40 bg-[#4b1818] px-2 py-1.5 text-[11px] text-[#f3c1b9]"
          >
            {versionsError}
          </div>
        )}
        {!versionsLoading && !versionsError && versions.length === 0 && (
          <p className="px-1 py-2 text-[#9d9d9d]">暂无历史版本</p>
        )}
        {!versionsLoading &&
          versions.map((v) => {
            const comparing = compareVersion === v.version;
            const confirming = confirmRollback === v.version;
            return (
              <div
                key={v.id}
                data-testid={`version-${v.version}`}
                className={cn(
                  'mb-1.5 rounded-lg border p-2',
                  comparing ? 'border-[#3b82f6] bg-[#2a2d2e]' : 'border-white/10 bg-[#1e1e1e]',
                )}
              >
                <div className="flex items-center gap-1.5">
                  <span className="rounded bg-white/10 px-1.5 py-0.5 font-mono-num text-[10.5px] font-semibold text-[#f3f3f3]">
                    v{v.version}
                  </span>
                  <span className="rounded bg-white/[0.06] px-1.5 py-0.5 text-[10px] text-[#c5c5c5]">
                    {SOURCE_LABELS[v.source] ?? v.source}
                  </span>
                  <span className="ml-auto font-mono-num text-[10px] text-[#9d9d9d]">
                    {v.size_bytes} B
                  </span>
                </div>
                <p className="mt-1 truncate text-[11px] text-[#c5c5c5]" title={v.summary}>
                  {v.summary || '—'}
                </p>
                <p className="mt-0.5 font-mono-num text-[10.5px] text-[#8b8b8b]">
                  {formatTime(v.created_at)}
                </p>
                <div className="mt-1.5 flex items-center gap-1">
                  <button
                    type="button"
                    onClick={() => onToggleCompare(v.version)}
                    disabled={versionLoading}
                    aria-pressed={comparing}
                    aria-label={`对比 v${v.version}`}
                    className={cn(
                      'flex-1 rounded px-1.5 py-0.5 text-[10.5px] font-medium transition-colors disabled:opacity-40',
                      comparing
                        ? 'bg-[#3b82f6] text-white'
                        : 'bg-white/[0.07] text-[#c5c5c5] hover:bg-white/15 hover:text-white',
                    )}
                  >
                    {comparing ? '退出对比' : '对比当前'}
                  </button>
                  <button
                    type="button"
                    onClick={() => onSetConfirmRollback(confirming ? null : v.version)}
                    disabled={rollbackBusy || active.streaming}
                    aria-label={`回滚到 v${v.version}`}
                    className="inline-flex items-center gap-1 rounded bg-white/[0.07] px-1.5 py-0.5 text-[10.5px] font-medium text-[#c5c5c5] transition-colors hover:bg-white/15 hover:text-white disabled:opacity-40"
                  >
                    <RotateCcw className="h-3 w-3" aria-hidden />
                    回滚
                  </button>
                </div>
                {confirming && (
                  <div
                    data-testid="rollback-confirm"
                    className="mt-1.5 rounded border border-white/10 bg-black/30 p-1.5"
                  >
                    <p className="text-[10.5px] leading-relaxed text-[#c5c5c5]">
                      确认回滚到 v{v.version}？当前内容会保留在版本历史中。
                    </p>
                    <div className="mt-1 flex gap-1">
                      <button
                        type="button"
                        onClick={() => onRollback(v.version)}
                        disabled={rollbackBusy}
                        className="rounded bg-[#3b82f6] px-2 py-0.5 text-[10.5px] font-semibold text-white transition-colors hover:bg-[#2f6fd8] disabled:opacity-40"
                      >
                        {rollbackBusy ? '回滚中…' : '确认回滚'}
                      </button>
                      <button
                        type="button"
                        onClick={() => onSetConfirmRollback(null)}
                        disabled={rollbackBusy}
                        className="rounded px-2 py-0.5 text-[10.5px] text-[#c5c5c5] transition-colors hover:bg-white/10 hover:text-white disabled:opacity-40"
                      >
                        取消
                      </button>
                    </div>
                  </div>
                )}
              </div>
            );
          })}
      </div>
    </aside>
  );
}
