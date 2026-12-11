import { decodeEnvelope } from '@meterline/log';
import { describe, expect, it } from 'vitest';

import { createCustomerResolver } from '../src/customers.ts';
import { createIngest } from '../src/ingest.ts';
import { createTenantLimits } from '../src/tenant-limits.ts';
import {
  acceptance,
  clockAt,
  CUSTOMER,
  fakeCustomerCache,
  fakeLimiter,
  fakeProducer,
  KEY_ID,
  TENANT,
} from './fakes.ts';
import type { CustomerAcceptance } from '@meterline/db';
import type { TakeResult } from '@meterline/redis';

const NOW = Date.parse('2026-12-11T14:05:00.000Z');
const KEY = { tenantId: TENANT, keyId: KEY_ID };
const LIMIT = { ratePerSecond: 2000, burst: 10_000 };

function event(overrides: Record<string, unknown> = {}) {
  return {
    transaction_id: 'req_1',
    customer_external_id: 'acme-prod',
    code: 'llm_tokens',
    timestamp: '2026-12-11T14:03:22.418Z',
    properties: { tokens: 1200 },
    ...overrides,
  };
}

function setup(
  options: {
    customers?: Record<string, CustomerAcceptance>;
    take?: TakeResult;
    failTopic?: string;
  } = {},
) {
  const producer = fakeProducer((topic) => topic === options.failTopic);
  const limiter = fakeLimiter(options.take);
  const loads: string[] = [];
  const lost: unknown[] = [];
  const customers = options.customers ?? { 'acme-prod': acceptance() };
  const ingest = createIngest({
    limits: createTenantLimits({ clock: clockAt(NOW), load: () => Promise.resolve(LIMIT) }),
    limiter,
    customers: createCustomerResolver({
      cache: fakeCustomerCache(),
      load: (_t, ext) => (loads.push(ext), Promise.resolve(customers[ext] ?? null)),
      onCacheError: () => undefined,
    }),
    producer,
    maxEvents: 1000,
    onRejectionsLost: (e) => lost.push(e),
  });
  return { ingest, producer, limiter, loads, lost };
}

const batch = (...events: unknown[]) => JSON.stringify({ events });

