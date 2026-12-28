import type { EditorView } from '@codemirror/view';

/**
 * Synchronizes a CodeMirror document with an external string using a single transaction
 * that replaces only the changed middle region. Keeps the existing editor state (cursor,
 * selection, undo history, decorations) intact instead of recreating the view.
 * Returns true when a transaction was dispatched.
 */
export function syncDocument(
  view: EditorView,
  nextValue: string,
  previousValue?: string,
): boolean {
  if (previousValue !== undefined) {
    if (previousValue === nextValue) return false;
    // Fast paths for streaming appends / deletions without materializing the whole doc.
    if (nextValue.startsWith(previousValue)) {
      view.dispatch({
        changes: { from: previousValue.length, insert: nextValue.slice(previousValue.length) },
      });
      return true;
    }
    if (previousValue.startsWith(nextValue)) {
      view.dispatch({ changes: { from: nextValue.length, to: previousValue.length } });
      return true;
    }
  }
  const currentValue = previousValue ?? view.state.doc.toString();
  if (currentValue === nextValue) return false;

  const minLength = Math.min(currentValue.length, nextValue.length);
  let start = 0;
  while (start < minLength && currentValue.charCodeAt(start) === nextValue.charCodeAt(start)) {
    start += 1;
  }
  let currentEnd = currentValue.length;
  let nextEnd = nextValue.length;
  while (
    currentEnd > start &&
    nextEnd > start &&
    currentValue.charCodeAt(currentEnd - 1) === nextValue.charCodeAt(nextEnd - 1)
  ) {
    currentEnd -= 1;
    nextEnd -= 1;
  }

  view.dispatch({
    changes: { from: start, to: currentEnd, insert: nextValue.slice(start, nextEnd) },
  });
  return true;
}
