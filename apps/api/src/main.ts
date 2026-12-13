import { createClickHouseClient } from '@meterline/clickhouse';
import { createDb } from '@meterline/db';
import { connectOffsetReader } from '@meterline/log';
import {
  createLogger,
  createMetricsServer,
  createProcessRegistry,
  envSchema,
  loadEnv,
} from '@meterline/observability';
import { connectRedis } from '@meterline/redis';
import { createStripeGateway } from '@meterline/stripe';

import { createApiApp } from './app.ts';
import { wireApi } from './wire.ts';

const env = loadEnv(
  envSchema(
    'DATABASE_URL',
    'CLICKHOUSE_URL',
    'CLICKHOUSE_USER',
    'CLICKHOUSE_PASSWORD',
    'CLICKHOUSE_DB',
    'REDIS_URL',
    'REDPANDA_BROKERS',
    'APP_MASTER_KEY',
    'STRIPE_SECRET_KEY',
    'STRIPE_WEBHOOK_SECRET',
    'PUBLIC_APP_URL',
    'PORT',
    'METRICS_PORT',
    'LOG_LEVEL',
  ),
);
const logger = createLogger({ service: 'api', level: env.LOG_LEVEL });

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
const redis = await connectRedis({
  url: env.REDIS_URL,
  onError: (error) => {
    logger.warn({ err: error }, 'redis connection error');
  },
});
const offsets = await connectOffsetReader({
  brokers: env.REDPANDA_BROKERS.join(','),
  clientId: 'api',
  logger,
});

const registry = createProcessRegistry();
const app = await createApiApp(
  wireApi({
    registry,
    db,
    clickhouse,
    redis,
    offsets,
    logger,
    clock: { nowMs: () => Date.now() },
    masterKey: env.APP_MASTER_KEY,
    // Refuses any key but sk_test_ (NFR-SEC-04).
    stripe: createStripeGateway(env.STRIPE_SECRET_KEY),
    stripeWebhookSecret: env.STRIPE_WEBHOOK_SECRET,
    publicAppUrl: env.PUBLIC_APP_URL,
  }),
);
await app.listen(env.PORT);
logger.info({ port: env.PORT }, 'api listening');
const metricsServer =
  env.METRICS_PORT === undefined
    ? undefined
    : createMetricsServer(registry, (error) => {
        logger.warn({ err: error }, 'metrics collection failed');
      }).listen(env.METRICS_PORT);

/** Tech spec §5: stop accepting, finish in-flight requests, then exit. */
async function shutdown(signal: string): Promise<void> {
  logger.info({ signal }, 'shutting down');
  metricsServer?.close();
  await app.close();
  await offsets.disconnect();
  await redis.close();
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
