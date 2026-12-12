import { randomUUID } from 'node:crypto';

import { insertEvents, insertRejections } from '@meterline/clickhouse';
import { createTestClickHouse } from '@meterline/clickhouse/testing';
import type { TestClickHouse } from '@meterline/clickhouse/testing';
import { advanceWatermark, registerEvents } from '@meterline/db';
import { createTestDatabase, seedTenant } from '@meterline/db/testing';
import type { SeededTenant, TestDatabase } from '@meterline/db/testing';
import { connectOffsetReader, connectProducer, encodeEnvelope, messageKey } from '@meterline/log';
import type { LogProducer, OffsetReader } from '@meterline/log';
import { brokers, createTopic, silentLogger } from '@meterline/log/testing';
import { connectRedis } from '@meterline/redis';
import type { Redis } from '@meterline/redis';
import type { INestApplication } from '@nestjs/common';
import type { NodeAdapter } from '@nestjs/platform-node';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';

import { createApiApp } from '../src/app.ts';
import { wireApi } from '../src/wire.ts';

// Provided by the db, clickhouse, log and redis global setups of the integration run.
declare module 'vitest' {
  export interface ProvidedContext {
    pgAdminUrl: string;
    clickhouse: { url: string; username: string; password: string };
    redpanda: { brokers: string };
    redis: { url: string };
  }
}

const PARTITIONS = 3;

let t: TestDatabase;
let ch: TestClickHouse;
let redis: Redis;
let offsets: OffsetReader;
let producer: LogProducer;
let app: INestApplication;
let topic: string;
let a: SeededTenant;
let b: SeededTenant;
const adminKey = {
  a: `ml_admin_${randomUUID()}`,
  b: `ml_admin_${randomUUID()}`,
  c: `ml_admin_${randomUUID()}`,
};
const ingestKey = { a: `ml_ingest_${randomUUID()}` };

async function addKey(tenantId: string, scope: 'admin' | 'ingest', token: string): Promise<void> {
  await t.admin.query(
    `INSERT INTO api_keys (tenant_id, name, scope, display_prefix, key_hash)
     VALUES ($1, $2, $3::api_key_scope, $4, sha256(convert_to($5, 'UTF8')))`,
    [tenantId, scope, scope, token.slice(0, 14), token],
  );
}

/** Run in reverse after the tests; registered as each resource opens, so a failed setup still cleans up. */
const cleanups: (() => Promise<unknown>)[] = [];

beforeAll(async () => {
  t = await createTestDatabase();
  cleanups.push(() => t.drop());
  ch = await createTestClickHouse();
  cleanups.push(() => ch.drop());
  a = await seedTenant(t.admin, 'ACME');
  b = await seedTenant(t.admin, 'GLOBEX');
  await addKey(a.tenantId, 'admin', adminKey.a);
  await addKey(b.tenantId, 'admin', adminKey.b);
  const c = await seedTenant(t.admin, 'INITECH');
  await addKey(c.tenantId, 'admin', adminKey.c);
  await addKey(a.tenantId, 'ingest', ingestKey.a);
  topic = await createTopic(PARTITIONS);
  redis = await connectRedis({ url: inject('redis').url, onError: () => undefined });
  cleanups.push(() => redis.close());
  offsets = await connectOffsetReader({
    brokers: brokers(),
    clientId: 'api-test',
    logger: silentLogger,
  });
  cleanups.push(() => offsets.disconnect());
  producer = await connectProducer({
    brokers: brokers(),
    clientId: 'api-test',
    logger: silentLogger,
  });
  cleanups.push(() => producer.disconnect());
  app = await createApiApp(
    wireApi({
      db: t.db,
      clickhouse: ch.client,
      redis,
      offsets,
      logger: silentLogger,
      clock: { nowMs: () => Date.now() },
      eventsTopic: topic,
    }),
  );
  cleanups.push(() => app.close());
});
afterAll(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup();
});

function get(url: string, token?: string) {
  const adapter = app.getHttpAdapter() as unknown as NodeAdapter;
  return adapter.inject({
    method: 'GET',
    url,
    headers: token === undefined ? {} : { authorization: `Bearer ${token}` },
  });
}

const EVENT_TS = Date.UTC(2026, 11, 3, 18, 0);