describe('ingest (LLD 3 §2)', () => {
  it('appends accepted events to events.raw.v1 keyed tenant:txn, then answers 202', async () => {
    const { ingest, producer } = setup();
    const outcome = await ingest.ingest(
      KEY,
      batch(event(), event({ transaction_id: 'req_2' })),
      'batch',
      NOW,
    );
    expect(outcome).toEqual({ status: 202, body: { accepted: 2, rejected: [] } });
    expect(producer.sent).toHaveLength(1);
    const [send] = producer.sent;
    expect(send?.topic).toBe('events.raw.v1');
    expect(send?.messages.map((m) => m.key)).toEqual([`${TENANT}:req_1`, `${TENANT}:req_2`]);
    expect(decodeEnvelope(send?.messages[0]?.value ?? null)).toEqual({
      ok: true,
      envelope: {
        v: 1,
        tenant_id: TENANT,
        customer_id: CUSTOMER,
        code: 'llm_tokens',
        ts: Date.parse('2026-12-11T14:03:22.418Z'),
        txn: 'req_1',
        props: '{"tokens":1200}',
        received_at: NOW,
      },
    });
  });

  it('keeps the exact number text from the body in props', async () => {
    const { ingest, producer } = setup();
    const body = batch(event()).replace('"tokens":1200', '"tokens":0.30000000000000001');
    await ingest.ingest(KEY, body, 'batch', NOW);
    const decoded = decodeEnvelope(producer.sent[0]?.messages[0]?.value ?? null);
    expect(decoded.ok && decoded.envelope.props).toBe('{"tokens":0.30000000000000001}');
  });

  it('accepts a single event at POST /v1/events', async () => {
    const { ingest } = setup();
    expect(await ingest.ingest(KEY, JSON.stringify(event()), 'single', NOW)).toEqual({
      status: 202,
      body: { accepted: 1, rejected: [] },
    });
  });

  it('lists rejections by index in request order, accepts the rest, and records them', async () => {
    const { ingest, producer } = setup({
      customers: {
        'acme-prod': acceptance(),
        gone: acceptance({ status: 'archived' }),
        late: acceptance({
          subscription: {
            startedAt: Date.parse('2026-11-01T00:00:00Z'),
            anchorDay: 1,
            currentPeriodStart: Date.parse('2026-12-01T00:00:00Z'),
          },
          graceHours: 24,
        }),
      },
    });
    const outcome = await ingest.ingest(
      KEY,
      batch(
        event({ customer_external_id: 'nobody', transaction_id: 'a' }),
        event({ transaction_id: 'b' }),
        event({ customer_external_id: 'gone', transaction_id: 'c' }),
        { customer_external_id: 'acme-prod', code: 'x', properties: {} },
        event({
          customer_external_id: 'late',
          transaction_id: 'e',
          timestamp: '2026-11-30T23:59:59.999Z',
        }),
        event({
          customer_external_id: 'late',
          transaction_id: 'f',
          timestamp: '2026-12-01T00:00:00.000Z',
        }),
      ),
      'batch',
      NOW,
    );
    expect(outcome).toEqual({
      status: 202,
      body: {
        accepted: 2,
        rejected: [
          { index: 0, transaction_id: 'a', reason: 'unknown_customer' },
          { index: 2, transaction_id: 'c', reason: 'unknown_customer' },
          {
            index: 3,
            transaction_id: null,
            reason: 'invalid_schema',
            detail: 'transaction_id is required',
          },
          {
            index: 4,
            transaction_id: 'e',
            reason: 'invalid_timestamp',
            detail: 'older than 2026-12-01T00:00:00.000Z, the start of the oldest open period',
          },
        ],
      },
    });
    const records = producer.sent.find((s) => s.topic === 'ingest.rejections.v1')?.messages ?? [];
    expect(records.map((m) => JSON.parse(m.value.toString()) as unknown)).toEqual([
      expect.objectContaining({
        v: 1,
        tenant_id: TENANT,
        stage: 'ingest',
        reason: 'unknown_customer',
        transaction_id: 'a',
        rejected_at: NOW,
      }),
      expect.objectContaining({ reason: 'unknown_customer', transaction_id: 'c' }),
      expect.objectContaining({ reason: 'invalid_schema', transaction_id: '' }),
      expect.objectContaining({ reason: 'invalid_timestamp', transaction_id: 'e' }),
    ]);
  });

  it('looks each distinct customer up once per request', async () => {
    const { ingest, loads } = setup();
    const events = Array.from({ length: 50 }, (_, i) => event({ transaction_id: `t${String(i)}` }));
    await ingest.ingest(KEY, batch(...events), 'batch', NOW);
    expect(loads).toEqual(['acme-prod']);
  });

  it('charges the rate limit by the number of events in the request', async () => {
    const { ingest, limiter } = setup();
    await ingest.ingest(KEY, batch(event(), event({ transaction_id: 'x' }), {}), 'batch', NOW);
    expect(limiter.calls).toEqual([{ tenantId: TENANT, cost: 3, limit: LIMIT }]);
  });

  it('answers 429 with Retry-After and sends nothing when the limit is exhausted', async () => {
    const { ingest, producer } = setup({ take: { allowed: false, retryAfterSeconds: 3 } });
    expect(await ingest.ingest(KEY, batch(event()), 'batch', NOW)).toEqual({
      status: 'error',
      code: 'rate_limited',
      retryAfterSeconds: 3,
    });
    expect(producer.sent).toEqual([]);
  });

  it.each([
    ['invalid JSON', '{"events": [', 'batch', { code: 'invalid_json' }],
    [
      'a missing events array',
      '{}',
      'batch',
      { code: 'invalid_request', detail: 'events must be an array' },
    ],
  ] as const)('answers 400 for %s', async (_case, body, mode, expected) => {
    const { ingest, producer, limiter } = setup();
    expect(await ingest.ingest(KEY, body, mode, NOW)).toEqual({ status: 'error', ...expected });
    expect(limiter.calls).toEqual([]);
    expect(producer.sent).toEqual([]);
  });

  it('answers 503 with Retry-After 2 when the log does not acknowledge, accepting nothing', async () => {
    const { ingest } = setup({ failTopic: 'events.raw.v1' });
    expect(await ingest.ingest(KEY, batch(event()), 'batch', NOW)).toMatchObject({
      status: 'error',
      code: 'service_unavailable',
      retryAfterSeconds: 2,
    });
  });

  it('still answers 202 when only the rejection records cannot be written', async () => {
    const { ingest, lost } = setup({ failTopic: 'ingest.rejections.v1' });
    const outcome = await ingest.ingest(
      KEY,
      batch(event(), event({ customer_external_id: 'nobody' })),
      'batch',
      NOW,
    );
    expect(outcome).toMatchObject({ status: 202, body: { accepted: 1 } });
    expect(lost).toHaveLength(1);
  });

  it('sends nothing to events.raw.v1 when every event is rejected', async () => {
    const { ingest, producer } = setup();
    const outcome = await ingest.ingest(
      KEY,
      batch(event({ customer_external_id: 'nobody' })),
      'batch',
      NOW,
    );
    expect(outcome).toMatchObject({ status: 202, body: { accepted: 0 } });
    expect(producer.sent.map((s) => s.topic)).toEqual(['ingest.rejections.v1']);
  });
});
