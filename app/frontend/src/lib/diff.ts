export type DiffKind = 'same' | 'add' | 'remove';

export interface DiffLine {
  kind: DiffKind;
  text: string;
  oldLine: number | null;
  newLine: number | null;
}

const MAX_LCS_CELLS = 1_000_000;

function splitLines(text: string): string[] {
  if (text === '') return [];
  // 统一 CRLF，避免仅换行符差异导致整文件误报为修改。
  return text.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
}

/**
 * Line-based LCS diff with common prefix/suffix trimming.
 * For very large changed regions the middle falls back to remove-then-add so memory stays bounded.
 */
export function diffLines(oldText: string, newText: string): DiffLine[] {
  const oldLines = splitLines(oldText);
  const newLines = splitLines(newText);

  let prefix = 0;
  while (
    prefix < oldLines.length &&
    prefix < newLines.length &&
    oldLines[prefix] === newLines[prefix]
  ) {
    prefix += 1;
  }
  let suffix = 0;
  while (
    suffix < oldLines.length - prefix &&
    suffix < newLines.length - prefix &&
    oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
  ) {
    suffix += 1;
  }

  const result: DiffLine[] = [];
  for (let i = 0; i < prefix; i += 1) {
    result.push({ kind: 'same', text: oldLines[i], oldLine: i + 1, newLine: i + 1 });
  }

  const oldMid = oldLines.slice(prefix, oldLines.length - suffix);
  const newMid = newLines.slice(prefix, newLines.length - suffix);

  if (oldMid.length > 0 || newMid.length > 0) {
    if (oldMid.length * newMid.length > MAX_LCS_CELLS) {
      for (let i = 0; i < oldMid.length; i += 1) {
        result.push({
          kind: 'remove',
          text: oldMid[i],
          oldLine: prefix + i + 1,
          newLine: null,
        });
      }
      for (let i = 0; i < newMid.length; i += 1) {
        result.push({
          kind: 'add',
          text: newMid[i],
          oldLine: null,
          newLine: prefix + i + 1,
        });
      }
    } else {
      const rows = oldMid.length + 1;
      const cols = newMid.length + 1;
      const dp = new Uint32Array(rows * cols);
      for (let i = oldMid.length - 1; i >= 0; i -= 1) {
        for (let j = newMid.length - 1; j >= 0; j -= 1) {
          dp[i * cols + j] =
            oldMid[i] === newMid[j]
              ? dp[(i + 1) * cols + j + 1] + 1
              : Math.max(dp[(i + 1) * cols + j], dp[i * cols + j + 1]);
        }
      }
      let i = 0;
      let j = 0;
      while (i < oldMid.length && j < newMid.length) {
        if (oldMid[i] === newMid[j]) {
          result.push({
            kind: 'same',
            text: oldMid[i],
            oldLine: prefix + i + 1,
            newLine: prefix + j + 1,
          });
          i += 1;
          j += 1;
        } else if (dp[(i + 1) * cols + j] >= dp[i * cols + j + 1]) {
          result.push({
            kind: 'remove',
            text: oldMid[i],
            oldLine: prefix + i + 1,
            newLine: null,
          });
          i += 1;
        } else {
          result.push({
            kind: 'add',
            text: newMid[j],
            oldLine: null,
            newLine: prefix + j + 1,
          });
          j += 1;
        }
      }
      while (i < oldMid.length) {
        result.push({
          kind: 'remove',
          text: oldMid[i],
          oldLine: prefix + i + 1,
          newLine: null,
        });
        i += 1;
      }
      while (j < newMid.length) {
        result.push({
          kind: 'add',
          text: newMid[j],
          oldLine: null,
          newLine: prefix + j + 1,
        });
        j += 1;
      }
    }
  }

  for (let i = 0; i < suffix; i += 1) {
    const oldIndex = oldLines.length - suffix + i;
    const newIndex = newLines.length - suffix + i;
    result.push({
      kind: 'same',
      text: oldLines[oldIndex],
      oldLine: oldIndex + 1,
      newLine: newIndex + 1,
    });
  }
  return result;
}

export function diffStats(lines: DiffLine[]): { additions: number; deletions: number } {
  let additions = 0;
  let deletions = 0;
  for (const line of lines) {
    if (line.kind === 'add') additions += 1;
    else if (line.kind === 'remove') deletions += 1;
  }
  return { additions, deletions };
}
