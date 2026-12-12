import { randomUUID } from 'node:crypto';

import { createCustomerCache } from '@meterline/redis';
import { connectRedis } from '@meterline/redis';
import type { Redis } from '@meterline/redis';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { inject } from 'vitest';

import { startApi } from './support.ts';
import type { ApiHarness, Tenant } from './support.ts';

let api: ApiHarness;
let a: Tenant;
let b: Tenant;
let redis: Redis;

// The seed gives every tenant customer 'cust-1' with a live subscription and a finalized invoice.
beforeAll(async () => {
  api = await startApi();
  a = await api.tenant('ACME');
  b = await api.tenant('GLOBEX');
  redis = await connectRedis({ url: inject('redis').url, onError: () => undefined });
});
afterAll(async () => {
  await redis.close();
  await api.close();
});

interface CustomerBody {
  id: string;
  external_id: string;
  name: string | null;
  email: string | null;
  billing_address: unknown;
  status: string;
  has_payment_method: boolean;
  pii_erased_at: string | null;
}

const post = (url: string, token: string, body?: unknown, headers: Record<string, string> = {}) =>
  api.request('POST', url, { token, ...(body === undefined ? {} : { body }), headers });
const get = (url: string, token: string) => api.request('GET', url, { token });

const acme = {
  external_id: 'acme-prod',
  name: 'Acme Robotics',
  email: 'billing@acme.example',
  billing_address: {
    line1: '1 Example Street',
    city: 'Paris',
    postal_code: '75001',
    country: 'FR',
  },
};

describe('POST /v1/customers (FR-CUS-01/02)', () => {
  it('creates with 201, then returns the same customer unchanged with 200', async () => {
    const first = await post('/v1/customers', a.adminKey, acme);
    expect(first.statusCode).toBe(201);
    const created = first.json<CustomerBody>();
    expect(created).toMatchObject({
      ...acme,
      status: 'active',
      has_payment_method: false,
      pii_erased_at: null,
    });

    const again = await post('/v1/customers', a.adminKey, {
      external_id: 'acme-prod',
      name: 'Other name',
    });
    expect(again.statusCode).toBe(200);
    expect(again.json<CustomerBody>()).toMatchObject({ id: created.id, name: 'Acme Robotics' });
  });

  it('gives two concurrent creates of one external id the same customer', async () => {
    const results = await Promise.all(
      [1, 2, 3].map(() => post('/v1/customers', a.adminKey, { external_id: 'race' })),
    );
    expect(new Set(results.map((r) => r.json<CustomerBody>().id)).size).toBe(1);
    expect(results.map((r) => r.statusCode).sort()).toEqual([200, 200, 201]);
  });

  it('refuses malformed input with 400 and pointers', async () => {
    const res = await post('/v1/customers', a.adminKey, {
      external_id: '',
      email: 'not-an-email',
      billing_address: { line1: 'x', city: 'y', country: 'fr' },
      extra: 1,
    });
    expect(res.statusCode).toBe(400);
    const pointers = res.json<{ errors: { pointer: string }[] }>().errors.map((e) => e.pointer);
    expect(pointers).toEqual(
      expect.arrayContaining(['/external_id', '/email', '/billing_address/country', '']),
    );
  });

  it('keeps the same external id apart per tenant (FR-TEN-07)', async () => {
    const res = await post('/v1/customers', b.adminKey, { external_id: 'acme-prod', name: 'B' });
    expect(res.statusCode).toBe(201);
    expect(res.json<CustomerBody>().name).toBe('B');
  });
});

