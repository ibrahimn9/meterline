import { randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';

import { inject } from 'vitest';

import { createClickHouseClient } from '../src/index.ts';
import type { ClickHouseClient } from '../src/index.ts';

const SCHEMA_DIR = new URL('../../../infra/clickhouse/schema/', import.meta.url);

/** Statements of a schema file: comments dropped, split on the `;` that ends each statement. */
export function statements(sql: string): string[] {
  return sql
    .replace(/--[^\n]*/g, '')
    .split(';')
    .map((statement) => statement.trim())
    .filter((statement) => statement.length > 0);
}

export interface TestClickHouse {
  database: string;
  client: ClickHouseClient;
  drop(): Promise<void>;
}

/** A database of its own with the schema of infra/clickhouse/schema applied. */
export async function createTestClickHouse(): Promise<TestClickHouse> {
  const server = inject('clickhouse');
  const database = `test_${randomUUID().replaceAll('-', '')}`;
  const admin = createClickHouseClient({ ...server, database: 'default' });
  await admin.command({ query: `CREATE DATABASE ${database}` });
  await admin.close();

  const client = createClickHouseClient({ ...server, database });
  for (const file of (await readdir(SCHEMA_DIR)).filter((f) => f.endsWith('.sql')).sort()) {
    for (const query of statements(await readFile(new URL(file, SCHEMA_DIR), 'utf8'))) {
      await client.command({ query });
    }
  }
  return {
    database,
    client,
    async drop() {
      await client.command({ query: `DROP DATABASE ${database} SYNC` });
      await client.close();
    },
  };
}
