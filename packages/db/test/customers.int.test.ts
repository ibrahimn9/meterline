import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { loadCustomerAcceptance, loadTenantLimits } from '../src/index.ts';
import { seedTenant } from './seed.ts';
import type { SeededTenant } from './seed.ts';
import { createTestDatabase } from './support.ts';
import type { TestDatabase } from './support.ts';

let t: TestDatabase;
let a: SeededTenant;
let b: SeededTenant;

beforeAll(async () => {
  t = await createTestDatabase();
  a = await seedTenant(t.admin, 'ACME');
  b = await seedTenant(t.admin, 'GLOBEX');
});
afterAll(async () => {
  await t.drop();
});

const load = (tenantId: string, externalId: string) =>
  t.db.withTenantTx(tenantId, (tx) => loadCustomerAcceptance(tx, tenantId, externalId));

describe('loadCustomerAcceptance (LLD 3 §2.3)', () => {
  it("returns the tenant's own customer, live subscription and grace hours", async () => {
    // Both seeded tenants have a customer 'cust-1'; each must get its own.
    expect(await load(a.tenantId, 'cust-1')).toEqual({
      customerId: a.customerId,
      status: 'active',
      graceHours: 24,
      subscription: {
        startedAt: Date.parse('2026-11-01T00:00:00Z'),
        anchorDay: 1,
        currentPeriodStart: Date.parse('2026-12-01T00:00:00Z'),
      },
    });
    expect((await load(b.tenantId, 'cust-1'))?.customerId).toBe(b.customerId);
  });

  it('returns null for an unknown external id', async () => {
    expect(await load(a.tenantId, 'nobody')).toBeNull();
  });

  it("never returns another tenant's customer, even when asked for its tenant id", async () => {
    // RLS limits the transaction to tenant A, so B's rows are invisible whatever the parameter says.
    const crossed = await t.db.withTenantTx(a.tenantId, (tx) =>
      loadCustomerAcceptance(tx, b.tenantId, 'cust-1'),
    );
    expect(crossed).toBeNull();
  });

  it('reports archived customers and ignores terminated subscriptions', async () => {
    await t.admin.query(
      `INSERT INTO customers (tenant_id, external_id, status) VALUES ($1, 'gone', 'archived')`,
      [a.tenantId],
    );
    expect(await load(a.tenantId, 'gone')).toMatchObject({
      status: 'archived',
      subscription: null,
    });

    await t.admin.query(
      `UPDATE subscriptions SET status = 'terminated', terminated_at = now()
                         WHERE id = $1`,
      [b.subscriptionId],
    );
    expect(await load(b.tenantId, 'cust-1')).toMatchObject({
      status: 'active',
      subscription: null,
    });
  });
});

describe('loadTenantLimits', () => {
  it("reads the tenant's own ingest limits and refuses another tenant's", async () => {
    await t.admin.query(
      'UPDATE tenants SET ingest_rate_per_s = 50, ingest_burst = 500 WHERE id = $1',
      [a.tenantId],
    );
    expect(await t.db.withTenantTx(a.tenantId, (tx) => loadTenantLimits(tx, a.tenantId))).toEqual({
      ratePerSecond: 50,
      burst: 500,
    });
    await expect(
      t.db.withTenantTx(a.tenantId, (tx) => loadTenantLimits(tx, b.tenantId)),
    ).rejects.toThrow('tenant not visible');
  });
});
