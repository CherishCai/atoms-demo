import { describe, expect, it } from 'vitest';
import { COMING_SOON, getFeature } from '@/lib/features';

describe('features registry', () => {
  it('keeps each entry key aligned with its registry key', () => {
    const entries = Object.entries(COMING_SOON);
    expect(entries.length).toBeGreaterThan(0);
    for (const [key, feature] of entries) {
      expect(feature.key).toBe(key);
      expect(feature.title.trim().length).toBeGreaterThan(0);
      expect(feature.description.trim().length).toBeGreaterThan(0);
    }
  });

  it('returns the registered entry for a known key', () => {
    expect(getFeature('resources')).toBe(COMING_SOON.resources);
    expect(getFeature('schedules').title).toBe('定时任务');
  });

  it('falls back with the requested key for unknown features', () => {
    const unknown = getFeature('does-not-exist');
    expect(unknown).toEqual({
      key: 'does-not-exist',
      title: '即将上线',
      description: '该功能正在规划中，将在后续版本开放。',
    });
  });

  it('falls back with an unknown key when no key is provided', () => {
    expect(getFeature()).toMatchObject({ key: 'unknown', title: '即将上线' });
  });
});
