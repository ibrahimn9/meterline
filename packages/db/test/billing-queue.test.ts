import { randomUUID } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { BILLING_SHARDS, billingQueue } from '../src/jobs.ts';

const tenant = '01900000-0000-7000-8000-000000000001';

describe('billingQueue (ADR-025)', () => {
  it('keeps one subscription on one queue, so its periods close in order', () => {
    const subscription = randomUUID();
    expect(billingQueue(tenant, subscription)).toBe(billingQueue(tenant, subscription));
  });

  it("spreads a tenant's subscriptions over its shards, and only those", () => {
    const queues = new Set(Array.from({ length: 200 }, () => billingQueue(tenant, randomUUID())));
    expect([...queues].sort()).toEqual(
      Array.from({ length: BILLING_SHARDS }, (_, i) => `billing:${tenant}:${String(i)}`),
    );
  });

  it('never shares a queue between tenants', () => {
    const subscription = randomUUID();
    const other = '01900000-0000-7000-8000-000000000002';
    expect(billingQueue(tenant, subscription)).not.toBe(billingQueue(other, subscription));
  });

  it('refuses an id that is not a UUID', () => {
    expect(() => billingQueue(tenant, 'subscription-x')).toThrow(/not a UUID/);
  });
});
