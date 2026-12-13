import { randomUUID } from 'node:crypto';

import { insertEvents, insertRejections } from '@meterline/clickhouse';
import type { EventRow } from '@meterline/clickhouse';
import { createTestClickHouse } from '@meterline/clickhouse/testing';
import type { TestClickHouse } from '@meterline/clickhouse/testing';
import { readWatermarks, txnKey } from '@meterline/db';
import { createTestDatabase, seedTenant } from '@meterline/db/testing';
import type { SeededTenant, TestDatabase } from '@meterline/db/testing';
import { connectProducer, encodeEnvelope, encodeRejection, messageKey } from '@meterline/log';
import type { LogMessage, LogProducer } from '@meterline/log';
import { brokers, committedOffsets, silentLogger, waitFor } from '@meterline/log/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { storeBatch } from '../src/event-sink.ts';
import type { EventSinkDeps } from '../src/event-sink.ts';
import { startSink } from '../src/wire.ts';
import { batchOf, createTopics, endOffsets, envelope, readAll } from './support.ts';

let t: TestDatabase;
let ch: TestClickHouse;
let a: SeededTenant;
let b: SeededTenant;

beforeAll(async () => {
  [t, ch] = await Promise.all([createTestDatabase(), createTestClickHouse()]);
  a = await seedTenant(t.admin, 'ACME');
  b = await seedTenant(t.admin, 'GLOBEX');
});
afterAll(async () => {
  await Promise.all([t.drop(), ch.drop()]);
});

/** Real PostgreSQL and ClickHouse; the overrides inject a crash at one point. */
function deps(
  overrides: Partial<EventSinkDeps> = {},
): EventSinkDeps & { deadLetters: LogMessage[] } {
  const deadLetters: LogMessage[] = [];
  return {
    db: t.db,
    insertEvents: (rows, token) => insertEvents(ch.client, rows, token),
    insertRejections: (rows) => insertRejections(ch.client, rows),
    sendDeadLetters: (messages) => {
      deadLetters.push(...messages);
      return Promise.resolve();
    },
    logger: silentLogger,
    clock: { nowMs: () => Date.UTC(2026, 11, 11, 12) },
    sleep: () => Promise.resolve(),
    deadLetters,
    ...overrides,
  };
}

async function scalar(query: string, params: Record<string, unknown>): Promise<string> {
  const result = await ch.client.query({ query, query_params: params, format: 'JSONEachRow' });
  const rows = await result.json<Record<string, string>>();
  return Object.values(rows[0] ?? {})[0] ?? '';
}

/** Events stored for the topic's test run: physical rows, and rows as billing reads them. */
async function stored(prefix: string): Promise<{ physical: number; final: number }> {
  const query = (final: string) =>
    `SELECT count() FROM events ${final} WHERE startsWith(transaction_id, {prefix:String})`;
  return {
    physical: Number(await scalar(query(''), { prefix })),
    final: Number(await scalar(query('FINAL'), { prefix })),
  };
}

async function registry(prefix: string): Promise<{ rows: number; duplicates: number }> {
  const { rows } = await t.admin.query<{ rows: number; duplicates: number }>(
    `SELECT count(*)::int AS rows, coalesce(sum(duplicate_count), 0)::int AS duplicates
       FROM event_registry WHERE txn_key = ANY($1::uuid[])`,
    [Array.from({ length: 50 }, (_, i) => txnKey(`${prefix}${String(i)}`))],
  );
  return rows[0] ?? { rows: -1, duplicates: -1 };
}

async function watermark(topic: string, partition: number): Promise<bigint | undefined> {
  return (await t.db.withSinkTx((tx) => readWatermarks(tx, topic))).get(partition);
}

/** n events alternating between tenants A and B, transaction ids `${prefix}0` …. */
function events(prefix: string, n: number) {
  return Array.from({ length: n }, (_, i) => {
    const tenant = i % 2 === 0 ? a : b;
    return envelope(tenant.tenantId, tenant.customerId, `${prefix}${String(i)}`, i);
  });
}

class Crash extends Error {}

