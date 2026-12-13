import { createDb } from '@meterline/db';
import { connectProducer } from '@meterline/log';
import {
  createLogger,
  createMetricsServer,
  createProcessRegistry,
  envSchema,
  loadEnv,
} from '@meterline/observability';
import { connectRedis } from '@meterline/redis';

import { createIngestApp } from './app.ts';
import { wireIngest } from './wire.ts';

const env = loadEnv(
  envSchema(
    'DATABASE_URL',
    'REDPANDA_BROKERS',
    'REDIS_URL',
    'PORT',
    'INGEST_INSTANCES',
    'INGEST_MAX_BATCH',
    'INGEST_MAX_BODY_BYTES',
    'METRICS_PORT',
    'LOG_LEVEL',
  ),
);
const logger = createLogger({ service: 'ingest', level: env.LOG_LEVEL });

const db = createDb({
  appUrl: env.DATABASE_URL,
  onIdleClientError: (error) => {
    logger.warn({ err: error }, 'idle PostgreSQL client error');
  },
});
const redis = await connectRedis({
  url: env.REDIS_URL,
  onError: (error) => {
    logger.warn({ err: error }, 'redis connection error');
  },
});
const producer = await connectProducer({
  brokers: env.REDPANDA_BROKERS.join(','),
  clientId: 'ingest',
  logger,
});

const registry = createProcessRegistry();
const app = await createIngestApp(
  wireIngest({
    registry,
    db,
    redis,
    producer,
    logger,
    clock: { nowMs: () => Date.now() },
    maxEvents: env.INGEST_MAX_BATCH,
    maxBodyBytes: env.INGEST_MAX_BODY_BYTES,
    instances: env.INGEST_INSTANCES,
  }),
  logger,
);
await app.listen(env.PORT);
logger.info({ port: env.PORT }, 'ingest listening');
const metricsServer =
  env.METRICS_PORT === undefined
    ? undefined
    : createMetricsServer(registry, (error) => {
        logger.warn({ err: error }, 'metrics collection failed');
      }).listen(env.METRICS_PORT);

/** Tech spec §5: stop accepting, finish in-flight requests (their delivery reports), then exit. */
async function shutdown(signal: string): Promise<void> {
  logger.info({ signal }, 'shutting down');
  metricsServer?.close();
  await app.close();
  await producer.disconnect();
  await redis.close();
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
