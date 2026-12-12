import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { startApi } from './support.ts';
import type { ApiHarness, Tenant } from './support.ts';

let api: ApiHarness;
let a: Tenant;
let b: Tenant;

// The seed gives each tenant a finalized invoice <PREFIX>-2026-000001 for October (one usage
// line of 10.00, 1.00 already credited) and a draft for November.
beforeAll(async () => {
  api = await startApi();
  a = await api.tenant('ACME');
  b = await api.tenant('GLOBEX');
});
afterAll(async () => {
  await api.close();
});

interface InvoiceBody {
  id: string;
  number: string | null;
  status: string;
  total_cents: number;
  total: string;
  lines?: unknown[];
}

interface ListBody {
  data: InvoiceBody[];
  next_cursor: string | null;
}

function get(url: string, token = a.adminKey) {
  return api.request('GET', url, { token });
}

async function list(query = ''): Promise<ListBody> {
  const res = await get(`/v1/invoices${query}`);
  expect(res.statusCode).toBe(200);
  return res.json<ListBody>();
}

describe('GET /v1/invoices', () => {
  it('lists the tenant’s invoices, newest first', async () => {
    const body = await list();
    expect(body.data.map((i) => i.id)).toEqual([a.draftInvoiceId, a.finalizedInvoiceId]);
    expect(body.next_cursor).toBeNull();
    expect(body.data[1]).toMatchObject({
      number: 'ACME-2026-000001',
      status: 'finalized',
      customer: { id: a.customerId, external_id: 'cust-1', name: 'Customer' },
      subscription_id: a.subscriptionId,
      period_start: '2026-10-01T00:00:00.000Z',
      period_end: '2026-11-01T00:00:00.000Z',
      currency: 'EUR',
      total_cents: 1000,
      total: '10.00',
      credited_cents: 100,
      credited: '1.00',
    });
    expect(body.data[1]).not.toHaveProperty('lines');
  });

  it('filters by status, customer and period start', async () => {
    expect((await list('?status=finalized')).data.map((i) => i.id)).toEqual([a.finalizedInvoiceId]);
    expect((await list('?customer=ext:cust-1')).data).toHaveLength(2);
    expect((await list(`?customer=${a.customerId}`)).data).toHaveLength(2);
    expect((await list('?customer=ext:nobody')).data).toEqual([]);
    expect((await list('?from=2026-11-01')).data.map((i) => i.id)).toEqual([a.draftInvoiceId]);
    expect((await list('?to=2026-11-01')).data.map((i) => i.id)).toEqual([a.finalizedInvoiceId]);
  });

  it('pages with a cursor', async () => {
    const first = await list('?limit=1');
    expect(first.data.map((i) => i.id)).toEqual([a.draftInvoiceId]);
    expect(first.next_cursor).not.toBeNull();
    const second = await list(`?limit=1&cursor=${first.next_cursor ?? ''}`);
    expect(second.data.map((i) => i.id)).toEqual([a.finalizedInvoiceId]);
    expect(second.next_cursor).toBeNull();
  });

  it('refuses malformed filters', async () => {
    for (const query of ['?status=open', '?customer=not%20a%20ref!', '?from=yesterday']) {
      const res = await get(`/v1/invoices${query}`);
      expect(res.statusCode, query).toBe(400);
    }
  });

  it('never lists another tenant’s invoices (FR-TEN-07)', async () => {
    const ids = (await list()).data.map((i) => i.id);
    expect(ids).not.toContain(b.finalizedInvoiceId);
    expect((await list(`?customer=${b.customerId}`)).data).toEqual([]);
  });
});

describe('GET /v1/invoices/{id} (FR-INV-02)', () => {
  it('reads an invoice without lines unless asked', async () => {
    const res = await get(`/v1/invoices/${a.finalizedInvoiceId}`);
    expect(res.statusCode).toBe(200);
    expect(res.json<InvoiceBody>()).not.toHaveProperty('lines');
  });

  it('adds the lines with ?expand=lines', async () => {
    const res = await get(`/v1/invoices/${a.finalizedInvoiceId}?expand=lines,customer`);
    expect(res.statusCode).toBe(200);
    expect(res.json<InvoiceBody>().lines).toEqual([
      {
        id: expect.any(String) as unknown,
        position: 1,
        kind: 'usage',
        description: 'Tokens',
        charge_id: expect.any(String) as unknown,
        metric_version: null,
        quantity: '1000',
        free_units: null,
        billable_quantity: null,
        breakdown: [],
        amount_exact: '10',
        amount_cents: 1000,
        amount: '10.00',
        adjusts_period_start: null,
        adjusts_invoice_id: null,
      },
    ]);
  });

  it('refuses an unknown expansion', async () => {
    const res = await get(`/v1/invoices/${a.finalizedInvoiceId}?expand=payments`);
    expect(res.statusCode).toBe(400);
  });

  it('answers 404 for another tenant’s invoice and for a malformed id (FR-TEN-07)', async () => {
    for (const id of [b.finalizedInvoiceId, 'not-an-id']) {
      const res = await get(`/v1/invoices/${id}`);
      expect(res.statusCode, id).toBe(404);
    }
  });
});
