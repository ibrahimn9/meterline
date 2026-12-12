/**
 * The dev stack (`pnpm stack:up`) as the load tests see it: service URLs on the ports CLAUDE.md §5
 * runs them on, and an operator connection for settings no API exposes (a tenant's ingest rate).
 */
import { readFileSync } from 'node:fs';

import pg from 'pg';

const ENV_FILE = new URL('../../infra/compose/.env', import.meta.url);

function readEnv(): Map<string, string> {
  const env = new Map<string, string>();
  for (const line of readFileSync(ENV_FILE, 'utf8').split('\n')) {
    const match = /^([A-Z_][A-Z0-9_]*)=(.*)$/.exec(line.trim());
    if (match?.[1] !== undefined && match[2] !== undefined) env.set(match[1], match[2]);
  }
  return env;
}

const env = readEnv();
const need = (name: string): string => {
  const value = process.env[name] ?? env.get(name);
  if (value === undefined || value === '')
    throw new Error(`${name} is not set in infra/compose/.env`);
  return value;
};

export const INGEST_URL = process.env.LOADTEST_INGEST_URL ?? 'http://localhost:3000';
export const API_URL = process.env.LOADTEST_API_URL ?? 'http://localhost:3002';

/** The container's superuser: operator access, RLS bypassed, as the replay harness seeds. */
export function operatorClient(): pg.Client {
  const url = `postgres://${encodeURIComponent(need('POSTGRES_USER'))}:${encodeURIComponent(
    need('POSTGRES_PASSWORD'),
  )}@localhost:${need('POSTGRES_PORT')}/${need('POSTGRES_DB')}`;
  return new pg.Client({ connectionString: url });
}

export function clickhouseConfig(): {
  url: string;
  username: string;
  password: string;
  database: string;
} {
  return {
    url: need('CLICKHOUSE_URL'),
    username: need('CLICKHOUSE_USER'),
    password: need('CLICKHOUSE_PASSWORD'),
    database: need('CLICKHOUSE_DB'),
  };
}
