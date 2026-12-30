import { useCallback } from 'react';
import { writeStoredDraft } from '@/components/chat/draftStorage';
import type { AttachmentMeta, PendingAttachment } from '@/lib/types';

interface UseComposerSubmitOptions {
  sessionId: string;
  draft: string;
  setDraft: (value: string) => void;
  draftStorageKey: string | null;
  pendingAttachments: PendingAttachment[];
  clearAttachments: () => void;
  running: boolean;
  enqueueMessage: (sessionId: string, content: string, attachments?: AttachmentMeta[]) => void;
  sendPrompt: (content: string, attachments?: AttachmentMeta[]) => boolean;
}

function readyAttachmentMetas(items: PendingAttachment[]): AttachmentMeta[] {
  return items
    .filter((item) => item.status === 'ready' && item.attachment)
    .map((item) => item.attachment as AttachmentMeta);
}

/**
 * 会话输入框的提交动作：统一草稿校验 / 清理与附件就绪校验，
 * 运行中入队、空闲时直接发送（发送未被接受时保留待发送附件）。
 */
export function useComposerSubmit({
  sessionId,
  draft,
  setDraft,
  draftStorageKey,
  pendingAttachments,
  clearAttachments,
  running,
  enqueueMessage,
  sendPrompt,
}: UseComposerSubmitOptions) {
  const prepareSubmission = useCallback((): {
    clean: string;
    attachments: AttachmentMeta[];
  } | null => {
    const clean = draft.trim();
    if (!clean) return null;
    if (pendingAttachments.some((item) => item.status !== 'ready')) return null;
    return { clean, attachments: readyAttachmentMetas(pendingAttachments) };
  }, [draft, pendingAttachments]);

  const clearDraft = useCallback(() => {
    setDraft('');
    if (draftStorageKey) writeStoredDraft(draftStorageKey, '');
  }, [draftStorageKey, setDraft]);

  const handleSubmit = useCallback(() => {
    const payload = prepareSubmission();
    if (!payload) return;
    clearDraft();
    if (running) {
      enqueueMessage(sessionId, payload.clean, payload.attachments);
      clearAttachments();
      return;
    }
    const accepted = sendPrompt(payload.clean, payload.attachments);
    if (accepted) clearAttachments();
  }, [
    clearAttachments,
    clearDraft,
    enqueueMessage,
    prepareSubmission,
    running,
    sendPrompt,
    sessionId,
  ]);

  const handleQueue = useCallback(() => {
    const payload = prepareSubmission();
    if (!payload) return;
    clearDraft();
    enqueueMessage(sessionId, payload.clean, payload.attachments);
    clearAttachments();
  }, [clearAttachments, clearDraft, enqueueMessage, prepareSubmission, sessionId]);

  return { handleSubmit, handleQueue };
}