describe('GET /v1/customers and /v1/customers/{id} (FR-CUS-03)', () => {
  it('reads by id and by ext:', async () => {
    const byExt = await get('/v1/customers/ext:acme-prod', a.adminKey);
    expect(byExt.statusCode).toBe(200);
    const { id } = byExt.json<CustomerBody>();
    const byId = await get(`/v1/customers/${id}`, a.adminKey);
    expect(byId.json<CustomerBody>().external_id).toBe('acme-prod');
  });

  it('searches external id by prefix and name or email by substring, case-insensitively', async () => {
    await post('/v1/customers', a.adminKey, {
      external_id: 'nova',
      name: 'Nova Labs',
      email: 'ops@nova.example',
    });
    await post('/v1/customers', a.adminKey, { external_id: 'pct', name: '100% Juice' });
    const codes = async (q: string) =>
      (await get(`/v1/customers?q=${encodeURIComponent(q)}`, a.adminKey))
        .json<{ data: CustomerBody[] }>()
        .data.map((c) => c.external_id);
    expect(await codes('ACME')).toEqual(['acme-prod']);
    expect(await codes('labs')).toEqual(['nova']);
    expect(await codes('NOVA.EXAMPLE')).toEqual(['nova']);
    // LIKE wildcards are literal: '%' matches only the name that contains it.
    expect(await codes('%')).toEqual(['pct']);
    expect(await codes('prod')).toEqual([]);
  });

  it('pages newest first with a cursor', async () => {
    const first = (await get('/v1/customers?limit=2', a.adminKey)).json<{
      data: CustomerBody[];
      next_cursor: string | null;
    }>();
    expect(first.data.map((c) => c.external_id)).toEqual(['pct', 'nova']);
    const next = (
      await get(`/v1/customers?limit=2&cursor=${first.next_cursor ?? ''}`, a.adminKey)
    ).json<{ data: CustomerBody[] }>();
    expect(next.data.map((c) => c.external_id)).toEqual(['race', 'acme-prod']);
  });

  it('refuses a bad status or q with 400', async () => {
    expect((await get('/v1/customers?status=deleted', a.adminKey)).statusCode).toBe(400);
    expect((await get('/v1/customers?q=', a.adminKey)).statusCode).toBe(400);
  });

  it("isolation: tenant B never sees tenant A's customers (FR-TEN-07)", async () => {
    const { id } = (await get('/v1/customers/ext:nova', a.adminKey)).json<CustomerBody>();
    expect((await get(`/v1/customers/${id}`, b.adminKey)).statusCode).toBe(404);
    expect((await get('/v1/customers/ext:nova', b.adminKey)).statusCode).toBe(404);
    const list = (await get('/v1/customers', b.adminKey)).json<{ data: CustomerBody[] }>();
    expect(list.data.map((c) => c.external_id).sort()).toEqual(['acme-prod', 'cust-1']);
  });
});

