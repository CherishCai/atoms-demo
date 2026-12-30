import { vi } from 'vitest';
import { resetRemoteState } from '@/lib/remoteData';

export const TEST_AGUI_ENDPOINT = 'http://127.0.0.1:8080/api/ag-ui';

/** 测试统一远端环境：清空探测/降级缓存并 stub 指定的 AG-UI endpoint。 */
export function setupRemoteTestEnv(endpoint = TEST_AGUI_ENDPOINT): void {
  resetRemoteState();
  vi.stubEnv('VITE_AGUI_ENDPOINT', endpoint);
}

/** 还原远端环境与 mock：清 env / spy 并重置探测与降级缓存。 */
export function teardownRemoteTestEnv(): void {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  resetRemoteState();
}