describe('storeBatch (LLD 3 §3.1)', () => {
  it('stores a multi-tenant batch once, counts in-batch duplicates, and advances the watermark', async () => {
    const topic = `t.${randomUUID()}`;
    const evts = events('ok_', 5);
    const first = evts[0];
    if (!first) throw new Error('no events');
    const outcome = await storeBatch(deps(), batchOf(topic, 2, 40n, [...evts, first]));
    expect(outcome).toEqual({ stored: 5, duplicates: 1, invalid: 0 });
    expect(await stored('ok_')).toEqual({ physical: 5, final: 5 });
    // The later copy is not stored, but the registry counts it (FR-UI-06).
    expect(await registry('ok_')).toEqual({ rows: 5, duplicates: 1 });
    expect(await watermark(topic, 2)).toBe(46n);
    // Both tenants' rows, each under its own tenant.
    expect(
      await scalar(
        `SELECT count() FROM events WHERE tenant_id = {b:UUID} AND startsWith(transaction_id, 'ok_')`,
        { b: b.tenantId },
      ),
    ).toBe('2');
  });
});

describe('retries within one batch (FR-UI-06)', () => {
  it('count like retries in later batches, and roll back with the batch', async () => {
    const topic = `t.${randomUUID()}`;
    const evts = events('ib_', 2);
    const [x, y] = evts;
    if (!x || !y) throw new Error('no events');
    const crash = deps({ insertEvents: () => Promise.reject(new Crash('killed')) });
    const batch = batchOf(topic, 0, 0n, [x, x, y, x]);
    await expect(storeBatch(crash, batch)).rejects.toThrow(Crash);
    expect(await registry('ib_')).toEqual({ rows: 0, duplicates: 0 });

    expect(await storeBatch(deps(), batch)).toEqual({ stored: 2, duplicates: 2, invalid: 0 });
    expect(await stored('ib_')).toEqual({ physical: 2, final: 2 });
    expect(await registry('ib_')).toEqual({ rows: 2, duplicates: 2 });

    // The same transaction in a later batch adds one more, whatever batch the copies were in.
    expect(await storeBatch(deps(), batchOf(topic, 0, 4n, [x]))).toEqual({
      stored: 0,
      duplicates: 1,
      invalid: 0,
    });
    expect(await stored('ib_')).toEqual({ physical: 2, final: 2 });
    expect(await registry('ib_')).toEqual({ rows: 2, duplicates: 3 });
  });
});

describe('crash positions (ADR-003)', () => {
  it('before the ClickHouse insert: nothing is committed, and the retry stores every event once', async () => {
    const topic = `t.${randomUUID()}`;
    const batch = batchOf(topic, 0, 0n, events('c1_', 6));
    const crash = deps({ insertEvents: () => Promise.reject(new Crash('killed')) });
    await expect(storeBatch(crash, batch)).rejects.toThrow(Crash);
    expect(await registry('c1_')).toEqual({ rows: 0, duplicates: 0 });
    expect(await watermark(topic, 0)).toBeUndefined();
    expect(await stored('c1_')).toEqual({ physical: 0, final: 0 });

    expect(await storeBatch(deps(), batch)).toEqual({ stored: 6, duplicates: 0, invalid: 0 });
    expect(await stored('c1_')).toEqual({ physical: 6, final: 6 });
    expect(await watermark(topic, 0)).toBe(6n);
  });

  it('after the ClickHouse insert, before the PostgreSQL commit: the same token drops the retry', async () => {
    const topic = `t.${randomUUID()}`;
    const batch = batchOf(topic, 1, 100n, events('c2_', 6));
    const crash = deps({
      insertEvents: async (rows: readonly EventRow[], token: string) => {
        await insertEvents(ch.client, rows, token);
        throw new Crash('killed after insert');
      },
    });
    await expect(storeBatch(crash, batch)).rejects.toThrow(Crash);
    // Stored in ClickHouse, but no committed registry mark and no watermark.
    expect(await stored('c2_')).toEqual({ physical: 6, final: 6 });
    expect(await registry('c2_')).toEqual({ rows: 0, duplicates: 0 });
    expect(await watermark(topic, 1)).toBeUndefined();

    expect(await storeBatch(deps(), batch)).toEqual({ stored: 6, duplicates: 0, invalid: 0 });
    expect(await stored('c2_')).toEqual({ physical: 6, final: 6 });
    expect(await registry('c2_')).toEqual({ rows: 6, duplicates: 0 });
    expect(await watermark(topic, 1)).toBe(106n);
  });

  it('after the ClickHouse insert, redelivered with other batch boundaries: FINAL collapses the copies', async () => {
    // Physical copies are counted before a background merge collapses them; the extra work of
    // the rollup view (ADR-026) on each insert gave the merge time to run first.
    await ch.client.command({ query: 'SYSTEM STOP MERGES events' });
    const topic = `t.${randomUUID()}`;
    const all = events('c3_', 8);
    const crash = deps({
      insertEvents: async (rows: readonly EventRow[], token: string) => {
        await insertEvents(ch.client, rows, token);
        throw new Crash('killed after insert');
      },
    });
    await expect(storeBatch(crash, batchOf(topic, 0, 0n, all.slice(0, 5)))).rejects.toThrow(Crash);
    // The broker hands back a longer batch: another token, so ClickHouse keeps both copies.
    expect(await storeBatch(deps(), batchOf(topic, 0, 0n, all))).toEqual({
      stored: 8,
      duplicates: 0,
      invalid: 0,
    });
    expect(await stored('c3_')).toEqual({ physical: 13, final: 8 });
    expect(await registry('c3_')).toEqual({ rows: 8, duplicates: 0 });
    await ch.client.command({ query: 'SYSTEM START MERGES events' });
  });

  it('after the PostgreSQL commit, before the offset commit: the registry reports duplicates and nothing is inserted', async () => {
    const topic = `t.${randomUUID()}`;
    const batch = batchOf(topic, 3, 7n, events('c4_', 6));
    expect(await storeBatch(deps(), batch)).toEqual({ stored: 6, duplicates: 0, invalid: 0 });
    // The offset was never committed: the consumer delivers the same batch again.
    const inserted: number[] = [];
    const replay = deps({
      insertEvents: (rows: readonly EventRow[], token: string) => {
        inserted.push(rows.length);
        return insertEvents(ch.client, rows, token);
      },
    });
    expect(await storeBatch(replay, batch)).toEqual({ stored: 0, duplicates: 6, invalid: 0 });
    expect(inserted).toEqual([0]);
    expect(await stored('c4_')).toEqual({ physical: 6, final: 6 });
    expect(await registry('c4_')).toEqual({ rows: 6, duplicates: 6 });
    expect(await watermark(topic, 3)).toBe(13n);
  });

  it('a failed dead-letter send fails the batch before anything is committed', async () => {
    const topic = `t.${randomUUID()}`;
    const batch = batchOf(topic, 0, 0n, [...events('c5_', 2), Buffer.from('{garbage')]);
    const crash = deps({ sendDeadLetters: () => Promise.reject(new Crash('broker down')) });
    await expect(storeBatch(crash, batch)).rejects.toThrow(Crash);
    expect(await registry('c5_')).toEqual({ rows: 0, duplicates: 0 });
    expect(await watermark(topic, 0)).toBeUndefined();
  });
});

