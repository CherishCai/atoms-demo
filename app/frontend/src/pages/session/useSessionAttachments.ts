import { useCallback, useEffect, useRef, useState } from 'react';
import type { PendingAttachment } from '@/lib/types';
import { toast } from '@/components/ui/sonner';
import {
  attachmentErrorMessage,
  deleteAttachmentRemote,
  localAttachmentMeta,
  pendingFromFile,
  shouldUploadAttachmentsRemote,
  uploadAttachmentRemote,
  validateAttachmentFile,
} from '@/lib/attachments';

/**
 * 会话输入框的附件状态与上传流程：本地模式生成元数据，远端模式上传；
 * 切换会话 / 卸载时不再直接中止在途上传，而是让服务端返回附件 id 后按序号失配清理，
 * 避免 abort 导致服务端已落盘附件成为孤儿；旧会话结果也不会写入新会话。
 */
export function useSessionAttachments(sessionId: string) {
  const [pendingAttachments, setPendingAttachments] = useState<PendingAttachment[]>([]);
  const pendingControllersRef = useRef<Map<string, AbortController>>(new Map());
  /** 上传中被用户移除的附件 key：上传完成时若已移除，需按返回 id 删除服务端残留附件。 */
  const removedKeysRef = useRef<Set<string>>(new Set());
  const pendingSeqRef = useRef(0);

  // 切换会话 / 卸载时递增序号并清空待发送附件，使旧会话在途上传完成后丢弃结果并回收服务端附件。
  useEffect(() => {
    pendingSeqRef.current += 1;
    pendingControllersRef.current.clear();
    removedKeysRef.current.clear();
    setPendingAttachments([]);
    return () => {
      pendingSeqRef.current += 1;
      pendingControllersRef.current.clear();
      removedKeysRef.current.clear();
    };
  }, [sessionId]);

  const startRemoteAttachmentUpload = useCallback(
    (targetSessionId: string, key: string, file: File) => {
      const seq = pendingSeqRef.current;
      const controller = new AbortController();
      pendingControllersRef.current.set(key, controller);
      void (async () => {
        try {
          const meta = await uploadAttachmentRemote(targetSessionId, file, controller.signal);
          if (
            seq !== pendingSeqRef.current ||
            controller.signal.aborted ||
            removedKeysRef.current.has(key)
          ) {
            // 上传期间附件已被移除（或会话切换 / 卸载）：服务端可能已落盘，按返回 id 清理残留附件。
            removedKeysRef.current.delete(key);
            if (meta.origin !== 'local' && meta.id) {
              void deleteAttachmentRemote(targetSessionId, meta.id).catch(() => undefined);
            }
            return;
          }
          setPendingAttachments((prev) =>
            prev.map((item) =>
              item.key === key
                ? { ...item, status: 'ready' as const, attachment: meta, error: undefined }
                : item,
            ),
          );
        } catch (err) {
          removedKeysRef.current.delete(key);
          if (seq !== pendingSeqRef.current || controller.signal.aborted) return;
          const message = attachmentErrorMessage(err);
          setPendingAttachments((prev) =>
            prev.map((item) =>
              item.key === key ? { ...item, status: 'error' as const, error: message } : item,
            ),
          );
          toast('附件上传失败', { description: `${file.name}：${message}` });
        } finally {
          if (pendingControllersRef.current.get(key) === controller) {
            pendingControllersRef.current.delete(key);
          }
        }
      })();
    },
    [],
  );

  const handleFilesSelected = useCallback(
    (files: File[]) => {
      const additions: PendingAttachment[] = [];
      const uploads: Array<{ key: string; file: File }> = [];
      const remote = shouldUploadAttachmentsRemote();
      for (const file of files) {
        const pending = pendingFromFile(file);
        const validationError = validateAttachmentFile(file);
        if (validationError) {
          additions.push({ ...pending, status: 'error', error: validationError });
          continue;
        }
        if (remote) {
          additions.push({ ...pending, status: 'uploading' });
          uploads.push({ key: pending.key, file });
        } else {
          additions.push({
            ...pending,
            status: 'ready',
            attachment: localAttachmentMeta(sessionId, file),
          });
        }
      }
      if (additions.length > 0) {
        setPendingAttachments((prev) => [...prev, ...additions]);
      }
      for (const item of uploads) {
        startRemoteAttachmentUpload(sessionId, item.key, item.file);
      }
    },
    [sessionId, startRemoteAttachmentUpload],
  );

  const handleRemoveAttachment = useCallback(
    (key: string) => {
      const item = pendingAttachments.find((entry) => entry.key === key);
      const controller = pendingControllersRef.current.get(key);
      if (controller) {
        // 上传中移除：标记已移除并让上传请求完成，收到服务端 id 后删除该残留附件，
        // 避免只 abort 客户端请求导致服务端仍生成孤儿附件。
        removedKeysRef.current.add(key);
      }
      setPendingAttachments((prev) => prev.filter((entry) => entry.key !== key));
      const attachment = item?.attachment;
      if (attachment && attachment.origin !== 'local') {
        void deleteAttachmentRemote(sessionId, attachment.id).catch(() => undefined);
      }
    },
    [pendingAttachments, sessionId],
  );

  const handleRetryAttachment = useCallback(
    (key: string) => {
      const item = pendingAttachments.find((entry) => entry.key === key);
      if (!item?.file) return;
      const validationError = validateAttachmentFile(item.file);
      if (validationError) {
        setPendingAttachments((prev) =>
          prev.map((entry) =>
            entry.key === key
              ? { ...entry, status: 'error' as const, error: validationError }
              : entry,
          ),
        );
        return;
      }
      if (!shouldUploadAttachmentsRemote()) {
        setPendingAttachments((prev) =>
          prev.map((entry) =>
            entry.key === key
              ? {
                  ...entry,
                  status: 'ready' as const,
                  error: undefined,
                  attachment: localAttachmentMeta(sessionId, item.file!),
                }
              : entry,
          ),
        );
        return;
      }
      setPendingAttachments((prev) =>
        prev.map((entry) =>
          entry.key === key ? { ...entry, status: 'uploading' as const, error: undefined } : entry,
        ),
      );
      startRemoteAttachmentUpload(sessionId, key, item.file);
    },
    [pendingAttachments, sessionId, startRemoteAttachmentUpload],
  );

  const clearAttachments = useCallback(() => {
    setPendingAttachments((prev) => {
      // 已就绪附件随提交被消息认领，不应删除；仍在途的上传完成后按返回 id 回收服务端残留。
      for (const entry of prev) {
        if (entry.status === 'uploading') removedKeysRef.current.add(entry.key);
      }
      return [];
    });
  }, []);

  return {
    pendingAttachments,
    clearAttachments,
    handleFilesSelected,
    handleRemoveAttachment,
    handleRetryAttachment,
  };
}
