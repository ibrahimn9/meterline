import { describe, expect, it } from 'vitest';

import { createCustomerResolver } from '../src/customers.ts';
import { acceptance, CUSTOMER, fakeCustomerCache, TENANT } from './fakes.ts';
import type { CustomerAcceptance } from '@meterline/db';

const NOW = Date.parse('2027-03-15T12:00:00Z');

function setup(row: CustomerAcceptance | null) {
  const cache = fakeCustomerCache();
  const loads: string[] = [];
  const resolver = createCustomerResolver({
    cache,
    load: (_tenant, ext) => (loads.push(ext), Promise.resolve(row)),
    onCacheError: () => undefined,
  });
  return { resolver, cache, loads };
}

describe('createCustomerResolver (LLD 3 §2.3)', () => {
  it('computes acceptFrom from the subscription and grace hours, then caches it', async () => {
    const { resolver, cache, loads } = setup(
      acceptance({
        subscription: {
          startedAt: Date.parse('2027-01-15T10:00:00Z'),
          anchorDay: 15,
          currentPeriodStart: Date.parse('2027-03-15T00:00:00Z'),
        },
      }),
    );
    const expected = {
      customerId: CUSTOMER,
      status: 'active',
      acceptFrom: Date.parse('2027-02-15T00:00:00Z'),
    };
    expect(await resolver.resolve(TENANT, 'acme', NOW)).toEqual(expected);
    expect(cache.entries.get(`${TENANT}:acme`)).toEqual(expected);
    await resolver.resolve(TENANT, 'acme', NOW);
    expect(loads).toEqual(['acme']);
  });

  it('returns null for an unknown customer and does not cache the miss', async () => {
    const { resolver, cache, loads } = setup(null);
    expect(await resolver.resolve(TENANT, 'nobody', NOW)).toBeNull();
    expect(await resolver.resolve(TENANT, 'nobody', NOW)).toBeNull();
    expect(cache.entries.size).toBe(0);
    expect(loads).toHaveLength(2);
  });
});
