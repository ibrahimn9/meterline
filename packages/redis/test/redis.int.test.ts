import { randomBytes, randomUUID } from 'node:crypto';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { inject } from 'vitest';

import {
  API_KEY_REVOKED_CHANNEL,
  apiKeyCacheKey,
  connectRedis,
  createApiKeyCache,
  createCustomerCache,
  createRateLimiter,
  customerCacheKey,
} from '../src/index.ts';
import type { Redis } from '../src/index.ts';

let redis: Redis;
const ignore = (): void => undefined;

beforeAll(async () => {
  redis = await connectRedis({ url: inject('redis').url, onError: ignore });
});
afterAll(async () => {
  await redis.close();
});

const hash = (): string => randomBytes(32).toString('hex');

describe('API key cache (LLD 3 §2.1)', () => {
  const entry = {
    tenantId: randomUUID(),
    keyId: randomUUID(),
    scope: 'ingest' as const,
    expiresAt: null,
  };

  it('stores an entry under ak:{sha256hex} for 60 seconds', async () => {
    const cache = createApiKeyCache(redis);
    const key = hash();
    expect(await cache.get(key)).toBeNull();
    await cache.set(key, entry);
    expect(await cache.get(key)).toEqual(entry);
    const ttl = await redis.ttl(apiKeyCacheKey(key));
    expect(ttl).toBeGreaterThan(55);
    expect(ttl).toBeLessThanOrEqual(60);
  });

  it('treats an entry that does not parse as a miss', async () => {
    const cache = createApiKeyCache(redis);
    const key = hash();
    await redis.set(apiKeyCacheKey(key), '{"tenantId":"x"}');
    expect(await cache.get(key)).toBeNull();
    await redis.set(apiKeyCacheKey(key), 'not json');
    expect(await cache.get(key)).toBeNull();
  });

  it('revoke deletes the entry and announces the hash on ak:revoked', async () => {
    const cache = createApiKeyCache(redis);
    const key = hash();
    await cache.set(key, entry);
    const subscriber = redis.duplicate();
    subscriber.on('error', ignore);
    await subscriber.connect();
    try {
      const announced = Promise.withResolvers<string>();
      // Resolves once Redis has confirmed the subscription.
      await subscriber.subscribe(API_KEY_REVOKED_CHANNEL, announced.resolve);
      await cache.revoke(key);
      expect(await cache.get(key)).toBeNull();
      expect(await announced.promise).toBe(key);
    } finally {
      await subscriber.close();
    }
  });
});

describe('customer acceptance cache (LLD 3 §2.3)', () => {
  const entry = { customerId: randomUUID(), status: 'active' as const, acceptFrom: 1796000000000 };

  it('stores a hash under cu:{tenant}:{external_id} for 5 minutes', async () => {
    const cache = createCustomerCache(redis);
    const tenant = randomUUID();
    expect(await cache.get(tenant, 'acme:prod')).toBeNull();
    await cache.set(tenant, 'acme:prod', entry);
    expect(await cache.get(tenant, 'acme:prod')).toEqual(entry);
    expect(await redis.hGetAll(customerCacheKey(tenant, 'acme:prod'))).toEqual({
      customerId: entry.customerId,
      status: 'active',
      acceptFrom: '1796000000000',
    });
    const ttl = await redis.ttl(customerCacheKey(tenant, 'acme:prod'));
    expect(ttl).toBeGreaterThan(295);
    expect(ttl).toBeLessThanOrEqual(300);
  });

  it('invalidate deletes the entry; a damaged entry reads as a miss', async () => {
    const cache = createCustomerCache(redis);
    const tenant = randomUUID();
    await cache.set(tenant, 'c', entry);
    await cache.invalidate(tenant, 'c');
    expect(await cache.get(tenant, 'c')).toBeNull();
    await redis.hSet(customerCacheKey(tenant, 'c'), { customerId: 'x' });
    expect(await cache.get(tenant, 'c')).toBeNull();
  });

  it('keeps tenants apart for the same external id', async () => {
    const cache = createCustomerCache(redis);
    const [a, b] = [randomUUID(), randomUUID()];
    await cache.set(a, 'shared', entry);
    expect(await cache.get(b, 'shared')).toBeNull();
  });
});

