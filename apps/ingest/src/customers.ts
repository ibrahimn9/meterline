/**
 * Which customer an event belongs to and the oldest timestamp still accepted for it
 * (LLD 3 §2.3, BR-12, BR-13). Redis holds the answer for 5 minutes; PostgreSQL is the fallback.
 */
import type { CustomerAcceptance } from '@meterline/db';
import { acceptFrom } from '@meterline/domain';
import type { CachedCustomer, CustomerCache } from '@meterline/redis';

export interface CustomerResolverDeps {
  cache: CustomerCache;
  load: (tenantId: string, externalId: string) => Promise<CustomerAcceptance | null>;
  onCacheError: (error: unknown) => void;
}

export function createCustomerResolver(deps: CustomerResolverDeps) {
  return {
    /** null for an unknown customer; such answers are not cached (LLD 3 §2.3 lists no invalidation on create). */
    async resolve(
      tenantId: string,
      externalId: string,
      nowMs: number,
    ): Promise<CachedCustomer | null> {
      try {
        const hit = await deps.cache.get(tenantId, externalId);
        if (hit) return hit;
      } catch (error) {
        deps.onCacheError(error);
      }
      const row = await deps.load(tenantId, externalId);
      if (!row) return null;
      const entry: CachedCustomer = {
        customerId: row.customerId,
        status: row.status,
        acceptFrom: acceptFrom({
          now: nowMs,
          subscription: row.subscription,
          graceHours: row.graceHours,
        }),
      };
      try {
        await deps.cache.set(tenantId, externalId, entry);
      } catch (error) {
        deps.onCacheError(error);
      }
      return entry;
    },
  };
}

export type CustomerResolver = ReturnType<typeof createCustomerResolver>;
