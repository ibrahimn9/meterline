import { describe, expect, it } from 'vitest';

import {
  assertTestKey,
  createStripeGateway,
  InvalidStripeSignatureError,
  StripeUnavailableError,
  verifyStripeEvent,
} from '../src/index.ts';
import { createFakeStripe, signedStripeEvent, TEST_CARDS } from './testing.ts';

const SECRET = 'whsec_test_meterline_signature_secret';

describe('test mode only (ADR-010)', () => {
  it('refuses any key but sk_test_', () => {
    expect(() => {
      assertTestKey('sk_live_abc');
    }).toThrow(/test mode only/);
    expect(() => {
      assertTestKey('rk_live_abc');
    }).toThrow(/test mode only/);
    expect(() => createStripeGateway('sk_live_abc')).toThrow(/test mode only/);
    expect(() => {
      assertTestKey('sk_test_abc');
    }).not.toThrow();
  });
});

describe('Stripe-Signature on the raw body (LLD 5 §A.3, NFR-SEC-05)', () => {
  const event = {
    id: 'evt_test_1',
    type: 'payment_intent.succeeded',
    object: { id: 'pi_test_1', object: 'payment_intent' },
  };

  it('accepts a signed event and keeps the body as received', () => {
    const { body, signature } = signedStripeEvent(SECRET, event);
    expect(verifyStripeEvent(Buffer.from(body), signature, SECRET)).toEqual({
      id: 'evt_test_1',
      type: 'payment_intent.succeeded',
      objectId: 'pi_test_1',
      payload: body,
    });
  });

  it('rejects a changed body, another secret, an old timestamp and no header', () => {
    const { body, signature } = signedStripeEvent(SECRET, event);
    const verify =
      (raw: string, header: string | undefined, secret = SECRET) =>
      () =>
        verifyStripeEvent(Buffer.from(raw), header, secret);
    expect(verify(body.replace('pi_test_1', 'pi_test_2'), signature)).toThrow(
      InvalidStripeSignatureError,
    );
    expect(verify(body, signature, 'whsec_other')).toThrow(InvalidStripeSignatureError);
    const old = signedStripeEvent(SECRET, event, Math.floor(Date.now() / 1000) - 301);
    expect(verify(old.body, old.signature)).toThrow(InvalidStripeSignatureError);
    expect(verify(body, undefined)).toThrow(InvalidStripeSignatureError);
  });
});

describe('the fake Stripe keeps the behaviour the code relies on', () => {
  const metadata = { invoice_id: 'inv-1', tenant_id: 'ten-1', attempt: '1' };

  it('replays an idempotency key and decides outcomes by test card', async () => {
    const stripe = createFakeStripe();
    const { id: customer } = await stripe.createCustomer({
      name: 'Acme',
      email: null,
      metadata: { meterline_customer_id: 'c', tenant_id: 't' },
      idempotencyKey: 'ml-cus-c',
    });
    expect(
      (
        await stripe.createCustomer({
          name: 'Acme',
          email: null,
          metadata: { meterline_customer_id: 'c', tenant_id: 't' },
          idempotencyKey: 'ml-cus-c',
        })
      ).id,
    ).toBe(customer);
    const charge = (paymentMethod: string, idempotencyKey: string) =>
      stripe.createPaymentIntent({
        amount: 9200,
        currency: 'eur',
        customer,
        paymentMethod,
        metadata,
        idempotencyKey,
      });
    const ok = await charge(TEST_CARDS.visa, 'k1');
    expect(ok).toMatchObject({ status: 'succeeded', amount: 9200, metadata });
    expect((await charge(TEST_CARDS.declined, 'k1')).id).toBe(ok.id);
    expect(await charge(TEST_CARDS.declined, 'k2')).toMatchObject({
      status: 'requires_payment_method',
      failureCode: 'card_declined',
    });
    expect((await charge(TEST_CARDS.authenticationRequired, 'k3')).status).toBe('requires_action');
    stripe.failNext(1);
    await expect(charge(TEST_CARDS.visa, 'k4')).rejects.toThrow(StripeUnavailableError);
    expect((await charge(TEST_CARDS.visa, 'k4')).status).toBe('succeeded');
  });

  it('completes a setup session into a SetupIntent with the card', async () => {
    const stripe = createFakeStripe();
    const { id: customer } = await stripe.createCustomer({
      name: null,
      email: null,
      metadata: { meterline_customer_id: 'c', tenant_id: 't' },
      idempotencyKey: 'x',
    });
    const session = await stripe.createSetupSession({
      customer,
      successUrl: 'https://app.example/ok',
      cancelUrl: 'https://app.example/cancel',
      metadata: { meterline_customer_id: 'c', tenant_id: 't' },
    });
    expect(session.url).toMatch(/^https:\/\/checkout\.stripe\.com\//);
    const setupIntent = stripe.completeSetup(session.id, TEST_CARDS.visa);
    expect(await stripe.retrieveCheckoutSession(session.id)).toMatchObject({ setupIntent });
    expect(await stripe.retrieveSetupIntent(setupIntent)).toMatchObject({
      status: 'succeeded',
      customer,
      paymentMethod: TEST_CARDS.visa,
      metadata: { meterline_customer_id: 'c', tenant_id: 't' },
    });
  });
});
