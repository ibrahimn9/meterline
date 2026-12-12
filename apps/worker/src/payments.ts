/**
 * Charging invoices through Stripe (LLD 5 §A.2, §A.4, ADR-010, ADR-023). `chargeInvoice` asks
 * Stripe for one off-session PaymentIntent per attempt; `applyPaymentIntent` turns what Stripe
 * says about a PaymentIntent into our state. It is the only writer of Stripe outcomes, used by the
 * charge job, the webhook processor and the daily reconciliation alike. It is monotonic: an
 * attempt never leaves `succeeded`, `failed` and `requires_action` move only to `succeeded`, so
 * a repeated or out-of-order answer changes nothing.
 */
import { invoiceEvent, webhookBody } from '@meterline/contracts';
import {
  cancelJob,
  claimPaymentAttempt,
  emitWebhook,
  enqueueCharge,
  getInvoice,
  markInvoicePaid,
  markInvoicePaymentFailed,
  paymentAttemptByNumber,
  paymentCustomer,
  updatePaymentAttempt,
} from '@meterline/db';
import type { Db, InvoiceRecord, InvoiceStatus, PaymentAttempt, Tx } from '@meterline/db';
import type { Clock } from '@meterline/domain';
import type { Logger } from '@meterline/observability';
import { MAX_STRIPE_AMOUNT, paymentIntentKey } from '@meterline/stripe';
import type { PaymentIntentView, StripeGateway } from '@meterline/stripe';
import { z } from 'zod';

/** FR-PAY-04: attempts 2, 3 and 4 run 1, 3 and 7 days after the first failure. */
export const RETRY_OFFSETS_DAYS = [1, 3, 7] as const;
export const MAX_CHARGE_ATTEMPTS = RETRY_OFFSETS_DAYS.length + 1;
const DAY_MS = 86_400_000;

export const chargePayloadSchema = z.object({
  tenantId: z.uuid(),
  invoiceId: z.uuid(),
  attempt: z.int().min(1).max(MAX_CHARGE_ATTEMPTS),
});
export type ChargePayload = z.infer<typeof chargePayloadSchema>;

export interface PaymentDeps {
  db: Db;
  stripe: StripeGateway;
  clock: Clock;
  logger: Logger;
}

const UNPAID: readonly InvoiceStatus[] = ['finalized', 'payment_failed'];

export type ChargeOutcome =
  | { kind: 'skipped'; reason: 'unknown' | 'not_payable' | 'attempt_settled' }
  | { kind: 'covered' }
  | { kind: 'no_payment_method'; nextAttemptAt: Date | null }
  | { kind: 'amount_too_large' }
  | { kind: 'applied'; paymentIntentId: string; result: ApplyOutcome };

export type ApplyOutcome =
  | { kind: 'ignored'; reason: 'not_ours' | 'unknown_invoice' | 'other_intent' }
  | { kind: 'unchanged'; status: PaymentAttempt['status'] }
  | { kind: 'paid' }
  | { kind: 'paid_after_void' }
  | { kind: 'pending' }
  | { kind: 'failed'; failureCode: string; nextAttemptAt: Date | null };

function eventSource(invoice: InvoiceRecord, status: InvoiceStatus) {
  return {
    id: invoice.id,
    number: invoice.number,
    customerExternalId: invoice.customerExternalId,
    status,
    totalCents: invoice.totalCents,
    currency: invoice.currency,
    periodStart: invoice.periodStart,
    periodEnd: invoice.periodEnd,
  };
}

async function emitInvoice(
  tx: Tx,
  tenantId: string,
  type: 'invoice.paid' | 'invoice.payment_failed',
  invoice: InvoiceRecord,
  at: Date,
): Promise<void> {
  const status = type === 'invoice.paid' ? 'paid' : 'payment_failed';
  const event = invoiceEvent(type, at, eventSource(invoice, status));
  await emitWebhook(tx, tenantId, event.type, webhookBody(event));
}

/**
 * Queues the next attempt after attempt `failedAttempt` failed, timed from attempt 1's failure.
 * A failed attempt is never updated again (monotonic), so its `updated_at` is when it failed.
 */
