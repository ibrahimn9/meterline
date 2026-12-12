import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { PUBLIC_APP_URL, startApi } from './support.ts';
import type { ApiHarness, Tenant } from './support.ts';

let api: ApiHarness;
let a: Tenant;
let b: Tenant;

beforeAll(async () => {
  api = await startApi();
  a = await api.tenant('ACME');
  b = await api.tenant('GLOBEX');
});
afterAll(async () => {
  await api.close();
});

const post = (url: string, token: string, body?: unknown) =>
  api.request('POST', url, { token, ...(body === undefined ? {} : { body }) });

interface SyncJob {
  key: string;
  payload: { tenantId: string; customerId: string };
  attempts: number;
}

async function syncJobs(customerId: string): Promise<SyncJob[]> {
  const { rows } = await api.t.admin.query<SyncJob>(
    `SELECT j.key, j.payload, j.attempts
       FROM graphile_worker._private_jobs j
       JOIN graphile_worker._private_tasks t ON t.id = j.task_id
      WHERE t.identifier = 'sync_stripe_customer' AND j.payload->>'customerId' = $1`,
    [customerId],
  );
  return rows;
}

async function createCustomer(tenant: Tenant, externalId: string): Promise<string> {
  const res = await post('/v1/customers', tenant.adminKey, {
    external_id: externalId,
    name: 'Initech',
    email: 'ap@initech.example',
  });
  expect(res.statusCode).toBe(201);
  return res.json<{ id: string }>().id;
}

describe('sync_stripe_customer is queued with the change (FR-CUS-04, LLD 5 §A.1)', () => {
  it('on create, once per customer, under the tenant-prefixed key', async () => {
    const id = await createCustomer(a, 'sync-create');
    const again = await post('/v1/customers', a.adminKey, { external_id: 'sync-create' });
    expect(again.statusCode).toBe(200);
    expect(await syncJobs(id)).toEqual([
      {
        key: `${a.tenantId}:stripe-cus:${id}`,
        payload: { tenantId: a.tenantId, customerId: id },
        attempts: 0,
      },
    ]);
  });

  it('on a name or email change and on erase, replacing the queued job', async () => {
    const id = await createCustomer(a, 'sync-update');
    await api.t.admin.query(
      `DELETE FROM graphile_worker._private_jobs WHERE payload->>'customerId' = $1`,
      [id],
    );
    const address = await api.request('PATCH', `/v1/customers/${id}`, {
      token: a.adminKey,
      body: { billing_address: { line1: '1 Main St', city: 'Austin', country: 'US' } },
    });
    expect(address.statusCode).toBe(200);
    expect(await syncJobs(id)).toHaveLength(0);

    const renamed = await api.request('PATCH', `/v1/customers/${id}`, {
      token: a.adminKey,
      body: { email: 'billing@initech.example' },
    });
    expect(renamed.statusCode).toBe(200);
    expect(await syncJobs(id)).toHaveLength(1);

    expect((await post(`/v1/customers/${id}/erase`, a.adminKey)).statusCode).toBe(200);
    expect(await syncJobs(id)).toHaveLength(1);
  });
});

describe('POST /v1/customers/{customer}/payment-method-setup (LLD 5 §A.1)', () => {
  it('creates the Stripe customer when missing, then a setup page that returns to the dashboard', async () => {
    const id = await createCustomer(a, 'setup-new');
    const res = await post(`/v1/customers/${id}/payment-method-setup`, a.adminKey);
    expect(res.statusCode).toBe(200);
    const body = res.json<{ object: string; customer_id: string; url: string }>();
    expect(body).toMatchObject({ object: 'payment_method_setup', customer_id: id });
    expect(body.url).toMatch(/^https:\/\/checkout\.stripe\.com\//);

    const { rows } = await api.t.admin.query<{ stripe_customer_id: string }>(
      'SELECT stripe_customer_id FROM customers WHERE id = $1',
      [id],
    );
    const stripeId = rows[0]?.stripe_customer_id;
    expect(stripeId).toMatch(/^cus_test_/);
    expect(api.stripe.customers.get(stripeId ?? '')).toEqual({
      name: 'Initech',
      email: 'ap@initech.example',
      metadata: { meterline_customer_id: id, tenant_id: a.tenantId },
    });

    // A second page reuses the Stripe customer; so would the sync job (same idempotency key).
    const second = await post(`/v1/customers/ext:setup-new/payment-method-setup`, a.adminKey);
    expect(second.statusCode).toBe(200);
    const after = await api.t.admin.query<{ stripe_customer_id: string }>(
      'SELECT stripe_customer_id FROM customers WHERE id = $1',
      [id],
    );
    expect(after.rows[0]?.stripe_customer_id).toBe(stripeId);
    expect(
      [...api.stripe.customers.values()].filter((c) => c.metadata.meterline_customer_id === id),
    ).toHaveLength(1);
  });

  it('sends the customer back to PUBLIC_APP_URL', async () => {
    const id = await createCustomer(a, 'setup-urls');
    const calls: { successUrl: string; cancelUrl: string }[] = [];
    const original = api.stripe.createSetupSession.bind(api.stripe);
    api.stripe.createSetupSession = (input) => {
      calls.push({ successUrl: input.successUrl, cancelUrl: input.cancelUrl });
      return original(input);
    };
    try {
      expect((await post(`/v1/customers/${id}/payment-method-setup`, a.adminKey)).statusCode).toBe(
        200,
      );
    } finally {
      api.stripe.createSetupSession = original;
    }
    expect(calls).toEqual([
      {
        successUrl: `${PUBLIC_APP_URL}/customers/${id}?payment_method=saved`,
        cancelUrl: `${PUBLIC_APP_URL}/customers/${id}?payment_method=cancelled`,
      },
    ]);
  });

  it('answers 503 while Stripe is unavailable, and works on the next call', async () => {
    const id = await createCustomer(a, 'setup-outage');
    api.stripe.failNext(1);
    const down = await post(`/v1/customers/${id}/payment-method-setup`, a.adminKey);
    expect(down.statusCode).toBe(503);
    expect(down.json<{ code: string }>().code).toBe('service_unavailable');
    expect((await post(`/v1/customers/${id}/payment-method-setup`, a.adminKey)).statusCode).toBe(
      200,
    );
  });

  it('refuses archived and erased customers', async () => {
    const archived = await createCustomer(a, 'setup-archived');
    expect((await post(`/v1/customers/${archived}/archive`, a.adminKey)).statusCode).toBe(200);
    const one = await post(`/v1/customers/${archived}/payment-method-setup`, a.adminKey);
    expect(one.statusCode).toBe(409);
    expect(one.json<{ code: string }>().code).toBe('customer_archived');

    const erased = await createCustomer(a, 'setup-erased');
    expect((await post(`/v1/customers/${erased}/erase`, a.adminKey)).statusCode).toBe(200);
    const two = await post(`/v1/customers/${erased}/payment-method-setup`, a.adminKey);
    expect(two.statusCode).toBe(409);
    expect(two.json<{ code: string }>().code).toBe('customer_erased');
  });

  it("answers 404 for another tenant's customer and creates nothing", async () => {
    const id = await createCustomer(a, 'setup-isolated');
    const before = api.stripe.customers.size;
    const res = await post(`/v1/customers/${id}/payment-method-setup`, b.adminKey);
    expect(res.statusCode).toBe(404);
    expect(api.stripe.customers.size).toBe(before);
    expect((await post('/v1/customers/ext:nope/payment-method-setup', a.adminKey)).statusCode).toBe(
      404,
    );
  });
});
