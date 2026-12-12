/**
 * NFR-SEC-08: failed dashboard logins per email, counted in a 15-minute window that starts at the
 * first failure. The caller locks the account when the count reaches the limit; an unknown email
 * is counted the same way, so the answers do not tell which emails exist.
 */
import { createHash } from 'node:crypto';

import type { Redis } from './client.ts';

export const LOGIN_WINDOW_SECONDS = 15 * 60;
export const LOGIN_MAX_FAILURES = 10;

/** The email is hashed: Redis keys show up in monitoring, emails should not. */
export function loginThrottleKey(email: string): string {
  return `login:fail:${createHash('sha256').update(email.toLowerCase()).digest('hex')}`;
}

export interface LoginThrottle {
  failures(email: string): Promise<number>;
  /** Counts one failure; returns the count in the current window. */
  recordFailure(email: string): Promise<number>;
  clear(email: string): Promise<void>;
}

export function createLoginThrottle(redis: Redis): LoginThrottle {
  return {
    async failures(email) {
      return Number((await redis.get(loginThrottleKey(email))) ?? 0);
    },
    async recordFailure(email) {
      const key = loginThrottleKey(email);
      const count = await redis.incr(key);
      if (count === 1) await redis.expire(key, LOGIN_WINDOW_SECONDS);
      return count;
    },
    async clear(email) {
      await redis.del(loginThrottleKey(email));
    },
  };
}
