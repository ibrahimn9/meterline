/** Builds the api from its connections; shared by main.ts and the integration tests. */
import { findEvent, findRejections } from '@meterline/clickhouse';
import type { ClickHouseClient } from '@meterline/clickhouse';
import { findRegistryEntry, markApiKeyUsed, readSinkProgress, readWatermarks } from '@meterline/db';
import type { Db } from '@meterline/db';
import type { Clock } from '@meterline/domain';
import { TOPICS } from '@meterline/log';
import type { OffsetReader } from '@meterline/log';
import { Registry } from '@meterline/observability';
import type { Logger } from '@meterline/observability';
import type { StripeGateway } from '@meterline/stripe';
import { createSecretBox, systemLookup } from '@meterline/webhooks';
import type { HostLookup, SecretBox } from '@meterline/webhooks';
import {
  createApiKeyCache,
  createCustomerCache,
  createEstimateCache,
  createKeyAuthenticator,
  createKeyUsageRecorder,
  createLoginThrottle,
  createRateLimiter,
} from '@meterline/redis';
import type {
  ApiKeyCache,
  CustomerCache,
  EstimateCache,
  KeyAuthenticator,
  LoginThrottle,
  RateLimit,
  RateLimiter,
  Redis,
} from '@meterline/redis';

import { createSessionAuthenticator } from './auth/sessions.ts';
import type { SessionAuthenticator } from './auth/sessions.ts';
import { createEventLookup } from './events/event-lookup.ts';
import type { EventLookup } from './events/event-lookup.ts';
import { createApiMetrics } from './http/request-metrics.ts';
import type { ApiMetrics } from './http/request-metrics.ts';

export interface ApiParts {
  db: Db;
  clickhouse: ClickHouseClient;
  redis: Redis;
  offsets: OffsetReader;
  logger: Logger;
  clock: Clock;
  /** The events topic whose sink lag decides "pending" (ADR-019); tests use their own. */
  eventsTopic?: string;
  /** APP_MASTER_KEY: seals webhook endpoint secrets (LLD 1 §3.8). */
  masterKey: string;
  /** DNS for the early endpoint URL check (LLD 5 §B.5); tests answer without a network. */
  lookupHost?: HostLookup;
  /** Stripe test mode (ADR-010); tests pass the in-memory gateway (ADR-023). */
  stripe: StripeGateway;
  /** STRIPE_WEBHOOK_SECRET: verifies Stripe's webhook signatures (NFR-SEC-05). */
  stripeWebhookSecret: string;
  /** PUBLIC_APP_URL: where Stripe's hosted pages send the customer back. */
  publicAppUrl: string;
  /** Where the request metrics are registered; main.ts serves it on METRICS_PORT. */
  registry?: Registry;
}

/** LLD 6 §1: 50 req/s per tenant; a burst of one second's worth. */
export const MANAGEMENT_RATE_LIMIT: RateLimit = { ratePerSecond: 50, burst: 50 };

/** NFR-SEC-08: sign-in and sign-up per client address: 10 at once, then one every 6 s. */
export const AUTH_RATE_LIMIT: RateLimit = { ratePerSecond: 1 / 6, burst: 10 };

export interface SinkLag {
  caughtUp: boolean;
  /** 0 when caught up; null while a partition behind has never been stored from. */
  lagSeconds: number | null;
}

export interface WiredApi {
  authenticator: KeyAuthenticator;
  /** Dashboard sessions (ADR-024). */
  sessions: SessionAuthenticator;
  limiter: RateLimiter;
  /** Per client address on the public auth routes (NFR-SEC-08). */
  authLimiter: RateLimiter;
  loginThrottle: LoginThrottle;
  /** Revocation evicts here and announces it to every instance (LLD 3 §2.1). */
  apiKeyCache: ApiKeyCache;
  db: Db;
  clickhouse: ClickHouseClient;
  clock: Clock;
  events: EventLookup;
  /** FR-UI-06: whether the sink has stored everything the broker holds, and for how long not. */
  sinkLag(tenantId: string): Promise<SinkLag>;
  /** Ingest's acceptance cache (LLD 3 §2.3): dropped when a customer's answer changes. */
  customerCache: CustomerCache;
  /** Upcoming-invoice estimates, 30 s per customer (LLD 4 §7). */
  estimateCache: EstimateCache;
  secretBox: SecretBox;
  lookupHost: HostLookup;
  stripe: StripeGateway;
  stripeWebhookSecret: string;
  publicAppUrl: string;
  /**
   * Stripe live mode. Always false in v1: the startup guard refuses any key but sk_test_ (M5),
   * so test-only endpoints such as close-period-now (FR-SUB-07) are always available.
   */
  liveMode: boolean;
  logger: Logger;
  registry: Registry;
  metrics: ApiMetrics;
  /** Rejects unless PostgreSQL, ClickHouse, Redis and Redpanda all answer (tech spec §5). */
  ready: () => Promise<void>;
}