async function scheduleRetry(
  tx: Tx,
  tenantId: string,
  invoiceId: string,
  failedAttempt: number,
  now: Date,
): Promise<Date | null> {
  const offset = RETRY_OFFSETS_DAYS[failedAttempt - 1];
  if (offset === undefined) return null;
  const first =
    failedAttempt === 1 ? null : await paymentAttemptByNumber(tx, tenantId, invoiceId, 1);
  const base = first?.updatedAt ?? now;
  const runAt = new Date(base.getTime() + offset * DAY_MS);
  await enqueueCharge(tx, tenantId, invoiceId, failedAttempt + 1, runAt);
  return runAt;
}

/** The failure path shared by a decline, a 3DS requirement and a missing card. */
async function failAttempt(
  tx: Tx,
  tenantId: string,
  invoice: InvoiceRecord,
  attempt: PaymentAttempt,
  change: {
    status: 'failed' | 'requires_action';
    failureCode: string;
    paymentIntentId?: string;
  },
  now: Date,
): Promise<Date | null> {
  await updatePaymentAttempt(tx, tenantId, attempt.id, change, now);
  if (!UNPAID.includes(invoice.status)) return null;
  await markInvoicePaymentFailed(tx, tenantId, invoice.id);
  await emitInvoice(tx, tenantId, 'invoice.payment_failed', invoice, now);
  return scheduleRetry(tx, tenantId, invoice.id, attempt.attemptNo, now);
}

function metadataOf(pi: PaymentIntentView) {
  const parsed = z
    .object({
      tenant_id: z.uuid(),
      invoice_id: z.uuid(),
      attempt: z.coerce.number().int().min(1),
    })
    .safeParse(pi.metadata);
  return parsed.success ? parsed.data : null;
}

/** LLD 5 §A.4 `apply(pi)`: Stripe's current answer, fetched by us, never the event body. */
export async function applyPaymentIntent(
  deps: PaymentDeps,
  pi: PaymentIntentView,
): Promise<ApplyOutcome> {
  const meta = metadataOf(pi);
  if (meta === null) return { kind: 'ignored', reason: 'not_ours' };
  const { tenant_id: tenantId, invoice_id: invoiceId } = meta;
  const now = new Date(deps.clock.nowMs());
  return deps.db.withTenantTx(tenantId, async (tx): Promise<ApplyOutcome> => {
    const invoice = await getInvoice(tx, tenantId, invoiceId, { forUpdate: true });
    if (invoice === null) return { kind: 'ignored', reason: 'unknown_invoice' };
    const attempt = await claimPaymentAttempt(tx, tenantId, invoiceId, meta.attempt);
    if (attempt.stripePaymentIntentId !== null && attempt.stripePaymentIntentId !== pi.id) {
      return { kind: 'ignored', reason: 'other_intent' };
    }
    if (attempt.status === 'succeeded') return { kind: 'unchanged', status: attempt.status };

    switch (pi.status) {
      case 'succeeded': {
        await updatePaymentAttempt(
          tx,
          tenantId,
          attempt.id,
          {
            status: 'succeeded',
            failureCode: null,
            paymentIntentId: pi.id,
          },
          now,
        );
        if (invoice.status === 'voided') return { kind: 'paid_after_void' };
        if (!UNPAID.includes(invoice.status)) return { kind: 'unchanged', status: 'succeeded' };
        await markInvoicePaid(tx, tenantId, invoice.id, now);
        // A retry queued after an earlier failure has nothing left to do.
        await cancelJob(tx, `charge:${invoice.id}`);
        await emitInvoice(tx, tenantId, 'invoice.paid', invoice, now);
        return { kind: 'paid' };
      }
      case 'requires_payment_method':
      case 'canceled':
      case 'requires_action': {
        if (attempt.status !== 'pending') return { kind: 'unchanged', status: attempt.status };
        // 3DS cannot be completed off-session: a failure for retries; the tenant is told.
        const requiresAction = pi.status === 'requires_action';
        const failureCode = requiresAction
          ? 'authentication_required'
          : (pi.failureCode ?? (pi.status === 'canceled' ? 'canceled' : 'payment_failed'));
        const nextAttemptAt = await failAttempt(
          tx,
          tenantId,
          invoice,
          attempt,
          {
            status: requiresAction ? 'requires_action' : 'failed',
            failureCode,
            paymentIntentId: pi.id,
          },
          now,
        );
        return { kind: 'failed', failureCode, nextAttemptAt };
      }
      case 'processing':
      case 'requires_confirmation':
      case 'requires_capture': {
        if (attempt.status === 'pending' && attempt.stripePaymentIntentId === null) {
          await updatePaymentAttempt(
            tx,
            tenantId,
            attempt.id,
            {
              status: 'pending',
              failureCode: null,
              paymentIntentId: pi.id,
            },
            now,
          );
        }
        return { kind: 'pending' };
      }
    }
  });
}

