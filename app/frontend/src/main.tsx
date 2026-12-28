import { createRoot } from 'react-dom/client';
import App from './App.tsx';
import './index.css';
import { getRuntimeConfigError, getRuntimeConfigStatus, loadRuntimeConfig } from './lib/config.ts';

const RUNTIME_CONFIG_TIMEOUT_MS = 3000;

// Load runtime configuration before rendering the app, but never block rendering forever.
async function initializeApp() {
  const controller = new AbortController();
  const timer = window.setTimeout(() => {
    if (import.meta.env.DEV) {
      console.warn(
        `Runtime configuration load timed out after ${RUNTIME_CONFIG_TIMEOUT_MS}ms, cancelling request and rendering with defaults`,
      );
    }
    // 超时主动取消 /api/config 请求，loadRuntimeConfig 会结束加载态并标记失败。
    controller.abort();
  }, RUNTIME_CONFIG_TIMEOUT_MS);

  try {
    await loadRuntimeConfig({ signal: controller.signal });
  } catch (error) {
    if (import.meta.env.DEV) {
      console.warn('Failed to load runtime configuration, using defaults:', error);
    }
  } finally {
    window.clearTimeout(timer);
  }

  // Render the app
  createRoot(document.getElementById('root')!).render(<App />);

  // 启动超时 / 网络失败时后台重试一次：配置晚到后由 useRemoteSync 订阅刷新远端连接，
  // 避免慢启动一直停留在本地 mock 模式。
  const failure = getRuntimeConfigError();
  if (
    getRuntimeConfigStatus() === 'failed' &&
    (failure === 'timeout' || failure === 'network_error')
  ) {
    void loadRuntimeConfig({ timeoutMs: 15_000 }).catch(() => undefined);
  }
}

// Initialize the app
initializeApp();