export function wireApi(parts: ApiParts): WiredApi {
  const { db, clickhouse, redis, offsets, logger, clock } = parts;
  const apiKeyCache = createApiKeyCache(redis);
  const eventsTopic = parts.eventsTopic ?? TOPICS.eventsRaw;
  const authenticator = createKeyAuthenticator({
    scope: 'admin',
    cache: apiKeyCache,
    resolve: (hash) => db.resolveApiKey(hash),
    clock,
    onCacheError: (error) => {
      logger.warn({ err: error }, 'api key cache unavailable; using PostgreSQL');
    },
    onUsed: createKeyUsageRecorder({
      redis,
      write: (key) =>
        db.withTenantTx(key.tenantId, (tx) =>
          markApiKeyUsed(tx, key.tenantId, key.keyId, new Date(clock.nowMs())),
        ),
      onError: (error) => {
        logger.warn({ err: error }, 'could not record api key use');
      },
    }),
  });
  const events = createEventLookup({
    findRegistryEntry: (tenantId, txn) =>
      db.withTenantTx(tenantId, (tx) => findRegistryEntry(tx, tenantId, txn)),
    findEvent: (key) => findEvent(clickhouse, key),
    findRejections: (tenantId, txn) => findRejections(clickhouse, tenantId, txn),
    endOffsets: () => offsets.endOffsets(eventsTopic),
    // sink_watermarks is not tenant data and has no RLS; meterline_app may read it.
    readWatermarks: (tenantId) =>
      db.withTenantTx(tenantId, (tx) => readWatermarks(tx, eventsTopic)),
  });
  /**
   * The lag is the longest time a partition that is behind has gone without its watermark
   * moving: an upper bound on how long its oldest unstored event has waited. The end offsets are
   * read first, as in the event lookup, so a partition the sink catches up meanwhile shows as
   * caught up rather than behind.
   */
  const sinkLag = async (tenantId: string): Promise<SinkLag> => {
    const targets = await offsets.endOffsets(eventsTopic);
    // sink_watermarks is not tenant data and has no RLS; meterline_app may read it.
    const progress = await db.withTenantTx(tenantId, (tx) => readSinkProgress(tx, eventsTopic));
    let lagSeconds: number | null = 0;
    let caughtUp = true;
    for (const [partition, target] of targets) {
      const stored = progress.get(partition);
      if ((stored?.committedOffset ?? 0n) >= target) continue;
      caughtUp = false;
      if (stored === undefined) lagSeconds = null;
      else if (lagSeconds !== null) lagSeconds = Math.max(lagSeconds, stored.idleSeconds);
    }
    return { caughtUp, lagSeconds };
  };
  const limiter = createRateLimiter({
    redis,
    keyPrefix: 'rl:api',
    onFallback: (error) => {
      logger.warn({ err: error }, 'management rate limiter using the in-process fallback');
    },
  });
  const authLimiter = createRateLimiter({
    redis,
    keyPrefix: 'rl:auth',
    onFallback: (error) => {
      logger.warn({ err: error }, 'auth rate limiter using the in-process fallback');
    },
  });
  const pingRedis = redis.withCommandOptions({ timeout: 1000, rejectInFlight: true });
  const registry = parts.registry ?? new Registry();
  return {
    authenticator,
    sessions: createSessionAuthenticator({ db, clock }),
    limiter,
    authLimiter,
    loginThrottle: createLoginThrottle(redis),
    apiKeyCache,
    db,
    clickhouse,
    clock,
    events,
    sinkLag,
    customerCache: createCustomerCache(redis),
    estimateCache: createEstimateCache(redis),
    secretBox: createSecretBox(parts.masterKey),
    lookupHost: parts.lookupHost ?? systemLookup,
    stripe: parts.stripe,
    stripeWebhookSecret: parts.stripeWebhookSecret,
    publicAppUrl: parts.publicAppUrl.replace(/\/+$/, ''),
    liveMode: false,
    logger,
    registry,
    metrics: createApiMetrics(registry),
    ready: async () => {
      await Promise.all([
        db.ping(),
        clickhouse.ping().then((result) => {
          if (!result.success) throw result.error;
        }),
        pingRedis.ping(),
        offsets.ping(eventsTopic),
      ]);
    },
  };
}
