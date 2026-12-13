// Second half of `pnpm db:migrate`: applies new ClickHouse schema files to CLICKHOUSE_DB (ADR-026).
import { createLogger, envSchema, loadEnv } from '@meterline/observability';

import { createClickHouseClient } from '../index.ts';
import { migrateClickHouse } from '../migrate.ts';

const env = loadEnv(
  envSchema(
    'CLICKHOUSE_URL',
    'CLICKHOUSE_USER',
    'CLICKHOUSE_PASSWORD',
    'CLICKHOUSE_DB',
    'LOG_LEVEL',
  ),
);
const log = createLogger({ service: 'migrate-clickhouse', level: env.LOG_LEVEL });
const client = createClickHouseClient({
  url: env.CLICKHOUSE_URL,
  username: env.CLICKHOUSE_USER,
  password: env.CLICKHOUSE_PASSWORD,
  database: env.CLICKHOUSE_DB,
});

try {
  const result = await migrateClickHouse(client, {
    onApplied: (name) => {
      log.info({ migration: name }, 'clickhouse schema file applied');
    },
  });
  log.info(
    { applied: result.applied.length, alreadyApplied: result.alreadyApplied },
    'clickhouse schema is up to date',
  );
} catch (error) {
  log.error({ err: error }, 'clickhouse migration failed');
  process.exitCode = 1;
} finally {
  await client.close();
}
