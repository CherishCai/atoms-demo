import { describe, expect, it } from 'vitest';
import { diffLines, diffStats } from '@/lib/diff';

describe('diffLines', () => {
  it('returns all same lines for identical content', () => {
    const lines = diffLines('a\nb\nc', 'a\nb\nc');
    expect(lines.map((l) => [l.kind, l.text, l.oldLine, l.newLine])).toEqual([
      ['same', 'a', 1, 1],
      ['same', 'b', 2, 2],
      ['same', 'c', 3, 3],
    ]);
    expect(diffStats(lines)).toEqual({ additions: 0, deletions: 0 });
  });

  it('detects added, removed and changed lines with line numbers', () => {
    const lines = diffLines('line1\nline2\nline3', 'line1\nline2 changed\nline3\nline4');
    const kinds = lines.map((l) => `${l.kind}:${l.text}`);
    expect(kinds).toContain('same:line1');
    expect(kinds).toContain('remove:line2');
    expect(kinds).toContain('add:line2 changed');
    expect(kinds).toContain('add:line4');
    expect(kinds).toContain('same:line3');
    const removed = lines.find((l) => l.kind === 'remove' && l.text === 'line2');
    expect(removed?.oldLine).toBe(2);
    expect(removed?.newLine).toBeNull();
    const added = lines.find((l) => l.kind === 'add' && l.text === 'line4');
    expect(added?.newLine).toBe(4);
    expect(diffStats(lines)).toEqual({ additions: 2, deletions: 1 });
  });

  it('treats CRLF and LF line endings as equivalent', () => {
    const lines = diffLines('a\r\nb\r\nc\r\n', 'a\nb\nc\n');
    expect(diffStats(lines)).toEqual({ additions: 0, deletions: 0 });
    expect(lines.map((l) => l.kind)).toEqual(['same', 'same', 'same', 'same']);
  });

  it('handles empty sides and pure insertions/deletions', () => {
    expect(diffLines('', 'a\nb')).toEqual([
      { kind: 'add', text: 'a', oldLine: null, newLine: 1 },
      { kind: 'add', text: 'b', oldLine: null, newLine: 2 },
    ]);
    expect(diffLines('a\nb', '')).toEqual([
      { kind: 'remove', text: 'a', oldLine: 1, newLine: null },
      { kind: 'remove', text: 'b', oldLine: 2, newLine: null },
    ]);
  });

  it('keeps prefix/suffix intact around a middle change', () => {
    const lines = diffLines('same\na\nold\nz', 'same\na\nnew\nz');
    expect(lines[0]).toEqual({ kind: 'same', text: 'same', oldLine: 1, newLine: 1 });
    expect(lines[lines.length - 1]).toEqual({
      kind: 'same',
      text: 'z',
      oldLine: 4,
      newLine: 4,
    });
    expect(diffStats(lines)).toEqual({ additions: 1, deletions: 1 });
  });

  it('falls back to remove-then-add for very large changed regions', () => {
    const oldLines = Array.from({ length: 1001 }, (_, i) => `old-${i}`).join('\n');
    const newLines = Array.from({ length: 1001 }, (_, i) => `new-${i}`).join('\n');
    const lines = diffLines(oldLines, newLines);
    expect(lines).toHaveLength(2002);
    expect(lines.filter((l) => l.kind === 'remove')).toHaveLength(1001);
    expect(lines.filter((l) => l.kind === 'add')).toHaveLength(1001);
    expect(lines[0]).toMatchObject({ kind: 'remove', oldLine: 1, newLine: null });
    expect(lines[2001]).toMatchObject({ kind: 'add', oldLine: null, newLine: 1001 });
  });
});
