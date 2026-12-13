import { randomUUID } from 'node:crypto';

import { inject } from 'vitest';

import { createClickHouseClient, migrateClickHouse } from '../src/index.ts';
import type { ClickHouseClient } from '../src/index.ts';

export { statements } from '../src/migrate.ts';

export interface TestClickHouse {
  database: string;
  client: ClickHouseClient;
  drop(): Promise<void>;
}

/** A database of its own with the schema of infra/clickhouse/schema applied by the runner. */
export async function createTestClickHouse(): Promise<TestClickHouse> {
  const server = inject('clickhouse');
  const database = `test_${randomUUID().replaceAll('-', '')}`;
  const admin = createClickHouseClient({ ...server, database: 'default' });
  await admin.command({ query: `CREATE DATABASE ${database}` });
  await admin.close();

  const client = createClickHouseClient({ ...server, database });
  await migrateClickHouse(client);
  return {
    database,
    client,
    async drop() {
      await client.command({ query: `DROP DATABASE ${database} SYNC` });
      await client.close();
    },
  };
}