describe('GCRA rate limiter (LLD 3 §2.2, FR-ING-08)', () => {
  it('allows the burst, refuses the next event with Retry-After, and refills', async () => {
    const limiter = createRateLimiter({ redis });
    const tenant = randomUUID();
    // 10 events/s: one event refills every 100 ms, far longer than a Redis round trip.
    const limit = { ratePerSecond: 10, burst: 10 };
    expect(await limiter.take(tenant, 10, limit)).toEqual({ allowed: true });
    expect(await limiter.take(tenant, 1, limit)).toEqual({ allowed: false, retryAfterSeconds: 1 });
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(await limiter.take(tenant, 1, limit)).toEqual({ allowed: true });
    expect((await limiter.take(tenant, 1, limit)).allowed).toBe(false);
  });

  it('counts a request by its number of events and keeps tenants apart', async () => {
    const limiter = createRateLimiter({ redis });
    const [a, b] = [randomUUID(), randomUUID()];
    const limit = { ratePerSecond: 1, burst: 1000 };
    expect(await limiter.take(a, 1000, limit)).toEqual({ allowed: true });
    expect(await limiter.take(a, 1, limit)).toEqual({ allowed: false, retryAfterSeconds: 1 });
    expect(await limiter.take(b, 1000, limit)).toEqual({ allowed: true });
  });

  it('lets a request larger than the burst through only on a full allowance (ADR-016)', async () => {
    const limiter = createRateLimiter({ redis });
    const tenant = randomUUID();
    const limit = { ratePerSecond: 0.001, burst: 500 };
    expect(await limiter.take(tenant, 1000, limit)).toEqual({ allowed: true });
    expect((await limiter.take(tenant, 1000, limit)).allowed).toBe(false);
    expect((await limiter.take(tenant, 1, limit)).allowed).toBe(false);
    // A partly used allowance is not enough for an oversized request either.
    const other = randomUUID();
    expect(await limiter.take(other, 1, limit)).toEqual({ allowed: true });
    expect((await limiter.take(other, 1000, limit)).allowed).toBe(false);
  });

  it('is atomic: 100 concurrent single events against a burst of 20 let exactly 20 through', async () => {
    const limiter = createRateLimiter({ redis });
    const tenant = randomUUID();
    const limit = { ratePerSecond: 0.001, burst: 20 };
    const results = await Promise.all(
      Array.from({ length: 100 }, () => limiter.take(tenant, 1, limit)),
    );
    expect(results.filter((r) => r.allowed)).toHaveLength(20);
  });

  it('falls back to an in-process limit at rate / instances when Redis is gone', async () => {
    const lost = await connectRedis({ url: inject('redis').url, onError: ignore });
    await lost.close();
    const fallbacks: unknown[] = [];
    const limiter = createRateLimiter({
      redis: lost,
      instances: 2,
      onFallback: (error) => fallbacks.push(error),
    });
    const tenant = randomUUID();
    const limit = { ratePerSecond: 0.001, burst: 10 };
    expect(await limiter.take(tenant, 5, limit)).toEqual({ allowed: true });
    expect((await limiter.take(tenant, 1, limit)).allowed).toBe(false);
    expect(fallbacks).toHaveLength(2);
  });

  it('falls back within the timeout when Redis stops answering', async () => {
    const admin = redis.duplicate();
    admin.on('error', ignore);
    await admin.connect();
    const fallbacks: unknown[] = [];
    const limiter = createRateLimiter({
      redis,
      timeoutMs: 100,
      onFallback: (error) => fallbacks.push(error),
    });
    try {
      // Holds every write command (the script SETs) for 2 s.
      await admin.sendCommand(['CLIENT', 'PAUSE', '2000', 'WRITE']);
      const started = performance.now();
      const result = await limiter.take(randomUUID(), 1, { ratePerSecond: 10, burst: 10 });
      expect(result).toEqual({ allowed: true });
      expect(performance.now() - started).toBeLessThan(1000);
      expect(fallbacks).toHaveLength(1);
    } finally {
      await admin.sendCommand(['CLIENT', 'UNPAUSE']);
      await admin.close();
    }
  });
});