/** Appends the event to the topic, as ingest would; the sink has not stored it yet. */
async function append(tenantId: string, customerId: string, txn: string): Promise<void> {
  await producer.send(topic, [
    {
      key: messageKey(tenantId, txn),
      value: encodeEnvelope({
        v: 1,
        tenant_id: tenantId,
        customer_id: customerId,
        code: 'llm_tokens',
        ts: EVENT_TS,
        txn,
        props: '{"tokens":123456789.123456789012}',
        received_at: EVENT_TS + 5,
      }),
    },
  ]);
}

/** What the sink does for one stored copy (LLD 3 §3.1), then marks every partition caught up. */
async function store(tenantId: string, customerId: string, txn: string): Promise<void> {
  await insertEvents(
    ch.client,
    [
      {
        tenantId,
        customerId,
        code: 'llm_tokens',
        timestampMs: EVENT_TS,
        transactionId: txn,
        properties: '{"tokens":123456789.123456789012}',
        receivedAtMs: EVENT_TS + 5,
        sourcePartition: 0,
        sourceOffset: 0n,
      },
    ],
    `api-test:${randomUUID()}`,
  );
  await t.db.withSinkTx((tx) =>
    tx.asTenant(tenantId, () =>
      registerEvents(tx, tenantId, [
        { transactionId: txn, customerId, eventTs: new Date(EVENT_TS) },
      ]),
    ),
  );
  await catchUp();
}

async function catchUp(): Promise<void> {
  const ends = await offsets.endOffsets(topic);
  await t.db.withSinkTx(async (tx) => {
    for (const [partition, end] of ends) await advanceWatermark(tx, topic, partition, end);
  });
}

describe('authentication and errors (LLD 6 §1)', () => {
  it.each([
    ['no key', undefined],
    ['an unknown key', 'ml_admin_unknown'],
  ])('answers %s with 401 Problem Details and a request id', async (_, token) => {
    const res = await get('/v1/events/evt_1', token);
    expect(res.statusCode).toBe(401);
    expect(res.headers['content-type']).toBe('application/problem+json');
    const body = res.json<{ request_id: string }>();
    expect(body).toMatchObject({
      type: 'https://meterline.ibrahimhamdani.dev/docs/errors/unauthorized',
      status: 401,
      code: 'unauthorized',
    });
    expect(body.request_id).toMatch(/^req_[0-9a-f]{32}$/);
    expect(res.headers['x-request-id']).toBe(body.request_id);
  });

  it('refuses an ingest key with 403 (FR-TEN-04)', async () => {
    const res = await get('/v1/events/evt_1', ingestKey.a);
    expect(res.statusCode).toBe(403);
    expect(res.json()).toMatchObject({ code: 'insufficient_scope' });
  });

  it('answers an unknown route with a 404 Problem', async () => {
    const res = await get('/v1/nothing-here', adminKey.a);
    expect(res.statusCode).toBe(404);
    expect(res.json()).toMatchObject({ code: 'not_found' });
  });

  it('refuses a transaction_id longer than 128 characters with 400, accepts 128', async () => {
    const res = await get(`/v1/events/${'x'.repeat(129)}`, adminKey.a);
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({
      code: 'invalid_request',
      detail: 'transaction_id must be 1 to 128 printable ASCII characters',
    });
    await catchUp();
    const longest = await get(`/v1/events/${'x'.repeat(128)}`, adminKey.a);
    expect(longest.statusCode).toBe(404);
    expect(longest.json()).toMatchObject({ code: 'not_found' });
  });

  it('limits a tenant to 50 requests/s with 429 and Retry-After, per tenant (LLD 6 §1)', async () => {
    // An invalid id is refused by the handler after the guard, so each request is cheap.
    const url = `/v1/events/${'x'.repeat(129)}`;
    const responses = await Promise.all(Array.from({ length: 70 }, () => get(url, adminKey.c)));
    const limited = responses.filter((r) => r.statusCode === 429);
    expect(limited.length).toBeGreaterThan(0);
    expect(responses.filter((r) => r.statusCode === 400).length).toBeLessThan(70);
    expect(limited[0]?.headers['retry-after']).toMatch(/^[1-9][0-9]*$/);
    expect(limited[0]?.json()).toMatchObject({ code: 'rate_limited', status: 429 });
    // Another tenant's bucket is untouched.
    expect((await get(url, adminKey.b)).statusCode).toBe(400);
  });

  it('serves health without a key', async () => {
    expect((await get('/health/live')).statusCode).toBe(200);
    const ready = await get('/health/ready');
    expect(ready.statusCode).toBe(200);
    expect(ready.json()).toEqual({ status: 'ready' });
  });
});

