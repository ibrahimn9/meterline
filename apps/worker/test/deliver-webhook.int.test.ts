import { emitWebhook, insertEndpoint, insertEndpointSecret } from '@meterline/db';
import { generateSecret, secretContext, verifySignature } from '@meterline/webhooks';
import type { Runner } from 'graphile-worker';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { deliverWebhook } from '../src/deliver-webhook.ts';
import { startWorker } from '../src/runner.ts';
import { createHarness, seedBilling } from './support.ts';
import type { Billing, Harness } from './support.ts';

let h: Harness;
let acme: Billing;
const NOW = '2026-12-12T10:00:00.000Z';
const NOW_S = Date.parse(NOW) / 1000;

beforeAll(async () => {
  h = await createHarness();
  acme = await seedBilling(h.t, 'ACME', {
    startedAt: '2026-11-01T00:00:00Z',
    anchorDay: 1,
    firstPeriodEnd: '2026-12-01T00:00:00Z',
  });
  h.setNow(NOW);
});
afterAll(async () => {
  await h.close();
});

/** An endpoint at `path` of the test receiver, with one secret per entry of `secrets`. */
async function endpoint(path: string, host?: string, secrets = [generateSecret()]) {
  const url = h.receiver.url(path, host);
  const id = await h.t.db.withTenantTx(acme.tenantId, async (tx) => {
    const created = await insertEndpoint(tx, acme.tenantId, { url, eventTypes: ['invoice.paid'] });
    for (const secret of secrets) {
      const sealed = h.secretBox.seal(secret, secretContext(acme.tenantId, created.id));
      await insertEndpointSecret(tx, acme.tenantId, created.id, sealed);
    }
    return created.id;
  });
  return { id, secrets };
}

async function emitTo(
  endpointId: string,
  body = '{"type":"ping","data":{"n":12345678901234567891}}',
) {
  const emitted = await h.t.db.withTenantTx(acme.tenantId, (tx) =>
    emitWebhook(tx, acme.tenantId, 'ping', body, { endpointId }),
  );
  return { messageId: emitted.messageId, deliveryId: emitted.deliveryIds[0] ?? '' };
}

const deliver = (deliveryId: string) =>
  deliverWebhook(h.deps, { tenantId: acme.tenantId, deliveryId });

async function delivery(id: string) {
  const { rows } = await h.t.admin.query<{
    status: string;
    attempt_count: number;
    next_attempt_at: Date | null;
    last_status_code: number | null;
  }>(
    'SELECT status, attempt_count, next_attempt_at, last_status_code FROM webhook_deliveries WHERE id = $1',
    [id],
  );
  return rows[0];
}

async function attempts(id: string) {
  const { rows } = await h.t.admin.query<{ status_code: number | null; error: string | null }>(
    'SELECT status_code, error FROM webhook_attempts WHERE delivery_id = $1 ORDER BY attempted_at, id',
    [id],
  );
  return rows;
}

async function jobRunAt(deliveryId: string): Promise<Date | undefined> {
  const { rows } = await h.t.admin.query<{ run_at: Date }>(
    'SELECT run_at FROM graphile_worker._private_jobs WHERE key = $1',
    [`${acme.tenantId}:wh:${deliveryId}`],
  );
  return rows[0]?.run_at;
}

