import { defineConfig } from '@playwright/test';

const defaultBaseURL = 'http://127.0.0.1:4173';
const baseURL = process.env.E2E_BASE_URL ?? defaultBaseURL;
// 显式把 E2E_BASE_URL 指向其它运行实例，或跑真实后端用例（E2E_REAL_BACKEND=1）时，不启动本地 vite preview。
const shouldStartPreview =
  process.env.E2E_REAL_BACKEND !== '1' &&
  baseURL.replace(/\/+$/, '') === defaultBaseURL;

// E2E specs live in tests/e2e. By default Playwright starts `vite preview` on port 4173
// and reuses it locally; point E2E_BASE_URL at another running instance to skip the webServer.
export default defineConfig({
  testDir: './tests/e2e',
  // Plugin unit tests use node:test; keep them out of generated-app E2E runs.
  testIgnore: ['**/plugins/*.test.ts'],
  fullyParallel: false,
  workers: 1,
  timeout: 90_000,
  expect: { timeout: 15_000 },
  reporter: process.env.CI ? [['list'], ['html', { open: 'never' }]] : 'list',
  use: {
    baseURL,
    viewport: { width: 1720, height: 1040 },
    headless: true,
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    // 本地缺少对应版本浏览器时可通过该环境变量指定 Chromium 可执行文件。
    launchOptions: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE
      ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE }
      : undefined,
  },
  webServer: shouldStartPreview
    ? {
        command: 'pnpm exec vite preview --host 127.0.0.1 --port 4173 --strictPort',
        url: defaultBaseURL,
        reuseExistingServer: !process.env.CI,
        timeout: 60_000,
      }
    : undefined,
});
