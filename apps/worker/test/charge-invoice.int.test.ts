import { paymentAttempts } from '@meterline/db';
import { TEST_CARDS } from '@meterline/stripe/testing';
import type { PaymentIntentView } from '@meterline/stripe';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { applyPaymentIntent, chargeInvoice } from '../src/payments.ts';
import { createHarness, finalizedInvoice, giveCard, seedBilling } from './support.ts';
import type { Billing, Harness } from './support.ts';

let h: Harness;
let acme: Billing;
let globex: Billing;
const NOW = '2026-12-12T10:00:00.000Z';
const DAY = 86_400_000;

beforeAll(async () => {
  h = await createHarness();
  const period = {
    startedAt: '2020-01-01T00:00:00Z',
    anchorDay: 1,
    firstPeriodEnd: '2020-02-01T00:00:00Z',
  };
  acme = await seedBilling(h.t, 'ACME', period);
  globex = await seedBilling(h.t, 'GLOBEX', period);
  h.setNow(NOW);
});
afterAll(async () => {
  await h.close();
});

const invoice = (billing: Billing, cents: number, creditedCents = 0) =>
  finalizedInvoice(h, billing, cents, creditedCents);
const useCard = (billing: Billing, card: string | null) => giveCard(h, billing, card);

const statusOf = async (invoiceId: string) => {
  const { rows } = await h.t.admin.query<{ status: string; paid_at: Date | null }>(
    'SELECT status, paid_at FROM invoices WHERE id = $1',
    [invoiceId],
  );
  return rows[0];
};

const attemptsOf = (billing: Billing, invoiceId: string) =>
  h.t.db.withTenantTx(billing.tenantId, (tx) => paymentAttempts(tx, billing.tenantId, invoiceId));

async function chargeJobs(invoiceId: string) {
  const { rows } = await h.t.admin.query<{
    payload: { attempt: number };
    run_at: Date;
    max_attempts: number;
  }>(
    `SELECT j.payload, j.run_at, j.max_attempts FROM graphile_worker._private_jobs j
      WHERE j.key = $1`,
    [`${acme.tenantId}:charge:${invoiceId}`],
  );
  return rows;
}

const messageTypes = async (invoiceId: string) => {
  const { rows } = await h.t.admin.query<{ type: string }>(
    `SELECT type FROM webhook_messages WHERE payload -> 'data' ->> 'id' = $1 ORDER BY id`,
    [invoiceId],
  );
  return rows.map((row) => row.type);
};

const charge = (invoiceId: string, attempt = 1, billing = acme) =>
  chargeInvoice(h.deps, { tenantId: billing.tenantId, invoiceId, attempt });

describe('charge_invoice (LLD 5 §A.2, FR-PAY-01..03)', () => {
  it('charges total minus credit notes off-session and marks the invoice paid', async () => {
    h.setNow(NOW);
    await useCard(acme, TEST_CARDS.visa);
    const id = await invoice(acme, 9200, 200);
    const outcome = await charge(id);
    expect(outcome).toMatchObject({ kind: 'applied', result: { kind: 'paid' } });

    const call = h.stripe.paymentCalls.at(-1);
    expect(call).toMatchObject({
      amount: 9000,
      currency: 'eur',
      paymentMethod: TEST_CARDS.visa,
      metadata: { invoice_id: id, tenant_id: acme.tenantId, attempt: '1' },
      idempotencyKey: `ml-pi-${id}-1`,
    });
    expect(await statusOf(id)).toEqual({ status: 'paid', paid_at: new Date(NOW) });
    const [attempt] = await attemptsOf(acme, id);
    expect(attempt).toMatchObject({ attemptNo: 1, status: 'succeeded', failureCode: null });
    expect(attempt?.stripePaymentIntentId).toMatch(/^pi_test_/);
    expect(await messageTypes(id)).toEqual(['invoice.paid']);

    // The job running again (a duplicate) does not charge twice.
    const calls = h.stripe.paymentCalls.length;
    expect(await charge(id)).toEqual({ kind: 'skipped', reason: 'not_payable' });
    expect(h.stripe.paymentCalls).toHaveLength(calls);
  });

  it('replays the same PaymentIntent when Stripe answered but the job did not hear it', async () => {
    await useCard(acme, TEST_CARDS.visa);
    const id = await invoice(acme, 1500);
    const lost = await h.stripe.createPaymentIntent({
      amount: 1500,
      currency: 'eur',
      customer: 'cus_any',
      paymentMethod: TEST_CARDS.visa,
      metadata: { invoice_id: id, tenant_id: acme.tenantId, attempt: '1' },
      idempotencyKey: `ml-pi-${id}-1`,
    });
    const before = h.stripe.paymentIntents.size;
    expect(await charge(id)).toMatchObject({ kind: 'applied', paymentIntentId: lost.id });
    expect(h.stripe.paymentIntents.size).toBe(before);
    expect((await statusOf(id))?.status).toBe('paid');
  });

  it('throws while Stripe is unavailable and leaves the attempt pending for the retry', async () => {
    await useCard(acme, TEST_CARDS.visa);
    const id = await invoice(acme, 1200);
    h.stripe.failNext(1);
    await expect(charge(id)).rejects.toThrow('simulated network error');
    expect(await attemptsOf(acme, id)).toMatchObject([{ status: 'pending' }]);
    expect((await statusOf(id))?.status).toBe('finalized');
    expect(await charge(id)).toMatchObject({ result: { kind: 'paid' } });
  });

  it('marks an invoice covered by credit notes paid without calling Stripe (ADR-023)', async () => {
    const id = await invoice(acme, 5000, 5000);
    const calls = h.stripe.paymentCalls.length;
    expect(await charge(id)).toEqual({ kind: 'covered' });
    expect(h.stripe.paymentCalls).toHaveLength(calls);
    expect((await statusOf(id))?.status).toBe('paid');
    expect(await attemptsOf(acme, id)).toMatchObject([
      { status: 'succeeded', note: 'covered by credit notes', stripePaymentIntentId: null },
    ]);
    expect(await messageTypes(id)).toEqual(['invoice.paid']);
  });

  it('skips a voided invoice', async () => {
    const id = await invoice(acme, 700);
    await h.t.admin.query(
      `UPDATE invoices SET status = 'voided', voided_at = now(), void_reason = 'test' WHERE id = $1`,
      [id],
    );
    expect(await charge(id)).toEqual({ kind: 'skipped', reason: 'not_payable' });
    expect(await attemptsOf(acme, id)).toEqual([]);
  });

  it("does not charge another tenant's invoice", async () => {
    const id = await invoice(acme, 800);
    expect(await charge(id, 1, globex)).toEqual({ kind: 'skipped', reason: 'unknown' });
    expect((await statusOf(id))?.status).toBe('finalized');
  });
});

