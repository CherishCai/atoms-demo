import { createRoot } from 'react-dom/client';
import App from './App.tsx';
import './index.css';
import { loadRuntimeConfig } from './lib/config.ts';

const RUNTIME_CONFIG_TIMEOUT_MS = 3000;

function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T | undefined> {
  return new Promise((resolve, reject) => {
    const timer = window.setTimeout(() => {
      if (import.meta.env.DEV) {
        console.warn(`Runtime configuration load timed out after ${timeoutMs}ms, rendering with defaults`);
      }
      resolve(undefined);
    }, timeoutMs);
    promise.then(
      (value) => {
        window.clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        window.clearTimeout(timer);
        reject(error);
      },
    );
  });
}

// Load runtime configuration before rendering the app, but never block rendering forever.
async function initializeApp() {
  try {
    await withTimeout(loadRuntimeConfig(), RUNTIME_CONFIG_TIMEOUT_MS);
  } catch (error) {
    if (import.meta.env.DEV) {
      console.warn(
        'Failed to load runtime configuration, using defaults:',
        error
      );
    }
  }

  // Render the app
  createRoot(document.getElementById('root')!).render(<App />);
}

// Initialize the app
initializeApp();
