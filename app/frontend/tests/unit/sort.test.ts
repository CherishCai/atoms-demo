import { describe, expect, it } from 'vitest';
import {
  compareIsoAsc,
  compareIsoDesc,
  compareNumberAsc,
  compareNumberDesc,
  compareSeqAsc,
} from '@/lib/sort';

describe('ISO time comparators', () => {
  it('returns 0 for equal timestamps so sorting stays stable', () => {
    expect(compareIsoAsc('2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')).toBe(0);
    expect(compareIsoDesc('2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')).toBe(0);
  });

  it('orders items by time and preserves input order for ties', () => {
    const items = [
      { id: 'b', at: '2026-01-01T00:00:00.000Z' },
      { id: 'a', at: '2026-01-01T00:00:00.000Z' },
      { id: 'c', at: '2026-01-01T00:00:02.000Z' },
      { id: 'd', at: '2026-01-01T00:00:01.000Z' },
    ];
    expect([...items].sort((x, y) => compareIsoAsc(x.at, y.at)).map((i) => i.id)).toEqual([
      'b',
      'a',
      'd',
      'c',
    ]);
    expect([...items].sort((x, y) => compareIsoDesc(x.at, y.at)).map((i) => i.id)).toEqual([
      'c',
      'd',
      'b',
      'a',
    ]);
  });

  it('compares numbers and seq fields with stable zero ties', () => {
    expect(compareNumberAsc(1, 1)).toBe(0);
    expect(compareNumberAsc(1, 2)).toBeLessThan(0);
    expect(compareNumberDesc(1, 2)).toBeGreaterThan(0);
    expect(compareNumberDesc(2, 2)).toBe(0);
    const items = [
      { id: 'b', seq: 3 },
      { id: 'a', seq: 1 },
      { id: 'c', seq: 2 },
    ];
    expect([...items].sort(compareSeqAsc).map((item) => item.id)).toEqual(['a', 'c', 'b']);
  });
});
