import { randomUUID } from 'node:crypto';

import { insertEvents } from '@meterline/clickhouse';
import { insertConsumption, insertTopUp, lockWallet } from '@meterline/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { startApi } from './support.ts';
import type { ApiHarness, Tenant } from './support.ts';

let api: ApiHarness;
let a: Tenant;
let b: Tenant;
let chargeId: string;
let metricVersionId: string;

// The seed plan: base fee 10, tokens at 0.000002 each with no free units, anchor day 1.
const FEB = '2027-02-01T00:00:00.000Z';
const MAR = '2027-03-01T00:00:00.000Z';
const APR = '2027-04-01T00:00:00.000Z';
const MAY = '2027-05-01T00:00:00.000Z';

beforeAll(async () => {
  api = await startApi();
  a = await api.tenant('ACME');
  b = await api.tenant('GLOBEX');
  const { rows } = await api.t.admin.query<{ id: string; metric_version_id: string }>(
    'SELECT id, metric_version_id FROM charges WHERE tenant_id = $1',
    [a.tenantId],
  );
  chargeId = rows[0]?.id ?? '';
  metricVersionId = rows[0]?.metric_version_id ?? '';
});
afterAll(async () => {
  await api.close();
});

interface Line {
  kind: 'base_fee' | 'usage' | 'adjustment' | 'wallet_credit';
  cents: number;
  amountExact: string;
  usage?: { quantity: string; snapshot: { periodStart: string; seq: number; billed: string } };
  adjusts?: { invoiceId: string; periodStart: string | null };
}

/** An invoice as the close job writes it: draft, lines and snapshots, then finalized. */
async function invoice(start: string, end: string, subtotal: number, lines: Line[]) {
  const { rows } = await api.t.admin.query<{ id: string }>(
    `INSERT INTO invoices (tenant_id, customer_id, subscription_id, period_start, period_end,
                           subtotal_cents, total_cents, plan_version_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
    [
      a.tenantId,
      a.customerId,
      a.subscriptionId,
      start,
      end,
      subtotal,
      Math.max(0, subtotal),
      a.planVersionId,
    ],
  );
  const id = rows[0]?.id ?? '';
  const lineIds: string[] = [];
  for (const [i, line] of lines.entries()) {
    const withCharge = line.usage !== undefined;
    const inserted = await api.t.admin.query<{ id: string }>(
      `INSERT INTO invoice_lines (tenant_id, invoice_id, position, kind, description, charge_id,
                                  metric_version_id, quantity, amount_exact, amount_cents,
                                  adjusts_period_start, adjusts_invoice_id)
       VALUES ($1, $2, $3, $4, 'line', $5, $6, $7, $8, $9, $10, $11) RETURNING id`,
      [
        a.tenantId,
        id,
        i + 1,
        line.kind,
        withCharge ? chargeId : null,
        withCharge ? metricVersionId : null,
        line.usage?.quantity ?? null,
        line.amountExact,
        line.cents,
        line.adjusts?.periodStart ?? null,
        line.adjusts?.invoiceId ?? null,
      ],
    );
    const lineId = inserted.rows[0]?.id ?? '';
    lineIds.push(lineId);
    if (line.usage) {
      await api.t.admin.query(
        `INSERT INTO usage_snapshots (tenant_id, subscription_id, period_start, charge_id, seq,
                                      billed_quantity, invoice_line_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [
          a.tenantId,
          a.subscriptionId,
          line.usage.snapshot.periodStart,
          chargeId,
          line.usage.snapshot.seq,
          line.usage.snapshot.billed,
          lineId,
        ],
      );
    }
  }
  await api.t.admin.query(
    `UPDATE invoices SET status = 'finalized', number = $2, finalized_at = now() WHERE id = $1`,
    [id, `ACME-2027-${randomUUID().slice(0, 6)}`],
  );
  return { id, lineIds };
}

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
    `verification-test:${randomUUID()}`,
  );
}

interface Report {
  matches: boolean;
  subtotal_cents: { stored: number; expected: number };
  lines: {
    line_id: string;
    kind: string;
    status: string;
    stored_amount_cents: number;
    expected_amount_cents: number | null;
    billed_quantity: string | null;
    current_quantity: string | null;
    explained_by: string | null;
  }[];
}

async function verification(id: string, token = a.adminKey) {
  return api.request('GET', `/v1/invoices/${id}/verification`, { token });
}

async function report(id: string): Promise<Report> {
  const res = await verification(id);
  expect(res.statusCode).toBe(200);
  return res.json<Report>();
}

let february: { id: string; lineIds: string[] };
let march: { id: string; lineIds: string[] };

