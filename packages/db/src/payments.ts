/**
 * Payments (LLD 1 §3.7, LLD 5 Part A, ADR-010, ADR-023): the Stripe ids on customers, payment
 * attempts per invoice, and the system side of the Stripe event inbox.
 */
import { enqueueJob } from './jobs.ts';
import type { Tx } from './tx.ts';

export interface PaymentCustomer {
  id: string;
  externalId: string;
  name: string | null;
  email: string | null;
  status: 'active' | 'archived';
  /** FR-CUS-06: contact data was cleared; Stripe gets the same. */
  erased: boolean;
  stripeCustomerId: string | null;
  defaultPaymentMethod: string | null;
}

export async function paymentCustomer(
  tx: Tx,
  tenantId: string,
  customerId: string,
): Promise<PaymentCustomer | null> {
  const { rows } = await tx.query<{
    id: string;
    external_id: string;
    name: string | null;
    email: string | null;
    status: 'active' | 'archived';
    erased: boolean;
    stripe_customer_id: string | null;
    default_payment_method: string | null;
  }>(
    `SELECT id, external_id, name, email, status, pii_erased_at IS NOT NULL AS erased,
            stripe_customer_id, default_payment_method
       FROM customers WHERE tenant_id = $1 AND id = $2`,
    [tenantId, customerId],
  );
  const row = rows[0];
  return row === undefined
    ? null
    : {
        id: row.id,
        externalId: row.external_id,
        name: row.name,
        email: row.email,
        status: row.status,
        erased: row.erased,
        stripeCustomerId: row.stripe_customer_id,
        defaultPaymentMethod: row.default_payment_method,
      };
}

/**
 * First writer wins: a concurrent creator with the same idempotency key got the same Stripe id.
 * Returns the id stored, which every caller then uses.
 */
export async function setStripeCustomerId(
  tx: Tx,
  tenantId: string,
  customerId: string,
  stripeCustomerId: string,
): Promise<string | null> {
  const { rows } = await tx.query<{ stripe_customer_id: string }>(
    `UPDATE customers SET stripe_customer_id = COALESCE(stripe_customer_id, $3), updated_at = now()
      WHERE tenant_id = $1 AND id = $2
      RETURNING stripe_customer_id`,
    [tenantId, customerId, stripeCustomerId],
  );
  return rows[0]?.stripe_customer_id ?? null;
}

/**
 * FR-CUS-04: the Stripe customer follows ours. One job per customer (key `stripe-cus:{id}`):
 * a queued sync takes the latest call's place, and the job reads the customer when it runs.
 */
export async function enqueueCustomerSync(
  tx: Tx,
  tenantId: string,
  customerId: string,
): Promise<void> {
  await enqueueJob(tx, {
    task: 'sync_stripe_customer',
    payload: { tenantId, customerId },
    jobKey: `stripe-cus:${customerId}`,
  });
}

/** LLD 5 §A.1: the card the setup page saved, only for the customer it was saved for. */
export async function setDefaultPaymentMethod(
  tx: Tx,
  tenantId: string,
  customerId: string,
  stripeCustomerId: string,
  paymentMethod: string,
): Promise<boolean> {
  const { rowCount } = await tx.query(
    `UPDATE customers SET default_payment_method = $4, updated_at = now()
      WHERE tenant_id = $1 AND id = $2 AND stripe_customer_id = $3`,
    [tenantId, customerId, stripeCustomerId, paymentMethod],
  );
  return rowCount === 1;
}

export type PaymentStatus = 'pending' | 'requires_action' | 'succeeded' | 'failed';

export interface PaymentAttempt {
  id: string;
  invoiceId: string;
  attemptNo: number;
  stripePaymentIntentId: string | null;
  status: PaymentStatus;
  failureCode: string | null;
  manual: boolean;
  note: string | null;
  createdAt: Date;
  updatedAt: Date;
}

interface AttemptRow {
  id: string;
  invoice_id: string;
  attempt_no: number;
  stripe_payment_intent_id: string | null;
  status: PaymentStatus;
  failure_code: string | null;
  manual: boolean;
  note: string | null;
  created_at: Date;
  updated_at: Date;
}

const attempt = (row: AttemptRow): PaymentAttempt => ({
  id: row.id,
  invoiceId: row.invoice_id,
  attemptNo: row.attempt_no,
  stripePaymentIntentId: row.stripe_payment_intent_id,
  status: row.status,
  failureCode: row.failure_code,
  manual: row.manual,
  note: row.note,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});

const ATTEMPT_COLUMNS = `id, invoice_id, attempt_no, stripe_payment_intent_id, status, failure_code,
  manual, note, created_at, updated_at`;

