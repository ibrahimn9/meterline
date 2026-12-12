import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { closePeriod } from '../src/close-period.ts';
import type { ClosePayload, CloseOutcome } from '../src/close-period.ts';
import { createHarness, seedBilling, usage } from './support.ts';
import type { Billing, Harness } from './support.ts';

let h: Harness;
let acme: Billing;

// Anchor 10, started mid-day: the first period [10 Nov 12:00, 10 Dec) is 29.5 of 30 days.
const P1 = '2026-11-10T12:00:00.000Z';
const P2 = '2026-12-10T00:00:00.000Z';
const P3 = '2027-01-10T00:00:00.000Z';
const P4 = '2027-02-10T00:00:00.000Z';
const P5 = '2027-03-10T00:00:00.000Z';

beforeAll(async () => {
  h = await createHarness();
  acme = await seedBilling(h.t, 'ACME', { startedAt: P1, anchorDay: 10, firstPeriodEnd: P2 });
  h.setEndOffsets({ 0: 10n, 1: 4n });
  await h.setWatermark(0, 10n);
  await h.setWatermark(1, 3n);
  await usage(h.ch.client, acme, [
    { at: '2026-11-10T11:59:59.999Z', tokens: 5 }, // before the start
    { at: '2026-11-11T08:00:00Z', tokens: 100 },
    { at: '2026-12-09T23:59:59.999Z', tokens: 20 },
    { at: '2026-12-10T00:00:00Z', tokens: 210 }, // the second period
  ]);
});
afterAll(async () => {
  await h.close();
});

function payload(periodStart: string, extra: Partial<ClosePayload> = {}): ClosePayload {
  return {
    tenantId: acme.tenantId,
    subscriptionId: acme.subscriptionId,
    periodStart,
    ...extra,
  };
}

function closed(outcome: CloseOutcome) {
  if (outcome.kind !== 'closed') throw new Error(`expected closed, got ${JSON.stringify(outcome)}`);
  return outcome;
}

async function invoice(id: string) {
  const { rows } = await h.t.admin.query<Record<string, unknown>>(
    `SELECT number, status, subtotal_cents::text, total_cents::text, period_start, period_end,
            finalized_at IS NOT NULL AS finalized, paid_at IS NOT NULL AS paid
     FROM invoices WHERE id = $1`,
    [id],
  );
  return rows[0];
}

async function lines(id: string) {
  const { rows } = await h.t.admin.query<Record<string, unknown>>(
    `SELECT kind, description, quantity::text, free_units::text, billable_quantity::text,
            amount_cents::text, breakdown, adjusts_period_start, adjusts_invoice_id
     FROM invoice_lines WHERE invoice_id = $1 ORDER BY position`,
    [id],
  );
  return rows;
}

async function subscription() {
  const { rows } = await h.t.admin.query<Record<string, unknown>>(
    `SELECT status, current_period_start, current_period_end, terminated_at
     FROM subscriptions WHERE id = $1`,
    [acme.subscriptionId],
  );
  return rows[0];
}

async function jobsFor(invoiceId: string) {
  const { rows } = await h.t.admin.query<{ task: string; key: string; payload: unknown }>(
    `SELECT t.identifier AS task, j.key, j.payload
     FROM graphile_worker._private_jobs j JOIN graphile_worker._private_tasks t ON t.id = j.task_id
     WHERE j.key LIKE '%' || $1 ORDER BY j.id`,
    [invoiceId],
  );
  return rows;
}

async function messagesFor(objectId: string) {
  const { rows } = await h.t.admin.query<{ type: string; payload: string }>(
    `SELECT type, payload::text AS payload FROM webhook_messages
     WHERE payload -> 'data' ->> 'id' = $1 ORDER BY id`,
    [objectId],
  );
  return rows.map((row) => ({
    type: row.type,
    payload: JSON.parse(row.payload) as unknown,
    text: row.payload,
  }));
}

