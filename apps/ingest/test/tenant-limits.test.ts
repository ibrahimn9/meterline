import { describe, expect, it } from 'vitest';

import { createTenantLimits, TENANT_LIMITS_TTL_MS } from '../src/tenant-limits.ts';
import { clockAt, TENANT } from './fakes.ts';

describe('createTenantLimits', () => {
  it('loads a tenant once per minute', async () => {
    const clock = clockAt(0);
    let loads = 0;
    const limits = createTenantLimits({
      clock,
      load: () => (loads++, Promise.resolve({ ratePerSecond: 2000, burst: 10_000 })),
    });
    expect(await limits.get(TENANT)).toEqual({ ratePerSecond: 2000, burst: 10_000 });
    clock.now = TENANT_LIMITS_TTL_MS - 1;
    await limits.get(TENANT);
    expect(loads).toBe(1);
    clock.now = TENANT_LIMITS_TTL_MS;
    await limits.get(TENANT);
    expect(loads).toBe(2);
  });
});
