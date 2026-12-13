import { randomUUID } from 'node:crypto';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { insertEvents, insertRejections } from '@meterline/clickhouse';
import type { EventRow } from '@meterline/clickhouse';
import { advanceWatermark, registerEvents } from '@meterline/db';
import { encodeEnvelope, messageKey } from '@meterline/log';

import { startApi } from './support.ts';
import type { ApiHarness, Tenant } from './support.ts';

const HOUR = 3_600_000;

let api: ApiHarness;
let a: Tenant;
let b: Tenant;
/** Start of the current hour when the data was seeded; the tests run well within it or the next. */
let thisHour: number;
/** a-now-1 as stored: a crash copy is this very row sent again. */
let stored: EventRow;
let setup: EventRow[];
const setupToken = `stats:${randomUUID()}`;

interface Stats {
  range: string;
  from: string;
  to: string;
  totals: { accepted: number; duplicates: number; rejected: number };
  hourly: { hour: string; accepted: number; rejected: number }[];
  rejections_by_reason: { reason: string; count: number }[];
  sink: { caught_up: boolean; lag_seconds: number | null };
}
interface Rejections {
  data: {
    rejected_at: string;
    stage: string;
    reason: string;
    transaction_id: string;
    sample: string;
  }[];
}

function event(tenantId: string, txn: string, receivedAtMs: number): EventRow {
  return {
    tenantId,
    customerId: randomUUID(),
    code: 'api_calls',
    timestampMs: receivedAtMs,
    transactionId: txn,
    properties: '{}',
    receivedAtMs,
    sourcePartition: 0,
    sourceOffset: 0n,
  };
}

async function registerTwice(tenantId: string, txn: string): Promise<void> {
  for (let i = 0; i < 2; i++) {
    await api.t.db.withSinkTx((tx) =>
      tx.asTenant(tenantId, () =>
        registerEvents(tx, tenantId, [
          { transactionId: txn, customerId: randomUUID(), eventTs: new Date(thisHour) },
        ]),
      ),
    );
  }
}

async function stats(token: string, range?: string): Promise<Stats> {
  const res = await api.request('GET', `/v1/ingestion/stats${range ? `?range=${range}` : ''}`, {
    token,
  });
  expect(res.statusCode, res.body).toBe(200);
  return res.json<Stats>();
}

beforeAll(async () => {
  api = await startApi();
  a = await api.tenant('INGA');
  b = await api.tenant('INGB');
  thisHour = Math.floor(Date.now() / HOUR) * HOUR;
  stored = event(a.tenantId, 'a-now-1', thisHour);
  const threeHoursAgo = thisHour - 3 * HOUR + 1_000;
  setup = [
    stored,
    event(a.tenantId, 'a-now-2', thisHour),
    event(a.tenantId, 'a-now-3', thisHour),
    event(a.tenantId, 'a-3h-1', threeHoursAgo),
    event(a.tenantId, 'a-3h-2', threeHoursAgo),
    event(a.tenantId, 'a-2d', thisHour - 48 * HOUR),
    event(b.tenantId, 'b-now', thisHour),
  ];
  await insertEvents(api.ch.client, setup, setupToken);
  const rejection = (tenantId: string, reason: string, atMs: number, txn: string) => ({
    tenantId,
    rejectedAtMs: atMs,
    stage: 'ingest' as const,
    reason,
    transactionId: txn,
    sample: `{"transaction_id":"${txn}"}`,
  });
  await insertRejections(api.ch.client, [
    rejection(a.tenantId, 'unknown_customer', thisHour, 'r-1'),
    rejection(a.tenantId, 'unknown_customer', thisHour + 1, 'r-2'),
    rejection(a.tenantId, 'invalid_timestamp', threeHoursAgo, 'r-3'),
    rejection(b.tenantId, 'invalid_schema', thisHour, 'r-b'),
  ]);

  await registerTwice(a.tenantId, 'a-retried');
  await registerTwice(b.tenantId, 'b-retried');
});
afterAll(async () => {
  await api.close();
});

