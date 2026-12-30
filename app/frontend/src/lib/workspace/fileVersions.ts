import { useCallback, type Dispatch } from 'react';
import type { FileArtifact, FileVersion, FileVersionMeta, WorkspaceState } from '../types';
import {
  getFileVersion as getFileVersionRemote,
  isRemoteDataEnabled,
  isRemoteNotFound,
  listFileVersions as listFileVersionsRemote,
  remoteOperational,
  rollbackFileVersion as rollbackFileVersionRemote,
  updateFileContent as updateFileContentRemote,
} from '../remoteData';
import { byteLength } from '../format';
import { makeLocalFileVersion, nextLocalFileVersion } from './helpers';
import { handleRemoteFailure } from './remoteFailure';
import type { Action } from './reducer';

/** 每个文件最多保留的本地历史版本数，避免持续追加完整文件快照撑大持久化体积。 */
export const MAX_LOCAL_FILE_VERSIONS = 20;

/**
 * 按 file_id 保留最新的 `MAX_LOCAL_FILE_VERSIONS` 个版本，其他文件的版本不受影响。
 * 供 reducer 的本地保存 / 回滚追加版本后统一裁剪，避免 localStorage 配额被无界撑爆。
 */
export function capFileVersions(versions: FileVersion[], fileId: string): FileVersion[] {
  const related = versions.filter((v) => v.file_id === fileId);
  if (related.length <= MAX_LOCAL_FILE_VERSIONS) return versions;
  const keep = new Set(
    related
      .slice()
      .sort((a, b) => b.version - a.version)
      .slice(0, MAX_LOCAL_FILE_VERSIONS)
      .map((v) => v.id),
  );
  return versions.filter((v) => v.file_id !== fileId || keep.has(v.id));
}

interface FileVersionActionsOptions {
  stateRef: { current: WorkspaceState };
  dispatch: Dispatch<Action>;
  notifyRemoteFallback: (reason: string, options?: { title?: string; skipDegrade?: boolean }) => void;
}

export function useFileVersionActions({
  stateRef,
  dispatch,
  notifyRemoteFallback,
}: FileVersionActionsOptions) {
  /** 统一处理版本相关远端失败：401 走鉴权提示（不回退本地），业务拒绝不降级，网络/5xx 标记降级。 */
  const onRemoteFailure = useCallback(
    (err: unknown) => handleRemoteFailure(err, notifyRemoteFallback),
    [notifyRemoteFallback],
  );
  const listFileVersions = useCallback(
    async (fileId: string): Promise<FileVersionMeta[]> => {
      if (isRemoteDataEnabled() && remoteOperational()) {
        try {
          return await listFileVersionsRemote(fileId);
        } catch (err) {
          // 401 / 429 / 503 / 其它 4xx 均不回退过期本地缓存：仅网络错误与其它 5xx 降级回退。
          if (onRemoteFailure(err) !== 'degraded') throw err;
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
    [onRemoteFailure, stateRef],
  );

  const getFileVersion = useCallback(
    async (fileId: string, version: number): Promise<FileVersion> => {
      if (isRemoteDataEnabled() && remoteOperational()) {
        try {
          return await getFileVersionRemote(fileId, version);
        } catch (err) {
          const kind = onRemoteFailure(err);
          if (kind !== 'degraded') {
            if (isRemoteNotFound(err)) {
              // 远端文件/版本不存在时直接报错，不回退到可能过期的本地版本。
              throw new Error(`版本 v${version} 不存在`, { cause: err });
            }
            throw err;
          }
        }
      }
      const found = (stateRef.current.file_versions ?? []).find(
        (v) => v.file_id === fileId && v.version === version,
      );
      if (!found) throw new Error(`版本 v${version} 不存在`);
      return found;
    },
    [onRemoteFailure, stateRef],
  );

  const rollbackFileVersion = useCallback(
    async (fileId: string, version: number): Promise<FileVersionMeta> => {
      if (isRemoteDataEnabled()) {
        if (!remoteOperational()) {
          throw new Error('后端暂不可用，无法回滚文件版本，请恢复连接后重试');
        }
        try {
          const result = await rollbackFileVersionRemote(fileId, version);
          dispatch({ type: 'apply_file_rollback', file: result.file });
          return result.version;
        } catch (err) {
          if (!isRemoteNotFound(err)) {
            onRemoteFailure(err);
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
    [onRemoteFailure, dispatch, stateRef],
  );

  const saveFileContent = useCallback(
    async (fileId: string, content: string): Promise<FileVersionMeta> => {
      if (isRemoteDataEnabled()) {
        if (!remoteOperational()) {
          throw new Error('后端暂不可用，无法保存文件，请恢复连接后重试');
        }
        try {
          const result = await updateFileContentRemote(fileId, content);
          // 同步把本次保存产生的版本写入本地缓存，降级到本地后历史版本仍完整。
          const remoteVersion: FileVersion = {
            ...result.version,
            session_id: result.file.session_id,
            content,
          };
          dispatch({ type: 'apply_file_save', file: result.file, version: remoteVersion });
          return result.version;
        } catch (err) {
          // 401 走鉴权提示；网络错误或其它 5xx 判定后端降级；4xx / 429 / 503 属于业务拒绝。
          onRemoteFailure(err);
          throw err;
        }
      }
      const currentState = stateRef.current;
      const current = currentState.files.find((f) => f.id === fileId);
      if (!current) throw new Error('文件不存在');
      if (current.content === content) throw new Error('文件内容未变化');
      const sizeBytes = byteLength(content);
      const updated: FileArtifact = {
        ...current,
        content,
        size_bytes: sizeBytes,
        status: 'done',
      };
      const nextVersion = makeLocalFileVersion(
        updated,
        nextLocalFileVersion(currentState.file_versions ?? [], fileId),
        content,
        sizeBytes,
        'user',
        '手动编辑保存',
      );
      dispatch({ type: 'apply_file_save', file: updated, version: nextVersion });
      return nextVersion;
    },
    [onRemoteFailure, dispatch, stateRef],
  );

  return { listFileVersions, getFileVersion, rollbackFileVersion, saveFileContent };
}
