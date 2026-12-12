import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  claimPaymentAttempt,
  markInvoicePaymentFailed,
  markStripeEventProcessed,
  paymentAttempts,
  paymentCustomer,
  recordManualPayment,
  setDefaultPaymentMethod,
  setStripeCustomerId,
  stripeEvent,
  updatePaymentAttempt,
} from '../src/index.ts';
import { seedTenant } from './seed.ts';
import type { SeededTenant } from './seed.ts';
import { createTestDatabase, expectPgError } from './support.ts';
import type { TestDatabase } from './support.ts';

let t: TestDatabase;
let a: SeededTenant;

beforeAll(async () => {
  t = await createTestDatabase();
  a = await seedTenant(t.admin, 'ACME');
});
afterAll(async () => {
  await t.drop();
});

describe('the Stripe event inbox (LLD 5 §A.3, ADR-023)', () => {
  const event = {
    id: 'evt_test_inbox_1',
    type: 'payment_intent.succeeded',
    objectId: 'pi_test_1',
    payload: '{"id":"evt_test_inbox_1","object":"event"}',
  };

  it('records an event once and queues its processing in the same transaction', async () => {
    expect(await t.db.recordStripeEvent(event)).toBe(true);
    expect(await t.db.recordStripeEvent(event)).toBe(false);
    const { rows } = await t.admin.query<{ key: string; payload: unknown }>(
      `SELECT j.key, j.payload FROM graphile_worker._private_jobs j
         JOIN graphile_worker._private_tasks k ON k.id = j.task_id
        WHERE k.identifier = 'process_stripe_event'`,
    );
    expect(rows).toEqual([{ key: 'se:evt_test_inbox_1', payload: { eventId: event.id } }]);
  });

  it('is read and closed by the worker role only', async () => {
    const read = () => t.db.withSystemTx((tx) => stripeEvent(tx, event.id));
    expect(await read()).toEqual({
      type: 'payment_intent.succeeded',
      objectId: 'pi_test_1',
      processedAt: null,
    });
    const at = new Date('2026-12-12T10:00:00Z');
    await t.db.withSystemTx((tx) => markStripeEventProcessed(tx, event.id, at));
    await t.db.withSystemTx((tx) => markStripeEventProcessed(tx, event.id, new Date()));
    expect((await read())?.processedAt).toEqual(at);
    expect(await t.db.withSystemTx((tx) => stripeEvent(tx, 'evt_unknown'))).toBeNull();
    await expectPgError(
      t.db.withTenantTx(a.tenantId, (tx) => tx.query('SELECT * FROM stripe_event_inbox')),
      '42501',
      /permission denied/,
    );
  });
});

describe('payment attempts and Stripe ids (LLD 1 §3.7)', () => {
  it('claims an attempt once, whoever asks first', async () => {
    const [first, again] = await t.db.withTenantTx(a.tenantId, async (tx) => [
      await claimPaymentAttempt(tx, a.tenantId, a.finalizedInvoiceId, 2),
      await claimPaymentAttempt(tx, a.tenantId, a.finalizedInvoiceId, 2),
    ]);
    expect(again.id).toBe(first.id);
    expect(first).toMatchObject({ attemptNo: 2, status: 'pending', manual: false });
    await t.db.withTenantTx(a.tenantId, (tx) =>
      updatePaymentAttempt(
        tx,
        a.tenantId,
        first.id,
        {
          status: 'failed',
          failureCode: 'card_declined',
          paymentIntentId: 'pi_test_42',
        },
        new Date('2026-12-12T09:00:00Z'),
      ),
    );
    await t.db.withTenantTx(a.tenantId, (tx) =>
      recordManualPayment(tx, a.tenantId, a.finalizedInvoiceId, 'Bank transfer'),
    );
    const list = await t.db.withTenantTx(a.tenantId, (tx) =>
      paymentAttempts(tx, a.tenantId, a.finalizedInvoiceId),
    );
    // The seed's attempt 1, the failed attempt 2, then the manual payment.
    expect(list.map((p) => [p.attemptNo, p.status, p.failureCode, p.manual, p.note])).toEqual([
      [1, 'pending', null, false, null],
      [2, 'failed', 'card_declined', false, null],
      [3, 'succeeded', null, true, 'Bank transfer'],
    ]);
    expect(list[1]?.stripePaymentIntentId).toBe('pi_test_42');
    expect(list[1]?.updatedAt).toEqual(new Date('2026-12-12T09:00:00Z'));
  });

  it('sets the Stripe customer once and the card only on that Stripe customer', async () => {
    await t.db.withTenantTx(a.tenantId, async (tx) => {
      expect(await setStripeCustomerId(tx, a.tenantId, a.customerId, 'cus_test_1')).toBe(
        'cus_test_1',
      );
      expect(await setStripeCustomerId(tx, a.tenantId, a.customerId, 'cus_test_2')).toBe(
        'cus_test_1',
      );
      expect(
        await setDefaultPaymentMethod(tx, a.tenantId, a.customerId, 'cus_test_2', 'pm_x'),
      ).toBe(false);
      expect(
        await setDefaultPaymentMethod(tx, a.tenantId, a.customerId, 'cus_test_1', 'pm_card_visa'),
      ).toBe(true);
    });
    const customer = await t.db.withTenantTx(a.tenantId, (tx) =>
      paymentCustomer(tx, a.tenantId, a.customerId),
    );
    expect(customer).toMatchObject({
      stripeCustomerId: 'cus_test_1',
      defaultPaymentMethod: 'pm_card_visa',
    });
  });

  it('moves an invoice to payment_failed, and only from an unpaid state', async () => {
    await t.db.withTenantTx(a.tenantId, (tx) =>
      markInvoicePaymentFailed(tx, a.tenantId, a.finalizedInvoiceId),
    );
    const { rows } = await t.admin.query('SELECT status FROM invoices WHERE id = $1', [
      a.finalizedInvoiceId,
    ]);
    expect(rows).toEqual([{ status: 'payment_failed' }]);
    // A paid invoice never moves back (invoices_guard, BR-52).
    await t.admin.query(`UPDATE invoices SET status = 'paid', paid_at = now() WHERE id = $1`, [
      a.finalizedInvoiceId,
    ]);
    await expectPgError(
      t.db.withTenantTx(a.tenantId, (tx) =>
        markInvoicePaymentFailed(tx, a.tenantId, a.finalizedInvoiceId),
      ),
      'P0001',
      /illegal invoice transition/,
    );
  });
});