describe('deliver_webhook (LLD 5 §B.3–B.4, FR-WHK-03..05)', () => {
  it('signs and sends the stored body byte for byte through the proxy', async () => {
    const hook = await endpoint('/ok');
    const { messageId, deliveryId } = await emitTo(hook.id);
    expect(await deliver(deliveryId)).toEqual({ kind: 'delivered', statusCode: 200 });

    const request = h.receiver.received.at(-1);
    // jsonb's text: every digit of the integer survives.
    expect(request?.body).toBe('{"data": {"n": 12345678901234567891}, "type": "ping"}');
    expect(request?.headers).toMatchObject({
      'webhook-id': `msg_${messageId}`,
      'webhook-timestamp': String(NOW_S),
      'content-type': 'application/json',
      'user-agent': 'Meterline-Webhooks/1',
    });
    const signed = {
      id: `msg_${messageId}`,
      timestamp: String(NOW_S),
      signature: String(request?.headers['webhook-signature']),
    };
    expect(verifySignature(hook.secrets[0] ?? '', signed, request?.body ?? '', NOW_S)).toBe(true);
    expect(h.proxy.tunnels.at(-1)).toBe(`receiver.test:${String(h.receiver.port)}`);
    expect(await delivery(deliveryId)).toEqual({
      status: 'delivered',
      attempt_count: 1,
      next_attempt_at: null,
      last_status_code: 200,
    });
    // A stale run of the same job sends nothing.
    const sent = h.receiver.received.length;
    expect(await deliver(deliveryId)).toEqual({ kind: 'skipped', reason: 'finished' });
    expect(h.receiver.received.length).toBe(sent);
  });

  it('retries on the schedule with jitter, then dead-letters after the 10th attempt', async () => {
    h.receiver.answer('/down', { status: 500, body: 'boom' });
    const hook = await endpoint('/down');
    const { deliveryId } = await emitTo(hook.id);
    h.setRandom(0.75); // +5% of each wait
    const first = await deliver(deliveryId);
    const runAt = new Date(Date.parse(NOW) + 5_250);
    expect(first).toEqual({ kind: 'retrying', attempts: 1, runAt });
    expect(await jobRunAt(deliveryId)).toEqual(runAt);
    expect(await delivery(deliveryId)).toMatchObject({
      status: 'retrying',
      attempt_count: 1,
      next_attempt_at: runAt,
      last_status_code: 500,
    });
    h.setRandom(0.5);
    for (let n = 2; n <= 9; n++) {
      expect((await deliver(deliveryId)).kind).toBe('retrying');
    }
    expect(await deliver(deliveryId)).toEqual({ kind: 'dead_lettered', attempts: 10 });
    expect(await delivery(deliveryId)).toMatchObject({
      status: 'dead_lettered',
      attempt_count: 10,
      next_attempt_at: null,
    });
    expect(await attempts(deliveryId)).toHaveLength(10);
  });

  it('waits longer when Retry-After asks for it', async () => {
    h.receiver.answer('/busy', { status: 503, headers: { 'retry-after': '120' } });
    const hook = await endpoint('/busy');
    const { deliveryId } = await emitTo(hook.id);
    expect(await deliver(deliveryId)).toEqual({
      kind: 'retrying',
      attempts: 1,
      runAt: new Date(Date.parse(NOW) + 120_000),
    });
  });

  it('disables the endpoint on 410 and stops its other deliveries (FR-WHK-04)', async () => {
    h.receiver.answer('/gone', { status: 410 });
    const hook = await endpoint('/gone');
    const first = await emitTo(hook.id);
    const second = await emitTo(hook.id);
    expect(await deliver(first.deliveryId)).toEqual({ kind: 'gone' });
    const { rows } = await h.t.admin.query(
      'SELECT status, disabled_reason FROM webhook_endpoints WHERE id = $1',
      [hook.id],
    );
    expect(rows).toEqual([{ status: 'disabled', disabled_reason: '410 Gone received' }]);
    const sent = h.receiver.received.length;
    expect(await deliver(second.deliveryId)).toEqual({ kind: 'endpoint_disabled' });
    expect(h.receiver.received.length).toBe(sent);
    expect((await delivery(second.deliveryId))?.status).toBe('endpoint_disabled');
  });

  it('signs with every valid secret during a rotation', async () => {
    const hook = await endpoint('/rotating', undefined, [generateSecret(), generateSecret()]);
    const { messageId, deliveryId } = await emitTo(hook.id);
    await deliver(deliveryId);
    const request = h.receiver.received.at(-1);
    const signature = String(request?.headers['webhook-signature']);
    expect(signature.split(' ')).toHaveLength(2);
    for (const secret of hook.secrets) {
      const signed = { id: `msg_${messageId}`, timestamp: String(NOW_S), signature };
      expect(verifySignature(secret, signed, request?.body ?? '', NOW_S)).toBe(true);
    }
  });

  it('records a host the proxy refuses and retries it, never connecting directly', async () => {
    h.proxy.deny('blocked.test');
    const hook = await endpoint('/hook', 'blocked.test');
    const { deliveryId } = await emitTo(hook.id);
    const sent = h.receiver.received.length;
    expect((await deliver(deliveryId)).kind).toBe('retrying');
    expect(await attempts(deliveryId)).toEqual([{ status_code: null, error: 'blocked_by_proxy' }]);
    expect(h.receiver.received.length).toBe(sent);
  });
});

describe('the worker runs queued deliveries (ADR-007)', () => {
  let runner: Runner;
  afterAll(async () => {
    await runner.stop();
  });

  it('delivers a message emitted in a transaction', async () => {
    const hook = await endpoint('/queued');
    runner = await startWorker(h.deps, {
      systemUrl: h.t.systemUrl,
      crontab: '',
      pollIntervalMs: 100,
    });
    const { deliveryId } = await emitTo(hook.id, '{"type":"ping"}');
    const deadline = Date.now() + 15_000;
    while ((await delivery(deliveryId))?.status !== 'delivered' && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    expect(await delivery(deliveryId)).toMatchObject({ status: 'delivered', attempt_count: 1 });
    expect(h.receiver.received.some((r) => r.path === '/queued')).toBe(true);
  });
});
