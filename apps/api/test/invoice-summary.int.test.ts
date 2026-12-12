import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { startApi } from './support.ts';
import type { ApiHarness, Tenant } from './support.ts';

let api: ApiHarness;
let a: Tenant;
let b: Tenant;
let serial = 0;

interface Totals {
  invoice_count: number;
  billed_cents: number;
  billed: string;
}
interface Summary extends Totals {
  from: string;
  to: string;
  previous: Totals & { from: string; to: string };
  by_plan: (Totals & { plan: { code: string; name: string } })[];
  payment_failed: { invoice_count: number; at_risk_cents: number; at_risk: string };
}

beforeAll(async () => {
  api = await startApi();
  a = await api.tenant('SUMA');
  b = await api.tenant('SUMB');
});
afterAll(async () => {
  await api.close();
});

type Target = 'draft' | 'finalized' | 'paid' | 'payment_failed' | 'voided';

/** An invoice of `cents`, finalized at `finalizedAt` and then moved to `status`. */
async function invoice(status: Target, cents: number, finalizedAt: string, credited = 0) {
  serial += 1;
  const { rows } = await api.t.admin.query<{ id: string }>(
    `INSERT INTO invoices (tenant_id, customer_id, subscription_id, period_start, period_end,
                           subtotal_cents, total_cents, plan_version_id)
     VALUES ($1, $2, $3, $4::timestamptz, $4::timestamptz + interval '1 month', $5, $5, $6)
     RETURNING id`,
    [
      a.tenantId,
      a.customerId,
      a.subscriptionId,
      new Date(Date.UTC(2010, serial, 1)).toISOString(),
      cents,
      a.planVersionId,
    ],
  );
  const id = rows[0]?.id ?? '';
  if (status === 'draft') return;
  await api.t.admin.query(
    `UPDATE invoices SET status = 'finalized', number = $2, finalized_at = $3 WHERE id = $1`,
    [id, `SUMA-2019-${String(serial).padStart(6, '0')}`, finalizedAt],
  );
  if (credited > 0) {
    await api.t.admin.query(`UPDATE invoices SET credited_cents = $2 WHERE id = $1`, [
      id,
      credited,
    ]);
  }
  if (status === 'voided') {
    await api.t.admin.query(
      `UPDATE invoices SET status = 'voided', voided_at = now(), void_reason = 'test' WHERE id = $1`,
      [id],
    );
  } else if (status !== 'finalized') {
    await api.t.admin.query(`UPDATE invoices SET status = $2::invoice_status WHERE id = $1`, [
      id,
      status,
    ]);
  }
}

async function summary(query: string, token = a.adminKey): Promise<Summary> {
  const res = await api.request('GET', `/v1/invoices/summary${query}`, { token });
  expect(res.statusCode, res.body).toBe(200);
  return res.json<Summary>();
}

describe('GET /v1/invoices/summary (overview S1)', () => {
  it('totals issued invoices in the window, the window before, per plan and failed', async () => {
    const before = await summary('');
    await invoice('paid', 1000, '2019-03-05T10:00:00Z');
    await invoice('payment_failed', 2500, '2019-03-10T10:00:00Z', 500);
    await invoice('voided', 9999, '2019-03-20T10:00:00Z');
    await invoice('draft', 4444, '2019-03-21T10:00:00Z');
    await invoice('finalized', 700, '2019-02-20T10:00:00Z');

    const s = await summary('?from=2019-03-01&to=2019-03-31');
    expect(s).toMatchObject({
      from: '2019-03-01T00:00:00.000Z',
      to: '2019-03-31T00:00:00.000Z',
      invoice_count: 2,
      billed_cents: 3500,
      billed: '35.00',
      previous: {
        from: '2019-01-30T00:00:00.000Z',
        to: '2019-03-01T00:00:00.000Z',
        invoice_count: 1,
        billed_cents: 700,
      },
      by_plan: [{ plan: { code: 'pro', name: 'Pro' }, invoice_count: 2, billed_cents: 3500 }],
    });
    expect(s.payment_failed.invoice_count).toBe(before.payment_failed.invoice_count + 1);
    expect(s.payment_failed.at_risk_cents).toBe(before.payment_failed.at_risk_cents + 2000);
  });

  it('defaults to the current month so far', async () => {
    const s = await summary('');
    const now = new Date();
    expect(s.from).toBe(
      new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString(),
    );
    expect(Date.parse(s.to)).toBeLessThanOrEqual(Date.now() + 1);
  });

  it("never counts another tenant's invoices", async () => {
    const s = await summary('?from=2019-03-01&to=2019-03-31', b.adminKey);
    expect(s).toMatchObject({ invoice_count: 0, billed_cents: 0, by_plan: [] });
    expect(s.payment_failed).toEqual({ invoice_count: 0, at_risk_cents: 0, at_risk: '0.00' });
  });

  it('rejects an empty, reversed, too long or malformed window', async () => {
    for (const query of [
      '?from=2019-03-01&to=2019-03-01',
      '?from=2019-03-02&to=2019-03-01',
      '?from=2018-01-01&to=2019-03-01',
      '?from=yesterday',
    ]) {
      const res = await api.request('GET', `/v1/invoices/summary${query}`, { token: a.adminKey });
      expect(res.statusCode, query).toBe(400);
    }
  });
});

describe('customer reads with their live subscription (FR-UI-02)', () => {
  it('adds the plan and period to GET one and GET list, null without one', async () => {
    const one = await api.request('GET', `/v1/customers/${a.customerId}`, { token: a.adminKey });
    expect(one.statusCode, one.body).toBe(200);
    expect(one.json<{ subscription: unknown }>().subscription).toEqual({
      id: a.subscriptionId,
      status: 'active',
      plan: { code: 'pro', name: 'Pro', version: 1 },
      current_period_start: '2026-12-01T00:00:00.000Z',
      current_period_end: '2027-01-01T00:00:00.000Z',
    });

    const created = await api.request('POST', '/v1/customers', {
      token: a.adminKey,
      body: { external_id: 'no-plan', name: 'No Plan' },
    });
    expect(created.statusCode, created.body).toBe(201);
    const list = await api.request('GET', '/v1/customers?limit=200', { token: a.adminKey });
    const rows = list.json<{ data: { external_id: string; subscription: unknown }[] }>().data;
    expect(rows.find((c) => c.external_id === 'no-plan')?.subscription).toBeNull();
    expect(rows.find((c) => c.external_id === 'cust-1')?.subscription).toMatchObject({
      plan: { code: 'pro' },
    });
  });
});