describe('the offset barrier (LLD 3 §4)', () => {
  it('waits until 10 s after the grace window', async () => {
    h.setNow('2026-12-11T00:00:09.999Z');
    expect(await closePeriod(h.deps, payload(P1))).toEqual({
      kind: 'wait',
      runAt: new Date('2026-12-11T00:00:10.000Z'),
      payload: payload(P1),
      behind: [],
    });
  });

  it('reads the end offsets once and waits for the sink to pass them', async () => {
    h.setNow('2026-12-11T00:00:10.000Z');
    const outcome = await closePeriod(h.deps, payload(P1));
    expect(outcome).toEqual({
      kind: 'wait',
      runAt: new Date('2026-12-11T00:01:10.000Z'),
      payload: payload(P1, {
        barrier: { 0: '10', 1: '4' },
        barrierReadAt: '2026-12-11T00:00:10.000Z',
      }),
      behind: [1],
    });
    if (outcome.kind !== 'wait') return;
    // Later appends do not move the barrier: the targets travel in the payload.
    h.setEndOffsets({ 0: 99n, 1: 99n });
    await h.setWatermark(1, 4n);
    h.setNow('2026-12-11T00:01:10.000Z');
    const done = closed(await closePeriod(h.deps, outcome.payload));
    expect(done).toMatchObject({ number: 'ACME-2026-000001', totalCents: 8450n });
    h.setEndOffsets({ 0: 10n, 1: 4n });
  });
});