describe('GET /v1/events/{transaction_id} (FR-ING-10, ADR-019)', () => {
  it('shows a counted event with its duplicates and the exact stored properties (FR-ING-04)', async () => {
    await append(a.tenantId, a.customerId, 'evt_counted');
    await store(a.tenantId, a.customerId, 'evt_counted');
    // Four more copies reach the sink: each is counted as a duplicate (BR-10).
    for (let i = 0; i < 4; i += 1) await store(a.tenantId, a.customerId, 'evt_counted');

    const res = await get('/v1/events/evt_counted', adminKey.a);
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain('"properties":{"tokens":123456789.123456789012}');
    const body = res.json<{ first_seen_at: string; last_duplicate_at: string }>();
    expect(body).toMatchObject({
      transaction_id: 'evt_counted',
      status: 'counted',
      customer: { id: a.customerId, external_id: 'cust-1' },
      timestamp: '2026-12-03T18:00:00.000Z',
      duplicate_count: 4,
      event: { code: 'llm_tokens', received_at: '2026-12-03T18:00:00.005Z' },
    });
    expect(Date.parse(body.first_seen_at)).toBeLessThanOrEqual(Date.parse(body.last_duplicate_at));
  });

  it('decodes a percent-encoded transaction_id', async () => {
    const txn = 'order 42/line#7';
    await store(a.tenantId, a.customerId, txn);
    const res = await get(`/v1/events/${encodeURIComponent(txn)}`, adminKey.a);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ transaction_id: txn, status: 'counted' });
  });

  it('shows a rejected event with its stage and reason', async () => {
    await insertRejections(ch.client, [
      {
        tenantId: a.tenantId,
        rejectedAtMs: EVENT_TS,
        stage: 'ingest',
        reason: 'unknown_customer',
        transactionId: 'evt_rejected',
        sample: '{}',
      },
    ]);
    const res = await get('/v1/events/evt_rejected', adminKey.a);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      transaction_id: 'evt_rejected',
      status: 'rejected',
      rejections: [
        { stage: 'ingest', reason: 'unknown_customer', rejected_at: '2026-12-03T18:00:00.000Z' },
      ],
    });
  });

  it('answers pending while the sink is behind, then counted once it stores the event', async () => {
    await catchUp();
    await append(a.tenantId, a.customerId, 'evt_in_flight');
    const pending = await get('/v1/events/evt_in_flight', adminKey.a);
    expect(pending.statusCode).toBe(200);
    expect(pending.json()).toEqual({ transaction_id: 'evt_in_flight', status: 'pending' });

    await store(a.tenantId, a.customerId, 'evt_in_flight');
    expect((await get('/v1/events/evt_in_flight', adminKey.a)).json()).toMatchObject({
      status: 'counted',
      duplicate_count: 0,
    });
  });

  it('answers 404 not_found for an unknown id once the sink has caught up', async () => {
    await catchUp();
    const res = await get('/v1/events/evt_never_sent', adminKey.a);
    expect(res.statusCode).toBe(404);
    expect(res.json()).toMatchObject({ code: 'not_found', status: 404 });
  });

  it("isolation: tenant B's key on tenant A's transaction_id returns 404 (FR-TEN-07)", async () => {
    await store(a.tenantId, a.customerId, 'evt_only_a');
    await insertRejections(ch.client, [
      {
        tenantId: a.tenantId,
        rejectedAtMs: EVENT_TS,
        stage: 'sink',
        reason: 'invalid_envelope',
        transactionId: 'evt_rejected_a',
        sample: '{}',
      },
    ]);
    expect((await get('/v1/events/evt_only_a', adminKey.a)).statusCode).toBe(200);
    for (const txn of ['evt_only_a', 'evt_rejected_a']) {
      const res = await get(`/v1/events/${txn}`, adminKey.b);
      expect(res.statusCode).toBe(404);
      expect(res.json()).toMatchObject({ code: 'not_found' });
    }
  });
});