type Prepared =
  | { kind: 'done'; outcome: ChargeOutcome }
  | { kind: 'charge'; amount: number; currency: string; customer: string; paymentMethod: string };

/** LLD 5 §A.2. Throws on Stripe outages, so graphile-worker retries with the same key. */
export async function chargeInvoice(
  deps: PaymentDeps,
  payload: ChargePayload,
): Promise<ChargeOutcome> {
  const { tenantId, invoiceId, attempt: attemptNo } = payload;
  const now = new Date(deps.clock.nowMs());
  const prepared = await deps.db.withTenantTx(tenantId, async (tx): Promise<Prepared> => {
    const invoice = await getInvoice(tx, tenantId, invoiceId, { forUpdate: true });
    if (invoice === null) return { kind: 'done', outcome: { kind: 'skipped', reason: 'unknown' } };
    if (!UNPAID.includes(invoice.status)) {
      return { kind: 'done', outcome: { kind: 'skipped', reason: 'not_payable' } };
    }
    const attempt = await claimPaymentAttempt(tx, tenantId, invoiceId, attemptNo);
    if (attempt.status !== 'pending') {
      return { kind: 'done', outcome: { kind: 'skipped', reason: 'attempt_settled' } };
    }

    const due = invoice.totalCents - invoice.creditedCents;
    if (due <= 0n) {
      // ADR-023: credit notes already cover the invoice; nothing is left to collect.
      await updatePaymentAttempt(
        tx,
        tenantId,
        attempt.id,
        {
          status: 'succeeded',
          failureCode: null,
          note: 'covered by credit notes',
        },
        now,
      );
      await markInvoicePaid(tx, tenantId, invoice.id, now);
      await emitInvoice(tx, tenantId, 'invoice.paid', invoice, now);
      return { kind: 'done', outcome: { kind: 'covered' } };
    }
    if (due > BigInt(MAX_STRIPE_AMOUNT)) {
      // No retry can succeed: the tenant settles it outside Stripe (FR-PAY-05).
      await updatePaymentAttempt(
        tx,
        tenantId,
        attempt.id,
        {
          status: 'failed',
          failureCode: 'amount_too_large',
        },
        now,
      );
      if (invoice.status === 'finalized') {
        await markInvoicePaymentFailed(tx, tenantId, invoice.id);
        await emitInvoice(tx, tenantId, 'invoice.payment_failed', invoice, now);
      }
      return { kind: 'done', outcome: { kind: 'amount_too_large' } };
    }

    const customer = await paymentCustomer(tx, tenantId, invoice.customerId);
    if (
      customer === null ||
      customer.stripeCustomerId === null ||
      customer.defaultPaymentMethod === null
    ) {
      const nextAttemptAt = await failAttempt(
        tx,
        tenantId,
        invoice,
        attempt,
        { status: 'failed', failureCode: 'no_payment_method' },
        now,
      );
      return { kind: 'done', outcome: { kind: 'no_payment_method', nextAttemptAt } };
    }
    return {
      kind: 'charge',
      amount: Number(due),
      currency: invoice.currency.toLowerCase(),
      customer: customer.stripeCustomerId,
      paymentMethod: customer.defaultPaymentMethod,
    };
  });
  if (prepared.kind === 'done') return prepared.outcome;

  // Outside any transaction: a slow Stripe holds no lock.
  const pi = await deps.stripe.createPaymentIntent({
    amount: prepared.amount,
    currency: prepared.currency,
    customer: prepared.customer,
    paymentMethod: prepared.paymentMethod,
    metadata: { invoice_id: invoiceId, tenant_id: tenantId, attempt: String(attemptNo) },
    idempotencyKey: paymentIntentKey(invoiceId, attemptNo),
  });
  const result = await applyPaymentIntent(deps, pi);
  return { kind: 'applied', paymentIntentId: pi.id, result };
}
