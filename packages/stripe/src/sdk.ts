import Stripe from 'stripe';

import { StripeUnavailableError } from './gateway.ts';
import type {
  CheckoutSessionView,
  PaymentIntentStatus,
  PaymentIntentView,
  SetupIntentView,
  StripeEventView,
  StripeGateway,
} from './gateway.ts';

/**
 * v1 never touches live money (CLAUDE.md §6, ADR-010). The env schema refuses other keys at
 * startup; this second check guards any other way a gateway gets built.
 */
export function assertTestKey(secretKey: string): void {
  if (!secretKey.startsWith('sk_test_')) {
    throw new Error('Meterline v1 runs Stripe in test mode only: the key must start with sk_test_');
  }
}

/** LLD 5 §A.3: the signature on the raw body, with a 300 s tolerance (NFR-SEC-05). */
export const STRIPE_SIGNATURE_TOLERANCE_SECONDS = 300;

export class InvalidStripeSignatureError extends Error {
  override readonly name = 'InvalidStripeSignatureError';
}

export function verifyStripeEvent(
  raw: Buffer,
  signatureHeader: string | undefined,
  endpointSecret: string,
): StripeEventView {
  if (signatureHeader === undefined) {
    throw new InvalidStripeSignatureError('missing Stripe-Signature header');
  }
  let event: Stripe.Event;
  try {
    event = Stripe.webhooks.constructEvent(
      raw,
      signatureHeader,
      endpointSecret,
      STRIPE_SIGNATURE_TOLERANCE_SECONDS,
    );
  } catch (error) {
    throw new InvalidStripeSignatureError(
      error instanceof Error ? error.message : 'invalid signature',
    );
  }
  const object = event.data.object as { id?: unknown };
  return {
    id: event.id,
    type: event.type,
    objectId: typeof object.id === 'string' ? object.id : '',
    payload: raw.toString('utf8'),
  };
}

const idOf = (value: string | { id: string } | null | undefined): string | null =>
  value === null || value === undefined ? null : typeof value === 'string' ? value : value.id;

function paymentIntentView(pi: Stripe.PaymentIntent): PaymentIntentView {
  const error = pi.last_payment_error;
  return {
    id: pi.id,
    status: pi.status as PaymentIntentStatus,
    amount: pi.amount,
    currency: pi.currency,
    customer: idOf(pi.customer),
    metadata: pi.metadata,
    failureCode: error === null ? null : (error.decline_code ?? error.code ?? 'payment_failed'),
    created: pi.created,
  };
}

/** Network errors, rate limits and 5xx: retried by the job with the same idempotency key. */
function unavailable(error: unknown): never {
  if (
    error instanceof Stripe.errors.StripeConnectionError ||
    error instanceof Stripe.errors.StripeAPIError ||
    error instanceof Stripe.errors.StripeRateLimitError ||
    error instanceof Stripe.errors.StripeIdempotencyError
  ) {
    throw new StripeUnavailableError(error.message, { cause: error });
  }
  throw error;
}

export function createStripeGateway(secretKey: string): StripeGateway {
  assertTestKey(secretKey);
  // The SDK retries network errors itself with the same idempotency key.
  const stripe = new Stripe(secretKey, { maxNetworkRetries: 2, timeout: 20_000 });
  return {
    async createCustomer(input) {
      try {
        const customer = await stripe.customers.create(
          {
            ...(input.name === null ? {} : { name: input.name }),
            ...(input.email === null ? {} : { email: input.email }),
            metadata: input.metadata,
          },
          { idempotencyKey: input.idempotencyKey },
        );
        return { id: customer.id };
      } catch (error) {
        return unavailable(error);
      }
    },
    async updateCustomer(id, input) {
      try {
        await stripe.customers.update(id, { name: input.name ?? '', email: input.email ?? '' });
      } catch (error) {
        unavailable(error);
      }
    },
    async createSetupSession(input) {
      try {
        const session = await stripe.checkout.sessions.create({
          mode: 'setup',
          customer: input.customer,
          currency: 'eur',
          success_url: input.successUrl,
          cancel_url: input.cancelUrl,
          metadata: input.metadata,
          setup_intent_data: { metadata: input.metadata },
        });
        if (session.url === null) throw new Error('Stripe returned a setup session without a URL');
        return { id: session.id, url: session.url, expiresAt: session.expires_at };
      } catch (error) {
        return unavailable(error);
      }
    },
    async createPaymentIntent(input) {
      try {
        const pi = await stripe.paymentIntents.create(
          {
            amount: input.amount,
            currency: input.currency,
            customer: input.customer,
            payment_method: input.paymentMethod,
            off_session: true,
            confirm: true,
            metadata: { ...input.metadata },
          },
          { idempotencyKey: input.idempotencyKey },
        );
        return paymentIntentView(pi);
      } catch (error) {
        // A declined card is a 402 whose body carries the PaymentIntent (LLD 5 §A.2).
        if (error instanceof Stripe.errors.StripeCardError && error.payment_intent !== undefined) {
          return paymentIntentView(error.payment_intent);
        }
        return unavailable(error);
      }
    },
    async retrievePaymentIntent(id) {
      try {
        return paymentIntentView(await stripe.paymentIntents.retrieve(id));
      } catch (error) {
        return unavailable(error);
      }
    },
    async retrieveSetupIntent(id): Promise<SetupIntentView> {
      try {
        const si = await stripe.setupIntents.retrieve(id);
        return {
          id: si.id,
          status: si.status,
          customer: idOf(si.customer),
          paymentMethod: idOf(si.payment_method),
          metadata: si.metadata ?? {},
        };
      } catch (error) {
        return unavailable(error);
      }
    },
    async retrieveCheckoutSession(id): Promise<CheckoutSessionView> {
      try {
        const session = await stripe.checkout.sessions.retrieve(id);
        return {
          id: session.id,
          setupIntent: idOf(session.setup_intent),
          customer: idOf(session.customer),
          metadata: session.metadata ?? {},
        };
      } catch (error) {
        return unavailable(error);
      }
    },
    async *listPaymentIntents(createdGte) {
      try {
        for await (const pi of stripe.paymentIntents.list({
          created: { gte: createdGte },
          limit: 100,
        })) {
          yield paymentIntentView(pi);
        }
      } catch (error) {
        unavailable(error);
      }
    },
  };
}
