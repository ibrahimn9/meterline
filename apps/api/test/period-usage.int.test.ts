import { randomUUID } from 'node:crypto';

import { insertEvents } from '@meterline/clickhouse';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { startApi } from './support.ts';
import type { ApiHarness, Tenant } from './support.ts';

let api: ApiHarness;
let a: Tenant;
let b: Tenant;

// The seed: subscription [2026-12-01, 2027-01-01), anchor 1; plan "Pro" with a base fee of 10
// and tokens at 0.000002 each; a finalized October invoice and a draft for November.
beforeAll(async () => {
  api = await startApi();
  a = await api.tenant('ACME');
  b = await api.tenant('GLOBEX');
  await tokens('2026-11-15T00:00:00Z', 1_000_000);
  await tokens('2026-12-02T00:00:00Z', 4_000_000);
  await tokens('2026-12-05T00:00:00Z', 1_000_000);
});
afterAll(async () => {
  await api.close();
});

async function tokens(at: string, amount: number) {
  await insertEvents(
    api.ch.client,
    [
      {
        tenantId: a.tenantId,
        customerId: a.customerId,
        code: 'tokens',
        timestampMs: Date.parse(at),
        transactionId: `evt_${randomUUID()}`,
        properties: JSON.stringify({ tokens: amount }),
        receivedAtMs: Date.parse(at),
        sourcePartition: 0,
        sourceOffset: 0n,
      },
    ],
    `period-usage-test:${randomUUID()}`,
  );
}

interface UsageBody {
  period_start: string;
  period_end: string;
  usage_to: string;
  charges: { metric: { code: string; version: number }; quantity: string; amount_cents: number }[];
  usage_total_cents: number;
  usage_total: string;
}

function get(url: string, token = a.adminKey) {
  return api.request('GET', url, { token });
}

describe('GET /v1/customers/{id}/usage (FR-USG-01)', () => {
  it('prices the current period per charge, counted up to now', async () => {
    const res = await get('/v1/customers/ext:cust-1/usage');
    expect(res.statusCode).toBe(200);
    const body = res.json<UsageBody>();
    expect(body).toMatchObject({
      period_start: '2026-12-01T00:00:00.000Z',
      period_end: '2027-01-01T00:00:00.000Z',
      usage_total_cents: 1000,
      usage_total: '10.00',
    });
    expect(body.charges).toMatchObject([
      { metric: { code: 'tokens', version: 1 }, quantity: '5000000', amount_cents: 1000 },
    ]);
    expect(Date.parse(body.usage_to)).toBeLessThanOrEqual(Date.parse(body.period_end));
  });

  it('reads the previous period once it is invoiced, and a period by its start', async () => {
    expect((await get(`/v1/customers/${a.customerId}/usage?period=previous`)).statusCode).toBe(404);
    await api.t.admin.query(
      `UPDATE invoices SET status = 'finalized', number = 'ACME-2026-000002', finalized_at = now()
       WHERE id = $1`,
      [a.draftInvoiceId],
    );
    const previous = await get(`/v1/customers/${a.customerId}/usage?period=previous`);
    expect(previous.statusCode).toBe(200);
    expect(previous.json<UsageBody>()).toMatchObject({
      period_start: '2026-11-01T00:00:00.000Z',
      usage_to: '2026-12-01T00:00:00.000Z',
      usage_total_cents: 200,
    });
    const october = await get(`/v1/customers/${a.customerId}/usage?period=2026-10-01`);
    expect(october.json<UsageBody>()).toMatchObject({
      period_start: '2026-10-01T00:00:00.000Z',
      usage_total_cents: 0,
    });
  });

  it('answers 404 for a period the subscription never had, 400 for a malformed one', async () => {
    expect((await get('/v1/customers/ext:cust-1/usage?period=2026-10-02')).statusCode).toBe(404);
    expect((await get('/v1/customers/ext:cust-1/usage?period=last')).statusCode).toBe(400);
  });
});

describe('GET /v1/customers/{id}/upcoming-invoice (FR-USG-02)', () => {
  interface EstimateBody {
    estimate: true;
    computed_at: string;
    total_cents: number;
    lines: { kind: string; description: string; amount_cents: number }[];
  }

  it('estimates the invoice with the full base fee and usage so far, cached for 30 s', async () => {
    const res = await get('/v1/customers/ext:cust-1/upcoming-invoice');
    expect(res.statusCode).toBe(200);
    const body = res.json<EstimateBody>();
    expect(body).toMatchObject({ estimate: true, total_cents: 2000 });
    expect(body.lines.map((l) => [l.kind, l.description, l.amount_cents])).toEqual([
      ['base_fee', 'Pro — base fee', 1000],
      ['usage', 'Tokens', 1000],
    ]);
    // A new event within 30 s does not change the cached estimate (LLD 4 §7).
    await tokens('2026-12-06T00:00:00Z', 1_000_000);
    const again = await get('/v1/customers/ext:cust-1/upcoming-invoice');
    expect(again.body).toBe(res.body);
  });
});

describe('customers without a running period, and isolation (FR-TEN-07)', () => {
  it('answers 409 for a customer without a live subscription', async () => {
    await api.t.admin.query(
      `INSERT INTO customers (tenant_id, external_id, name) VALUES ($1, 'idle', 'Idle')`,
      [a.tenantId],
    );
    for (const path of ['usage', 'upcoming-invoice']) {
      const res = await get(`/v1/customers/ext:idle/${path}`);
      expect(res.statusCode, path).toBe(409);
      expect(res.json<{ code: string }>().code).toBe('subscription_not_active');
    }
  });

  it('answers 404 for another tenant’s customer', async () => {
    for (const path of ['usage', 'upcoming-invoice']) {
      expect((await get(`/v1/customers/${a.customerId}/${path}`, b.adminKey)).statusCode).toBe(404);
    }
  });
});
