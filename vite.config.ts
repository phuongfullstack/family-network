import { createHash } from 'crypto';
import { readFileSync } from 'fs';
import { defineConfig, Plugin } from 'vite';
import { configDefaults } from 'vitest/config';
import react from '@vitejs/plugin-react';

/** Files copied from public/ that the offline app needs (the build's own files are added automatically). */
const PUBLIC_FILES = ['./', 'index.html', 'manifest.webmanifest', 'favicon.svg', 'icons/icon-192.png', 'icons/icon-512.png', 'icons/apple-touch-icon.png'];

/**
 * Emits dist/sw.js from pwa/service-worker.js with the list of files to cache and a version
 * that changes with the build, so browsers notice each deploy.
 */
const serviceWorker = (): Plugin => ({
  name: 'gia-pha-service-worker',
  apply: 'build',
  generateBundle(_options, bundle) {
    const files = [...new Set([...PUBLIC_FILES, ...Object.keys(bundle).filter((name) => !name.endsWith('.map'))])];
    const version = createHash('sha256').update(files.join('\n')).digest('hex').slice(0, 12);
    const source = readFileSync('pwa/service-worker.js', 'utf8');
    this.emitFile({
      type: 'asset',
      fileName: 'sw.js',
      source: `const PRECACHE = ${JSON.stringify(files)};\nconst VERSION = '${version}';\n${source}`,
    });
  },
});

export default defineConfig({
  // Relative paths: the build works from any folder, e.g. https://<user>.github.io/<repo>/.
  base: './',
  server: {
    port: 3000,
    // Localhost only; run `npm run dev -- --host` to expose the dev server on the LAN deliberately.
    host: '127.0.0.1',
    // Accounts and shared trees: `npm run server:dev` (without it the app works on its own, offline).
    proxy: { '/api': 'http://127.0.0.1:8787' },
  },
  preview: {
    proxy: { '/api': 'http://127.0.0.1:8787' },
  },
  plugins: [react(), serviceWorker()],
  // Tests on the Cloudflare runtime need a build first: `npm run test:worker`.
  test: { exclude: [...configDefaults.exclude, 'tests/worker/**'] },
  // Leaflet is only reached through a lazy import; pre-bundle it at startup so opening the
  // map the first time doesn't make Vite re-optimize and reload the page.
  optimizeDeps: {
    include: ['leaflet', 'react-leaflet'],
  },
  build: {
    rollupOptions: {
      output: {
        // Keep React Flow in its own cacheable chunk.
        manualChunks: {
          flow: ['reactflow'],
        },
      },
    },
  },
});