/** LLD 5 §A.2: `INSERT … ON CONFLICT DO NOTHING`, then the row, locked, whoever wrote it. */
export async function claimPaymentAttempt(
  tx: Tx,
  tenantId: string,
  invoiceId: string,
  attemptNo: number,
): Promise<PaymentAttempt> {
  await tx.query(
    `INSERT INTO payment_attempts (tenant_id, invoice_id, attempt_no) VALUES ($1, $2, $3)
     ON CONFLICT (invoice_id, attempt_no) DO NOTHING`,
    [tenantId, invoiceId, attemptNo],
  );
  const found = await paymentAttemptByNumber(tx, tenantId, invoiceId, attemptNo);
  if (found === null) throw new Error('payment attempt vanished after insert');
  return found;
}

export async function paymentAttemptByNumber(
  tx: Tx,
  tenantId: string,
  invoiceId: string,
  attemptNo: number,
): Promise<PaymentAttempt | null> {
  const { rows } = await tx.query<AttemptRow>(
    `SELECT ${ATTEMPT_COLUMNS} FROM payment_attempts
      WHERE tenant_id = $1 AND invoice_id = $2 AND attempt_no = $3 FOR UPDATE`,
    [tenantId, invoiceId, attemptNo],
  );
  return rows[0] === undefined ? null : attempt(rows[0]);
}

export async function updatePaymentAttempt(
  tx: Tx,
  tenantId: string,
  id: string,
  change: {
    status: PaymentStatus;
    failureCode: string | null;
    paymentIntentId?: string;
    note?: string;
  },
  /** From the job's clock: a failure's time schedules the retries (FR-PAY-04). */
  at: Date,
): Promise<void> {
  await tx.query(
    `UPDATE payment_attempts
        SET status = $3::payment_status, failure_code = $4,
            stripe_payment_intent_id = coalesce($5, stripe_payment_intent_id),
            note = coalesce($6, note), updated_at = $7
      WHERE tenant_id = $1 AND id = $2`,
    [
      tenantId,
      id,
      change.status,
      change.failureCode,
      change.paymentIntentId ?? null,
      change.note ?? null,
      at,
    ],
  );
}

/**
 * Stripe keeps an idempotency key 24 h. graphile-worker's backoff (e^min(n,10) s) puts the 12th
 * run about 16 h after the first, so every retry of one attempt replays the same PaymentIntent
 * instead of creating a second one (LLD 5 §A.2).
 */
export const CHARGE_MAX_ATTEMPTS = 12;

/** LLD 4 §4.2, LLD 5 §A.2: one charge job per invoice (key `charge:{invoice}`, ADR-023). */
export async function enqueueCharge(
  tx: Tx,
  tenantId: string,
  invoiceId: string,
  attempt: number,
  runAt?: Date,
): Promise<void> {
  await enqueueJob(tx, {
    task: 'charge_invoice',
    payload: { tenantId, invoiceId, attempt },
    jobKey: `charge:${invoiceId}`,
    maxAttempts: CHARGE_MAX_ATTEMPTS,
    ...(runAt === undefined ? {} : { runAt }),
  });
}

/** FR-PAY-05: a manual payment is an attempt of its own, with the admin's note. */
export async function recordManualPayment(
  tx: Tx,
  tenantId: string,
  invoiceId: string,
  note: string,
): Promise<void> {
  await tx.query(
    `INSERT INTO payment_attempts (tenant_id, invoice_id, attempt_no, status, manual, note)
     SELECT $1, $2, coalesce(max(attempt_no), 0) + 1, 'succeeded', true, $3
       FROM payment_attempts WHERE tenant_id = $1 AND invoice_id = $2`,
    [tenantId, invoiceId, note],
  );
}

export async function paymentAttempts(
  tx: Tx,
  tenantId: string,
  invoiceId: string,
): Promise<PaymentAttempt[]> {
  const { rows } = await tx.query<AttemptRow>(
    `SELECT ${ATTEMPT_COLUMNS} FROM payment_attempts
      WHERE tenant_id = $1 AND invoice_id = $2 ORDER BY attempt_no`,
    [tenantId, invoiceId],
  );
  return rows.map(attempt);
}

/** LLD 5 §A.2: an invoice whose charge failed; `payment_failed → payment_failed` is allowed. */
export async function markInvoicePaymentFailed(
  tx: Tx,
  tenantId: string,
  invoiceId: string,
): Promise<void> {
  await tx.query(`UPDATE invoices SET status = 'payment_failed' WHERE tenant_id = $1 AND id = $2`, [
    tenantId,
    invoiceId,
  ]);
}

export interface StripeEventRecord {
  type: string;
  objectId: string;
  processedAt: Date | null;
}

/** System side (meterline_system, ADR-023). */
export async function stripeEvent(tx: Tx, eventId: string): Promise<StripeEventRecord | null> {
  const { rows } = await tx.query<{ type: string; object_id: string; processed_at: Date | null }>(
    'SELECT type, object_id, processed_at FROM stripe_event($1)',
    [eventId],
  );
  const row = rows[0];
  return row === undefined
    ? null
    : { type: row.type, objectId: row.object_id, processedAt: row.processed_at };
}

export async function markStripeEventProcessed(tx: Tx, eventId: string, now: Date): Promise<void> {
  await tx.query('SELECT mark_stripe_event_processed($1, $2)', [eventId, now]);
}
