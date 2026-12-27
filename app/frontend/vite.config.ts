import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react-swc';
import path from 'path';

// https://vitejs.dev/config/
export default defineConfig(() => ({
  plugins: [react()],
  resolve: {
    alias: {
      '@': path.resolve(__dirname, './src'),
    },
  },
  server: {
    host: process.env.VITE_HOST || '127.0.0.1',
    port: parseInt(process.env.VITE_PORT || '3000'),
    proxy: {
      '/api': {
        target: `http://localhost:${process.env.BACKEND_PORT || '8080'}`,
        changeOrigin: true,
      },
    },
    watch: { usePolling: true, interval: 600 },
  },
  build: {
    // After vendor splitting the largest chunks stay well below this threshold.
    chunkSizeWarningLimit: 600,
    rollupOptions: {
      output: {
        manualChunks(id) {
          const normalized = id.replace(/\\/g, '/');
          const marker = '/node_modules/';
          const idx = normalized.lastIndexOf(marker);
          if (idx === -1) return undefined;
          const parts = normalized.slice(idx + marker.length).split('/');
          const pkg = parts[0]?.startsWith('@') ? `${parts[0]}/${parts[1] ?? ''}` : (parts[0] ?? '');
          if (!pkg) return undefined;
          if (pkg === 'react-router' || pkg === 'react-router-dom') return 'vendor-router';
          if (pkg === 'react' || pkg === 'react-dom' || pkg === 'scheduler') return 'vendor-react';
          if (pkg === 'markdown-to-jsx' || pkg === 'entities') return 'vendor-markdown';
          if (pkg === 'lucide-react') return 'vendor-icons';
          if (pkg.startsWith('@radix-ui/')) return 'vendor-radix';
          if (pkg === 'sonner') return 'vendor-sonner';
          return 'vendor';
        },
      },
    },
  },
}));
