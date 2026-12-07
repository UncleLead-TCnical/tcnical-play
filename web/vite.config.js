/**
 * Vite config for the tcnical Play web app.
 *
 * Build:  npm --workspace web run build   -> web/dist (served by the backend, WEB_DIST_DIR)
 * Dev:    npm --workspace web run dev     -> http://localhost:5173, proxying /api and /auth
 *         to the backend on VITE_BACKEND (default http://127.0.0.1:3000).
 *
 * The backend refuses cross-site Origin headers (403 BAD_ORIGIN), so the dev
 * proxy drops the browser's Origin header before forwarding.
 */
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

const backend = process.env.VITE_BACKEND || 'http://127.0.0.1:3000';

const proxyOptions = {
  target: backend,
  changeOrigin: false,
  configure(proxy) {
    proxy.on('proxyReq', (proxyReq) => proxyReq.removeHeader('origin'));
  },
};

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    strictPort: true,
    proxy: {
      '/api': { ...proxyOptions, ws: false },
      '/auth': proxyOptions,
    },
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    sourcemap: false,
    target: 'es2022',
    chunkSizeWarningLimit: 600,
  },
  test: {
    environment: 'jsdom',
    include: ['test/**/*.test.{js,jsx}'],
    setupFiles: ['test/setup.js'],
    restoreMocks: true,
  },
});