describe('PATCH /v1/customers/{id} (FR-CUS-03)', () => {
  it('changes the given fields and clears with null', async () => {
    const res = await api.request('PATCH', '/v1/customers/ext:acme-prod', {
      token: a.adminKey,
      body: { email: 'invoices@acme.example', billing_address: null },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json<CustomerBody>()).toMatchObject({
      name: 'Acme Robotics',
      email: 'invoices@acme.example',
      billing_address: null,
    });
  });

  it('refuses an empty change, the external id, or another tenant', async () => {
    const patch = (url: string, token: string, body: unknown) =>
      api.request('PATCH', url, { token, body });
    expect((await patch('/v1/customers/ext:acme-prod', a.adminKey, {})).statusCode).toBe(400);
    expect(
      (await patch('/v1/customers/ext:acme-prod', a.adminKey, { external_id: 'x' })).statusCode,
    ).toBe(400);
    expect((await patch('/v1/customers/ext:nova', b.adminKey, { name: 'x' })).statusCode).toBe(404);
  });
});

describe('POST /v1/customers/{id}/archive (FR-CUS-05)', () => {
  it('refuses a customer with a live subscription with 409', async () => {
    const res = await post('/v1/customers/ext:cust-1/archive', a.adminKey);
    expect(res.statusCode).toBe(409);
    expect(res.json<{ code: string; detail: string }>()).toMatchObject({
      code: 'customer_not_archivable',
      detail: 'terminate the live subscription first',
    });
  });

  it('refuses a customer with an unpaid invoice once the subscription has ended', async () => {
    await api.t.admin.query(
      `UPDATE subscriptions SET status = 'terminated', terminated_at = now() WHERE tenant_id = $1`,
      [b.tenantId],
    );
    const res = await post('/v1/customers/ext:cust-1/archive', b.adminKey);
    expect(res.statusCode).toBe(409);
    expect(res.json<{ detail: string }>().detail).toBe('1 invoice(s) are not paid or voided');
  });

  it('archives, drops the ingest cache entry, audits, and is a no-op the second time', async () => {
    const cache = createCustomerCache(redis);
    await cache.set(a.tenantId, 'nova', {
      customerId: randomUUID(),
      status: 'active',
      acceptFrom: 0,
    });
    const res = await post('/v1/customers/ext:nova/archive', a.adminKey);
    expect(res.statusCode).toBe(200);
    expect(res.json<CustomerBody>().status).toBe('archived');
    expect(await cache.get(a.tenantId, 'nova')).toBeNull();
    const again = await post('/v1/customers/ext:nova/archive', a.adminKey, {});
    expect(again.statusCode).toBe(200);
    const { rows } = await api.t.admin.query<{ before: unknown; after: unknown }>(
      `SELECT before, after FROM audit_log WHERE tenant_id = $1 AND action = 'customer.archived'`,
      [a.tenantId],
    );
    expect(rows).toEqual([
      {
        before: { status: 'active', pii_erased: false },
        after: { status: 'archived', pii_erased: false },
      },
    ]);
    const archived = (await get('/v1/customers?status=archived', a.adminKey)).json<{
      data: CustomerBody[];
    }>();
    expect(archived.data.map((c) => c.external_id)).toEqual(['nova']);
  });

  it('refuses a body with content', async () => {
    expect(
      (await post('/v1/customers/ext:race/archive', a.adminKey, { now: true })).statusCode,
    ).toBe(400);
  });
});

describe('POST /v1/customers/{id}/erase (FR-CUS-06, NFR-PRIV-02)', () => {
  it('clears personal data, pseudonymizes the external id and keeps the row', async () => {
    const { id } = (await get('/v1/customers/ext:acme-prod', a.adminKey)).json<CustomerBody>();
    const res = await post('/v1/customers/ext:acme-prod/erase', a.adminKey);
    expect(res.statusCode).toBe(200);
    const erased = res.json<CustomerBody>();
    expect(erased).toMatchObject({
      id,
      external_id: `erased:${id}`,
      name: null,
      email: null,
      billing_address: null,
    });
    expect(erased.pii_erased_at).not.toBeNull();
    expect((await get('/v1/customers/ext:acme-prod', a.adminKey)).statusCode).toBe(404);
    expect((await get(`/v1/customers/${id}`, a.adminKey)).statusCode).toBe(200);
    // The audit entry records the change without the data.
    const { rows } = await api.t.admin.query<{ before: unknown }>(
      `SELECT before FROM audit_log WHERE tenant_id = $1 AND action = 'customer.erased'`,
      [a.tenantId],
    );
    expect(JSON.stringify(rows)).not.toContain('acme');
  });

  it('refuses to re-enter contact data on an erased customer with 409', async () => {
    const { rows } = await api.t.admin.query<{ id: string }>(
      `SELECT id FROM customers WHERE tenant_id = $1 AND pii_erased_at IS NOT NULL`,
      [a.tenantId],
    );
    const res = await api.request('PATCH', `/v1/customers/${rows[0]?.id ?? ''}`, {
      token: a.adminKey,
      body: { name: 'Acme again' },
    });
    expect(res.statusCode).toBe(409);
    expect(res.json<{ code: string }>().code).toBe('customer_erased');
  });

  it("isolation: tenant B cannot erase tenant A's customer (FR-TEN-07)", async () => {
    const { id } = (await get('/v1/customers/ext:race', a.adminKey)).json<CustomerBody>();
    expect((await post(`/v1/customers/${id}/erase`, b.adminKey)).statusCode).toBe(404);
    expect((await get(`/v1/customers/${id}`, a.adminKey)).json<CustomerBody>().name).toBeNull();
    expect(
      (await get(`/v1/customers/${id}`, a.adminKey)).json<CustomerBody>().pii_erased_at,
    ).toBeNull();
  });
});