describe('declines and retries (FR-PAY-04)', () => {
  it('retries at +1, +3 and +7 days after the first failure, then stops', async () => {
    h.setNow(NOW);
    await useCard(acme, TEST_CARDS.declined);
    const id = await invoice(acme, 4000);
    const first = await charge(id);
    expect(first).toMatchObject({
      kind: 'applied',
      result: { kind: 'failed', failureCode: 'card_declined' },
    });
    expect((await statusOf(id))?.status).toBe('payment_failed');
    const failedAt = Date.parse(NOW);
    expect(await chargeJobs(id)).toEqual([
      {
        payload: { tenantId: acme.tenantId, invoiceId: id, attempt: 2 },
        run_at: new Date(failedAt + DAY),
        max_attempts: 12,
      },
    ]);

    // Attempt 1's failure time is its updated_at; pin it so the schedule is exact.
    await h.t.admin.query(
      `UPDATE payment_attempts SET updated_at = $2 WHERE invoice_id = $1 AND attempt_no = 1`,
      [id, NOW],
    );
    for (const [attempt, nextDays] of [
      [2, 3],
      [3, 7],
    ] as const) {
      h.setNow(new Date(failedAt + (attempt === 2 ? 1 : 3) * DAY + 60_000).toISOString());
      await charge(id, attempt);
      const jobs = await chargeJobs(id);
      expect(jobs.map((j) => [j.payload.attempt, j.run_at])).toEqual([
        [attempt + 1, new Date(failedAt + nextDays * DAY)],
      ]);
    }
    h.setNow(new Date(failedAt + 7 * DAY + 60_000).toISOString());
    await charge(id, 4);
    // Only attempt 4's own job is left (the worker deletes it when it completes): no attempt 5.
    expect((await chargeJobs(id)).map((j) => j.payload.attempt)).toEqual([4]);
    expect((await statusOf(id))?.status).toBe('payment_failed');
    const attempts = await attemptsOf(acme, id);
    expect(attempts.map((a) => [a.attemptNo, a.status, a.failureCode])).toEqual([
      [1, 'failed', 'card_declined'],
      [2, 'failed', 'card_declined'],
      [3, 'failed', 'card_declined'],
      [4, 'failed', 'card_declined'],
    ]);
    expect(
      new Set(
        h.stripe.paymentCalls
          .filter((c) => c.metadata.invoice_id === id)
          .map((c) => c.idempotencyKey),
      ).size,
    ).toBe(4);
    expect(await messageTypes(id)).toEqual(Array(4).fill('invoice.payment_failed'));
  });

  it('collects on a retry after the card was replaced, and nothing more is queued', async () => {
    h.setNow(NOW);
    await useCard(acme, TEST_CARDS.declined);
    const id = await invoice(acme, 2500);
    await charge(id);
    await useCard(acme, TEST_CARDS.visa);
    h.setNow(new Date(Date.parse(NOW) + DAY).toISOString());
    expect(await charge(id, 2)).toMatchObject({ result: { kind: 'paid' } });
    expect(await chargeJobs(id)).toEqual([]);
    expect(await messageTypes(id)).toEqual(['invoice.payment_failed', 'invoice.paid']);
  });

  it('fails without a payment method, without calling Stripe, and schedules the retry', async () => {
    h.setNow(NOW);
    await useCard(acme, null);
    const id = await invoice(acme, 3000);
    const calls = h.stripe.paymentCalls.length;
    expect(await charge(id)).toEqual({
      kind: 'no_payment_method',
      nextAttemptAt: new Date(Date.parse(NOW) + DAY),
    });
    expect(h.stripe.paymentCalls).toHaveLength(calls);
    expect(await attemptsOf(acme, id)).toMatchObject([
      { status: 'failed', failureCode: 'no_payment_method' },
    ]);
    expect((await statusOf(id))?.status).toBe('payment_failed');
  });

  it('treats 3DS off-session as a failure, then takes the later success', async () => {
    h.setNow(NOW);
    await useCard(acme, TEST_CARDS.authenticationRequired);
    const id = await invoice(acme, 6100);
    const outcome = await charge(id);
    expect(outcome).toMatchObject({
      result: { kind: 'failed', failureCode: 'authentication_required' },
    });
    expect(await attemptsOf(acme, id)).toMatchObject([{ status: 'requires_action' }]);
    expect(await chargeJobs(id)).toHaveLength(1);

    // The customer completed 3DS; Stripe now reports success.
    const piId = outcome.kind === 'applied' ? outcome.paymentIntentId : '';
    h.stripe.setStatus(piId, 'succeeded');
    const pi = await h.stripe.retrievePaymentIntent(piId);
    expect(await applyPaymentIntent(h.deps, pi)).toEqual({ kind: 'paid' });
    expect((await statusOf(id))?.status).toBe('paid');
    expect(await chargeJobs(id)).toEqual([]);
  });
});

