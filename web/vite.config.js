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
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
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

/**
 * Write .br and .gz next to every text file in the build. The backend serves
 * them as they are (@fastify/static preCompressed).
 */
function precompress() {
  let outDir;
  return {
    name: 'tcnical-precompress',
    apply: 'build',
    configResolved(c) {
      outDir = path.resolve(c.root, c.build.outDir);
    },
    closeBundle() {
      if (!fs.existsSync(outDir)) return;
      for (const rel of fs.readdirSync(outDir, { recursive: true })) {
        const file = path.join(outDir, rel);
        if (!/\.(js|css|html|svg)$/.test(rel) || !fs.statSync(file).isFile()) continue;
        const src = fs.readFileSync(file);
        fs.writeFileSync(
          `${file}.br`,
          zlib.brotliCompressSync(src, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 11, [zlib.constants.BROTLI_PARAM_SIZE_HINT]: src.length } }),
        );
        fs.writeFileSync(`${file}.gz`, zlib.gzipSync(src, { level: 9 }));
      }
    },
  };
}

export default defineConfig({
  plugins: [react(), precompress()],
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
    // React changes rarely: its own file stays cached across portal releases.
    rolldownOptions: {
      output: {
        codeSplitting: { groups: [{ name: 'react', test: /node_modules[\\/](react|react-dom|scheduler)[\\/]/ }] },
      },
    },
  },
  test: {
    environment: 'jsdom',
    include: ['test/**/*.test.{js,jsx}'],
    setupFiles: ['test/setup.js'],
    restoreMocks: true,
  },
});