describe('dead letters (LLD 3 §3.3)', () => {
  it('sends invalid messages to the DLQ with x-error, mirrors them, and stores the rest', async () => {
    const topic = `t.${randomUUID()}`;
    const bad = { ...envelope(a.tenantId, a.customerId, 'dl_bad'), v: 2 };
    const d = deps();
    const outcome = await storeBatch(
      d,
      batchOf(topic, 5, 20n, [...events('dl_', 2), Buffer.from(JSON.stringify(bad)), null]),
    );
    expect(outcome).toEqual({ stored: 2, duplicates: 0, invalid: 2 });
    expect(d.deadLetters.map((m) => [m.value.toString(), m.headers])).toEqual([
      [
        JSON.stringify(bad),
        {
          'x-error': expect.stringContaining('v:') as unknown,
          'x-source-topic': topic,
          'x-source-partition': '5',
          'x-source-offset': '22',
        },
      ],
      [
        '',
        {
          'x-error': 'message has no value',
          'x-source-topic': topic,
          'x-source-partition': '5',
          'x-source-offset': '23',
        },
      ],
    ]);
    // Only the message that names a tenant is mirrored for the dashboard.
    expect(
      await scalar(
        `SELECT count() FROM ingest_rejections
          WHERE tenant_id = {a:UUID} AND stage = 'sink' AND reason = 'invalid_envelope'
            AND transaction_id = 'dl_bad'`,
        { a: a.tenantId },
      ),
    ).toBe('1');
    // The partition moves past the dead letters.
    expect(await watermark(topic, 5)).toBe(24n);
  });
});

