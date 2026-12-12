/**
 * An in-memory Stripe for tests (ADR-010). It keeps Stripe's documented behaviour that the code
 * relies on: idempotency keys replay the first result, test payment methods decide the outcome
 * (pm_card_visa succeeds, pm_card_chargeDeclined declines with card_declined,
 * pm_card_authenticationRequired needs 3DS), and objects are fetched by id. A live test-mode run
 * against Stripe itself is a separate, manual check.
 */
import Stripe from 'stripe';

import { StripeUnavailableError } from '../src/gateway.ts';
import type {
  CheckoutSessionView,
  CreatePaymentIntent,
  PaymentIntentStatus,
  PaymentIntentView,
  SetupIntentView,
  StripeGateway,
} from '../src/gateway.ts';

export const TEST_CARDS = {
  visa: 'pm_card_visa',
  declined: 'pm_card_chargeDeclined',
  authenticationRequired: 'pm_card_authenticationRequired',
  /** Not a Stripe card: the fake leaves its PaymentIntent processing. */
  processing: 'pm_card_processing',
} as const;

export interface FakeStripe extends StripeGateway {
  customers: Map<
    string,
    { name: string | null; email: string | null; metadata: Record<string, string> }
  >;
  paymentIntents: Map<string, PaymentIntentView>;
  /** Every createPaymentIntent call, with its idempotency key. */
  paymentCalls: CreatePaymentIntent[];
  /** The next `n` calls of any kind fail as a network error would. */
  failNext(n: number): void;
  /** Moves a PaymentIntent on, as Stripe does after processing or 3DS. */
  setStatus(id: string, status: PaymentIntentStatus, failureCode?: string | null): void;
  /** The customer completes the setup page with a card: returns the SetupIntent id. */
  completeSetup(sessionId: string, paymentMethod: string): string;
  /** Unix seconds the fake stamps on new objects. */
  setNow(seconds: number): void;
}

export function createFakeStripe(): FakeStripe {
  let seq = 0;
  let failures = 0;
  let now = Math.floor(Date.parse('2026-12-12T00:00:00Z') / 1000);
  const next = (prefix: string) => `${prefix}_test_${String(++seq).padStart(6, '0')}`;
  const customers: FakeStripe['customers'] = new Map();
  const customerKeys = new Map<string, string>();
  const paymentIntents = new Map<string, PaymentIntentView>();
  const paymentKeys = new Map<string, string>();
  const sessions = new Map<string, CheckoutSessionView>();
  const setupIntents = new Map<string, SetupIntentView>();
  const paymentCalls: CreatePaymentIntent[] = [];

  const failing = (): boolean => {
    if (failures === 0) return false;
    failures -= 1;
    return true;
  };
  const offline = () => Promise.reject(new StripeUnavailableError('simulated network error'));

  const found = <T>(map: Map<string, T>, id: string): T => {
    const value = map.get(id);
    if (value === undefined) throw new Error(`no such object: ${id}`);
    return structuredClone(value);
  };

  return {
    customers,
    paymentIntents,
    paymentCalls,
    failNext(n) {
      failures = n;
    },
    setNow(seconds) {
      now = seconds;
    },
    setStatus(id, status, failureCode = null) {
      const pi = found(paymentIntents, id);
      paymentIntents.set(id, { ...pi, status, failureCode });
    },
    completeSetup(sessionId, paymentMethod) {
      const session = found(sessions, sessionId);
      const id = next('seti');
      setupIntents.set(id, {
        id,
        status: 'succeeded',
        customer: session.customer,
        paymentMethod,
        metadata: session.metadata,
      });
      sessions.set(sessionId, { ...session, setupIntent: id });
      return id;
    },
    createCustomer(input) {
      if (failing()) return offline();
      const known = customerKeys.get(input.idempotencyKey);
      if (known !== undefined) return Promise.resolve({ id: known });
      const id = next('cus');
      customers.set(id, { name: input.name, email: input.email, metadata: { ...input.metadata } });
      customerKeys.set(input.idempotencyKey, id);
      return Promise.resolve({ id });
    },
    updateCustomer(id, input) {
      if (failing()) return offline();
      const customer = found(customers, id);
      customers.set(id, { ...customer, name: input.name, email: input.email });
      return Promise.resolve();
    },
    createSetupSession(input) {
      if (failing()) return offline();
      found(customers, input.customer);
      const id = next('cs');
      sessions.set(id, {
        id,
        setupIntent: null,
        customer: input.customer,
        metadata: { ...input.metadata },
      });
      return Promise.resolve({
        id,
        url: `https://checkout.stripe.com/c/pay/${id}`,
        expiresAt: now + 24 * 3600,
      });
    },
    createPaymentIntent(input) {
      if (failing()) return offline();
      paymentCalls.push(structuredClone(input));
      const known = paymentKeys.get(input.idempotencyKey);
      if (known !== undefined) return Promise.resolve(found(paymentIntents, known));
      const outcome: Pick<PaymentIntentView, 'status' | 'failureCode'> =
        input.paymentMethod === TEST_CARDS.visa
          ? { status: 'succeeded', failureCode: null }
          : input.paymentMethod === TEST_CARDS.declined
            ? { status: 'requires_payment_method', failureCode: 'card_declined' }
            : input.paymentMethod === TEST_CARDS.authenticationRequired
              ? { status: 'requires_action', failureCode: null }
              : input.paymentMethod === TEST_CARDS.processing
                ? { status: 'processing', failureCode: null }
                : { status: 'requires_payment_method', failureCode: 'resource_missing' };
      const id = next('pi');
      const pi: PaymentIntentView = {
        id,
        ...outcome,
        amount: input.amount,
        currency: input.currency,
        customer: input.customer,
        metadata: { ...input.metadata },
        created: now,
      };
      paymentIntents.set(id, pi);
      paymentKeys.set(input.idempotencyKey, id);
      return Promise.resolve(structuredClone(pi));
    },
    retrievePaymentIntent(id) {
      if (failing()) return offline();
      return Promise.resolve(found(paymentIntents, id));
    },
    retrieveSetupIntent(id) {
      if (failing()) return offline();
      return Promise.resolve(found(setupIntents, id));
    },
    retrieveCheckoutSession(id) {
      if (failing()) return offline();
      return Promise.resolve(found(sessions, id));
    },
    async *listPaymentIntents(createdGte) {
      if (failing()) throw new StripeUnavailableError('simulated network error');
      await Promise.resolve();
      for (const pi of paymentIntents.values()) {
        if (pi.created >= createdGte) yield structuredClone(pi);
      }
    },
  };
}

/** A body and Stripe-Signature header as Stripe would send them, signed with `secret`. */
export function signedStripeEvent(
  secret: string,
  event: {
    id: string;
    type: string;
    object: { id: string; object: string } & Record<string, unknown>;
  },
  timestampSeconds = Math.floor(Date.now() / 1000),
): { body: string; signature: string } {
  const body = JSON.stringify({
    id: event.id,
    object: 'event',
    type: event.type,
    api_version: '2026-11-17',
    created: timestampSeconds,
    data: { object: event.object },
    livemode: false,
  });
  const signature = Stripe.webhooks.generateTestHeaderString({
    payload: body,
    secret,
    timestamp: timestampSeconds,
  });
  return { body, signature };
}
