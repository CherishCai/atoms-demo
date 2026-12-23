import { defineConfig } from '@playwright/test';

// E2E specs live in tests/e2e. Start the app first (`pnpm dev` or `pnpm preview --port 3000`)
// or point E2E_BASE_URL at a running instance; the suite reuses the existing preview server.
export default defineConfig({
  testDir: './tests/e2e',
  // Plugin unit tests use node:test; keep them out of generated-app E2E runs.
  testIgnore: ['**/plugins/*.test.ts'],
  fullyParallel: false,
  workers: 1,
  timeout: 90_000,
  expect: { timeout: 15_000 },
  reporter: 'list',
  use: {
    baseURL: process.env.E2E_BASE_URL ?? 'http://localhost:3000',
    viewport: { width: 1720, height: 1040 },
    headless: true,
    // 本地缺少对应版本浏览器时可通过该环境变量指定 Chromium 可执行文件。
    launchOptions: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE
      ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE }
      : undefined,
  },
});
