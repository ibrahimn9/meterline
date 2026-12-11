/**
 * Customer acceptance cache (LLD 3 §2.3): Redis hash `cu:{tenant}:{external_id}` →
 * {customerId, status, acceptFrom} for 5 minutes. The api and worker delete the key when the
 * answer changes (customer archived, subscription created or terminated, period rolled over,
 * invoice finalized). A stale entry can only let an event in slightly late, and such an event is
 * billed as an adjustment (BR-53); it is never lost.
 */
import { z } from 'zod';

import type { Redis } from './client.ts';

export const CUSTOMER_TTL_SECONDS = 300;

const cachedCustomerSchema = z.strictObject({
  customerId: z.uuid(),
  status: z.enum(['active', 'archived']),
  /** Epoch milliseconds: the oldest accepted event timestamp (BR-12). */
  acceptFrom: z.coerce.number().int(),
});

export type CachedCustomer = z.infer<typeof cachedCustomerSchema>;

/** The tenant id is a fixed-length uuid, so any external id (colons included) keeps keys unique. */
export function customerCacheKey(tenantId: string, externalId: string): string {
  return `cu:${tenantId}:${externalId}`;
}

export interface CustomerCache {
  /** null on a miss, and for an entry that does not parse (treated as a miss). */
  get(tenantId: string, externalId: string): Promise<CachedCustomer | null>;
  set(tenantId: string, externalId: string, entry: CachedCustomer): Promise<void>;
  invalidate(tenantId: string, externalId: string): Promise<void>;
}

export function createCustomerCache(redis: Redis): CustomerCache {
  return {
    async get(tenantId, externalId) {
      const fields = await redis.hGetAll(customerCacheKey(tenantId, externalId));
      if (Object.keys(fields).length === 0) return null;
      const entry = cachedCustomerSchema.safeParse(fields);
      return entry.success ? entry.data : null;
    },
    async set(tenantId, externalId, entry) {
      const key = customerCacheKey(tenantId, externalId);
      // One MULTI, so a hash never exists without its TTL.
      await redis
        .multi()
        .del(key)
        .hSet(key, {
          customerId: entry.customerId,
          status: entry.status,
          acceptFrom: String(entry.acceptFrom),
        })
        .expire(key, CUSTOMER_TTL_SECONDS)
        .exec();
    },
    async invalidate(tenantId, externalId) {
      await redis.del(customerCacheKey(tenantId, externalId));
    },
  };
}