describe('sink process through Redpanda', () => {
  let producer: LogProducer;
  beforeAll(async () => {
    producer = await connectProducer({
      brokers: brokers(),
      clientId: 'test',
      logger: silentLogger,
    });
  });
  afterAll(async () => {
    await producer.disconnect();
  });

  it('stores every acknowledged event exactly once across a restart, with duplicates, dead letters and rejections', async () => {
    const id = randomUUID();
    const topics = { events: `ev.${id}`, rejections: `rj.${id}`, deadLetters: `dl.${id}` };
    const groups = { events: `sink.${id}`, rejections: `sink-rj.${id}` };
    await createTopics({ [topics.events]: 3, [topics.rejections]: 1, [topics.deadLetters]: 1 });
    const prefix = `e2e_${id.slice(0, 8)}_`;
    const send = (evts: ReturnType<typeof events>) =>
      producer.send(
        topics.events,
        evts.map((e) => ({ key: messageKey(e.tenant_id, e.txn), value: encodeEnvelope(e) })),
      );
    const all = events(prefix, 40);

    // Round 1: 25 events, 5 of them sent twice (a client retry), one message that is not JSON,
    // and two rejection records from ingest.
    await send(all.slice(0, 25));
    await send(all.slice(0, 5));
    await producer.send(topics.events, [{ key: 'x', value: Buffer.from('not json') }]);
    await producer.send(
      topics.rejections,
      ['r1', 'r2'].map((txn) => ({
        key: a.tenantId,
        value: encodeRejection({
          v: 1,
          tenant_id: a.tenantId,
          rejected_at: Date.UTC(2026, 11, 11, 9),
          stage: 'ingest',
          reason: 'unknown_customer',
          transaction_id: `${prefix}${txn}`,
          sample: '{}',
        }),
      })),
    );

    const parts = {
      db: t.db,
      clickhouse: ch.client,
      producer,
      logger: silentLogger,
      clock: { nowMs: () => Date.now() },
      brokers: brokers(),
      maxBatchSize: 7,
      maxWaitMs: 50,
      topics,
      groups,
    };
    // Watermarks first: the committed offsets are only asked for once the group has consumed
    // everything (see committedOffsets in @meterline/log/testing for why).
    const caughtUp = async () => {
      const ends = await endOffsets(topics.events);
      const marks = await t.db.withSinkTx((tx) => readWatermarks(tx, topics.events));
      if (![...ends].every(([p, end]) => end === 0n || marks.get(p) === end)) return false;
      const committed = await committedOffsets(groups.events, topics.events);
      return [...ends].every(([p, end]) => end === 0n || committed.get(p) === String(end));
    };

    let sink = await startSink(parts);
    await waitFor(caughtUp, 60_000);
    expect(await sink.ready()).toBe(true);
    expect(await stored(prefix)).toEqual({ physical: 25, final: 25 });

    // LLD 3 §6 metrics of round 1: 31 messages, and no lag once caught up.
    const text = await sink.registry.metrics();
    expect(text).toContain('sink_events_total{outcome="stored"} 25');
    expect(text).toContain('sink_events_total{outcome="duplicate"} 5');
    expect(text).toContain('sink_events_total{outcome="invalid"} 1');
    const batchSum = [...text.matchAll(/^sink_batch_events_sum\{[^}]*\} (\d+)$/gm)].reduce(
      (total, match) => total + Number(match[1]),
      0,
    );
    expect(batchSum).toBe(31);
    for (const name of ['sink_clickhouse_insert_seconds', 'sink_registry_insert_seconds']) {
      const count = new RegExp(`^${name}_count (\\d+)$`, 'm').exec(text);
      expect(Number(count?.[1])).toBeGreaterThan(0);
    }
    for (const partition of ['0', '1', '2']) {
      expect(text).toContain(`sink_consumer_lag_messages{partition="${partition}"} 0`);
      expect(text).toContain(`sink_watermark_age_seconds{partition="${partition}"} 0`);
    }
    await waitFor(
      async () =>
        (await scalar(
          `SELECT count() FROM ingest_rejections WHERE startsWith(transaction_id, {prefix:String})`,
          { prefix },
        )) === '2',
    );
    await sink.stop();
    expect(await sink.ready()).toBe(false);

    // Round 2 while the sink is down, then a new sink instance in the same group.
    await send(all.slice(20, 40));
    sink = await startSink(parts);
    await waitFor(caughtUp, 60_000);
    await sink.stop();

    expect(await stored(prefix)).toEqual({ physical: 40, final: 40 });
    // Copies that met in one batch were dropped before the registry, so its duplicate_count can be
    // lower than the 10 copies sent; the rows are exact.
    expect((await registry(prefix)).rows).toBe(40);
    const dead = await readAll(topics.deadLetters, 1);
    expect(dead.map((m) => [m.value?.toString(), m.headers['x-error']])).toEqual([
      ['not json', 'value is not JSON'],
    ]);
  });
});
