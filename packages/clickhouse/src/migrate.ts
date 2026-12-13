/**
 * Applies the ClickHouse schema files of infra/clickhouse/schema that a database has not seen yet
 * (ADR-026). A fresh compose volume gets every file from the image's init script; an existing
 * one, such as the VPS after a deploy, gets new files only through this runner.
 *
 * Each file is recorded in `schema_migrations` after its last statement, so a run that stops
 * half-way applies the whole file again: every statement in the schema files can run twice.
 * ClickHouse has no transactions or advisory locks; run it once, before the services start.
 */
import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';

import type { ClickHouseClient } from '@clickhouse/client';

export const SCHEMA_DIR = new URL('../../../infra/clickhouse/schema/', import.meta.url);

/** Statements of a schema file: comments dropped, split on the `;` that ends each statement. */
export function statements(sql: string): string[] {
  return sql
    .replace(/--[^\n]*/g, '')
    .split(';')
    .map((statement) => statement.trim())
    .filter((statement) => statement.length > 0);
}

export class ClickHouseMigrationChangedError extends Error {
  readonly migration: string;

  constructor(migration: string) {
    super(
      `ClickHouse schema file ${migration} was edited after it was applied; add a new file instead`,
    );
    this.name = 'ClickHouseMigrationChangedError';
    this.migration = migration;
  }
}

export interface ClickHouseMigrateResult {
  applied: string[];
  alreadyApplied: number;
}

export async function migrateClickHouse(
  client: ClickHouseClient,
  options: { schemaDir?: URL; onApplied?: (name: string) => void } = {},
): Promise<ClickHouseMigrateResult> {
  const dir = options.schemaDir ?? SCHEMA_DIR;
  await client.command({
    query: `CREATE TABLE IF NOT EXISTS schema_migrations
(
    name       String,
    checksum   String,
    applied_at DateTime64(3, 'UTC') DEFAULT now64(3)
)
ENGINE = MergeTree
ORDER BY name`,
  });
  const result = await client.query({
    query: 'SELECT name, any(checksum) AS checksum FROM schema_migrations GROUP BY name',
    format: 'JSONEachRow',
  });
  const recorded = new Map(
    (await result.json<{ name: string; checksum: string }>()).map((row) => [
      row.name,
      row.checksum,
    ]),
  );

  const names = (await readdir(dir)).filter((name) => /^\d{3}_[a-z0-9_]+\.sql$/.test(name)).sort();
  const applied: string[] = [];
  let alreadyApplied = 0;
  for (const name of names) {
    const sql = await readFile(new URL(name, dir), 'utf8');
    const checksum = createHash('sha256').update(sql).digest('hex');
    const seen = recorded.get(name);
    if (seen !== undefined) {
      if (seen !== checksum) throw new ClickHouseMigrationChangedError(name);
      alreadyApplied += 1;
      continue;
    }
    for (const query of statements(sql)) await client.command({ query });
    await client.insert({
      table: 'schema_migrations',
      values: [{ name, checksum }],
      format: 'JSONEachRow',
    });
    applied.push(name);
    options.onApplied?.(name);
  }
  return { applied, alreadyApplied };
}
