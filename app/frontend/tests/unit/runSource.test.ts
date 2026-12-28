import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetConnectionOverrideCache } from '@/lib/config';
import { effectiveRunSource, persistRunSource, storedRunSource } from '@/lib/runSource';

const ENDPOINT_A = 'http://127.0.0.1:8080/api/ag-ui';
const ENDPOINT_B = 'http://127.0.0.1:9090/api/ag-ui';

describe('runSource endpoint binding', () => {
  beforeEach(() => {
    window.localStorage.clear();
    vi.unstubAllEnvs();
    vi.stubEnv('VITE_AGUI_ENDPOINT', ENDPOINT_A);
    resetConnectionOverrideCache();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    window.localStorage.clear();
    resetConnectionOverrideCache();
  });

  it('remembers a mock fallback across refresh for the same endpoint', () => {
    persistRunSource('ses_1', 'mock');
    expect(storedRunSource('ses_1')).toBe('mock');
    expect(effectiveRunSource('ses_1')).toBe('mock');
  });

  it('forces mock when no endpoint is configured even if a remote source was stored', () => {
    persistRunSource('ses_1', 'remote');
    expect(effectiveRunSource('ses_1')).toBe('remote');

    vi.stubEnv('VITE_AGUI_ENDPOINT', '');
    expect(effectiveRunSource('ses_1')).toBe('mock');
  });

  it('invalidates an old mock-fallback record when the endpoint changes', () => {
    persistRunSource('ses_1', 'mock');
    expect(effectiveRunSource('ses_1')).toBe('mock');

    vi.stubEnv('VITE_AGUI_ENDPOINT', ENDPOINT_B);
    expect(storedRunSource('ses_1')).toBeNull();
    expect(effectiveRunSource('ses_1')).toBe('remote');

    // 旧记录已失效：切回原 endpoint 也不会复活旧会话的 mock 判定。
    vi.stubEnv('VITE_AGUI_ENDPOINT', ENDPOINT_A);
    expect(effectiveRunSource('ses_1')).toBe('remote');
  });

  it('ignores legacy string records that are not bound to an endpoint', () => {
    window.localStorage.setItem('atoms.runSource.v1', JSON.stringify({ ses_1: 'mock' }));
    expect(storedRunSource('ses_1')).toBeNull();
    expect(effectiveRunSource('ses_1')).toBe('remote');
  });
});