describe('apply(pi) is monotonic (LLD 5 §A.4, NFR-COR-04)', () => {
  it('waits on processing, ignores a stale failure after success, and repeats are no-ops', async () => {
    h.setNow(NOW);
    await useCard(acme, TEST_CARDS.processing);
    const id = await invoice(acme, 4400);
    const outcome = await charge(id);
    expect(outcome).toMatchObject({ result: { kind: 'pending' } });
    const piId = outcome.kind === 'applied' ? outcome.paymentIntentId : '';
    expect(await attemptsOf(acme, id)).toMatchObject([
      { status: 'pending', stripePaymentIntentId: piId },
    ]);

    const succeeded = { ...(await h.stripe.retrievePaymentIntent(piId)), status: 'succeeded' };
    const failed: PaymentIntentView = {
      ...succeeded,
      status: 'requires_payment_method',
      failureCode: 'card_declined',
    };
    expect(await applyPaymentIntent(h.deps, succeeded as PaymentIntentView)).toEqual({
      kind: 'paid',
    });
    expect(await applyPaymentIntent(h.deps, failed)).toEqual({
      kind: 'unchanged',
      status: 'succeeded',
    });
    expect(await applyPaymentIntent(h.deps, succeeded as PaymentIntentView)).toEqual({
      kind: 'unchanged',
      status: 'succeeded',
    });
    expect((await statusOf(id))?.status).toBe('paid');
    expect(await messageTypes(id)).toEqual(['invoice.paid']);
  });

  it('a failure arriving twice is applied once', async () => {
    h.setNow(NOW);
    await useCard(acme, TEST_CARDS.declined);
    const id = await invoice(acme, 1900);
    const outcome = await charge(id);
    const piId = outcome.kind === 'applied' ? outcome.paymentIntentId : '';
    const pi = await h.stripe.retrievePaymentIntent(piId);
    expect(await applyPaymentIntent(h.deps, pi)).toEqual({ kind: 'unchanged', status: 'failed' });
    expect(await messageTypes(id)).toEqual(['invoice.payment_failed']);
  });

  it('ignores PaymentIntents that are not ours or name another tenant', async () => {
    const id = await invoice(acme, 1000);
    const base: PaymentIntentView = {
      id: 'pi_foreign',
      status: 'succeeded',
      amount: 1000,
      currency: 'eur',
      customer: null,
      metadata: {},
      failureCode: null,
      created: 0,
    };
    expect(await applyPaymentIntent(h.deps, base)).toEqual({ kind: 'ignored', reason: 'not_ours' });
    expect(
      await applyPaymentIntent(h.deps, {
        ...base,
        metadata: { invoice_id: id, tenant_id: globex.tenantId, attempt: '1' },
      }),
    ).toEqual({ kind: 'ignored', reason: 'unknown_invoice' });
    expect((await statusOf(id))?.status).toBe('finalized');
  });
});
