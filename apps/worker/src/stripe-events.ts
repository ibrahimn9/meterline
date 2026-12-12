/**
 * process_stripe_event and reconcile_payments (LLD 5 §A.4, §A.5, ADR-010, ADR-023). An event only
 * says which object to look at: its current state is fetched from Stripe, and the tenant comes
 * from our metadata on that object. Outcomes go through the same monotonic apply as the charge
 * job, so a duplicate, a reordered event or a reconciliation pass changes nothing twice.
 */
import { markStripeEventProcessed, setDefaultPaymentMethod, stripeEvent } from '@meterline/db';
import { StripeUnavailableError } from '@meterline/stripe';
import type { SetupIntentView } from '@meterline/stripe';
import { z } from 'zod';

import { applyPaymentIntent } from './payments.ts';
import type { ApplyOutcome, PaymentDeps } from './payments.ts';

export const processPayloadSchema = z.object({ eventId: z.string().min(1).max(255) });
export type ProcessPayload = z.infer<typeof processPayloadSchema>;

/** LLD 5 §A.3: the types acted on; any other is stored and marked processed. */
const PAYMENT_INTENT_EVENTS = new Set([
  'payment_intent.succeeded',
  'payment_intent.payment_failed',
  'payment_intent.processing',
  'payment_intent.requires_action',
]);

export type SetupOutcome =
  | { kind: 'saved'; tenantId: string; customerId: string }
  | { kind: 'ignored'; reason: 'not_succeeded' | 'not_ours' | 'other_customer' };

export type ProcessOutcome =
  | { kind: 'skipped'; reason: 'unknown' | 'already_processed' | 'unhandled_type' }
  | { kind: 'payment'; result: ApplyOutcome }
  | { kind: 'setup'; result: SetupOutcome }
  | { kind: 'unprocessable'; error: string };

/**
 * LLD 5 §A.1: the card saved on our setup page becomes the default payment method, but only on
 * the customer whose Stripe id the SetupIntent belongs to.
 */
export async function applySetupIntent(
  deps: PaymentDeps,
  si: SetupIntentView,
): Promise<SetupOutcome> {
  if (si.status !== 'succeeded' || si.paymentMethod === null) {
    return { kind: 'ignored', reason: 'not_succeeded' };
  }
  const meta = z
    .object({ meterline_customer_id: z.uuid(), tenant_id: z.uuid() })
    .safeParse(si.metadata);
  if (!meta.success || si.customer === null) return { kind: 'ignored', reason: 'not_ours' };
  const { tenant_id: tenantId, meterline_customer_id: customerId } = meta.data;
  const stripeCustomer = si.customer;
  const paymentMethod = si.paymentMethod;
  const saved = await deps.db.withTenantTx(tenantId, (tx) =>
    setDefaultPaymentMethod(tx, tenantId, customerId, stripeCustomer, paymentMethod),
  );
  return saved
    ? { kind: 'saved', tenantId, customerId }
    : { kind: 'ignored', reason: 'other_customer' };
}

/** Stripe answered, and the answer will not change (another account's object, a deleted one). */
class UnfetchableError extends Error {
  override readonly name = 'UnfetchableError';
}

/** Only Stripe's own refusals become permanent; an outage still throws for a retry. */
async function fetched<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (error) {
    if (error instanceof StripeUnavailableError) throw error;
    throw new UnfetchableError(error instanceof Error ? error.message : 'unknown', {
      cause: error,
    });
  }
}

async function handle(deps: PaymentDeps, type: string, objectId: string) {
  if (PAYMENT_INTENT_EVENTS.has(type)) {
    const pi = await fetched(() => deps.stripe.retrievePaymentIntent(objectId));
    return { kind: 'payment', result: await applyPaymentIntent(deps, pi) } as const;
  }
  if (type === 'setup_intent.succeeded') {
    const si = await fetched(() => deps.stripe.retrieveSetupIntent(objectId));
    return { kind: 'setup', result: await applySetupIntent(deps, si) } as const;
  }
  if (type === 'checkout.session.completed') {
    const session = await fetched(() => deps.stripe.retrieveCheckoutSession(objectId));
    const setupIntent = session.setupIntent;
    if (setupIntent === null) {
      return { kind: 'setup', result: { kind: 'ignored', reason: 'not_ours' } } as const;
    }
    const si = await fetched(() => deps.stripe.retrieveSetupIntent(setupIntent));
    return { kind: 'setup', result: await applySetupIntent(deps, si) } as const;
  }
  return null;
}

/** Throws while Stripe is unavailable: graphile-worker retries, the inbox row stays open. */
export async function processStripeEvent(
  deps: PaymentDeps,
  payload: ProcessPayload,
): Promise<ProcessOutcome> {
  const event = await deps.db.withSystemTx((tx) => stripeEvent(tx, payload.eventId));
  if (event === null) return { kind: 'skipped', reason: 'unknown' };
  if (event.processedAt !== null) return { kind: 'skipped', reason: 'already_processed' };

  let outcome: ProcessOutcome;
  try {
    outcome = (await handle(deps, event.type, event.objectId)) ?? {
      kind: 'skipped',
      reason: 'unhandled_type',
    };
  } catch (error) {
    // Retrying cannot help: the event is closed, and the task raises an alert.
    if (!(error instanceof UnfetchableError)) throw error;
    outcome = { kind: 'unprocessable', error: error.message };
  }
  const now = new Date(deps.clock.nowMs());
  await deps.db.withSystemTx((tx) => markStripeEventProcessed(tx, payload.eventId, now));
  return outcome;
}

/** LLD 5 §A.5: "since last run − 1 day" for a job that runs daily (ADR-023). */
export const RECONCILE_WINDOW_MS = 2 * 86_400_000;

export interface ReconcileReport {
  seen: number;
  repaired: { paymentIntentId: string; result: ApplyOutcome }[];
}

const REPAIRS = new Set<ApplyOutcome['kind']>(['paid', 'failed', 'paid_after_void']);

/**
 * Every PaymentIntent of the window with our metadata goes through apply. One that changes state
 * means a webhook was missed: it is reported, and the task logs it as an alert.
 */
export async function reconcilePayments(deps: PaymentDeps): Promise<ReconcileReport> {
  const since = Math.floor((deps.clock.nowMs() - RECONCILE_WINDOW_MS) / 1000);
  const report: ReconcileReport = { seen: 0, repaired: [] };
  for await (const pi of deps.stripe.listPaymentIntents(since)) {
    if (pi.metadata.invoice_id === undefined) continue;
    report.seen += 1;
    const result = await applyPaymentIntent(deps, pi);
    if (REPAIRS.has(result.kind)) report.repaired.push({ paymentIntentId: pi.id, result });
  }
  return report;
}
