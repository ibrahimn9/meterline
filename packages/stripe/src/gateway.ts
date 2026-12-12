/**
 * What Meterline asks of Stripe (ADR-010, LLD 5 Part A), as plain data. Meterline computes and
 * numbers invoices itself; Stripe only stores customers and cards and collects money. The SDK
 * adapter (./sdk.ts) and the in-memory fake (test/testing.ts) implement the same interface.
 */

/** Our metadata on every PaymentIntent: how a Stripe event finds its invoice and tenant. */
export interface PaymentMetadata {
  invoice_id: string;
  tenant_id: string;
  attempt: string;
}

export type PaymentIntentStatus =
  | 'requires_payment_method'
  | 'requires_confirmation'
  | 'requires_action'
  | 'processing'
  | 'requires_capture'
  | 'canceled'
  | 'succeeded';

export interface PaymentIntentView {
  id: string;
  status: PaymentIntentStatus;
  /** Minor units. */
  amount: number;
  currency: string;
  customer: string | null;
  metadata: Partial<PaymentMetadata>;
  /** `last_payment_error.code` (or decline code) when the last attempt failed. */
  failureCode: string | null;
  created: number;
}

export interface SetupIntentView {
  id: string;
  status: string;
  customer: string | null;
  paymentMethod: string | null;
  metadata: Record<string, string>;
}

export interface CheckoutSessionView {
  id: string;
  setupIntent: string | null;
  customer: string | null;
  metadata: Record<string, string>;
}

/** A verified incoming event: only what the inbox stores (LLD 5 §A.3). */
export interface StripeEventView {
  id: string;
  type: string;
  objectId: string;
  /** The event as received, for the inbox's audit column; never trusted for state. */
  payload: string;
}

export interface CreatePaymentIntent {
  amount: number;
  currency: string;
  customer: string;
  paymentMethod: string;
  metadata: PaymentMetadata;
  idempotencyKey: string;
}

/** A failure Stripe may answer differently on retry: the job retries with the same key. */
export class StripeUnavailableError extends Error {
  override readonly name = 'StripeUnavailableError';
}

export interface StripeGateway {
  createCustomer(input: {
    name: string | null;
    email: string | null;
    metadata: { meterline_customer_id: string; tenant_id: string };
    idempotencyKey: string;
  }): Promise<{ id: string }>;
  updateCustomer(id: string, input: { name: string | null; email: string | null }): Promise<void>;
  /** Checkout in setup mode: card data stays on Stripe's page (LLD 5 §A.1). */
  createSetupSession(input: {
    customer: string;
    successUrl: string;
    cancelUrl: string;
    metadata: { meterline_customer_id: string; tenant_id: string };
  }): Promise<{ id: string; url: string; expiresAt: number }>;
  /**
   * Off-session, confirmed at once. A declined card is not an error here: the PaymentIntent
   * Stripe returns with the 402 is the answer (LLD 5 §A.2).
   */
  createPaymentIntent(input: CreatePaymentIntent): Promise<PaymentIntentView>;
  retrievePaymentIntent(id: string): Promise<PaymentIntentView>;
  retrieveSetupIntent(id: string): Promise<SetupIntentView>;
  retrieveCheckoutSession(id: string): Promise<CheckoutSessionView>;
  /** Every PaymentIntent created at or after `createdGte` (unix seconds), all pages. */
  listPaymentIntents(createdGte: number): AsyncIterable<PaymentIntentView>;
}

/** Stripe's 8-digit limit on amounts (minor units). */
export const MAX_STRIPE_AMOUNT = 99_999_999;

/** LLD 5 §A.1: one Stripe customer per Meterline customer, whoever creates it first. */
export function stripeCustomerKey(customerId: string): string {
  return `ml-cus-${customerId}`;
}

/** LLD 5 §A.2: a retried job replays the attempt's first result (Stripe keeps keys 24 h). */
export function paymentIntentKey(invoiceId: string, attempt: number): string {
  return `ml-pi-${invoiceId}-${String(attempt)}`;
}
