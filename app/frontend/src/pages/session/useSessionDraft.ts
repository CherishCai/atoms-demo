import { useCallback, useEffect, useRef, useState } from 'react';
import {
  readStoredDraft,
  sessionDraftKey,
  writeStoredDraft,
} from '@/components/chat/draftStorage';

/**
 * 会话输入框草稿状态：按会话 key 读写 localStorage，同实例切换会话时在渲染期同步重置，
 * 避免旧会话草稿闪现一帧；切换后的首次渲染不把上一会话草稿回写到新键。
 */
export function useSessionDraft(sessionId: string) {
  const draftKey = sessionId || 'new';
  const draftStorageKey = sessionId ? sessionDraftKey(sessionId) : null;
  const readDraftForKey = (key: string | null) => (key ? readStoredDraft(key) : '');
  const [draftState, setDraftState] = useState(() => ({
    key: draftKey,
    value: readDraftForKey(draftStorageKey),
  }));
  // 同实例切换会话时按 key 在渲染期同步重置草稿，避免旧会话草稿闪现一帧。
  let draft = draftState.value;
  if (draftState.key !== draftKey) {
    draft = readDraftForKey(draftStorageKey);
    setDraftState({ key: draftKey, value: draft });
  }
  const setDraft = useCallback(
    (value: string) => setDraftState({ key: draftKey, value }),
    [draftKey],
  );
  const persistedDraftKeyRef = useRef(draftKey);

  // Persist each session's composer draft locally; clearing after submit removes the entry.
  useEffect(() => {
    if (!draftStorageKey) return;
    if (persistedDraftKeyRef.current !== draftKey) {
      // 切换会话后的首次渲染已按新 key 载入草稿，不把上一会话的草稿回写到新键。
      persistedDraftKeyRef.current = draftKey;
      return;
    }
    writeStoredDraft(draftStorageKey, draft);
  }, [draftKey, draftStorageKey, draft]);

  return { draft, setDraft, draftStorageKey };
}
