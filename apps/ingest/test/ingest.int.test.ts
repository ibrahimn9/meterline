import { randomUUID } from 'node:crypto';

import type { EnvelopeV1, RejectionRecordV1 } from '@meterline/contracts';
import { createTestDatabase, seedTenant } from '@meterline/db/testing';
import type { SeededTenant, TestDatabase } from '@meterline/db/testing';
import { connectProducer, decodeEnvelope, TOPICS } from '@meterline/log';
import type { LogProducer } from '@meterline/log';
import { createLogger } from '@meterline/observability';
import { MeterlineClient, rawNumber } from '@meterline/sdk';
import type { Rejection } from '@meterline/sdk';
import { connectRedis } from '@meterline/redis';
import type { Redis } from '@meterline/redis';
import { startRedpanda } from '@meterline/testing';
import type { INestApplication } from '@nestjs/common';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { inject } from 'vitest';

import { createIngestApp } from '../src/app.ts';
import { wireIngest } from '../src/wire.ts';
import type { IngestParts } from '../src/wire.ts';
import { brokers, ensureTopics, http, readTopic } from './support.ts';

const logger = createLogger({ service: 'ingest-test', level: 'silent' });
const MAX_BODY = 4096;

let t: TestDatabase;
let a: SeededTenant;
let b: SeededTenant;
let redis: Redis;
let producer: LogProducer;
let app: INestApplication;
let request: ReturnType<typeof http>;

function parts(overrides: Partial<IngestParts> = {}): IngestParts {
  return {
    db: t.db,
    redis,
    producer,
    logger,
    clock: { nowMs: () => Date.now() },
    maxEvents: 1000,
    maxBodyBytes: MAX_BODY,
    instances: 1,
    ...overrides,
  };
}

beforeAll(async () => {
  t = await createTestDatabase();
  a = await seedTenant(t.admin, 'ACME');
  b = await seedTenant(t.admin, 'GLOBEX');
  await ensureTopics([
    { topic: TOPICS.eventsRaw, partitions: 12 },
    { topic: TOPICS.ingestRejections, partitions: 3 },
  ]);
  redis = await connectRedis({ url: inject('redis').url, onError: () => undefined });
  producer = await connectProducer({ brokers: brokers(), clientId: 'ingest-test', logger });
  app = await createIngestApp(wireIngest(parts()), logger);
  request = http(app);
});
afterAll(async () => {
  await app.close();
  await producer.disconnect();
  await redis.close();
  await t.drop();
});

/** A recent timestamp, inside the seeded subscription's open period. */
const recent = (): string => new Date(Date.now() - 60_000).toISOString();

function event(txn: string, customer = 'cust-1', properties: unknown = { tokens: 1200 }) {
  return {
    transaction_id: txn,
    customer_external_id: customer,
    code: 'llm_tokens',
    timestamp: recent(),
    properties,
  };
}

async function envelopesFor(txns: string[]): Promise<EnvelopeV1[]> {
  const wanted = new Set(txns);
  const decode = (values: Buffer[]) =>
    values.flatMap((v) => {
      const d = decodeEnvelope(v);
      return d.ok && wanted.has(d.envelope.txn) ? [d.envelope] : [];
    });
  return decode(
    await readTopic(TOPICS.eventsRaw, (values) => decode(values).length >= txns.length),
  );
}

