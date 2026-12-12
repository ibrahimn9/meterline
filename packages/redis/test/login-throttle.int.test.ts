import { randomUUID } from 'node:crypto';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { inject } from 'vitest';

import {
  connectRedis,
  createLoginThrottle,
  LOGIN_WINDOW_SECONDS,
  loginThrottleKey,
} from '../src/index.ts';
import type { Redis } from '../src/index.ts';

let redis: Redis;

beforeAll(async () => {
  redis = await connectRedis({ url: inject('redis').url, onError: () => undefined });
});
afterAll(async () => {
  await redis.close();
});

describe('login throttle (NFR-SEC-08)', () => {
  it('counts failures per email in any case, in a window from the first failure', async () => {
    const throttle = createLoginThrottle(redis);
    const email = `${randomUUID()}@acme.example`;
    expect(await throttle.failures(email)).toBe(0);
    expect(await throttle.recordFailure(email)).toBe(1);
    expect(await throttle.recordFailure(email.toUpperCase())).toBe(2);
    expect(await throttle.failures(email)).toBe(2);
    const ttl = await redis.ttl(loginThrottleKey(email));
    expect(ttl).toBeGreaterThan(LOGIN_WINDOW_SECONDS - 5);
    expect(ttl).toBeLessThanOrEqual(LOGIN_WINDOW_SECONDS);
    expect(loginThrottleKey(email)).not.toContain('acme');
    await throttle.clear(email);
    expect(await throttle.failures(email)).toBe(0);
  });
});
