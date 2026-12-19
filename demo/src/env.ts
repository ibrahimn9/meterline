/** The demo's addresses and files. Run every script with --env-file=infra/compose/.env. */
import { mkdir, readFile, writeFile } from 'node:fs/promises';

export const need = (name: string): string => {
  const value = process.env[name];
  if (value === undefined || value === '')
    throw new Error(`${name} is not set: run with --env-file=infra/compose/.env`);
  return value;
};

/** The ports of CLAUDE.md §5; the dashboard is Vite's dev server. */
export const INGEST_URL = 'http://localhost:3000';
export const API_URL = 'http://localhost:3002';
export const DASHBOARD_URL = 'http://localhost:5173';

/** The container's superuser, as the load tests use it. */
export const operatorUrl = (): string =>
  `postgres://${encodeURIComponent(need('POSTGRES_USER'))}:${encodeURIComponent(
    need('POSTGRES_PASSWORD'),
  )}@localhost:${need('POSTGRES_PORT')}/${need('POSTGRES_DB')}`;

/** Written by the seed, read by the other scripts. Gitignored: it holds keys and a password. */
export interface DemoState {
  email: string;
  password: string;
  tenantId: string;
  ingestKey: string;
  adminKey: string;
  customers: Record<string, string>;
}

const FILE = new URL('../data/state.json', import.meta.url);

export async function saveState(state: DemoState): Promise<void> {
  await mkdir(new URL('./', FILE), { recursive: true });
  await writeFile(FILE, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
}

export async function loadState(): Promise<DemoState> {
  return JSON.parse(await readFile(FILE, 'utf8')) as DemoState;
}

export const log = (message: string): void => {
  process.stdout.write(`[demo] ${message}\n`);
};
