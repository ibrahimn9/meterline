import { TEST_CARDS } from '@meterline/stripe/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { chargeInvoice } from '../src/payments.ts';
import { processStripeEvent, reconcilePayments } from '../src/stripe-events.ts';
import { createHarness, finalizedInvoice, giveCard, seedBilling } from './support.ts';
import type { Billing, Harness } from './support.ts';

let h: Harness;
let acme: Billing;
let globex: Billing;
let seq = 0;
const NOW = '2026-12-12T10:00:00.000Z';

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

/** Stores an event as the webhook route does (record_stripe_event, ADR-023); returns its id. */
async function received(type: string, objectId: string): Promise<string> {
  seq += 1;
  const id = `evt_test_${String(seq)}`;
  const payload = JSON.stringify({ id, type, data: { object: { id: objectId } } });
  expect(await h.t.db.recordStripeEvent({ id, type, objectId, payload })).toBe(true);
  return id;
}

const processEvent = (eventId: string) => processStripeEvent(h.deps, { eventId });

async function processedAt(eventId: string): Promise<Date | null> {
  const { rows } = await h.t.admin.query<{ processed_at: Date | null }>(
    'SELECT processed_at FROM stripe_event_inbox WHERE stripe_event_id = $1',
    [eventId],
  );
  return rows[0]?.processed_at ?? null;
}

async function customer(billing: Billing) {
  const { rows } = await h.t.admin.query<{
    stripe_customer_id: string | null;
    default_payment_method: string | null;
  }>('SELECT stripe_customer_id, default_payment_method FROM customers WHERE id = $1', [
    billing.customerId,
  ]);
  return rows[0];
}

const statusOf = async (invoiceId: string) => {
  const { rows } = await h.t.admin.query<{ status: string }>(
    'SELECT status FROM invoices WHERE id = $1',
    [invoiceId],
  );
  return rows[0]?.status;
};

/** The setup page as the api creates it (LLD 5 §A.1), for `billing`'s Stripe customer. */
async function setupSession(billing: Billing, metadataOf: Billing = billing) {
  const stripeId = (await customer(billing))?.stripe_customer_id ?? '';
  return h.stripe.createSetupSession({
    customer: stripeId,
    successUrl: 'https://app.example/ok',
    cancelUrl: 'https://app.example/cancel',
    metadata: { meterline_customer_id: metadataOf.customerId, tenant_id: metadataOf.tenantId },
  });
}

describe('process_stripe_event: setup (LLD 5 §A.1, §A.4)', () => {
  it('saves the card from checkout.session.completed, once', async () => {
    await giveCard(h, acme, null);
    const session = await setupSession(acme);
    h.stripe.completeSetup(session.id, TEST_CARDS.visa);
    const eventId = await received('checkout.session.completed', session.id);
    expect(await processEvent(eventId)).toEqual({
      kind: 'setup',
      result: { kind: 'saved', tenantId: acme.tenantId, customerId: acme.customerId },
    });
    expect((await customer(acme))?.default_payment_method).toBe(TEST_CARDS.visa);
    expect(await processedAt(eventId)).toEqual(new Date(NOW));
    expect(await processEvent(eventId)).toEqual({ kind: 'skipped', reason: 'already_processed' });
  });

  it('saves from setup_intent.succeeded too', async () => {
    await giveCard(h, acme, null);
    const session = await setupSession(acme);
    const setupIntent = h.stripe.completeSetup(session.id, TEST_CARDS.declined);
    await processEvent(await received('setup_intent.succeeded', setupIntent));
    expect((await customer(acme))?.default_payment_method).toBe(TEST_CARDS.declined);
  });

  it("never puts a card on a customer other than the Stripe customer's own", async () => {
    await giveCard(h, acme, null);
    await giveCard(h, globex, TEST_CARDS.visa);
    // Acme's Stripe customer, with metadata naming Globex's customer.
    const session = await setupSession(acme, globex);
    const setupIntent = h.stripe.completeSetup(session.id, TEST_CARDS.declined);
    expect(await processEvent(await received('setup_intent.succeeded', setupIntent))).toEqual({
      kind: 'setup',
      result: { kind: 'ignored', reason: 'other_customer' },
    });
    expect((await customer(globex))?.default_payment_method).toBe(TEST_CARDS.visa);
  });
});

