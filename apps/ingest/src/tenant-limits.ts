/**
 * Per-tenant ingest limits (tenants.ingest_rate_per_s / ingest_burst, open question Q7), kept in
 * process for a minute: a changed limit takes effect within 60 s without touching the auth cache.
 */
import type { Clock } from '@meterline/domain';
import type { RateLimit } from '@meterline/redis';

export const TENANT_LIMITS_TTL_MS = 60_000;

export function createTenantLimits(deps: {
  load: (tenantId: string) => Promise<RateLimit>;
  clock: Clock;
}) {
  const cache = new Map<string, { limit: RateLimit; until: number }>();
  return {
    async get(tenantId: string): Promise<RateLimit> {
      const now = deps.clock.nowMs();
      const hit = cache.get(tenantId);
      if (hit && hit.until > now) return hit.limit;
      const limit = await deps.load(tenantId);
      cache.set(tenantId, { limit, until: now + TENANT_LIMITS_TTL_MS });
      return limit;
    },
  };
}

export type TenantLimits = ReturnType<typeof createTenantLimits>;
