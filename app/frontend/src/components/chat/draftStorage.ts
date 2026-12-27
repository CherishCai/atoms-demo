/** Hard cap for one prompt (mirrors backend limits and keeps persistence bounded). */
export const MAX_PROMPT_LENGTH = 20000;
const DRAFT_STORAGE_PREFIX = 'atoms.composer.draft.v1:';

export function composerDraftKey(scope: string): string {
  return `${DRAFT_STORAGE_PREFIX}${scope}`;
}

export function sessionDraftKey(sessionId: string): string {
  return composerDraftKey(`session:${sessionId}`);
}

export function readStoredDraft(key: string): string {
  try {
    const stored = window.localStorage.getItem(key) ?? '';
    return stored.slice(0, MAX_PROMPT_LENGTH);
  } catch {
    return '';
  }
}

export function writeStoredDraft(key: string, value: string): void {
  try {
    if (value) window.localStorage.setItem(key, value.slice(0, MAX_PROMPT_LENGTH));
    else window.localStorage.removeItem(key);
  } catch {
    // localStorage unavailable / quota exceeded: keep the in-memory composer usable.
  }
}
