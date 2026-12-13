import { createClickHouseClient } from '@meterline/clickhouse';
import { countJobsByState, createDb } from '@meterline/db';
import { connectOffsetReader } from '@meterline/log';
import {
  createLogger,
  createMetricsServer,
  createProcessRegistry,
  envSchema,
  loadEnv,
} from '@meterline/observability';
import { connectRedis, createCustomerCache } from '@meterline/redis';
import { createStripeGateway } from '@meterline/stripe';
import { createSecretBox, createWebhookClient } from '@meterline/webhooks';

import { createHealthServer } from './health.ts';
import { createWorkerMetrics } from './metrics.ts';
import { startWorker } from './runner.ts';

const env = loadEnv(
  envSchema(
    'DATABASE_URL',
    'DATABASE_SYSTEM_URL',
    'CLICKHOUSE_URL',
    'CLICKHOUSE_USER',
    'CLICKHOUSE_PASSWORD',
    'CLICKHOUSE_DB',
    'REDPANDA_BROKERS',
    'REDIS_URL',
    'SMOKESCREEN_URL',
    'APP_MASTER_KEY',
    'STRIPE_SECRET_KEY',
    'PORT',
    'METRICS_PORT',
    'LOG_LEVEL',
  ),
);
const logger = createLogger({ service: 'worker', level: env.LOG_LEVEL });

const db = createDb({
  appUrl: env.DATABASE_URL,
  systemUrl: env.DATABASE_SYSTEM_URL,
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
const offsets = await connectOffsetReader({
  brokers: env.REDPANDA_BROKERS.join(','),
  clientId: 'worker',
  logger,
});
const redis = await connectRedis({
  url: env.REDIS_URL,
  onError: (error) => {
    logger.warn({ err: error }, 'redis connection error');
  },
});

// LLD 5 §B.5: every webhook goes through the egress proxy; there is no direct mode.
const webhookClient = createWebhookClient({ proxyUrl: env.SMOKESCREEN_URL });

const registry = createProcessRegistry();
const metrics = createWorkerMetrics(
  registry,
  () => db.withSystemTx((tx) => countJobsByState(tx)),
  (error) => {
    logger.warn({ err: error }, 'could not count jobs for metrics');
  },
);
const runner = await startWorker(
  {
    metrics,
    db,
    clickhouse,
    offsets,
    customerCache: createCustomerCache(redis),
    clock: { nowMs: () => Date.now() },
    logger,
    webhookClient,
    secretBox: createSecretBox(env.APP_MASTER_KEY),
    random: Math.random,
    // Refuses any key but sk_test_ (NFR-SEC-04).
    stripe: createStripeGateway(env.STRIPE_SECRET_KEY),
  },
  { systemUrl: env.DATABASE_SYSTEM_URL },
);
// Tech spec §5: ready = PostgreSQL.
const health = createHealthServer(() => db.ping().then(() => true));
health.listen(env.PORT);
logger.info({ port: env.PORT }, 'worker running');
const metricsServer =
  env.METRICS_PORT === undefined
    ? undefined
    : createMetricsServer(registry, (error) => {
        logger.warn({ err: error }, 'metrics collection failed');
      }).listen(env.METRICS_PORT);

/** Tech spec §5: let running jobs finish, then close connections. */
async function shutdown(signal: string): Promise<void> {
  logger.info({ signal }, 'shutting down');
  metricsServer?.close();
  await runner.stop();
  webhookClient.close();
  await new Promise<void>((resolve) =>
    health.close(() => {
      resolve();
    }),
  );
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