describe('process_stripe_event: payments (fetch, don’t trust)', () => {
  it('applies what Stripe says now, whatever order the events came in', async () => {
    await giveCard(h, acme, TEST_CARDS.processing);
    const id = await finalizedInvoice(h, acme, 3300);
    const charged = await chargeInvoice(h.deps, {
      tenantId: acme.tenantId,
      invoiceId: id,
      attempt: 1,
    });
    const piId = charged.kind === 'applied' ? charged.paymentIntentId : '';
    h.stripe.setStatus(piId, 'succeeded');

    // payment_failed arrives after succeeded; both fetch the PaymentIntent, which succeeded.
    const succeeded = await received('payment_intent.succeeded', piId);
    const failed = await received('payment_intent.payment_failed', piId);
    expect(await processEvent(succeeded)).toEqual({ kind: 'payment', result: { kind: 'paid' } });
    expect(await processEvent(failed)).toEqual({
      kind: 'payment',
      result: { kind: 'unchanged', status: 'succeeded' },
    });
    expect(await statusOf(id)).toBe('paid');
  });

  it('throws while Stripe is unavailable and leaves the event open for the retry', async () => {
    await giveCard(h, acme, TEST_CARDS.processing);
    const id = await finalizedInvoice(h, acme, 1100);
    const charged = await chargeInvoice(h.deps, {
      tenantId: acme.tenantId,
      invoiceId: id,
      attempt: 1,
    });
    const piId = charged.kind === 'applied' ? charged.paymentIntentId : '';
    h.stripe.setStatus(piId, 'succeeded');
    const eventId = await received('payment_intent.succeeded', piId);
    h.stripe.failNext(1);
    await expect(processEvent(eventId)).rejects.toThrow('simulated network error');
    expect(await processedAt(eventId)).toBeNull();
    expect(await processEvent(eventId)).toMatchObject({ result: { kind: 'paid' } });
  });

  it('closes an event whose object Stripe does not have, and one of an unhandled type', async () => {
    const missing = await received('payment_intent.succeeded', 'pi_does_not_exist');
    expect(await processEvent(missing)).toMatchObject({ kind: 'unprocessable' });
    expect(await processedAt(missing)).not.toBeNull();

    const other = await received('customer.updated', 'cus_x');
    expect(await processEvent(other)).toEqual({ kind: 'skipped', reason: 'unhandled_type' });
    expect(await processedAt(other)).not.toBeNull();
    expect(await processEvent('evt_never_received')).toEqual({
      kind: 'skipped',
      reason: 'unknown',
    });
  });
});

describe('reconcile_payments (LLD 5 §A.5)', () => {
  it('repairs a missed webhook once, and only inside the 2-day window', async () => {
    await giveCard(h, globex, TEST_CARDS.processing);
    const nowS = Date.parse(NOW) / 1000;

    // Created 3 days ago: outside the window even though its webhook was missed too.
    h.stripe.setNow(nowS - 3 * 86_400);
    const old = await finalizedInvoice(h, globex, 900);
    const oldCharge = await chargeInvoice(h.deps, {
      tenantId: globex.tenantId,
      invoiceId: old,
      attempt: 1,
    });
    h.stripe.setNow(nowS - 3600);
    const recent = await finalizedInvoice(h, globex, 1700);
    const recentCharge = await chargeInvoice(h.deps, {
      tenantId: globex.tenantId,
      invoiceId: recent,
      attempt: 1,
    });
    for (const outcome of [oldCharge, recentCharge]) {
      if (outcome.kind === 'applied') h.stripe.setStatus(outcome.paymentIntentId, 'succeeded');
    }

    const first = await reconcilePayments(h.deps);
    expect(first.repaired).toEqual([
      {
        paymentIntentId: recentCharge.kind === 'applied' ? recentCharge.paymentIntentId : '',
        result: { kind: 'paid' },
      },
    ]);
    expect(await statusOf(recent)).toBe('paid');
    expect(await statusOf(old)).toBe('finalized');

    const second = await reconcilePayments(h.deps);
    expect(second.repaired).toEqual([]);
    expect(second.seen).toBe(first.seen);
  });
});
