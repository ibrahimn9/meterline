import { countJobsByState, enqueueCharge } from '@meterline/db';
import { Registry } from '@meterline/observability';
import { TEST_CARDS } from '@meterline/stripe/testing';
import type { Runner } from 'graphile-worker';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createWorkerMetrics } from '../src/metrics.ts';
import { startWorker } from '../src/runner.ts';
import { schedulePeriodCloses } from '../src/tasks.ts';
import { createHarness, finalizedInvoice, giveCard, seedBilling, usage } from './support.ts';
import type { Billing, Harness } from './support.ts';

let h: Harness;
let initech: Billing;
let runner: Runner;
const registry = new Registry();

beforeAll(async () => {
  h = await createHarness();
  initech = await seedBilling(h.t, 'INITECH', {
    startedAt: '2026-11-01T00:00:00Z',
    anchorDay: 1,
    firstPeriodEnd: '2026-12-01T00:00:00Z',
  });
  await usage(h.ch.client, initech, [{ at: '2026-11-05T00:00:00Z', tokens: 50 }]);
  h.setEndOffsets({ 0: 3n });
  await h.setWatermark(0, 3n);
  const metrics = createWorkerMetrics(
    registry,
    () => h.t.db.withSystemTx((tx) => countJobsByState(tx)),
    (error) => {
      throw error;
    },
  );
  runner = await startWorker(
    { ...h.deps, db: h.t.db, metrics },
    { systemUrl: h.t.systemUrl, crontab: '', pollIntervalMs: 200 },
  );
});
afterAll(async () => {
  await runner.stop();
  await h.close();
});

async function invoices(): Promise<{ number: string; total_cents: string }[]> {
  const { rows } = await h.t.admin.query<{ number: string; total_cents: string }>(
    `SELECT number, total_cents::text FROM invoices WHERE subscription_id = $1`,
    [initech.subscriptionId],
  );
  return rows;
}

