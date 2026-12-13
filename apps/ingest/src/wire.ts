/** Builds the ingest from its connections; shared by main.ts and the end-to-end tests. */
import { loadCustomerAcceptance, loadTenantLimits, markApiKeyUsed } from '@meterline/db';
import type { Db } from '@meterline/db';
import type { Clock } from '@meterline/domain';
import { TOPICS } from '@meterline/log';
import type { LogProducer } from '@meterline/log';
import { Registry } from '@meterline/observability';
import type { Logger } from '@meterline/observability';
import {
  createApiKeyCache,
  createCustomerCache,
  createKeyAuthenticator,
  createKeyUsageRecorder,
  createRateLimiter,
} from '@meterline/redis';
import type { Redis } from '@meterline/redis';

import { createCustomerResolver } from './customers.ts';
import { createIngestHttp } from './http.ts';
import type { IngestHttp } from './http.ts';
import { createIngest } from './ingest.ts';
import { createIngestMetrics } from './metrics.ts';
import { createTenantLimits } from './tenant-limits.ts';

export interface IngestParts {
  db: Db;
  redis: Redis;
  producer: LogProducer;
  logger: Logger;
  clock: Clock;
  maxEvents: number;
  maxBodyBytes: number;
  instances: number;
  /** Where the LLD 3 §6 metrics are registered; main.ts serves it on METRICS_PORT. */
  registry?: Registry;
}

export interface WiredIngest {
  http: IngestHttp;
  registry: Registry;
  /** Rejects unless Redis and Redpanda both answer (tech spec §5 readiness). */
  ready: () => Promise<void>;
}

export function wireIngest(parts: IngestParts): WiredIngest {
  const { db, redis, producer, logger, clock } = parts;
  const registry = parts.registry ?? new Registry();
  const metrics = createIngestMetrics(registry);
  const warn = (what: string) => (error: unknown) => {
    logger.warn({ err: error }, what);
  };
  const authenticator = createKeyAuthenticator({
    scope: 'ingest',
    cache: createApiKeyCache(redis),
    resolve: (hash) => db.resolveApiKey(hash),
    clock,
    onCacheError: warn('api key cache unavailable; using PostgreSQL'),
    // Not awaited: marking a key used never delays or fails an event (LLD 1 §3.1).
    onUsed: createKeyUsageRecorder({
      redis,
      write: (key) =>
        db.withTenantTx(key.tenantId, (tx) =>
          markApiKeyUsed(tx, key.tenantId, key.keyId, new Date(clock.nowMs())),
        ),
      onError: warn('could not record api key use'),
    }),
  });
  const ingest = createIngest({
    limits: createTenantLimits({
      clock,
      load: (tenantId) => db.withTenantTx(tenantId, (tx) => loadTenantLimits(tx, tenantId)),
    }),
    limiter: createRateLimiter({
      redis,
      instances: parts.instances,
      onFallback: warn('rate limiter using the in-process fallback'),
    }),
    customers: createCustomerResolver({
      cache: createCustomerCache(redis),
      load: (tenantId, externalId) =>
        db.withTenantTx(tenantId, (tx) => loadCustomerAcceptance(tx, tenantId, externalId)),
      onCacheError: warn('customer cache unavailable; using PostgreSQL'),
    }),
    producer,
    maxEvents: parts.maxEvents,
    onRejectionsLost: warn('rejection records not written'),
    onProduced: (seconds) => {
      metrics.produced(seconds);
    },
  });
  const pingRedis = redis.withCommandOptions({ timeout: 1000, rejectInFlight: true });
  return {
    http: createIngestHttp({
      authenticator,
      ingest,
      clock,
      maxBodyBytes: parts.maxBodyBytes,
      logger,
      metrics,
    }),
    registry,
    ready: async () => {
      await Promise.all([pingRedis.ping(), producer.ping(TOPICS.eventsRaw)]);
    },
  };
}
