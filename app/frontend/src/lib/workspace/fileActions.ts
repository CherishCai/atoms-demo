import { useCallback, type Dispatch } from 'react';
import type { FileArtifact, WorkspaceState } from '../types';
import {
  RemoteError,
  createFile as createFileRemote,
  deleteFile as deleteFileRemote,
  isRemoteDataEnabled,
  isRemoteNotFound,
  isRemoteUnauthorized,
  markBackendDegraded,
  remoteAuthFailureMessage,
  remoteErrorMessage,
  remoteOperational,
  remoteRejectedTitle,
  renameFile as renameFileRemote,
} from '../remoteData';
import { byteLength, fileLanguage, nowIso, uid } from '../format';
import { makeLocalFileVersion } from './helpers';
import type { Action } from './reducer';

export interface CreateFileInput {
  path: string;
  content?: string;
}

export interface RenameFileInput {
  name?: string;
  path?: string;
}

interface FileActionsOptions {
  stateRef: { current: WorkspaceState };
  dispatch: Dispatch<Action>;
  notifyRemoteFallback: (reason: string, options?: { title?: string; skipDegrade?: boolean }) => void;
}

/** 是否包含 ASCII 控制字符（0x00-0x1F、0x7F）。 */
function hasControlChar(text: string): boolean {
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

/** 归一化文件相对路径（与后端 `normalize_file_path` 保持一致的口径）。 */
export function normalizeFilePath(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) throw new Error('文件路径不能为空');
  if (hasControlChar(trimmed)) throw new Error('文件路径包含非法控制字符');
  const normalized = trimmed.replace(/\\/g, '/');
  if (normalized.startsWith('/')) throw new Error('文件路径必须是相对路径');
  const segments: string[] = [];
  for (const segment of normalized.split('/')) {
    const seg = segment.trim();
    if (!seg || seg === '.') continue;
    if (seg === '..') throw new Error('文件路径不允许包含 ..');
    if (seg.length >= 2 && /[a-zA-Z]/.test(seg[0]) && seg[1] === ':') {
      throw new Error('文件路径不能包含 Windows 盘符');
    }
    segments.push(seg);
  }
  if (segments.length === 0) throw new Error('文件路径不能为空');
  return segments.join('/');
}

function fileNameFromPath(path: string): string {
  const base = path.split('/').pop() ?? '';
  if (!base) throw new Error('文件名不能为空');
  return base;
}

function validateFileName(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) throw new Error('文件名不能为空');
  if (hasControlChar(trimmed)) throw new Error('文件名包含非法控制字符');
  if (trimmed.includes('/') || trimmed.includes('\\')) throw new Error('文件名不能包含路径分隔符');
  if (trimmed === '.' || trimmed === '..' || trimmed.includes(':')) throw new Error('文件名不合法');
  return trimmed;
}

/**
 * 代码面板文件管理动作：新建 / 重命名 / 删除文件。
 * 远端模式先调用后端再更新本地（业务拒绝 401/429/503/409 等直接抛错，不回退 mock）；
 * 本地模式同步更新 reducer 状态并随工作区快照持久化。
 */
