import { signedStripeEvent } from '@meterline/stripe/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { STRIPE_WEBHOOK_SECRET, startApi } from './support.ts';
import type { ApiHarness } from './support.ts';

let api: ApiHarness;

beforeAll(async () => {
  api = await startApi();
});
afterAll(async () => {
  await api.close();
});

const URL = '/v1/stripe/webhook';
let seq = 0;

function event(type = 'payment_intent.succeeded') {
  seq += 1;
  return {
    id: `evt_test_${String(seq)}_${String(Date.now())}`,
    type,
    object: { id: `pi_test_${String(seq)}`, object: 'payment_intent', status: 'succeeded' },
  };
}

const deliver = (body: string, signature?: string) =>
  api.request('POST', URL, {
    body,
    headers: signature === undefined ? {} : { 'stripe-signature': signature },
  });

async function inbox(eventId: string) {
  const { rows } = await api.t.admin.query<{
    type: string;
    object_id: string;
    processed_at: Date | null;
  }>('SELECT type, object_id, processed_at FROM stripe_event_inbox WHERE stripe_event_id = $1', [
    eventId,
  ]);
  return rows;
}

async function processJobs(eventId: string) {
  const { rows } = await api.t.admin.query<{ key: string; payload: unknown }>(
    `SELECT j.key, j.payload FROM graphile_worker._private_jobs j
       JOIN graphile_worker._private_tasks t ON t.id = j.task_id
      WHERE t.identifier = 'process_stripe_event' AND j.payload->>'eventId' = $1`,
    [eventId],
  );
  return rows;
}

describe('POST /v1/stripe/webhook (LLD 5 §A.3)', () => {
  it('stores a signed event once and queues its processing in the same transaction', async () => {
    const ev = event();
    const { body, signature } = signedStripeEvent(STRIPE_WEBHOOK_SECRET, ev);
    const res = await deliver(body, signature);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ received: true });
    expect(await inbox(ev.id)).toEqual([
      { type: 'payment_intent.succeeded', object_id: ev.object.id, processed_at: null },
    ]);
    expect(await processJobs(ev.id)).toEqual([{ key: `se:${ev.id}`, payload: { eventId: ev.id } }]);

    // Stripe delivers at least once: the duplicate is answered 200 and stored nothing new.
    const again = await deliver(body, signature);
    expect(again.statusCode).toBe(200);
    expect(await inbox(ev.id)).toHaveLength(1);
    expect(await processJobs(ev.id)).toHaveLength(1);
  });

  it('accepts events in any order; each is stored for the worker to fetch', async () => {
    const failed = event('payment_intent.payment_failed');
    const succeeded = { ...event('payment_intent.succeeded'), object: failed.object };
    for (const ev of [succeeded, failed]) {
      const { body, signature } = signedStripeEvent(STRIPE_WEBHOOK_SECRET, ev);
      expect((await deliver(body, signature)).statusCode).toBe(200);
    }
    expect(await inbox(failed.id)).toHaveLength(1);
    expect(await inbox(succeeded.id)).toHaveLength(1);
  });

  it('refuses a bad signature, a missing one and an old timestamp with 400 (NFR-SEC-05)', async () => {
    const forged = event();
    const wrongKey = signedStripeEvent('whsec_someone_else', forged);
    const old = event();
    const stale = signedStripeEvent(
      STRIPE_WEBHOOK_SECRET,
      old,
      Math.floor(Date.now() / 1000) - 301,
    );
    const tampered = signedStripeEvent(STRIPE_WEBHOOK_SECRET, event());
    const cases: [string, string, string | undefined][] = [
      ['wrong secret', wrongKey.body, wrongKey.signature],
      ['missing header', wrongKey.body, undefined],
      ['older than 300 s', stale.body, stale.signature],
      ['body changed', tampered.body.replace('succeeded', 'canceled'), tampered.signature],
    ];
    for (const [name, body, signature] of cases) {
      const res = await deliver(body, signature);
      expect(res.statusCode, name).toBe(400);
      expect(res.json<{ code: string }>().code, name).toBe('invalid_signature');
    }
    expect(await inbox(forged.id)).toEqual([]);
    expect(await inbox(old.id)).toEqual([]);
  });

  it('refuses a body over 1 MB with 413', async () => {
    const res = await api.request('POST', URL, {
      body: 'x'.repeat(1024 * 1024 + 1),
      headers: { 'stripe-signature': 't=1,v1=00' },
    });
    expect(res.statusCode).toBe(413);
  });

  it('needs no API key, and an API key does not bypass the signature', async () => {
    const { body } = signedStripeEvent(STRIPE_WEBHOOK_SECRET, event());
    const tenant = await api.tenant('ACME');
    const res = await api.request('POST', URL, {
      body,
      token: tenant.adminKey,
      headers: { 'stripe-signature': 't=1,v1=00' },
    });
    expect(res.statusCode).toBe(400);
  });
});
