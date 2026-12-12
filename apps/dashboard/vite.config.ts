import { fileURLToPath } from 'node:url';

import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

const assets = fileURLToPath(new URL('./assets', import.meta.url));

/**
 * The dashboard calls the API on its own origin (ADR-024): in development Vite proxies /v1 to
 * the api (PORT=3002 in CLAUDE.md §5); in production nginx does. Tokens, fonts and icons come
 * from apps/dashboard/assets, a copy of the design's assets folder that test/assets.test.ts keeps
 * identical to it wherever the design folder is checked out (the public repo ships without it).
 */
export default defineConfig({
  plugins: [react()],
  resolve: { alias: { '@ui-assets': assets } },
  server: {
    port: 5173,
    proxy: { '/v1': { target: process.env.API_ORIGIN ?? 'http://localhost:3002' } },
  },
  build: { outDir: 'dist', sourcemap: true },
});
