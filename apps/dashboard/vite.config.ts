import { fileURLToPath } from 'node:url';

import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

const assets = fileURLToPath(new URL('../../system-design/05-ui-ux/assets', import.meta.url));

/**
 * The dashboard calls the API on its own origin (ADR-024): in development Vite proxies /v1 to
 * the api (PORT=3002 in CLAUDE.md §5); in production nginx does. Tokens, fonts and icons are
 * read from the design assets folder, never copied (CLAUDE.md §6).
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
