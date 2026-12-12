/**
 * Upcoming-invoice estimates (LLD 4 §7, FR-USG-02): the rendered body per customer for 30
 * seconds, so a dashboard polling the estimate does not run ClickHouse aggregates each time.
 */
import type { Redis } from './client.ts';

export const ESTIMATE_TTL_SECONDS = 30;

export function estimateCacheKey(tenantId: string, customerId: string): string {
  return `est:${tenantId}:${customerId}`;
}

export interface EstimateCache {
  get(tenantId: string, customerId: string): Promise<string | null>;
  set(tenantId: string, customerId: string, body: string): Promise<void>;
}

export function createEstimateCache(redis: Redis): EstimateCache {
  return {
    async get(tenantId, customerId) {
      return redis.get(estimateCacheKey(tenantId, customerId));
    },
    async set(tenantId, customerId, body) {
      await redis.set(estimateCacheKey(tenantId, customerId), body, {
        expiration: { type: 'EX', value: ESTIMATE_TTL_SECONDS },
      });
    },
  };
}
