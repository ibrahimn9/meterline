import { createClickHouseClient } from '@meterline/clickhouse';
import { createDb } from '@meterline/db';
import { connectProducer } from '@meterline/log';
import { createLogger, envSchema, loadEnv } from '@meterline/observability';

import { createHealthServer } from './health.ts';
import { startSink } from './wire.ts';

const env = loadEnv(
  envSchema(
    'DATABASE_URL',
    'CLICKHOUSE_URL',
    'CLICKHOUSE_USER',
    'CLICKHOUSE_PASSWORD',
    'CLICKHOUSE_DB',
    'REDPANDA_BROKERS',
    'SINK_MAX_BATCH',
    'SINK_MAX_WAIT_MS',
    'PORT',
    'LOG_LEVEL',
  ),
);
const logger = createLogger({ service: 'sink', level: env.LOG_LEVEL });

const db = createDb({
  appUrl: env.DATABASE_URL,
  onIdleClientError: (error) => {
    logger.warn({ err: error }, 'idle PostgreSQL client error');
  },
});
const clickhouse = createClickHouseClient({
  url: env.CLICKHOUSE_URL,
  username: env.CLICKHOUSE_USER,
  password: env.CLICKHOUSE_PASSWORD,
  database: env.CLICKHOUSE_DB,
});
const brokers = env.REDPANDA_BROKERS.join(',');
const producer = await connectProducer({ brokers, clientId: 'sink', logger });

const sink = await startSink({
  db,
  clickhouse,
  producer,
  logger,
  clock: { nowMs: () => Date.now() },
  brokers,
  maxBatchSize: env.SINK_MAX_BATCH,
  maxWaitMs: env.SINK_MAX_WAIT_MS,
});
const health = createHealthServer(() => sink.ready());
health.listen(env.PORT);
logger.info({ port: env.PORT }, 'sink consuming');

/** Tech spec §5: finish the current batch and commit it, then exit. */
async function shutdown(signal: string): Promise<void> {
  logger.info({ signal }, 'shutting down');
  await sink.stop();
  await new Promise<void>((resolve) =>
    health.close(() => {
      resolve();
    }),
  );
  await producer.disconnect();
  await clickhouse.close();
  await db.end();
}

for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.once(signal, () => {
    shutdown(signal).then(
      () => process.exit(0),
      (error: unknown) => {
        logger.error({ err: error }, 'shutdown failed');
        process.exit(1);
      },
    );
  });
}
