import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Camera, Clock, Files, GitBranch, Loader2, RotateCcw, Trash2, X } from 'lucide-react';
import type {
  CheckpointDetail,
  RestoreCheckpointResponse,
  WorkspaceCheckpoint,
} from '@/lib/types';
import { formatBytes, formatTime } from '@/lib/format';
import { confirmEditorLeave, hasEditorUnsavedDraft } from '@/lib/editorLeaveGuard';
import { diffLines, diffStats, type DiffLine } from '@/lib/diff';
import { toast } from '@/components/ui/sonner';
import { cn } from '@/lib/utils';
import { useModalFocus } from '@/hooks/useModalFocus';

interface CheckpointDiffEntry {
  path: string;
  kind: 'added' | 'removed' | 'changed';
  additions: number;
  deletions: number;
  lines: DiffLine[];
}

/** 计算「当前查看快照 → 对比快照」的文件级差异（忽略内容完全相同的文件）。 */
function diffCheckpointFiles(base: CheckpointDetail, target: CheckpointDetail): CheckpointDiffEntry[] {
  const baseFiles = new Map(base.files.map((file) => [file.path, file]));
  const targetFiles = new Map(target.files.map((file) => [file.path, file]));
  const paths = Array.from(new Set([...baseFiles.keys(), ...targetFiles.keys()])).sort();
  const entries: CheckpointDiffEntry[] = [];
  for (const path of paths) {
    const before = baseFiles.get(path);
    const after = targetFiles.get(path);
    const lines = diffLines(before?.content ?? '', after?.content ?? '');
    const stats = diffStats(lines);
    if (before && after) {
      // 两边都存在但内容一致：不算差异（新增 / 删除的空文件仍要保留条目）。
      if (stats.additions === 0 && stats.deletions === 0) continue;
      entries.push({
        path,
        kind: 'changed',
        additions: stats.additions,
        deletions: stats.deletions,
        lines,
      });
      continue;
    }
    entries.push({
      path,
      kind: !before ? 'added' : 'removed',
      additions: stats.additions,
      deletions: stats.deletions,
      lines,
    });
  }
  return entries;
}

/** 行差异按需展开渲染，避免折叠状态下也为每个文件挂载数百行 DOM。 */
function CheckpointDiffLines({ entry }: { entry: CheckpointDiffEntry }) {
  const [open, setOpen] = useState(false);
  const changes = entry.lines.filter((line) => line.kind !== 'same');
  if (changes.length === 0) return null;
  return (
    <div className="mt-1">
      <button
        type="button"
        onClick={() => setOpen((value) => !value)}
        aria-expanded={open}
        aria-label={`${open ? '收起' : '查看'}行差异 ${entry.path}`}
        className="text-[11px] text-ink-muted hover:text-ink"
      >
        {open ? '收起行差异' : '查看行差异'}
      </button>
      {open && (
        <ul className="mt-1 max-h-48 space-y-0.5 overflow-auto font-mono-num text-[10.5px] leading-relaxed">
          {changes.slice(0, 200).map((line, index) => (
            <li
              key={`${entry.path}-${index}`}
              className={cn(
                'whitespace-pre-wrap break-all rounded px-1',
                line.kind === 'add'
                  ? 'bg-ok/10 text-ok'
                  : 'bg-destructive/10 text-destructive',
              )}
            >
              {line.kind === 'add' ? '+' : '-'} {line.text}
            </li>
          ))}
          {changes.length > 200 && (
            <li className="px-1 text-ink-muted">仅显示前 200 行差异</li>
          )}
        </ul>
      )}
    </div>
  );
}

interface CheckpointDrawerProps {
  sessionId: string;
  onClose: () => void;
  onList: (sessionId: string) => Promise<WorkspaceCheckpoint[]>;
  onCreate: (sessionId: string, reason?: string) => Promise<WorkspaceCheckpoint>;
  onGet: (sessionId: string, checkpointId: string) => Promise<CheckpointDetail>;
  onRestore: (
    sessionId: string,
    checkpointId: string,
    options?: { prune_extra?: boolean },
  ) => Promise<RestoreCheckpointResponse>;
  onDelete: (sessionId: string, checkpointId: string) => Promise<void>;
  /** 从指定快照分叉新会话；提供时在每个快照上显示「分叉」按钮。 */
  onFork?: (sessionId: string, checkpointId: string) => Promise<unknown>;
}

