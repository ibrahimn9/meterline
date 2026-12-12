import { enqueueCustomerSync, eraseCustomer, updateCustomer } from '@meterline/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { syncStripeCustomer } from '../src/sync-customer.ts';
import { createTaskList } from '../src/tasks.ts';
import { createHarness, seedBilling } from './support.ts';
import type { Billing, Harness } from './support.ts';

let h: Harness;
let acme: Billing;
let globex: Billing;

beforeAll(async () => {
  h = await createHarness();
  const period = {
    startedAt: '2026-11-01T00:00:00Z',
    anchorDay: 1,
    firstPeriodEnd: '2026-12-01T00:00:00Z',
  };
  acme = await seedBilling(h.t, 'ACME', period);
  globex = await seedBilling(h.t, 'GLOBEX', period);
  h.setNow('2026-12-12T10:00:00Z');
});
afterAll(async () => {
  await h.close();
});

const stripeIdOf = async (customerId: string) => {
  const { rows } = await h.t.admin.query<{ stripe_customer_id: string | null }>(
    'SELECT stripe_customer_id FROM customers WHERE id = $1',
    [customerId],
  );
  return rows[0]?.stripe_customer_id ?? null;
};

describe('sync_stripe_customer (LLD 5 §A.1, FR-CUS-04)', () => {
  it('creates the Stripe customer once, with our ids, then keeps name and email in step', async () => {
    const created = await syncStripeCustomer(h.deps, acme);
    expect(created.kind).toBe('created');
    const stripeId = await stripeIdOf(acme.customerId);
    expect(created).toEqual({ kind: 'created', stripeCustomerId: stripeId });
    expect(h.stripe.customers.get(stripeId ?? '')?.metadata).toEqual({
      meterline_customer_id: acme.customerId,
      tenant_id: acme.tenantId,
    });

    await h.t.db.withTenantTx(acme.tenantId, (tx) =>
      updateCustomer(tx, acme.tenantId, acme.customerId, {
        name: 'Acme Robotics',
        email: 'ap@acme.example',
      }),
    );
    expect(await syncStripeCustomer(h.deps, acme)).toEqual({
      kind: 'updated',
      stripeCustomerId: stripeId,
    });
    expect(h.stripe.customers.get(stripeId ?? '')).toMatchObject({
      name: 'Acme Robotics',
      email: 'ap@acme.example',
    });

    // FR-CUS-06: an erase clears the contact data on Stripe too.
    await h.t.db.withTenantTx(acme.tenantId, (tx) =>
      eraseCustomer(tx, acme.tenantId, acme.customerId),
    );
    await syncStripeCustomer(h.deps, acme);
    expect(h.stripe.customers.get(stripeId ?? '')).toMatchObject({ name: null, email: null });
    expect(h.stripe.customers.size).toBe(1);
  });

  it('a retry after a lost answer gets the same Stripe customer (idempotency key)', async () => {
    // The first create reached Stripe but the job died before storing the id.
    const first = await h.stripe.createCustomer({
      name: null,
      email: null,
      metadata: { meterline_customer_id: globex.customerId, tenant_id: globex.tenantId },
      idempotencyKey: `ml-cus-${globex.customerId}`,
    });
    const outcome = await syncStripeCustomer(h.deps, globex);
    expect(outcome).toEqual({ kind: 'created', stripeCustomerId: first.id });
    expect(await stripeIdOf(globex.customerId)).toBe(first.id);
  });

  it('does not create a Stripe customer for one erased before any sync', async () => {
    const { rows } = await h.t.admin.query<{ id: string }>(
      `INSERT INTO customers (tenant_id, external_id, name) VALUES ($1, 'late', 'Late Co')
       RETURNING id`,
      [acme.tenantId],
    );
    const customerId = rows[0]?.id ?? '';
    await h.t.db.withTenantTx(acme.tenantId, (tx) => eraseCustomer(tx, acme.tenantId, customerId));
    const before = h.stripe.customers.size;
    expect(await syncStripeCustomer(h.deps, { tenantId: acme.tenantId, customerId })).toEqual({
      kind: 'skipped',
      reason: 'erased',
    });
    expect(h.stripe.customers.size).toBe(before);
  });

  it("does not read another tenant's customer", async () => {
    expect(
      await syncStripeCustomer(h.deps, { tenantId: globex.tenantId, customerId: acme.customerId }),
    ).toEqual({ kind: 'skipped', reason: 'unknown' });
  });

  it('throws while Stripe is unavailable, so graphile-worker retries the job', async () => {
    const { rows } = await h.t.admin.query<{ id: string }>(
      `INSERT INTO customers (tenant_id, external_id) VALUES ($1, 'outage') RETURNING id`,
      [acme.tenantId],
    );
    const customerId = rows[0]?.id ?? '';
    await h.t.db.withTenantTx(acme.tenantId, (tx) =>
      enqueueCustomerSync(tx, acme.tenantId, customerId),
    );
    const task = createTaskList(h.deps).sync_stripe_customer;
    if (task === undefined) throw new Error('sync_stripe_customer is not registered');
    h.stripe.failNext(1);
    const helpers = {} as Parameters<typeof task>[1];
    await expect(task({ tenantId: acme.tenantId, customerId }, helpers)).rejects.toThrow(
      'simulated network error',
    );
    await task({ tenantId: acme.tenantId, customerId }, helpers);
    expect(await stripeIdOf(customerId)).toMatch(/^cus_test_/);
  });
});
