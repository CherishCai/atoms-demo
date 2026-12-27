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

  useEffect(() => {
    setHistoryOpen(false);
    setVersions([]);
    setVersionsLoading(false);
    setVersionsError(null);
    setCompareVersion(null);
    setVersionDetail(null);
    setConfirmRollback(null);
    setRollbackBusy(false);
  }, [active?.id]);

  const loadVersions = async (fileId: string) => {
    if (!onListVersions) return;
    setVersionsLoading(true);
    setVersionsError(null);
    try {
      const list = await onListVersions(fileId);
      if (activeIdRef.current !== fileId) return;
      setVersions(list);
    } catch (err) {
      if (activeIdRef.current !== fileId) return;
      setVersionsError(err instanceof Error ? err.message : '加载版本历史失败');
    } finally {
      if (activeIdRef.current === fileId) setVersionsLoading(false);
    }
  };

  const toggleHistory = async () => {
    if (!active || !onListVersions) return;
    if (historyOpen) {
      setHistoryOpen(false);
      setCompareVersion(null);
      setVersionDetail(null);
      setConfirmRollback(null);
      return;
    }
    setHistoryOpen(true);
    setCompareVersion(null);
    setVersionDetail(null);
    setConfirmRollback(null);
    await loadVersions(active.id);
  };

  const toggleCompare = async (version: number) => {
    if (!active || !onGetVersion) return;
    if (compareVersion === version) {
      setCompareVersion(null);
      setVersionDetail(null);
      return;
    }
    const fileId = active.id;
    setVersionLoading(true);
    setVersionsError(null);
    try {
      const detail = await onGetVersion(fileId, version);
      if (activeIdRef.current !== fileId) return;
      setVersionDetail(detail);
      setCompareVersion(version);
      onCompareLoaded();
    } catch (err) {
      if (activeIdRef.current !== fileId) return;
      setVersionsError(err instanceof Error ? err.message : '加载版本内容失败');
    } finally {
      if (activeIdRef.current === fileId) setVersionLoading(false);
    }
  };

  const exitCompare = () => {
    setCompareVersion(null);
    setVersionDetail(null);
  };

  const closeHistory = () => {
    setHistoryOpen(false);
    setCompareVersion(null);
    setVersionDetail(null);
    setConfirmRollback(null);
  };

  const doRollback = async (version: number) => {
    if (!active || !onRollbackVersion) return;
    const fileId = active.id;
    setRollbackBusy(true);
    setVersionsError(null);
    try {
      const created = await onRollbackVersion(fileId, version);
      if (activeIdRef.current !== fileId) return;
      setConfirmRollback(null);
      setCompareVersion(null);
      setVersionDetail(null);
      if (created) {
        // 用回滚产生的版本元数据直接更新列表，避免异步刷新拿到旧顺序 / 旧列表。
        setVersions((prev) =>
          [created, ...prev.filter((v) => v.version !== created.version)].sort(
            (a, b) => b.version - a.version,
          ),
        );
      } else if (onListVersions) {
        await loadVersions(fileId);
      }
      toast(`已回滚到 v${version}`);
    } catch (err) {
      if (activeIdRef.current !== fileId) return;
      setVersionsError(err instanceof Error ? err.message : '回滚失败');
    } finally {
      if (activeIdRef.current === fileId) setRollbackBusy(false);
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