describe('POST /v1/events/batch end to end (LLD 3 §1–§2, FR-ING-07)', () => {
  it('puts every event acknowledged with 202 into events.raw.v1, with its customer and exact props', async () => {
    const run = randomUUID();
    const txns = Array.from({ length: 5 }, (_, i) => `${run}-${String(i)}`);
    const body = JSON.stringify({
      events: [...txns.map((x) => event(x)), event(`${run}-unknown`, 'nobody')],
    })
      // Text a double cannot hold: it must reach the log unchanged.
      .replace('"tokens":1200', '"tokens":12345678901234567891');

    const res = await request('POST', '/v1/events/batch', { token: 'key-ACME', body });
    expect(res.statusCode).toBe(202);
    expect(res.headers['x-request-id']).toMatch(/^req_[0-9a-f]{32}$/);
    expect(res.json()).toEqual({
      accepted: 5,
      rejected: [{ index: 5, transaction_id: `${run}-unknown`, reason: 'unknown_customer' }],
    });

    const envelopes = await envelopesFor(txns);
    expect(envelopes.map((e) => e.txn).sort()).toEqual([...txns].sort());
    for (const e of envelopes) {
      expect(e).toMatchObject({
        tenant_id: a.tenantId,
        customer_id: a.customerId,
        code: 'llm_tokens',
      });
    }
    expect(envelopes.find((e) => e.txn === txns[0])?.props).toBe('{"tokens":12345678901234567891}');

    const rejections = await readTopic(TOPICS.ingestRejections, (values) =>
      values.some((v) => v.toString().includes(`${run}-unknown`)),
    );
    const record = rejections
      .map((v) => JSON.parse(v.toString()) as RejectionRecordV1)
      .find((r) => r.transaction_id === `${run}-unknown`);
    expect(record).toMatchObject({
      v: 1,
      tenant_id: a.tenantId,
      stage: 'ingest',
      reason: 'unknown_customer',
    });
  });

  it("keeps tenants apart: A's key never reaches B's customers (FR-TEN-07)", async () => {
    await t.admin.query(
      `INSERT INTO customers (tenant_id, external_id) VALUES ($1, 'globex-only')`,
      [b.tenantId],
    );
    const run = randomUUID();
    const res = await request('POST', '/v1/events/batch', {
      token: 'key-ACME',
      body: JSON.stringify({
        events: [event(`${run}-b`, 'globex-only'), event(`${run}-a`, 'cust-1')],
      }),
    });
    expect(res.json()).toEqual({
      accepted: 1,
      rejected: [{ index: 0, transaction_id: `${run}-b`, reason: 'unknown_customer' }],
    });
    // Both tenants have a 'cust-1'; A's key resolves to A's.
    const [envelope] = await envelopesFor([`${run}-a`]);
    expect(envelope).toMatchObject({ tenant_id: a.tenantId, customer_id: a.customerId });
  });

  it('accepts one event at POST /v1/events', async () => {
    const res = await request('POST', '/v1/events', {
      token: 'key-ACME',
      body: JSON.stringify(event(randomUUID())),
    });
    expect(res.statusCode).toBe(202);
    expect(res.json()).toEqual({ accepted: 1, rejected: [] });
  });
});

describe('refusals (LLD 3 §1 status table)', () => {
  const problem = (res: { json: () => unknown; headers: Record<string, unknown> }) => {
    expect(res.headers['content-type']).toBe('application/problem+json');
    return res.json() as { code: string; status: number; request_id: string };
  };

  it('401 without a key and with an unknown key', async () => {
    for (const token of [undefined, 'ml_ingest_unknown']) {
      const res = await request('POST', '/v1/events/batch', {
        ...(token === undefined ? {} : { token }),
        body: '{"events":[]}',
      });
      expect(res.statusCode).toBe(401);
      expect(problem(res)).toMatchObject({ code: 'unauthorized', status: 401 });
    }
  });

  it('403 for an admin key', async () => {
    await t.admin.query(
      `INSERT INTO api_keys (tenant_id, name, scope, display_prefix, key_hash)
       VALUES ($1, 'admin', 'admin', 'ml_admin_x', sha256(convert_to('admin-ACME', 'UTF8')))`,
      [a.tenantId],
    );
    const res = await request('POST', '/v1/events/batch', {
      token: 'admin-ACME',
      body: '{"events":[]}',
    });
    expect(res.statusCode).toBe(403);
    expect(problem(res).code).toBe('insufficient_scope');
  });

  it('413 above the body limit, and closes the connection', async () => {
    const res = await request('POST', '/v1/events/batch', {
      token: 'key-ACME',
      body: JSON.stringify({ events: [event('x', 'cust-1', { pad: 'x'.repeat(MAX_BODY) })] }),
    });
    expect(res.statusCode).toBe(413);
    expect(res.headers.connection).toBe('close');
    expect(problem(res).code).toBe('payload_too_large');
  });

  it('400 for a body that is not JSON', async () => {
    const res = await request('POST', '/v1/events/batch', {
      token: 'key-ACME',
      body: '{"events": [',
    });
    expect(res.statusCode).toBe(400);
    expect(problem(res).code).toBe('invalid_json');
  });

  it("429 with Retry-After once the tenant's burst is used up (FR-ING-08)", async () => {
    // B has not sent anything yet, so its limits are read fresh.
    await t.admin.query(
      'UPDATE tenants SET ingest_rate_per_s = 1, ingest_burst = 2 WHERE id = $1',
      [b.tenantId],
    );
    // A request larger than the burst passes once on the full allowance (ADR-016) …
    const body = JSON.stringify({ events: [event('1'), event('2'), event('3')] });
    const first = await request('POST', '/v1/events/batch', { token: 'key-GLOBEX', body });
    expect(first.statusCode).toBe(202);
    // … and is charged in full, so the next one waits.
    const res = await request('POST', '/v1/events/batch', { token: 'key-GLOBEX', body });
    expect(res.statusCode).toBe(429);
    expect(Number(res.headers['retry-after'])).toBeGreaterThanOrEqual(1);
    expect(problem(res).code).toBe('rate_limited');
  });
});

