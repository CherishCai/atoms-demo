import { useCallback, type Dispatch } from 'react';
import type { FileArtifact, FileVersion, FileVersionMeta, WorkspaceState } from '../types';
import {
  getFileVersion as getFileVersionRemote,
  isRemoteDataEnabled,
  isRemoteNotFound,
  listFileVersions as listFileVersionsRemote,
  markBackendDegraded,
  remoteErrorMessage,
  remoteOperational,
  rollbackFileVersion as rollbackFileVersionRemote,
} from '../remoteData';
import { makeLocalFileVersion, nextLocalFileVersion, type Action } from './reducer';

interface FileVersionActionsOptions {
  stateRef: { current: WorkspaceState };
  dispatch: Dispatch<Action>;
  notifyRemoteFallback: (reason: string) => void;
}

export function useFileVersionActions({
  stateRef,
  dispatch,
  notifyRemoteFallback,
}: FileVersionActionsOptions) {
  const listFileVersions = useCallback(
    async (fileId: string): Promise<FileVersionMeta[]> => {
      if (isRemoteDataEnabled() && remoteOperational()) {
        try {
          return await listFileVersionsRemote(fileId);
        } catch (err) {
          if (!isRemoteNotFound(err)) {
            const reason = remoteErrorMessage(err);
            markBackendDegraded(reason);
            notifyRemoteFallback(reason);
          }
        }
      }
      return (stateRef.current.file_versions ?? [])
        .filter((v) => v.file_id === fileId)
        .sort((a, b) => b.version - a.version)
        .map(({ id, file_id, version, size_bytes, source, summary, created_at }) => ({
          id,
          file_id,
          version,
          size_bytes,
          source,
          summary,
          created_at,
        }));
    },
    [notifyRemoteFallback, stateRef],
  );

  const getFileVersion = useCallback(
    async (fileId: string, version: number): Promise<FileVersion> => {
      if (isRemoteDataEnabled() && remoteOperational()) {
        try {
          return await getFileVersionRemote(fileId, version);
        } catch (err) {
          if (isRemoteNotFound(err)) {
            // 远端文件/版本不存在时直接报错，不回退到可能过期的本地版本。
            throw new Error(`版本 v${version} 不存在`);
          }
          const reason = remoteErrorMessage(err);
          markBackendDegraded(reason);
          notifyRemoteFallback(reason);
        }
      }
      const found = (stateRef.current.file_versions ?? []).find(
        (v) => v.file_id === fileId && v.version === version,
      );
      if (!found) throw new Error(`版本 v${version} 不存在`);
      return found;
    },
    [notifyRemoteFallback, stateRef],
  );

  const rollbackFileVersion = useCallback(
    async (fileId: string, version: number): Promise<FileVersionMeta> => {
      if (isRemoteDataEnabled() && remoteOperational()) {
        try {
          const result = await rollbackFileVersionRemote(fileId, version);
          dispatch({ type: 'apply_file_rollback', file: result.file });
          return result.version;
        } catch (err) {
          if (!isRemoteNotFound(err)) {
            const reason = remoteErrorMessage(err);
            markBackendDegraded(reason);
            notifyRemoteFallback(reason);
          }
          throw err;
        }
      }
      const currentState = stateRef.current;
      const target = (currentState.file_versions ?? []).find(
        (v) => v.file_id === fileId && v.version === version,
      );
      if (!target) throw new Error(`版本 v${version} 不存在`);
      const current = currentState.files.find((f) => f.id === fileId);
      if (!current) throw new Error('文件不存在');
      const updated: FileArtifact = {
        ...current,
        content: target.content,
        size_bytes: target.size_bytes,
        status: 'done',
      };
      const nextVersion = makeLocalFileVersion(
        updated,
        nextLocalFileVersion(currentState.file_versions ?? [], fileId),
        target.content,
        target.size_bytes,
        'rollback',
        `回滚到 v${version}`,
      );
      dispatch({ type: 'apply_file_rollback', file: updated, version: nextVersion });
      return nextVersion;
    },
    [notifyRemoteFallback, dispatch, stateRef],
  );

  return { listFileVersions, getFileVersion, rollbackFileVersion };
}