describe('close_period (LLD 4 §4.2)', () => {
  let first: string;
  let second: string;
  let third: string;

  it('invoices the first, partial period and rolls the subscription forward', async () => {
    const { rows } = await h.t.admin.query<{ id: string }>(
      'SELECT id FROM invoices WHERE subscription_id = $1 AND period_start = $2',
      [acme.subscriptionId, P1],
    );
    first = rows[0]?.id ?? '';
    expect(await invoice(first)).toEqual({
      number: 'ACME-2026-000001',
      status: 'finalized',
      subtotal_cents: '8450',
      total_cents: '8450',
      period_start: new Date(P1),
      period_end: new Date(P2),
      finalized: true,
      paid: false,
    });
    expect(await lines(first)).toEqual([
      {
        kind: 'base_fee',
        description: 'Pro — base fee (prorated)',
        quantity: null,
        free_units: null,
        billable_quantity: null,
        amount_cents: '2950',
        breakdown: [],
        adjusts_period_start: null,
        adjusts_invoice_id: null,
      },
      {
        kind: 'usage',
        description: 'LLM tokens',
        quantity: '120.000000000000',
        free_units: '10.000000000000',
        billable_quantity: '110.000000000000',
        amount_cents: '5500',
        // Per-unit pricing has no tiers to show (LLD 4 §2.2).
        breakdown: [],
        adjusts_period_start: null,
        adjusts_invoice_id: null,
      },
    ]);
    expect(await subscription()).toEqual({
      status: 'active',
      current_period_start: new Date(P2),
      current_period_end: new Date(P3),
      terminated_at: null,
    });
  });

  it('writes the webhooks and queues the charge in the same transaction (ADR-007, ADR-022)', async () => {
    const jobs = await jobsFor(first);
    expect(jobs.map((j) => [j.task, j.key])).toEqual([
      ['charge_invoice', `${acme.tenantId}:charge:${first}`],
    ]);
    const messages = await messagesFor(first);
    expect(messages.map((m) => m.type)).toEqual(['invoice.created', 'invoice.finalized']);
    // Cents are an exact JSON integer in the stored body (LLD 5 §B.2).
    expect(messages[1]?.text).toContain('"total_cents": 8450');
    expect(messages[1]?.payload).toEqual({
      type: 'invoice.finalized',
      timestamp: '2026-12-11T00:01:10.000Z',
      data: {
        id: first,
        object: 'invoice',
        number: 'ACME-2026-000001',
        customer_external_id: 'acme-prod',
        status: 'finalized',
        total_cents: 8450,
        currency: 'EUR',
        period_start: P1,
        period_end: P2,
      },
    });
    expect(jobs[0]?.payload).toEqual({ tenantId: acme.tenantId, invoiceId: first, attempt: 1 });
  });

  it('records a snapshot, an audit entry, and drops the acceptance cache', async () => {
    const snapshots = await h.t.admin.query(
      `SELECT period_start, seq, billed_quantity::text FROM usage_snapshots
       WHERE subscription_id = $1`,
      [acme.subscriptionId],
    );
    expect(snapshots.rows).toEqual([
      { period_start: new Date(P1), seq: 1, billed_quantity: '120.000000000000' },
    ]);
    const audit = await h.t.admin.query(
      `SELECT actor_type, actor_id, action FROM audit_log WHERE target_id = $1`,
      [first],
    );
    expect(audit.rows).toEqual([
      { actor_type: 'system', actor_id: 'worker', action: 'invoice.finalized' },
    ]);
    expect(h.invalidated).toEqual([`${acme.tenantId}:acme-prod`]);
  });

  it('is idempotent: a rerun of a closed period does nothing', async () => {
    expect(await closePeriod(h.deps, payload(P1))).toEqual({
      kind: 'already_closed',
      invoiceId: first,
    });
  });

  it('adds late usage of the previous period as an adjustment, priced as a difference (BR-53)', async () => {
    await usage(h.ch.client, acme, [{ at: '2026-11-20T00:00:00Z', tokens: 30 }]);
    h.setNow('2027-01-11T00:00:10.000Z');
    // Two runs at once: the advisory lock lets only one insert (LLD 4 §4.2).
    const outcomes = await Promise.all([
      closePeriod(h.deps, payload(P2)),
      closePeriod(h.deps, payload(P2)),
    ]);
    const kinds = outcomes.map((o) => o.kind).sort();
    expect(kinds).toEqual(['already_closed', 'closed']);
    const done = closed(outcomes.find((o) => o.kind === 'closed') ?? outcomes[0]);
    second = done.invoiceId;
    expect(done).toMatchObject({ number: 'ACME-2027-000001', totalCents: 14500n });
    expect(
      (await lines(second)).map((l) => [l.kind, l.description, l.quantity, l.amount_cents]),
    ).toEqual([
      ['base_fee', 'Pro — base fee', null, '3000'],
      ['usage', 'LLM tokens', '210.000000000000', '10000'],
      ['adjustment', 'Late usage for 10 Nov – 10 Dec (LLM tokens)', '30.000000000000', '1500'],
    ]);
    const adjustment = (await lines(second))[2];
    expect(adjustment).toMatchObject({
      adjusts_period_start: new Date(P1),
      adjusts_invoice_id: first,
      breakdown: [
        { basis: 'billed', quantity: '120', amount_exact: '55' },
        { basis: 'current', quantity: '150', amount_exact: '70' },
      ],
    });
    const snapshots = await h.t.admin.query(
      `SELECT period_start, seq, billed_quantity::text FROM usage_snapshots
       WHERE subscription_id = $1 ORDER BY period_start, seq`,
      [acme.subscriptionId],
    );
    expect(snapshots.rows).toEqual([
      { period_start: new Date(P1), seq: 1, billed_quantity: '120.000000000000' },
      { period_start: new Date(P1), seq: 2, billed_quantity: '150.000000000000' },
      { period_start: new Date(P2), seq: 1, billed_quantity: '210.000000000000' },
    ]);
  });

  it('pays a negative invoice at once and keeps the remainder (BR-57)', async () => {
    // A correction in the second period: billed 210, now 10 → 0 billable.
    await usage(h.ch.client, acme, [{ at: '2026-12-20T00:00:00Z', tokens: -200 }]);
    h.setNow('2027-02-11T00:00:10.000Z');
    const done = closed(await closePeriod(h.deps, payload(P3)));
    third = done.invoiceId;
    expect(done).toMatchObject({ number: 'ACME-2027-000002', totalCents: 0n });
    expect(await invoice(third)).toMatchObject({
      status: 'paid',
      subtotal_cents: '-7000',
      total_cents: '0',
      paid: true,
    });
    expect((await lines(third)).map((l) => [l.kind, l.quantity, l.amount_cents])).toEqual([
      ['base_fee', null, '3000'],
      ['usage', '0.000000000000', '0'],
      ['adjustment', '-200.000000000000', '-10000'],
    ]);
    expect(await jobsFor(third)).toEqual([]);
    expect((await messagesFor(third)).map((m) => m.type)).toEqual([
      'invoice.created',
      'invoice.finalized',
      'invoice.paid',
    ]);
  });

  it('carries the credit to the next invoice and ends a terminating subscription', async () => {
    await h.t.admin.query(
      `UPDATE subscriptions SET status = 'terminating', terminate_at = $2 WHERE id = $1`,
      [acme.subscriptionId, P5],
    );
    await usage(h.ch.client, acme, [{ at: '2027-02-15T00:00:00Z', tokens: 210 }]);
    h.setNow('2027-03-11T00:00:10.000Z');
    const done = closed(await closePeriod(h.deps, payload(P4)));
    expect(done).toMatchObject({ number: 'ACME-2027-000003', totalCents: 6000n });
    expect(
      (await lines(done.invoiceId)).map((l) => [
        l.kind,
        l.description,
        l.amount_cents,
        l.adjusts_invoice_id,
      ]),
    ).toEqual([
      ['base_fee', 'Pro — base fee', '3000', null],
      ['usage', 'LLM tokens', '10000', null],
      ['adjustment', 'Credit carried from ACME-2027-000002', '-7000', third],
    ]);
    expect(await subscription()).toEqual({
      status: 'terminated',
      current_period_start: new Date(P4),
      current_period_end: new Date(P5),
      terminated_at: new Date(P5),
    });
    const audit = await h.t.admin.query(`SELECT action FROM audit_log WHERE target_id = $1`, [
      acme.subscriptionId,
    ]);
    expect(audit.rows).toEqual([{ action: 'subscription.terminated' }]);
    const messages = await messagesFor(acme.subscriptionId);
    expect(messages.map((m) => m.type)).toEqual(['subscription.terminated']);
    expect(messages[0]?.payload).toMatchObject({
      data: { object: 'subscription', status: 'terminated', terminated_at: P5 },
    });
  });

  it('skips a payload for a period that is not current', async () => {
    expect(await closePeriod(h.deps, payload('2027-05-10T00:00:00.000Z'))).toEqual({
      kind: 'skipped',
      reason: 'the period is not the subscription’s current period',
    });
    expect(second).not.toBe('');
  });
});