describe('GET /v1/invoices/{id}/verification (FR-INV-11)', () => {
  it('matches an invoice priced from the plan and the events', async () => {
    await tokens('2027-02-10T00:00:00Z', 5_000_000);
    february = await invoice(FEB, MAR, 2000, [
      { kind: 'base_fee', cents: 1000, amountExact: '10' },
      {
        kind: 'usage',
        cents: 1000,
        amountExact: '10',
        usage: { quantity: '5000000', snapshot: { periodStart: FEB, seq: 1, billed: '5000000' } },
      },
    ]);
    const body = await report(february.id);
    expect(body.matches).toBe(true);
    expect(body.subtotal_cents).toEqual({ stored: 2000, expected: 2000 });
    expect(body.lines.map((l) => [l.kind, l.status, l.expected_amount_cents])).toEqual([
      ['base_fee', 'match', 1000],
      ['usage', 'match', 1000],
    ]);
  });

  it('reports late events as pending until the next period closes', async () => {
    await tokens('2027-02-20T00:00:00Z', 500_000);
    const body = await report(february.id);
    expect(body.matches).toBe(true);
    expect(body.lines[1]).toMatchObject({
      status: 'pending',
      billed_quantity: '5000000',
      current_quantity: '5500000',
    });
  });

  it('explains the difference by the later adjustment line (BR-53)', async () => {
    march = await invoice(MAR, APR, 1100, [
      { kind: 'base_fee', cents: 1000, amountExact: '10' },
      {
        kind: 'usage',
        cents: 0,
        amountExact: '0',
        usage: { quantity: '0', snapshot: { periodStart: MAR, seq: 1, billed: '0' } },
      },
      {
        kind: 'adjustment',
        cents: 100,
        amountExact: '1',
        usage: { quantity: '500000', snapshot: { periodStart: FEB, seq: 2, billed: '5500000' } },
        adjusts: { invoiceId: february.id, periodStart: FEB },
      },
    ]);
    const feb = await report(february.id);
    expect(feb.lines[1]).toMatchObject({ status: 'explained', explained_by: march.lineIds[2] });
    const mar = await report(march.id);
    expect(mar.matches).toBe(true);
    expect(mar.lines.map((l) => [l.kind, l.status, l.expected_amount_cents])).toEqual([
      ['base_fee', 'match', 1000],
      ['usage', 'match', 0],
      ['adjustment', 'match', 100],
    ]);
  });

  it('checks credit carried from a negative invoice (BR-57)', async () => {
    const negative = await invoice(APR, MAY, -500, []);
    const carried = await invoice(MAY, '2027-06-01T00:00:00.000Z', 500, [
      { kind: 'base_fee', cents: 1000, amountExact: '10' },
      {
        kind: 'adjustment',
        cents: -500,
        amountExact: '-5',
        adjusts: { invoiceId: negative.id, periodStart: null },
      },
    ]);
    const body = await report(carried.id);
    expect(body.lines[1]).toMatchObject({ status: 'match', expected_amount_cents: -500 });
  });

  it('checks prepaid credits against the wallet ledger (ADR-028)', async () => {
    const june = '2027-06-01T00:00:00.000Z';
    const paidByWallet = await invoice(june, '2027-07-01T00:00:00.000Z', 400, [
      { kind: 'base_fee', cents: 1000, amountExact: '10' },
      { kind: 'wallet_credit', cents: -600, amountExact: '-6' },
    ]);
    const consume = (cents: bigint) =>
      api.t.db.withTenantTx(a.tenantId, async (tx) => {
        await lockWallet(tx, a.customerId);
        const { lot } = await insertTopUp(tx, a.tenantId, {
          customerId: a.customerId,
          amountCents: 600n,
          expiresAt: null,
          reason: 'test',
          at: new Date(june),
        });
        await insertConsumption(tx, a.tenantId, {
          customerId: a.customerId,
          invoiceId: paidByWallet.id,
          draws: [{ lotId: lot.id, cents }],
          at: new Date(june),
        });
      });
    await consume(600n);
    const body = await report(paidByWallet.id);
    expect(body.matches).toBe(true);
    expect(body.lines[1]).toMatchObject({
      kind: 'wallet_credit',
      status: 'match',
      expected_amount_cents: -600,
    });
  });

  it('flags an amount the pricing does not reproduce', async () => {
    // The seeded October invoice bills 1000 tokens as 10.00; the plan prices them at 0.002.
    const body = await report(a.finalizedInvoiceId);
    expect(body.matches).toBe(false);
    expect(body.lines[0]).toMatchObject({
      status: 'mismatch',
      stored_amount_cents: 1000,
      expected_amount_cents: 0,
    });
  });

  it('answers 404 for another tenant’s invoice (FR-TEN-07)', async () => {
    expect((await verification(february.id, b.adminKey)).statusCode).toBe(404);
    expect((await verification('nope')).statusCode).toBe(404);
  });
});

describe('GET /v1/invoices/{id}/lines/{lineId}/events (NFR-AUD-01)', () => {
  interface EventsBody {
    period_start: string;
    data: { transaction_id: string; counted: boolean; properties: { tokens: number } }[];
    next_cursor: string | null;
  }

  function events(invoiceId: string, lineId: string, query = '', token = a.adminKey) {
    return api.request('GET', `/v1/invoices/${invoiceId}/lines/${lineId}/events${query}`, {
      token,
    });
  }

  it('pages the events behind a usage line, oldest first', async () => {
    const first = await events(february.id, february.lineIds[1] ?? '', '?limit=1');
    expect(first.statusCode).toBe(200);
    const page = first.json<EventsBody>();
    expect(page.data.map((e) => e.properties.tokens)).toEqual([5_000_000]);
    expect(page.next_cursor).not.toBeNull();
    const second = await events(
      february.id,
      february.lineIds[1] ?? '',
      `?limit=1&cursor=${page.next_cursor ?? ''}`,
    );
    expect(second.json<EventsBody>().data.map((e) => e.properties.tokens)).toEqual([500_000]);
    expect(second.json<EventsBody>().next_cursor).toBeNull();
  });

  it('shows the corrected period’s events behind an adjustment line', async () => {
    const res = await events(march.id, march.lineIds[2] ?? '');
    expect(res.statusCode).toBe(200);
    expect(res.json<EventsBody>().period_start).toBe(FEB);
    expect(res.json<EventsBody>().data).toHaveLength(2);
  });

  it('answers 404 for a base fee line, another invoice’s line and another tenant', async () => {
    expect((await events(february.id, february.lineIds[0] ?? '')).statusCode).toBe(404);
    expect((await events(march.id, february.lineIds[1] ?? '')).statusCode).toBe(404);
    expect((await events(february.id, february.lineIds[1] ?? '', '', b.adminKey)).statusCode).toBe(
      404,
    );
  });
});
