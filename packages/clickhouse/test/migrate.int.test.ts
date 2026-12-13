import { randomUUID } from 'node:crypto';
import { copyFile, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { afterEach, describe, expect, it } from 'vitest';
import { inject } from 'vitest';

import {
  ClickHouseMigrationChangedError,
  createClickHouseClient,
  migrateClickHouse,
} from '../src/index.ts';
import type { ClickHouseClient } from '../src/index.ts';
import { SCHEMA_DIR, statements } from '../src/migrate.ts';

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function emptyDatabase(): Promise<ClickHouseClient> {
  const server = inject('clickhouse');
  const database = `test_${randomUUID().replaceAll('-', '')}`;
  const admin = createClickHouseClient({ ...server, database: 'default' });
  await admin.command({ query: `CREATE DATABASE ${database}` });
  const client = createClickHouseClient({ ...server, database });
  cleanups.push(async () => {
    await client.close();
    await admin.command({ query: `DROP DATABASE ${database} SYNC` });
    await admin.close();
  });
  return client;
}

/** A copy of the schema folder, to edit without touching the real one. */
async function schemaCopy(): Promise<{ dir: URL; path: string }> {
  const path = await mkdtemp(join(tmpdir(), 'ch-schema-'));
  for (const name of await readdir(SCHEMA_DIR)) {
    await copyFile(new URL(name, SCHEMA_DIR), join(path, name));
  }
  cleanups.push(() => rm(path, { recursive: true, force: true }));
  return { dir: pathToFileURL(`${path}/`), path };
}

async function rows(client: ClickHouseClient, query: string): Promise<unknown[]> {
  const result = await client.query({ query, format: 'JSONEachRow' });
  return result.json();
}

const schemaFiles = async () =>
  (await readdir(SCHEMA_DIR)).filter((name) => name.endsWith('.sql')).sort();

function event(tenantId: string, transactionId: string, receivedAt: string) {
  return {
    tenant_id: tenantId,
    customer_id: randomUUID(),
    code: 'tokens',
    timestamp: receivedAt,
    transaction_id: transactionId,
    properties: '{}',
    received_at: receivedAt,
    source_partition: 0,
    source_offset: 0,
  };
}

describe('migrateClickHouse (ADR-026)', () => {
  it('applies every schema file to an empty database once, and nothing on the next run', async () => {
    const client = await emptyDatabase();
    const files = await schemaFiles();
    const applied: string[] = [];
    const first = await migrateClickHouse(client, { onApplied: (name) => applied.push(name) });
    expect(first).toEqual({ applied: files, alreadyApplied: 0 });
    expect(applied).toEqual(files);
    expect(await rows(client, 'SELECT name FROM schema_migrations ORDER BY name')).toEqual(
      files.map((name) => ({ name })),
    );
    expect(await migrateClickHouse(client)).toEqual({ applied: [], alreadyApplied: files.length });
  });

  it('brings a volume made by the init script up to date and backfills the rollup', async () => {
    const client = await emptyDatabase();
    // What infra/clickhouse/init did on a volume created before 003 and the runner existed.
    for (const name of ['001_events.sql', '002_ingest_rejections.sql']) {
      for (const query of statements(await readFile(new URL(name, SCHEMA_DIR), 'utf8'))) {
        await client.command({ query });
      }
    }
    const tenantId = randomUUID();
    await client.insert({
      table: 'events',
      values: [
        event(tenantId, 'a', '2026-12-10 09:05:00.000'),
        event(tenantId, 'b', '2026-12-10 09:55:00.000'),
        event(tenantId, 'c', '2026-12-10 10:00:00.000'),
      ],
      format: 'JSONEachRow',
    });

    const result = await migrateClickHouse(client);
    expect(result.applied).toEqual(await schemaFiles());
    expect(
      await rows(
        client,
        `SELECT toString(hour_start) AS hour, toString(sum(events)) AS events FROM events_hourly
         GROUP BY hour_start ORDER BY hour_start`,
      ),
    ).toEqual([
      { hour: '2026-12-10 09:00:00', events: '2' },
      { hour: '2026-12-10 10:00:00', events: '1' },
    ]);
  });

  it('refuses a file edited after it was applied, and applies a new file', async () => {
    const client = await emptyDatabase();
    const schema = await schemaCopy();
    await migrateClickHouse(client, { schemaDir: schema.dir });

    await writeFile(
      join(schema.path, '999_extra.sql'),
      'CREATE TABLE IF NOT EXISTS extra (id UInt8) ENGINE = MergeTree ORDER BY id;\n',
    );
    expect((await migrateClickHouse(client, { schemaDir: schema.dir })).applied).toEqual([
      '999_extra.sql',
    ]);

    await writeFile(join(schema.path, '999_extra.sql'), '-- edited\nSELECT 1;\n');
    const error = await migrateClickHouse(client, { schemaDir: schema.dir }).catch(
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(ClickHouseMigrationChangedError);
    expect((error as ClickHouseMigrationChangedError).migration).toBe('999_extra.sql');
  });
});