describe('close-period-now (FR-SUB-07)', () => {
  it('closes a period cut short with grace 0, prorating the base fee', async () => {
    const globex = await seedBilling(h.t, 'GLOBEX', {
      startedAt: '2026-12-01T00:00:00Z',
      anchorDay: 1,
      firstPeriodEnd: '2027-01-01T00:00:00Z',
    });
    // As the api does: the period now ends at the request instant.
    await h.t.admin.query('UPDATE subscriptions SET current_period_end = $2 WHERE id = $1', [
      globex.subscriptionId,
      '2026-12-15T12:00:00Z',
    ]);
    const now: ClosePayload = {
      tenantId: globex.tenantId,
      subscriptionId: globex.subscriptionId,
      periodStart: '2026-12-01T00:00:00.000Z',
      graceHours: 0,
    };
    h.setNow('2026-12-15T12:00:10.000Z');
    const done = closed(await closePeriod(h.deps, now));
    // 30 × 14.5 / 31 = 14.0322… → 14.03
    expect(done).toMatchObject({ number: 'GLOBEX-2026-000001', totalCents: 1403n });
    const { rows } = await h.t.admin.query(
      `SELECT status, current_period_start, current_period_end FROM subscriptions WHERE id = $1`,
      [globex.subscriptionId],
    );
    expect(rows[0]).toEqual({
      status: 'active',
      current_period_start: new Date('2026-12-15T12:00:00Z'),
      current_period_end: new Date('2027-01-01T00:00:00Z'),
    });
  });
});