describe('the worker process (ADR-007, LLD 4 §4.1)', () => {
  it('schedules due closes as meterline_system and runs them to an invoice', async () => {
    const now = new Date('2026-12-02T00:00:10Z');
    h.setNow(now.toISOString());
    expect(await schedulePeriodCloses(h.t.db, now)).toEqual({ activated: 0, queued: 1 });
    // The key deduplicates a second scheduler run.
    expect(await schedulePeriodCloses(h.t.db, now)).toEqual({ activated: 0, queued: 1 });

    const deadline = Date.now() + 15_000;
    while ((await invoices()).length === 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    // 30 base + (50 − 10 free) × 0.5 = 50.00
    expect(await invoices()).toEqual([{ number: 'INITECH-2026-000001', total_cents: '5000' }]);
    const { rows } = await h.t.admin.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM graphile_worker._private_jobs j
       JOIN graphile_worker._private_tasks t ON t.id = j.task_id
       WHERE t.identifier = 'close_period'`,
    );
    expect(rows[0]?.n).toBe(0);

    // NFR-OBS-01: the close and its job run are counted; it passed the barrier at once.
    const text = await registry.metrics();
    expect(text).toContain('worker_period_closes_total{outcome="closed"} 1');
    expect(text).toContain('worker_close_barrier_wait_seconds_count 1');
    expect(text).toContain('worker_close_barrier_wait_seconds_sum 0');
    expect(text).toMatch(
      /^worker_job_duration_seconds_count\{task="close_period",outcome="completed"\} 1$/m,
    );
  });

  it('activates a subscription whose start arrived, with its webhook (BR-40, ADR-022)', async () => {
    const { rows } = await h.t.admin.query<{ id: string }>(
      `WITH c AS (INSERT INTO customers (tenant_id, external_id, name)
                  VALUES ($1, 'starts-later', 'Starts later') RETURNING id)
       INSERT INTO subscriptions (tenant_id, customer_id, plan_version_id, status, started_at,
                                  anchor_day, current_period_start, current_period_end)
       SELECT $1, c.id, (SELECT plan_version_id FROM subscriptions WHERE id = $2), 'pending', '2027-02-10T12:00:00Z', 10, '2027-02-10T12:00:00Z',
              '2027-03-10' FROM c RETURNING id`,
      [initech.tenantId, initech.subscriptionId],
    );
    const id = rows[0]?.id ?? '';
    const early = new Date('2027-02-10T11:59:59Z');
    expect((await schedulePeriodCloses(h.t.db, early)).activated).toBe(0);
    const at = new Date('2027-02-10T12:00:00Z');
    expect((await schedulePeriodCloses(h.t.db, at)).activated).toBe(1);
    expect((await schedulePeriodCloses(h.t.db, at)).activated).toBe(0);
    const state = await h.t.admin.query<{ status: string; type: string | null }>(
      `SELECT s.status, m.type FROM subscriptions s
       LEFT JOIN webhook_messages m ON m.payload -> 'data' ->> 'id' = s.id::text
       WHERE s.id = $1`,
      [id],
    );
    expect(state.rows).toEqual([{ status: 'active', type: 'subscription.started' }]);
  });
});

/** Polls `read` until `done` accepts its value or 15 s pass; returns the last value. */
async function until<T>(read: () => Promise<T>, done: (value: T) => boolean): Promise<T> {
  const deadline = Date.now() + 15_000;
  let value = await read();
  while (!done(value) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    value = await read();
  }
  return value;
}

describe('payments through the running worker (LLD 5 Part A)', () => {
  const attempts = async (invoiceId: string) => {
    const { rows } = await h.t.admin.query<{ attempt_no: number; failure_code: string | null }>(
      `SELECT attempt_no, failure_code FROM payment_attempts WHERE invoice_id = $1
        ORDER BY attempt_no`,
      [invoiceId],
    );
    return rows;
  };

  it("runs the close's charge and its retries to the end when no card is on file", async () => {
    const { rows } = await h.t.admin.query<{ id: string }>(
      'SELECT id FROM invoices WHERE subscription_id = $1',
      [initech.subscriptionId],
    );
    const id = rows[0]?.id ?? '';
    // The clock says 2026-12-02, so every retry is already due and runs at once.
    const settled = await until(
      () => attempts(id),
      (list) => list.length === 4,
    );
    expect(settled).toEqual(
      [1, 2, 3, 4].map((n) => ({ attempt_no: n, failure_code: 'no_payment_method' })),
    );
    // The 4th attempt's row commits just before its job records the metric.
    const charged = 'worker_charge_attempts_total{outcome="no_payment_method"} 4';
    expect(
      await until(
        () => registry.metrics(),
        (text) => text.includes(charged),
      ),
    ).toContain(charged);
    const status = await h.t.admin.query<{ status: string }>(
      'SELECT status FROM invoices WHERE id = $1',
      [id],
    );
    expect(status.rows[0]?.status).toBe('payment_failed');
  });

  it('saves a card from a received Stripe event, then collects a queued charge', async () => {
    h.setNow(new Date().toISOString());
    await giveCard(h, initech, null);
    const { rows } = await h.t.admin.query<{ stripe_customer_id: string }>(
      'SELECT stripe_customer_id FROM customers WHERE id = $1',
      [initech.customerId],
    );
    const session = await h.stripe.createSetupSession({
      customer: rows[0]?.stripe_customer_id ?? '',
      successUrl: 'https://app.example/ok',
      cancelUrl: 'https://app.example/cancel',
      metadata: { meterline_customer_id: initech.customerId, tenant_id: initech.tenantId },
    });
    h.stripe.completeSetup(session.id, TEST_CARDS.visa);
    await h.t.db.recordStripeEvent({
      id: 'evt_worker_setup',
      type: 'checkout.session.completed',
      objectId: session.id,
      payload: '{}',
    });
    const card = await until(
      async () =>
        (
          await h.t.admin.query<{ default_payment_method: string | null }>(
            'SELECT default_payment_method FROM customers WHERE id = $1',
            [initech.customerId],
          )
        ).rows[0]?.default_payment_method,
      (value) => value === TEST_CARDS.visa,
    );
    expect(card).toBe(TEST_CARDS.visa);

    const invoiceId = await finalizedInvoice(h, initech, 4321);
    await h.t.db.withTenantTx(initech.tenantId, (tx) =>
      enqueueCharge(tx, initech.tenantId, invoiceId, 1),
    );
    const status = await until(
      async () =>
        (
          await h.t.admin.query<{ status: string }>('SELECT status FROM invoices WHERE id = $1', [
            invoiceId,
          ])
        ).rows[0]?.status,
      (value) => value === 'paid',
    );
    expect(status).toBe('paid');
    expect(h.stripe.paymentCalls.at(-1)).toMatchObject({
      amount: 4321,
      idempotencyKey: `ml-pi-${invoiceId}-1`,
    });
  });
});