/**
 * 会话工作区快照抽屉：列出自动 / 手动快照，支持手动创建、查看文件清单、恢复（含覆盖确认与草稿保护）与删除。
 */
export function CheckpointDrawer({
  sessionId,
  onClose,
  onList,
  onCreate,
  onGet,
  onRestore,
  onDelete,
  onFork,
}: CheckpointDrawerProps) {
  const [checkpoints, setCheckpoints] = useState<WorkspaceCheckpoint[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [reason, setReason] = useState('');
  const [creating, setCreating] = useState(false);
  const [detail, setDetail] = useState<CheckpointDetail | null>(null);
  const [detailLoadingId, setDetailLoadingId] = useState<string | null>(null);
  const [confirmRestoreId, setConfirmRestoreId] = useState<string | null>(null);
  const [pruneExtra, setPruneExtra] = useState(true);
  const [restoringId, setRestoringId] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [forkingId, setForkingId] = useState<string | null>(null);
  const [compareId, setCompareId] = useState('');
  const [compareDetail, setCompareDetail] = useState<CheckpointDetail | null>(null);
  const [compareLoading, setCompareLoading] = useState(false);
  const [compareError, setCompareError] = useState<string | null>(null);
  const compareGenRef = useRef(0);
  const drawerRef = useModalFocus<HTMLDivElement>({ open: true, onClose });

  // 组件卸载时让在途对比请求失效，避免卸载后写入状态。
  useEffect(
    () => () => {
      compareGenRef.current += 1;
    },
    [],
  );

  const reload = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      setCheckpoints(await onList(sessionId));
    } catch (err) {
      setError(err instanceof Error && err.message ? err.message : '加载工作区快照失败');
    } finally {
      setLoading(false);
    }
  }, [onList, sessionId]);

  useEffect(() => {
    void reload();
  }, [reload]);

  const compareEntries = useMemo(
    () =>
      detail && compareDetail && compareDetail.id === compareId
        ? diffCheckpointFiles(detail, compareDetail)
        : [],
    [detail, compareDetail, compareId],
  );

  const handleCreate = async () => {
    if (creating) return;
    setCreating(true);
    setError(null);
    try {
      const created = await onCreate(sessionId, reason.trim() || undefined);
      setReason('');
      setCheckpoints((prev) => [created, ...prev.filter((c) => c.id !== created.id)]);
      toast('已创建工作区快照', {
        description: `${created.file_count} 个文件 · ${formatBytes(created.total_bytes)}`,
      });
    } catch (err) {
      setError(err instanceof Error && err.message ? err.message : '创建快照失败');
    } finally {
      setCreating(false);
    }
  };

  const handleShowFiles = async (cp: WorkspaceCheckpoint) => {
    if (detailLoadingId) return;
    if (detail?.id === cp.id) {
      compareGenRef.current += 1;
      setDetail(null);
      setCompareId('');
      setCompareDetail(null);
      setCompareLoading(false);
      setCompareError(null);
      return;
    }
    setDetailLoadingId(cp.id);
    setError(null);
    compareGenRef.current += 1;
    setCompareId('');
    setCompareDetail(null);
    setCompareLoading(false);
    setCompareError(null);
    try {
      setDetail(await onGet(sessionId, cp.id));
    } catch (err) {
      setError(err instanceof Error && err.message ? err.message : '加载快照文件清单失败');
    } finally {
      setDetailLoadingId(null);
    }
  };

  const handleCompareChange = async (nextId: string) => {
    const generation = ++compareGenRef.current;
    setCompareId(nextId);
    setCompareError(null);
    setCompareDetail(null);
    if (!nextId) {
      setCompareLoading(false);
      return;
    }
    setCompareLoading(true);
    try {
      const nextDetail = await onGet(sessionId, nextId);
      if (compareGenRef.current !== generation) return;
      setCompareDetail(nextDetail);
    } catch (err) {
      if (compareGenRef.current !== generation) return;
      setCompareDetail(null);
      setCompareError(err instanceof Error && err.message ? err.message : '加载对比快照失败');
    } finally {
      if (compareGenRef.current === generation) setCompareLoading(false);
    }
  };

  const handleRestore = async (cp: WorkspaceCheckpoint) => {
    if (restoringId) return;
    // 有未保存草稿时先走现有离开守卫确认；取消则阻止恢复。
    if (hasEditorUnsavedDraft() && !confirmEditorLeave()) return;
    setRestoringId(cp.id);
    setError(null);
    try {
      const result = await onRestore(sessionId, cp.id, { prune_extra: pruneExtra });
      setConfirmRestoreId(null);
      toast('已恢复工作区快照', {
        description: `新增 ${result.created.length} 个 · 更新 ${result.updated.length} 个 · 移除 ${result.deleted.length} 个文件`,
      });
    } catch (err) {
      setError(err instanceof Error && err.message ? err.message : '恢复快照失败');
    } finally {
      setRestoringId(null);
    }
  };

  const handleFork = async (cp: WorkspaceCheckpoint) => {
    if (!onFork || forkingId) return;
    // 分叉后会跳转到新会话：有未保存草稿时先走现有离开守卫确认。
    if (hasEditorUnsavedDraft() && !confirmEditorLeave()) return;
    setForkingId(cp.id);
    setError(null);
    try {
      await onFork(sessionId, cp.id);
    } catch (err) {
      setError(err instanceof Error && err.message ? err.message : '分叉会话失败');
    } finally {
      setForkingId(null);
    }
  };

  const handleDelete = async (cp: WorkspaceCheckpoint) => {
    if (deletingId) return;
    setDeletingId(cp.id);
    setError(null);
    try {
      await onDelete(sessionId, cp.id);
      setConfirmDeleteId(null);
      setCheckpoints((prev) => prev.filter((c) => c.id !== cp.id));
      if (detail?.id === cp.id || compareId === cp.id) {
        compareGenRef.current += 1;
        setCompareId('');
        setCompareDetail(null);
        setCompareLoading(false);
        setCompareError(null);
        if (detail?.id === cp.id) setDetail(null);
      }
      toast('已删除工作区快照');
    } catch (err) {
      setError(err instanceof Error && err.message ? err.message : '删除快照失败');
    } finally {
      setDeletingId(null);
    }
  };

  return (
    <div
      ref={drawerRef}
      tabIndex={-1}
      className="fixed inset-0 z-[65] flex justify-end bg-black/40"
      role="dialog"
      aria-modal="true"
      aria-label="工作区快照"
      data-testid="checkpoint-drawer"
    >
      <aside className="flex h-full w-full max-w-md flex-col border-l border-line bg-surface shadow-2xl">
        <div className="flex items-center gap-2 border-b border-line px-4 py-3">
          <Camera className="h-4 w-4 text-brand" aria-hidden />
          <h2 className="flex-1 text-[14.5px] font-bold text-ink">工作区快照</h2>
          <button
            type="button"
            onClick={onClose}
            aria-label="关闭工作区快照"
            className="flex h-7 w-7 items-center justify-center rounded-lg text-ink-muted transition-colors hover:bg-secondary hover:text-ink"
          >
            <X className="h-4 w-4" aria-hidden />
          </button>
        </div>

        <div className="space-y-2 border-b border-line px-4 py-3">
          <div className="flex gap-2">
            <input
              aria-label="快照说明"
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              placeholder="说明（可选），例如：发布前检查点"
              className="min-w-0 flex-1 rounded-lg border border-line bg-canvas px-2.5 py-1.5 text-[12.5px] text-ink outline-none focus:border-ink/30"
            />
            <button
              type="button"
              onClick={() => void handleCreate()}
              disabled={creating}
              aria-label="创建手动快照"
              className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-lg bg-ink px-3 text-[12.5px] font-semibold text-white transition-colors hover:opacity-90 disabled:opacity-50"
            >
              {creating ? <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden /> : <Camera className="h-3.5 w-3.5" aria-hidden />}
              {creating ? '创建中…' : '创建快照'}
            </button>
          </div>
          <p className="text-[11.5px] leading-relaxed text-ink-muted">
            每轮协作开始前会自动创建快照；自动快照最多保留 20 个，每个会话最多 50 个。
          </p>
        </div>

        {error && (
          <p
            role="alert"
            className="mx-4 mt-3 rounded-lg border border-destructive/30 bg-destructive/10 px-2.5 py-1.5 text-[12px] text-destructive"
          >
            {error}
          </p>
        )}

        <div className="scroll-thin min-h-0 flex-1 overflow-auto px-4 py-3">
          {loading ? (
            <div className="flex items-center gap-2 py-6 text-[12.5px] text-ink-muted">
              <Loader2 className="h-4 w-4 animate-spin" aria-hidden />
              正在加载快照…
            </div>
          ) : checkpoints.length === 0 ? (
            <p className="py-6 text-center text-[12.5px] text-ink-muted">
              暂无快照，点击「创建快照」保存当前工作区。
            </p>
          ) : (
            <ol className="space-y-2">
              {checkpoints.map((cp) => {
                const confirming = confirmRestoreId === cp.id;
                const deleting = confirmDeleteId === cp.id;
                const restoring = restoringId === cp.id;
                const isAuto = cp.kind === 'auto';
                return (
                  <li
                    key={cp.id}
                    data-testid={`checkpoint-item-${cp.id}`}
                    className={cn(
                      'rounded-xl border p-2.5',
                      confirming ? 'border-brand/40 bg-brand-soft/40' : 'border-line bg-canvas',
                    )}
                  >
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span
                        className={cn(
                          'rounded-full px-2 py-0.5 text-[10.5px] font-semibold',
                          isAuto ? 'bg-secondary text-ink-muted' : 'bg-brand-soft text-brand',
                        )}
                      >
                        {isAuto ? '自动' : '手动'}
                      </span>
                      <span className="min-w-0 flex-1 truncate text-[12.5px] font-semibold text-ink">
                        {cp.reason || (isAuto ? '自动快照' : '手动快照')}
                      </span>
                      <span className="inline-flex items-center gap-1 text-[11px] text-ink-muted">
                        <Clock className="h-3 w-3" aria-hidden />
                        {formatTime(cp.created_at)}
                      </span>
                    </div>
                    <p className="mt-1 flex items-center gap-2 text-[11.5px] text-ink-muted">
                      <span className="inline-flex items-center gap-1">
                        <Files className="h-3 w-3" aria-hidden />
                        {cp.file_count} 个文件
                      </span>
                      <span>{formatBytes(cp.total_bytes)}</span>
                    </p>

                    <div className="mt-2 flex flex-wrap items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => void handleShowFiles(cp)}
                        aria-label={`查看快照文件 ${cp.reason || cp.id}`}
                        aria-expanded={detail?.id === cp.id}
                        className="inline-flex h-7 items-center gap-1 rounded-lg border border-line bg-surface px-2 text-[11.5px] font-medium text-ink-muted transition-colors hover:text-ink"
                      >
                        {detailLoadingId === cp.id && <Loader2 className="h-3 w-3 animate-spin" aria-hidden />}
                        {detail?.id === cp.id ? '收起文件' : '查看文件'}
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setConfirmRestoreId(confirming ? null : cp.id);
                          setPruneExtra(true);
                        }}
                        aria-label={`恢复快照 ${cp.reason || cp.id}`}
                        className="inline-flex h-7 items-center gap-1 rounded-lg border border-line bg-surface px-2 text-[11.5px] font-medium text-ink-muted transition-colors hover:text-ink"
                      >
                        <RotateCcw className="h-3 w-3" aria-hidden />
                        恢复
                      </button>
                      {onFork && (
                        <button
                          type="button"
                          onClick={() => void handleFork(cp)}
                          disabled={forkingId !== null}
                          aria-label={`从快照分叉 ${cp.reason || cp.id}`}
                          title="以此快照的文件状态分叉出一个新会话"
                          className="inline-flex h-7 items-center gap-1 rounded-lg border border-line bg-surface px-2 text-[11.5px] font-medium text-ink-muted transition-colors hover:text-ink disabled:opacity-50"
                        >
                          {forkingId === cp.id ? (
                            <Loader2 className="h-3 w-3 animate-spin" aria-hidden />
                          ) : (
                            <GitBranch className="h-3 w-3" aria-hidden />
                          )}
                          分叉
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => setConfirmDeleteId(deleting ? null : cp.id)}
                        aria-label={`删除快照 ${cp.reason || cp.id}`}
                        className="ml-auto inline-flex h-7 items-center gap-1 rounded-lg px-2 text-[11.5px] font-medium text-ink-muted transition-colors hover:bg-destructive/10 hover:text-destructive"
                      >
                        <Trash2 className="h-3 w-3" aria-hidden />
                        删除
                      </button>
                    </div>

                    {detail?.id === cp.id && (
                      <>
                        <ul
                          data-testid="checkpoint-files"
                          className="mt-2 space-y-1 rounded-lg border border-line bg-surface p-2"
                        >
                          {detail.files.length === 0 ? (
                            <li className="text-[11.5px] text-ink-muted">快照为空（当时工作区没有文件）</li>
                          ) : (
                            detail.files.map((f) => (
                              <li
                                key={f.path}
                                className="flex items-center gap-2 text-[11.5px] text-ink"
                              >
                                <span className="min-w-0 flex-1 truncate font-mono-num">{f.path}</span>
                                <span className="shrink-0 text-ink-muted">{formatBytes(f.size_bytes)}</span>
                              </li>
                            ))
                          )}
                        </ul>
                        <div className="mt-1.5 rounded-lg border border-line bg-surface p-2" data-testid="checkpoint-compare">
                          <label className="flex items-center gap-1.5 text-[11.5px] text-ink-muted">
                            与其它快照对比
                            <select
                              aria-label={`选择对比快照 ${cp.reason || cp.id}`}
                              value={compareId}
                              onChange={(e) => void handleCompareChange(e.target.value)}
                              disabled={checkpoints.length < 2}
                              className="min-w-0 flex-1 rounded-lg border border-line bg-canvas px-2 py-1 text-[11.5px] text-ink outline-none focus:border-ink/30"
                            >
                              <option value="">选择快照…</option>
                              {checkpoints
                                .filter((other) => other.id !== cp.id)
                                .map((other) => (
                                  <option key={other.id} value={other.id}>
                                    {other.reason || (other.kind === 'auto' ? '自动快照' : '手动快照')} ·{' '}
                                    {formatTime(other.created_at)}
                                  </option>
                                ))}
                            </select>
                          </label>
                          {compareLoading && (
                            <p className="mt-1.5 text-[11.5px] text-ink-muted">正在加载对比快照…</p>
                          )}
                          {compareError && (
                            <div className="mt-1.5 flex flex-wrap items-center gap-2">
                              <p role="alert" className="text-[11.5px] text-destructive">
                                {compareError}
                              </p>
                              {compareId && (
                                <button
                                  type="button"
                                  onClick={() => void handleCompareChange(compareId)}
                                  aria-label="重试加载对比快照"
                                  className="rounded-lg border border-line px-2 py-0.5 text-[11px] font-medium text-ink-muted hover:text-ink"
                                >
                                  重试
                                </button>
                              )}
                            </div>
                          )}
                          {compareDetail && compareDetail.id === compareId && !compareLoading && (
                            <div className="mt-1.5" data-testid="checkpoint-diff">
                              {compareEntries.length === 0 ? (
                                <p className="text-[11.5px] text-ink-muted">两个快照的文件内容一致。</p>
                              ) : (
                                <>
                                  <p className="text-[11.5px] text-ink-muted">
                                    相对「
                                    {compareDetail.reason ||
                                      (compareDetail.kind === 'auto' ? '自动快照' : '手动快照')}
                                    」：新增{' '}
                                    {compareEntries.filter((entry) => entry.kind === 'added').length}{' '}
                                    个 · 删除{' '}
                                    {compareEntries.filter((entry) => entry.kind === 'removed').length}{' '}
                                    个 · 修改{' '}
                                    {compareEntries.filter((entry) => entry.kind === 'changed').length}{' '}
                                    个文件
                                  </p>
                                  <ul className="mt-1.5 space-y-1">
                                    {compareEntries.map((entry) => (
                                      <li
                                        key={entry.path}
                                        data-testid={`checkpoint-diff-${entry.path}`}
                                        className="rounded-lg border border-line bg-canvas p-1.5 text-[11.5px]"
                                      >
                                        <div className="flex items-center gap-2">
                                          <span
                                            className={cn(
                                              'rounded px-1.5 py-0.5 text-[10px] font-semibold',
                                              entry.kind === 'added'
                                                ? 'bg-brand-soft text-brand'
                                                : entry.kind === 'removed'
                                                  ? 'bg-destructive/10 text-destructive'
                                                  : 'bg-secondary text-ink-muted',
                                            )}
                                          >
                                            {entry.kind === 'added'
                                              ? '新增'
                                              : entry.kind === 'removed'
                                                ? '删除'
                                                : '修改'}
                                          </span>
                                          <span className="min-w-0 flex-1 truncate font-mono-num">
                                            {entry.path}
                                          </span>
                                          <span className="shrink-0 text-[10.5px] text-ink-muted">
                                            +{entry.additions} -{entry.deletions}
                                          </span>
                                        </div>
                                        <CheckpointDiffLines entry={entry} />
                                      </li>
                                    ))}
                                  </ul>
                                </>
                              )}
                            </div>
                          )}
                        </div>
                      </>
                    )}

                    {confirming && (
                      <div
                        data-testid="checkpoint-restore-confirm"
                        className="mt-2 rounded-lg border border-brand/30 bg-surface p-2 text-[11.5px] leading-relaxed text-ink"
                      >
                        <p className="font-semibold">确认恢复整个工作区到此快照？</p>
                        <p className="mt-1 text-ink-muted">
                          将覆盖当前工作区：快照内文件会还原（新增或修改并追加恢复版本，历史版本保留）。
                          {hasEditorUnsavedDraft() && (
                            <span className="text-destructive"> 当前有未保存的文件草稿，恢复前会再次确认。</span>
                          )}
                        </p>
                        <label className="mt-1.5 flex items-start gap-1.5 text-ink-muted">
                          <input
                            type="checkbox"
                            checked={pruneExtra}
                            onChange={(e) => setPruneExtra(e.target.checked)}
                            aria-label="删除快照之后新增的文件"
                            className="mt-0.5"
                          />
                          <span>
                            删除快照之后新增的文件（软删除，版本历史保留；取消勾选则保留这些文件）
                          </span>
                        </label>
                        <div className="mt-2 flex gap-1.5">
                          <button
                            type="button"
                            onClick={() => void handleRestore(cp)}
                            disabled={restoring}
                            aria-label="确认恢复快照"
                            className="inline-flex h-7 items-center rounded-lg bg-ink px-2.5 text-[11.5px] font-semibold text-white transition-colors hover:opacity-90 disabled:opacity-50"
                          >
                            {restoring ? '恢复中…' : '确认恢复'}
                          </button>
                          <button
                            type="button"
                            onClick={() => setConfirmRestoreId(null)}
                            disabled={restoring}
                            className="inline-flex h-7 items-center rounded-lg px-2.5 text-[11.5px] text-ink-muted transition-colors hover:bg-secondary hover:text-ink"
                          >
                            取消
                          </button>
                        </div>
                      </div>
                    )}

                    {deleting && (
                      <div
                        data-testid="checkpoint-delete-confirm"
                        className="mt-2 flex flex-wrap items-center gap-1.5 rounded-lg border border-destructive/30 bg-surface p-2 text-[11.5px]"
                      >
                        <span className="mr-auto text-ink-muted">确认删除该快照？不会影响当前工作区文件。</span>
                        <button
                          type="button"
                          onClick={() => void handleDelete(cp)}
                          disabled={deletingId === cp.id}
                          aria-label="确认删除快照"
                          className="rounded-lg bg-destructive px-2.5 py-1 text-[11.5px] font-semibold text-white disabled:opacity-50"
                        >
                          {deletingId === cp.id ? '删除中…' : '确认删除'}
                        </button>
                        <button
                          type="button"
                          onClick={() => setConfirmDeleteId(null)}
                          disabled={deletingId === cp.id}
                          className="rounded-lg px-2.5 py-1 text-[11.5px] text-ink-muted hover:bg-secondary hover:text-ink"
                        >
                          取消
                        </button>
                      </div>
                    )}
                  </li>
                );
              })}
            </ol>
          )}
        </div>
      </aside>
    </div>
  );
}