export function useFileActions({ stateRef, dispatch, notifyRemoteFallback }: FileActionsOptions) {
  const handleRemoteFailure = useCallback(
    (err: unknown) => {
      if (isRemoteUnauthorized(err)) {
        notifyRemoteFallback(remoteAuthFailureMessage(err), {
          title: remoteRejectedTitle(401),
          skipDegrade: true,
        });
        return;
      }
      const status = err instanceof RemoteError ? err.status : undefined;
      // 401 / 429 / 503 与其它 4xx 属于业务拒绝：只向调用方抛错，不降级、不回退本地 mock。
      if (status === undefined || (status >= 500 && status !== 503)) {
        const reason = remoteErrorMessage(err);
        markBackendDegraded(reason);
        notifyRemoteFallback(reason);
      }
    },
    [notifyRemoteFallback],
  );

  const createFile = useCallback(
    async (sessionId: string, input: CreateFileInput): Promise<FileArtifact> => {
      const path = normalizeFilePath(input.path);
      const name = fileNameFromPath(path);
      const content = input.content ?? '';
      // 本地已知同路径活跃文件时直接拒绝，避免远端重复请求（后端也会在事务内做同样校验）。
      if (
        stateRef.current.files.some(
          (f) => f.session_id === sessionId && f.path === path,
        )
      ) {
        throw new Error(`文件路径已存在：${path}`);
      }
      if (isRemoteDataEnabled() && remoteOperational()) {
        try {
          const saved = await createFileRemote(sessionId, { name, path, content });
          dispatch({ type: 'sync_file', file: saved });
          return saved;
        } catch (err) {
          handleRemoteFailure(err);
          throw err;
        }
      }
      const ts = nowIso();
      const file: FileArtifact = {
        id: uid('fil'),
        session_id: sessionId,
        name,
        path,
        language: fileLanguage(name),
        size_bytes: byteLength(content),
        summary: '手动创建',
        content,
        status: 'done',
        created_at: ts,
      };
      const version = makeLocalFileVersion(file, 1, content, file.size_bytes, 'initial', '手动创建');
      dispatch({ type: 'create_file', file, version });
      return file;
    },
    [dispatch, handleRemoteFailure, stateRef],
  );

  const renameFile = useCallback(
    async (fileId: string, input: RenameFileInput): Promise<FileArtifact> => {
      const rawPath = input.path?.trim();
      const rawName = input.name?.trim();
      if (!rawPath && !rawName) throw new Error('至少需要提供文件名或路径');
      if (isRemoteDataEnabled() && remoteOperational()) {
        try {
          const saved = await renameFileRemote(fileId, {
            ...(rawName ? { name: rawName } : {}),
            ...(rawPath ? { path: rawPath } : {}),
          });
          dispatch({ type: 'sync_file', file: saved });
          return saved;
        } catch (err) {
          handleRemoteFailure(err);
          throw err;
        }
      }
      const currentState = stateRef.current;
      const current = currentState.files.find((f) => f.id === fileId);
      if (!current) throw new Error('文件不存在');
      let path: string;
      let name: string;
      if (rawPath) {
        path = normalizeFilePath(rawPath);
        name = rawName ? validateFileName(rawName) : fileNameFromPath(path);
      } else {
        name = validateFileName(rawName ?? '');
        const dir = current.path.includes('/')
          ? current.path.slice(0, current.path.lastIndexOf('/'))
          : '';
        path = normalizeFilePath(dir ? `${dir}/${name}` : name);
      }
      if (
        currentState.files.some(
          (f) => f.session_id === current.session_id && f.path === path && f.id !== fileId,
        )
      ) {
        throw new Error(`文件路径已存在：${path}`);
      }
      const updated: FileArtifact = {
        ...current,
        name,
        path,
        language: fileLanguage(name),
      };
      dispatch({
        type: 'rename_file',
        fileId,
        name,
        path,
        language: updated.language,
      });
      return updated;
    },
    [dispatch, handleRemoteFailure, stateRef],
  );

  const deleteFile = useCallback(
    async (fileId: string): Promise<void> => {
      if (isRemoteDataEnabled() && remoteOperational()) {
        try {
          await deleteFileRemote(fileId);
          dispatch({ type: 'delete_file', fileId });
          return;
        } catch (err) {
          if (isRemoteNotFound(err)) {
            // 文件已在远端删除：本地同步移除，保持幂等。
            dispatch({ type: 'delete_file', fileId });
            return;
          }
          handleRemoteFailure(err);
          throw err;
        }
      }
      if (!stateRef.current.files.some((f) => f.id === fileId)) return;
      dispatch({ type: 'delete_file', fileId });
    },
    [dispatch, handleRemoteFailure, stateRef],
  );

  return { createFile, renameFile, deleteFile };
}