describe('health (tech spec §5)', () => {
  it('is live and ready with Redis and Redpanda up', async () => {
    expect((await request('GET', '/health/live')).json()).toEqual({ status: 'ok' });
    const ready = await request('GET', '/health/ready');
    expect(ready.statusCode).toBe(200);
  });
});

describe('when the log is gone (FR-ING-07)', () => {
  it('answers 503 with Retry-After 2, and readiness fails', async () => {
    const own = await startRedpanda();
    await ensureTopics([{ topic: TOPICS.eventsRaw, partitions: 1 }], own.brokers);
    const lostProducer = await connectProducer({
      brokers: own.brokers,
      clientId: 'ingest-test',
      logger,
    });
    const lostApp = await createIngestApp(wireIngest(parts({ producer: lostProducer })), logger);
    try {
      await own.container.stop();
      const res = await http(lostApp)('POST', '/v1/events/batch', {
        token: 'key-ACME',
        body: JSON.stringify({ events: [event(randomUUID())] }),
      });
      expect(res.statusCode).toBe(503);
      expect(res.headers['retry-after']).toBe('2');
      expect(res.json<{ code: string }>().code).toBe('service_unavailable');
      expect((await http(lostApp)('GET', '/health/ready')).statusCode).toBe(503);
    } finally {
      await lostApp.close();
      await lostProducer.disconnect();
    }
  }, 60_000);
});

describe('metrics (LLD 3 §6, NFR-OBS-01)', () => {
  it('counts events by tenant, outcome and reason, and times requests and the produce', async () => {
    const wired = wireIngest(parts());
    const own = await createIngestApp(wired, logger);
    try {
      const send = http(own);
      const run = randomUUID();
      const res = await send('POST', '/v1/events/batch', {
        token: 'key-ACME',
        body: JSON.stringify({
          events: [event(`${run}-1`), event(`${run}-2`), event(`${run}-3`, 'nobody')],
        }),
      });
      expect(res.statusCode).toBe(202);
      expect((await send('POST', '/v1/events', { body: '{}' })).statusCode).toBe(401);

      const text = await wired.registry.metrics();
      expect(text).toContain(
        `ingest_events_total{tenant="${a.tenantId}",outcome="accepted",reason=""} 2`,
      );
      expect(text).toContain(
        `ingest_events_total{tenant="${a.tenantId}",outcome="rejected",reason="unknown_customer"} 1`,
      );
      expect(text).toContain(
        'ingest_request_duration_seconds_count{route="/v1/events/batch",status="202"} 1',
      );
      expect(text).toContain(
        'ingest_request_duration_seconds_count{route="/v1/events",status="401"} 1',
      );
      expect(text).toContain('ingest_produce_duration_seconds_count 1');
    } finally {
      await own.close();
    }
  });
});

describe('@meterline/sdk against the running ingest (FR-SDK-01)', () => {
  it('delivers batched events with exact numbers and reports the rejected one', async () => {
    const own = await createIngestApp(wireIngest(parts()), logger);
    await own.listen(0, '127.0.0.1');
    try {
      const rejections: Rejection[] = [];
      const sdk = new MeterlineClient({
        apiKey: 'key-ACME',
        baseUrl: await own.getUrl(),
        onRejected: (r) => rejections.push(...r),
      });
      const run = randomUUID();
      const ids = [
        sdk.track({
          customerId: 'cust-1',
          code: 'llm_tokens',
          timestamp: new Date(Date.now() - 60_000),
          properties: { tokens: rawNumber('12345678901234567891') },
          transactionId: `${run}-1`,
        }),
        sdk.track({ customerId: 'cust-1', code: 'llm_tokens', properties: { tokens: 5 } }),
        sdk.track({ customerId: 'nobody', code: 'llm_tokens', properties: { tokens: 1 } }),
      ];
      expect(await sdk.close()).toEqual({ accepted: 2, rejected: 1, failed: 0 });
      expect(rejections).toEqual([{ transactionId: ids[2], reason: 'unknown_customer' }]);

      const envelopes = await envelopesFor([ids[0] ?? '', ids[1] ?? '']);
      expect(envelopes.find((e) => e.txn === `${run}-1`)?.props).toBe(
        '{"tokens":12345678901234567891}',
      );
    } finally {
      await own.close();
    }
  });
});
