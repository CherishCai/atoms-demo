import { describe, expect, it } from 'vitest';
import { isPaletteShortcut } from '@/lib/shortcuts';

function event(overrides: Partial<Parameters<typeof isPaletteShortcut>[0]> = {}) {
  return {
    metaKey: false,
    ctrlKey: false,
    altKey: false,
    shiftKey: false,
    key: 'k',
    isComposing: false,
    keyCode: 0,
    repeat: false,
    ...overrides,
  };
}

describe('isPaletteShortcut', () => {
  it('accepts Cmd+K and Ctrl+K', () => {
    expect(isPaletteShortcut(event({ metaKey: true }))).toBe(true);
    expect(isPaletteShortcut(event({ ctrlKey: true, key: 'K' }))).toBe(true);
  });

  it('rejects other combinations, IME composition and repeat events', () => {
    expect(isPaletteShortcut(event())).toBe(false);
    expect(isPaletteShortcut(event({ metaKey: true, key: 'j' }))).toBe(false);
    expect(isPaletteShortcut(event({ metaKey: true, altKey: true }))).toBe(false);
    expect(isPaletteShortcut(event({ metaKey: true, shiftKey: true }))).toBe(false);
    expect(isPaletteShortcut(event({ metaKey: true, isComposing: true }))).toBe(false);
    expect(isPaletteShortcut(event({ metaKey: true, keyCode: 229 }))).toBe(false);
    expect(isPaletteShortcut(event({ metaKey: true, repeat: true }))).toBe(false);
  });
});
