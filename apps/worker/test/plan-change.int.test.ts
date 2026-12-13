import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { closePeriod } from '../src/close-period.ts';
import type { CloseOutcome } from '../src/close-period.ts';
import { createHarness, seedBilling, usage } from './support.ts';
import type { Billing, Harness } from './support.ts';

let h: Harness;
let acme: Billing;
let scaleVersionId: string;

// November on "Pro" (base 30, 0.5 per token above 10 free), changed to "Scale" (base 60, 1.0 per
// token, nothing free) at 16 Nov 00:00, exactly half of the 30-day period.
const START = '2026-11-01T00:00:00.000Z';
const CHANGE = '2026-11-16T00:00:00.000Z';
const END = '2026-12-01T00:00:00.000Z';

beforeAll(async () => {
  h = await createHarness();
  acme = await seedBilling(h.t, 'ACME', { startedAt: START, anchorDay: 1, firstPeriodEnd: END });
  const { rows } = await h.t.admin.query<{ id: string }>(
    `WITH p AS (INSERT INTO plans (tenant_id, code, name) VALUES ($1, 'scale', 'Scale') RETURNING id),
          v AS (INSERT INTO plan_versions (tenant_id, plan_id, version, base_fee)
                SELECT $1, p.id, 1, '60' FROM p RETURNING id)
     INSERT INTO charges (tenant_id, plan_version_id, metric_version_id, model, config, position)
     SELECT $1, v.id, c.metric_version_id, 'per_unit', '{"unitPrice":"1"}', 1
     FROM v, charges c WHERE c.id = $2
     RETURNING plan_version_id AS id`,
    [acme.tenantId, acme.chargeId],
  );
  scaleVersionId = rows[0]?.id ?? '';
  await usage(h.ch.client, acme, [
    { at: '2026-11-10T00:00:00Z', tokens: 40 }, // before the change: Pro
    { at: '2026-11-15T23:59:59.999Z', tokens: 2 }, // the last instant on Pro
    { at: CHANGE, tokens: 5 }, // the first instant on Scale
    { at: '2026-11-20T00:00:00Z', tokens: 20 },
  ]);
  // As POST /change-plan leaves it (ADR-029).
  await h.t.admin.query(
    `UPDATE subscriptions SET current_period_end = $2, next_plan_version_id = $3 WHERE id = $1`,
    [acme.subscriptionId, CHANGE, scaleVersionId],
  );
  h.setEndOffsets({ 0: 5n });
  await h.setWatermark(0, 5n);
});
afterAll(async () => {
  await h.close();
});

function closed(outcome: CloseOutcome) {
  if (outcome.kind !== 'closed') throw new Error(`expected closed, got ${JSON.stringify(outcome)}`);
  return outcome;
}

async function lines(invoiceId: string) {
  const { rows } = await h.t.admin.query<Record<string, unknown>>(
    `SELECT kind, description, quantity::text, amount_cents::text FROM invoice_lines
     WHERE invoice_id = $1 ORDER BY position`,
    [invoiceId],
  );
  return rows;
}

async function subscription() {
  const { rows } = await h.t.admin.query<Record<string, unknown>>(
    `SELECT plan_version_id, next_plan_version_id, current_period_start, current_period_end
     FROM subscriptions WHERE id = $1`,
    [acme.subscriptionId],
  );
  return rows[0];
}

describe('mid-period plan change (FR-SUB-06, ADR-029)', () => {
  it('invoices the period up to the change on the old plan, prorated by time', async () => {
    h.setNow('2026-11-17T00:01:00.000Z');
    const done = closed(
      await closePeriod(h.deps, {
        tenantId: acme.tenantId,
        subscriptionId: acme.subscriptionId,
        periodStart: START,
      }),
    );
    expect(done.totalCents).toBe(3100n);
    expect(await lines(done.invoiceId)).toEqual([
      // 30 × 15 / 30 days
      {
        kind: 'base_fee',
        description: 'Pro — base fee (prorated)',
        quantity: null,
        amount_cents: '1500',
      },
      // 42 tokens, 32 above the free 10, at 0.5
      {
        kind: 'usage',
        description: 'LLM tokens',
        quantity: '42.000000000000',
        amount_cents: '1600',
      },
    ]);
    const { rows } = await h.t.admin.query<{ plan_version_id: string }>(
      'SELECT plan_version_id FROM invoices WHERE id = $1',
      [done.invoiceId],
    );
    expect(rows[0]?.plan_version_id).not.toBe(scaleVersionId);
  });

  it('moves the subscription onto the new plan from the change to the next anchor', async () => {
    expect(await subscription()).toEqual({
      plan_version_id: scaleVersionId,
      next_plan_version_id: null,
      current_period_start: new Date(CHANGE),
      current_period_end: new Date(END),
    });
    const { rows } = await h.t.admin.query<{ action: string; after: unknown }>(
      `SELECT action, after FROM audit_log WHERE target_id = $1 AND action = 'subscription.plan_changed'`,
      [acme.subscriptionId],
    );
    expect(rows).toEqual([
      {
        action: 'subscription.plan_changed',
        after: { plan_code: 'scale', plan_version: 1, current_period_start: CHANGE },
      },
    ]);
  });

  it('invoices the rest of the period on the new plan, with the usage from the change on', async () => {
    h.setNow('2026-12-02T00:01:00.000Z');
    const done = closed(
      await closePeriod(h.deps, {
        tenantId: acme.tenantId,
        subscriptionId: acme.subscriptionId,
        periodStart: CHANGE,
      }),
    );
    expect(await lines(done.invoiceId)).toEqual([
      // 60 × 15 / 30 days
      {
        kind: 'base_fee',
        description: 'Scale — base fee (prorated)',
        quantity: null,
        amount_cents: '3000',
      },
      // 25 tokens at 1.0: each event billed once, on one side of the change
      {
        kind: 'usage',
        description: 'LLM tokens',
        quantity: '25.000000000000',
        amount_cents: '2500',
      },
    ]);
    expect(done.totalCents).toBe(5500n);
    expect(await subscription()).toMatchObject({
      plan_version_id: scaleVersionId,
      current_period_start: new Date(END),
      current_period_end: new Date('2027-01-01T00:00:00.000Z'),
    });
  });
});
