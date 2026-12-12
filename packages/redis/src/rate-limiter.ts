import { createHash } from 'node:crypto';

import type { Redis } from './client.ts';
import { emissionIntervalUs, GCRA_SCRIPT, gcraStep } from './gcra.ts';
import type { RateLimit, TakeResult } from './gcra.ts';

const GCRA_SHA = createHash('sha1').update(GCRA_SCRIPT).digest('hex');

export interface RateLimiterOptions {
  redis: Redis;
  /**
   * Ingest instances sharing the limit. Without Redis each one allows rate / instances and
   * burst / instances, so the limit degrades instead of disappearing (LLD 3 §2.2).
   */
  instances?: number;
  /** Upper bound on one Redis call before falling back; the budget is p95 < 50 ms. */
  timeoutMs?: number;
  /**
   * Redis key prefix of the buckets: 'rl' for ingest's events (default); the management API keeps
   * a separate bucket per tenant for its requests (LLD 6 §1).
   */
  keyPrefix?: string;
  /** Microsecond clock for the fallback. */
  nowUs?: () => number;
  onFallback?(error: unknown): void;
}

export interface RateLimiter {
  /** Takes `cost` events from the tenant's allowance (cost = events in the request). */
  take(tenantId: string, cost: number, limit: RateLimit): Promise<TakeResult>;
}

export function rateLimitKey(tenantId: string, prefix = 'rl'): string {
  return `${prefix}:${tenantId}`;
}

export function createRateLimiter(options: RateLimiterOptions): RateLimiter {
  const instances = options.instances ?? 1;
  const keyPrefix = options.keyPrefix ?? 'rl';
  const nowUs =
    options.nowUs ?? (() => Math.floor(performance.timeOrigin * 1000 + performance.now() * 1000));
  const redis = options.redis.withCommandOptions({
    timeout: options.timeoutMs ?? 100,
    rejectInFlight: true,
  });
  const local = new Map<string, number>();

  async function viaRedis(tenantId: string, cost: number, limit: RateLimit): Promise<TakeResult> {
    const interval = emissionIntervalUs(limit);
    const call = {
      keys: [rateLimitKey(tenantId, keyPrefix)],
      arguments: [String(interval), String(interval * limit.burst), String(cost)],
    };
    let reply: unknown;
    try {
      reply = await redis.evalSha(GCRA_SHA, call);
    } catch (error) {
      if (!(error instanceof Error) || !error.message.startsWith('NOSCRIPT')) throw error;
      reply = await redis.eval(GCRA_SCRIPT, call);
    }
    if (!Array.isArray(reply) || typeof reply[0] !== 'number' || typeof reply[1] !== 'number') {
      throw new Error('unexpected reply from the rate limit script');
    }
    return reply[0] === 1 ? { allowed: true } : { allowed: false, retryAfterSeconds: reply[1] };
  }

  function inProcess(tenantId: string, cost: number, limit: RateLimit): TakeResult {
    const step = gcraStep(local.get(tenantId), nowUs(), cost, {
      ratePerSecond: limit.ratePerSecond / instances,
      burst: limit.burst / instances,
    });
    local.set(tenantId, step.tat);
    return step.result;
  }

  return {
    async take(tenantId, cost, limit) {
      try {
        return await viaRedis(tenantId, cost, limit);
      } catch (error) {
        options.onFallback?.(error);
        return inProcess(tenantId, cost, limit);
      }
    },
  };
}
