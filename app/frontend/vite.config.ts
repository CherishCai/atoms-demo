import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react-swc';
import fs from 'node:fs';
import path from 'path';
import { viteSourceLocator } from '@metagptx/vite-plugin-source-locator';
import { atoms } from '@metagptx/web-sdk/plugins';
import { reactHmrGuard } from './plugins/react-hmr-guard';
import { webSdkEntityUpdateGuard } from './plugins/web-sdk-entity-update-guard';
import { overviewHtmlPlaceholders, pageMetadata } from './plugins/overview-metadata';

process.env.VITE_APP_TITLE ??= process.env.OVERVIEW_TITLE ?? 'AI Agent 多智能体平台';
process.env.VITE_APP_DESCRIPTION ??= process.env.OVERVIEW_DESCRIPTION ?? '多智能体 AI Agent 协作工作台';
process.env.VITE_APP_LOGO_URL ??= process.env.OVERVIEW_LOGO_URL ?? '/favicon.svg';

function ensureBuildOutDir() {
  let outDir = path.resolve(__dirname, 'dist');

  return {
    name: 'ensure-build-out-dir',
    configResolved(config) {
      outDir = path.resolve(config.root, config.build.outDir);
    },
    writeBundle() {
      fs.mkdirSync(outDir, { recursive: true });
    },
  };
}

// https://vitejs.dev/config/
export default defineConfig(() => ({
  plugins: [
    overviewHtmlPlaceholders(),
    viteSourceLocator({
      prefix: 'mgx', // Prefix used to identify source locations; do not change.
    }),
    webSdkEntityUpdateGuard(path.resolve(__dirname, 'src')),
    reactHmrGuard(),
    react(),
    atoms(),
    ensureBuildOutDir(),
    pageMetadata(),
  ],
  resolve: {
    alias: {
      '@': path.resolve(__dirname, './src'),
    },
  },
  server: {
    host: '0.0.0.0', // Listen on all network interfaces.
    port: parseInt(process.env.VITE_PORT || '3000'),
    proxy: {
      '/api': {
        target: `http://localhost:${process.env.BACKEND_PORT || '8000'}`,
        changeOrigin: true,
      },
    },
    watch: { usePolling: true, interval: 600 },
  },
  build: {
    chunkSizeWarningLimit: 1000,
  },
}));
