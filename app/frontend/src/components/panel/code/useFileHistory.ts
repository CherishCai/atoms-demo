import { useEffect, useMemo, useRef, useState } from 'react';
import { diffLines, diffStats } from '@/lib/diff';
import type { FileVersion, FileVersionMeta } from '@/lib/types';
import { toast } from '@/components/ui/sonner';
import type { CodeTab } from './types';

interface UseFileHistoryOptions {
  active: CodeTab | undefined;
  onListVersions?: (fileId: string) => Promise<FileVersionMeta[]>;
  onGetVersion?: (fileId: string, version: number) => Promise<FileVersion>;
  onRollbackVersion?: (fileId: string, version: number) => Promise<FileVersionMeta | void>;
  /** Called before a version diff is shown so the editor exits formatted/preview modes. */
  onCompareLoaded: () => void;
}

/** Version history drawer state: list, diff comparison and rollback confirmation. */
export function useFileHistory({
  active,
  onListVersions,
  onGetVersion,
  onRollbackVersion,
  onCompareLoaded,
}: UseFileHistoryOptions) {
  const [historyOpen, setHistoryOpen] = useState(false);
  const [versions, setVersions] = useState<FileVersionMeta[]>([]);
  const [versionsLoading, setVersionsLoading] = useState(false);
  const [versionsError, setVersionsError] = useState<string | null>(null);
  const [compareVersion, setCompareVersion] = useState<number | null>(null);
  const [versionDetail, setVersionDetail] = useState<FileVersion | null>(null);
  const [versionLoading, setVersionLoading] = useState(false);
  const [confirmRollback, setConfirmRollback] = useState<number | null>(null);
  const [rollbackBusy, setRollbackBusy] = useState(false);
  const activeIdRef = useRef(active?.id);
  activeIdRef.current = active?.id;
  // Monotonic request generations: only the latest list / detail / rollback request may
  // update state or reset its loading flag, even if older responses resolve out of order.
  const listGenerationRef = useRef(0);
  const detailGenerationRef = useRef(0);
  const rollbackGenerationRef = useRef(0);

  useEffect(() => {
    // Switching files invalidates every in-flight request for the previous file.
    listGenerationRef.current += 1;
    detailGenerationRef.current += 1;
    rollbackGenerationRef.current += 1;
    setHistoryOpen(false);
    setVersions([]);
    setVersionsLoading(false);
    setVersionsError(null);
    setCompareVersion(null);
    setVersionDetail(null);
    setVersionLoading(false);
    setConfirmRollback(null);
    setRollbackBusy(false);
  }, [active?.id]);

  const loadVersions = async (fileId: string) => {
    if (!onListVersions) return;
    const generation = ++listGenerationRef.current;
    const isCurrent = () =>
      activeIdRef.current === fileId && listGenerationRef.current === generation;
    setVersionsLoading(true);
    setVersionsError(null);
    try {
      const list = await onListVersions(fileId);
      if (!isCurrent()) return;
      setVersions(list);
    } catch (err) {
      if (!isCurrent()) return;
      setVersionsError(err instanceof Error ? err.message : '加载版本历史失败');
    } finally {
      if (isCurrent()) setVersionsLoading(false);
    }
  };

  const toggleHistory = async () => {
    if (!active || !onListVersions) return;
    if (historyOpen) {
      closeHistory();
      return;
    }
    detailGenerationRef.current += 1;
    rollbackGenerationRef.current += 1;
    setHistoryOpen(true);
    setCompareVersion(null);
    setVersionDetail(null);
    setConfirmRollback(null);
    setVersionLoading(false);
    setRollbackBusy(false);
    await loadVersions(active.id);
  };

  const toggleCompare = async (version: number) => {
    if (!active || !onGetVersion) return;
    if (compareVersion === version) {
      detailGenerationRef.current += 1;
      setCompareVersion(null);
      setVersionDetail(null);
      setVersionLoading(false);
      return;
    }
    const fileId = active.id;
    const generation = ++detailGenerationRef.current;
    const isCurrent = () =>
      activeIdRef.current === fileId && detailGenerationRef.current === generation;
    setVersionLoading(true);
    setVersionsError(null);
    try {
      const detail = await onGetVersion(fileId, version);
      if (!isCurrent()) return;
      setVersionDetail(detail);
      setCompareVersion(version);
      onCompareLoaded();
    } catch (err) {
      if (!isCurrent()) return;
      setVersionsError(err instanceof Error ? err.message : '加载版本内容失败');
    } finally {
      if (isCurrent()) setVersionLoading(false);
    }
  };

  const exitCompare = () => {
    detailGenerationRef.current += 1;
    setVersionLoading(false);
    setCompareVersion(null);
    setVersionDetail(null);
  };

  const closeHistory = () => {
    // Closing the drawer invalidates in-flight requests and clears loading / error flags.
    listGenerationRef.current += 1;
    detailGenerationRef.current += 1;
    rollbackGenerationRef.current += 1;
    setHistoryOpen(false);
    setCompareVersion(null);
    setVersionDetail(null);
    setConfirmRollback(null);
    setVersionsError(null);
    setVersionsLoading(false);
    setVersionLoading(false);
    setRollbackBusy(false);
  };

  const doRollback = async (version: number) => {
    if (!active || !onRollbackVersion) return;
    const fileId = active.id;
    const generation = ++rollbackGenerationRef.current;
    const isCurrent = () =>
      activeIdRef.current === fileId && rollbackGenerationRef.current === generation;
    setRollbackBusy(true);
    setVersionsError(null);
    try {
      const created = await onRollbackVersion(fileId, version);
      if (!isCurrent()) return;
      setConfirmRollback(null);
      setCompareVersion(null);
      setVersionDetail(null);
      detailGenerationRef.current += 1;
      setVersionLoading(false);
      if (created) {
        // 失效在飞的旧列表请求，并直接用回滚产生的版本元数据更新列表，避免异步刷新拿到旧顺序 / 旧列表。
        listGenerationRef.current += 1;
        setVersionsLoading(false);
        setVersions((prev) =>
          [created, ...prev.filter((v) => v.version !== created.version)].sort(
            (a, b) => b.version - a.version,
          ),
        );
      } else if (onListVersions) {
        await loadVersions(fileId);
      }
      if (!isCurrent()) return;
      toast(`已回滚到 v${version}`);
    } catch (err) {
      if (!isCurrent()) return;
      setVersionsError(err instanceof Error ? err.message : '回滚失败');
    } finally {
      if (isCurrent()) setRollbackBusy(false);
    }
  };

  const showDiff =
    compareVersion !== null &&
    versionDetail !== null &&
    active !== undefined &&
    versionDetail.file_id === active.id;
  const diffResult = useMemo(
    () => (showDiff && versionDetail && active ? diffLines(versionDetail.content, active.content) : []),
    [showDiff, versionDetail, active],
  );
  const diffStat = useMemo(() => diffStats(diffResult), [diffResult]);

  return {
    historyOpen,
    versions,
    versionsLoading,
    versionsError,
    compareVersion,
    versionDetail,
    versionLoading,
    confirmRollback,
    rollbackBusy,
    showDiff,
    diffResult,
    diffStat,
    toggleHistory,
    toggleCompare,
    exitCompare,
    closeHistory,
    setConfirmRollback,
    doRollback,
  };
}
