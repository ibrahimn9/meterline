/**
 * Dashboard smoke (tech spec §6.1, E2E): the built services and the Vite dev server against the
 * dev stack (`pnpm stack:up`, `pnpm db:migrate`, `pnpm build`). Ports of their own, so a dev
 * session on the usual ports is left alone.
 */
import { defineConfig, devices } from '@playwright/test';

const ENV_FILE = '--env-file=../../infra/compose/.env';
export const PORTS = {
  ingest: 3110,
  sink: 3111,
  api: 3112,
  worker: 3113,
  dashboard: 5180,
} as const;

const service = (name: 'ingest' | 'sink' | 'api' | 'worker', ready: string) => ({
  command: `node ${ENV_FILE} ../${name}/dist/main.js`,
  url: `http://localhost:${String(PORTS[name])}${ready}`,
  env: { PORT: String(PORTS[name]), LOG_LEVEL: 'warn' },
  reuseExistingServer: false,
  timeout: 60_000,
});

export default defineConfig({
  testDir: './e2e',
  timeout: 180_000,
  expect: { timeout: 15_000 },
  workers: 1,
  forbidOnly: true,
  reporter: [['list']],
  outputDir: 'test-results',
  use: {
    baseURL: `http://localhost:${String(PORTS.dashboard)}`,
    // The one-time key dialog enables "I've stored it" only after Copy.
    permissions: ['clipboard-read', 'clipboard-write'],
    trace: 'retain-on-failure',
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
  webServer: [
    service('ingest', '/health/ready'),
    service('sink', '/health/ready'),
    service('api', '/health/ready'),
    service('worker', '/health/ready'),
    {
      command: `pnpm exec vite --port ${String(PORTS.dashboard)} --strictPort`,
      url: `http://localhost:${String(PORTS.dashboard)}`,
      env: { API_ORIGIN: `http://localhost:${String(PORTS.api)}` },
      reuseExistingServer: false,
      timeout: 60_000,
    },
  ],
});