describe('GET /v1/ingestion/stats (FR-UI-06)', () => {
  it('gives 24 whole hours, zero-filled, with totals and reasons', async () => {
    const s = await stats(a.adminKey);
    expect(s.range).toBe('24h');
    expect(s.hourly).toHaveLength(24);
    const nowHour = Math.floor(Date.parse(s.to) / HOUR) * HOUR;
    expect(Date.parse(s.from)).toBe(nowHour - 23 * HOUR);
    expect(s.hourly.map((h) => Date.parse(h.hour))).toEqual(
      Array.from({ length: 24 }, (_, i) => nowHour - (23 - i) * HOUR),
    );
    const at = (ms: number) => s.hourly.find((h) => Date.parse(h.hour) === ms);
    expect(at(thisHour)).toMatchObject({ accepted: 3, rejected: 2 });
    expect(at(thisHour - 3 * HOUR)).toMatchObject({ accepted: 2, rejected: 1 });
    expect(s.totals).toEqual({ accepted: 5, duplicates: 1, rejected: 3 });
    expect(s.rejections_by_reason).toEqual([
      { reason: 'unknown_customer', count: 2 },
      { reason: 'invalid_timestamp', count: 1 },
    ]);
  });

  it('covers 168 hours with range=7d', async () => {
    const s = await stats(a.adminKey, '7d');
    expect(s.hourly).toHaveLength(168);
    expect(s.totals.accepted).toBe(6);
  });

  it("never counts another tenant's events, rejections or retries", async () => {
    const s = await stats(b.adminKey);
    expect(s.totals).toEqual({ accepted: 1, duplicates: 1, rejected: 1 });
    expect(s.rejections_by_reason).toEqual([{ reason: 'invalid_schema', count: 1 }]);
  });

  // The counts come from the hourly rollup (ADR-026). A sink batch retried under its own token
  // adds nothing; a copy left by a crash between the ClickHouse insert and the registry commit and
  // re-sent under another token (ADR-003 failure row 3) counts, also after ClickHouse merges the
  // events table. Last in the block that reads `accepted`: it leaves the count at 6.
  it('ignores a retried batch and keeps counting a crash copy after merges', async () => {
    await insertEvents(api.ch.client, setup, setupToken);
    expect((await stats(a.adminKey)).totals.accepted).toBe(5);
    await insertEvents(api.ch.client, [stored], `stats:${randomUUID()}`);
    expect((await stats(a.adminKey)).totals.accepted).toBe(6);
    await api.ch.client.command({ query: 'OPTIMIZE TABLE events FINAL' });
    await api.ch.client.command({ query: 'OPTIMIZE TABLE events_hourly FINAL' });
    expect((await stats(a.adminKey)).totals.accepted).toBe(6);
  });

  it('reports the sink caught up, behind with its idle time, and behind without a watermark', async () => {
    expect((await stats(a.adminKey)).sink).toEqual({ caught_up: true, lag_seconds: 0 });

    await api.producer.send(api.topic, [
      {
        key: messageKey(a.tenantId, 'lagging'),
        value: encodeEnvelope({
          v: 1,
          tenant_id: a.tenantId,
          customer_id: randomUUID(),
          code: 'api_calls',
          ts: thisHour,
          txn: 'lagging',
          props: '{}',
          received_at: thisHour,
        }),
      },
    ]);
    expect((await stats(a.adminKey)).sink).toEqual({ caught_up: false, lag_seconds: null });

    const ends = await api.offsets.endOffsets(api.topic);
    const [partition, end] = [...ends].find(([, offset]) => offset > 0n) ?? [];
    if (partition === undefined || end === undefined) throw new Error('no partition has data');
    await api.t.db.withSinkTx((tx) => advanceWatermark(tx, api.topic, partition, end - 1n));
    const behind = (await stats(a.adminKey)).sink;
    expect(behind.caught_up).toBe(false);
    expect(behind.lag_seconds).toBeGreaterThanOrEqual(0);
    expect(behind.lag_seconds).toBeLessThan(60);

    await api.t.db.withSinkTx((tx) => advanceWatermark(tx, api.topic, partition, end));
    expect((await stats(a.adminKey)).sink).toEqual({ caught_up: true, lag_seconds: 0 });
  });

  it('rejects an unknown range and a missing key', async () => {
    const res = await api.request('GET', '/v1/ingestion/stats?range=30d', { token: a.adminKey });
    expect(res.statusCode).toBe(400);
    expect((await api.request('GET', '/v1/ingestion/stats')).statusCode).toBe(401);
  });
});

describe('GET /v1/ingestion/rejections (FR-UI-06)', () => {
  it('lists the newest first with their samples, filtered by reason and limited', async () => {
    const res = await api.request('GET', '/v1/ingestion/rejections', { token: a.adminKey });
    expect(res.statusCode, res.body).toBe(200);
    const all = res.json<Rejections>().data;
    expect(all.map((r) => r.transaction_id)).toEqual(['r-2', 'r-1', 'r-3']);
    expect(all[0]).toEqual({
      object: 'ingest_rejection',
      rejected_at: new Date(thisHour + 1).toISOString(),
      stage: 'ingest',
      reason: 'unknown_customer',
      transaction_id: 'r-2',
      sample: '{"transaction_id":"r-2"}',
    });

    const filtered = await api.request('GET', '/v1/ingestion/rejections?reason=invalid_timestamp', {
      token: a.adminKey,
    });
    expect(filtered.json<Rejections>().data.map((r) => r.transaction_id)).toEqual(['r-3']);
    const limited = await api.request('GET', '/v1/ingestion/rejections?limit=1', {
      token: a.adminKey,
    });
    expect(limited.json<Rejections>().data.map((r) => r.transaction_id)).toEqual(['r-2']);
  });

  it("never shows another tenant's rejections", async () => {
    const res = await api.request('GET', '/v1/ingestion/rejections', { token: b.adminKey });
    expect(res.json<Rejections>().data.map((r) => r.transaction_id)).toEqual(['r-b']);
  });

  it('rejects a bad limit or reason', async () => {
    for (const url of [
      '/v1/ingestion/rejections?limit=0',
      '/v1/ingestion/rejections?limit=201',
      `/v1/ingestion/rejections?reason=${'x'.repeat(65)}`,
    ]) {
      const res = await api.request('GET', url, { token: a.adminKey });
      expect(res.statusCode, url).toBe(400);
    }
  });
});
