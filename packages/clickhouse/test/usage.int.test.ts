import { randomUUID } from 'node:crypto';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  BREAKDOWN_GROUPS,
  findEvent,
  findRejections,
  insertEvents,
  insertRejections,
  REJECTION_LOOKUP_LIMIT,
  queryAggregate,
  queryBreakdown,
  queryDaily,
  queryLineEvents,
  queryPreview,
} from '../src/index.ts';
import type { EventRow, MetricDefinition, UsageScope } from '../src/index.ts';
import { createTestClickHouse } from './support.ts';
import type { TestClickHouse } from './support.ts';

let ch: TestClickHouse;
let tokenSeq = 0;

beforeAll(async () => {
  ch = await createTestClickHouse();
});
afterAll(async () => {
  await ch.drop();
});

const PERIOD_START = Date.UTC(2026, 10, 12);
const PERIOD_END = Date.UTC(2026, 11, 12);

interface Seed {
  tenantId: string;
  customerId: string;
}

function seed(): Seed {
  return { tenantId: randomUUID(), customerId: randomUUID() };
}

function row(s: Seed, timestampMs: number, properties: string, code = 'llm_tokens'): EventRow {
  return {
    tenantId: s.tenantId,
    customerId: s.customerId,
    code,
    timestampMs,
    transactionId: `evt_${randomUUID()}`,
    properties,
    receivedAtMs: timestampMs + 5,
    sourcePartition: 0,
    sourceOffset: 0n,
  };
}

async function insert(rows: EventRow[]): Promise<void> {
  tokenSeq += 1;
  await insertEvents(ch.client, rows, `usage-test:${String(tokenSeq)}`);
}

function metric(m: Partial<MetricDefinition> & Pick<MetricDefinition, 'aggregation'>) {
  return {
    code: 'llm_tokens',
    property: m.aggregation === 'count' ? null : 'tokens',
    filters: [],
    ...m,
  };
}

function scope(s: Seed, m: MetricDefinition, fromMs = PERIOD_START, toMs = PERIOD_END): UsageScope {
  return { ...s, metric: m, fromMs, toMs };
}

const NOV_20 = Date.UTC(2026, 10, 20, 9, 30);
const DEC_03 = Date.UTC(2026, 11, 3, 18, 0);

describe('billing aggregate (LLD 2 §4.3, BR-21)', () => {
  const s = seed();
  const other = { tenantId: randomUUID(), customerId: s.customerId };

  beforeAll(async () => {
    const duplicate = row(s, NOV_20, '{"tokens":100,"model":"large"}');
    await insert([
      duplicate,
      row(s, NOV_20 + 1, '{"tokens":0.000002,"model":"small"}'),
      row(s, DEC_03, '{"tokens":-30,"model":"large"}'),
      row(s, DEC_03 + 1, '{"tokens":"12","model":"large"}'),
      row(s, DEC_03 + 2, '{"tokens":true,"model":"xl"}'),
      row(s, DEC_03 + 3, '{"model":"xl"}'),
      row(s, DEC_03 + 4, '{"tokens":null,"model":"small"}'),
      row(s, DEC_03 + 5, '{"tokens":250,"model":"small"}'),
      // Outside the period, on both edges, and another metric code.
      row(s, PERIOD_START - 1, '{"tokens":1000000,"model":"large"}'),
      row(s, PERIOD_END, '{"tokens":1000000,"model":"large"}'),
      row(s, NOV_20, '{"tokens":7}', 'api_calls'),
    ]);
    // A physical duplicate from a separate insert (ADR-003 failure row 3): FINAL collapses it.
    await insert([duplicate]);
    // Another tenant's event for the same customer id never counts (ADR-009).
    await insert([row(other, NOV_20, '{"tokens":5000,"model":"large"}')]);
  });

  it('count counts matching events once each, inside [start, end)', async () => {
    expect(await queryAggregate(ch.client, scope(s, metric({ aggregation: 'count' })))).toEqual({
      quantity: '8',
      ignoredEvents: 0n,
      matchedEvents: 8n,
    });
  });

  it('includes an event exactly at the period start and excludes one exactly at the end', async () => {
    const edge = scope(s, metric({ aggregation: 'count' }), PERIOD_START - 1, PERIOD_START);
    expect((await queryAggregate(ch.client, edge)).quantity).toBe('1');
    const end = scope(s, metric({ aggregation: 'count' }), PERIOD_END, PERIOD_END + 1);
    expect((await queryAggregate(ch.client, end)).quantity).toBe('1');
  });

  it('sum adds numeric values, keeps negatives and reports ignored events (BR-22, FR-MET-04)', async () => {
    // 100 + 0.000002 − 30 + 250; a string, a boolean, a missing key and a null are ignored.
    expect(await queryAggregate(ch.client, scope(s, metric({ aggregation: 'sum' })))).toEqual({
      quantity: '320.000002',
      ignoredEvents: 4n,
      matchedEvents: 8n,
    });
  });

  it('max takes the highest numeric value', async () => {
    expect(await queryAggregate(ch.client, scope(s, metric({ aggregation: 'max' })))).toEqual({
      quantity: '250',
      ignoredEvents: 4n,
      matchedEvents: 8n,
    });
  });

  it('unique_count counts distinct present values; missing and null are not values', async () => {
    const models = metric({ aggregation: 'unique_count', property: 'model' });
    expect(await queryAggregate(ch.client, scope(s, models))).toEqual({
      quantity: '3',
      ignoredEvents: 0n,
      matchedEvents: 8n,
    });
    // tokens: 100, 0.000002, -30, "12", true, 250 → 6 values; missing and null → 2 ignored.
    const tokens = metric({ aggregation: 'unique_count' });
    expect(await queryAggregate(ch.client, scope(s, tokens))).toEqual({
      quantity: '6',
      ignoredEvents: 2n,
      matchedEvents: 8n,
    });
  });

  it('applies eq and in filters on string values (LLD 2 §4.2)', async () => {
    const eq = metric({
      aggregation: 'sum',
      filters: [{ property: 'model', op: 'eq', values: ['large'] }],
    });
    expect(await queryAggregate(ch.client, scope(s, eq))).toEqual({
      quantity: '70',
      ignoredEvents: 1n,
      matchedEvents: 3n,
    });
    const inList = metric({
      aggregation: 'count',
      filters: [{ property: 'model', op: 'in', values: ['small', 'xl'] }],
    });
    expect((await queryAggregate(ch.client, scope(s, inList))).quantity).toBe('5');
  });

  it('returns 0 for no matching events and for no numeric value', async () => {
    const nobody = { tenantId: s.tenantId, customerId: randomUUID() };
    expect(await queryAggregate(ch.client, scope(nobody, metric({ aggregation: 'sum' })))).toEqual({
      quantity: '0',
      ignoredEvents: 0n,
      matchedEvents: 0n,
    });
    const strings = metric({
      aggregation: 'max',
      filters: [{ property: 'model', op: 'eq', values: ['xl'] }],
    });
    expect(await queryAggregate(ch.client, scope(s, strings))).toEqual({
      quantity: '0',
      ignoredEvents: 2n,
      matchedEvents: 2n,
    });
  });
});

describe('numeric precision of property values (ADR-018)', () => {
  const s = seed();

  async function sumOf(properties: string[]): Promise<string> {
    const local = seed();
    await insert(properties.map((p, i) => row(local, NOV_20 + i, p)));
    return (await queryAggregate(ch.client, scope(local, metric({ aggregation: 'sum' })))).quantity;
  }

  it('is exact for integers up to 2^63 and decimals up to 15 significant digits', async () => {
    expect(await sumOf(['{"tokens":9007199254740993}', '{"tokens":1}'])).toBe('9007199254740994');
    expect(await sumOf(['{"tokens":9223372036854775807}'])).toBe('9223372036854775807');
    expect(await sumOf(['{"tokens":0.1}', '{"tokens":0.2}'])).toBe('0.3');
    expect(await sumOf(['{"tokens":123456.789012345}'])).toBe('123456.789012345');
    expect(await sumOf(['{"tokens":0.000000000001}'])).toBe('0.000000000001');
    expect(await sumOf(['{"tokens":1e3}'])).toBe('1000');
  });

  it('rounds longer decimals to the nearest double and cuts at 12 decimals, deterministically', async () => {
    expect(await sumOf(['{"tokens":123456789.123456789012}'])).toBe('123456789.12345679');
    expect(await sumOf(['{"tokens":0.1234567890125}'])).toBe('0.123456789012');
  });

  it('keeps the stored properties text exactly as received', async () => {
    const event = row(s, NOV_20, '{"tokens":123456789.123456789012}');
    await insert([event]);
    const stored = await findEvent(ch.client, {
      tenantId: s.tenantId,
      customerId: s.customerId,
      timestampMs: NOV_20,
      transactionId: event.transactionId,
    });
    expect(stored?.properties).toBe('{"tokens":123456789.123456789012}');
  });
});

describe('daily usage (LLD 2 §4.4, FR-USG-03)', () => {
  const s = seed();

  beforeAll(async () => {
    await insert([
      row(s, Date.UTC(2026, 10, 30, 23, 59, 59, 999), '{"tokens":5,"user":"a"}'),
      row(s, Date.UTC(2026, 11, 1, 0, 0), '{"tokens":7,"user":"a"}'),
      row(s, Date.UTC(2026, 11, 1, 12, 0), '{"tokens":9,"user":"b"}'),
      row(s, Date.UTC(2026, 11, 4, 8, 0), '{"tokens":1,"user":"a"}'),
    ]);
  });

  it('groups by UTC day across a month (partition) boundary, days with events only', async () => {
    expect(await queryDaily(ch.client, scope(s, metric({ aggregation: 'sum' })))).toEqual([
      { day: '2026-11-30', quantity: '5' },
      { day: '2026-12-01', quantity: '16' },
      { day: '2026-12-04', quantity: '1' },
    ]);
  });

  it('daily unique values do not add up to the period value', async () => {
    const users = metric({ aggregation: 'unique_count', property: 'user' });
    const daily = await queryDaily(ch.client, scope(s, users));
    expect(daily.map((d) => d.quantity)).toEqual(['1', '2', '1']);
    expect((await queryAggregate(ch.client, scope(s, users))).quantity).toBe('2');
  });
});

describe('breakdown by property (LLD 2 §4.5, FR-USG-04)', () => {
  it('returns groups largest first, with ignored events per group', async () => {
    const s = seed();
    await insert([
      row(s, NOV_20, '{"tokens":10,"model":"small"}'),
      row(s, NOV_20 + 1, '{"tokens":30,"model":"large"}'),
      row(s, NOV_20 + 2, '{"tokens":"x","model":"large"}'),
      row(s, NOV_20 + 3, '{"tokens":10}'),
    ]);
    expect(
      await queryBreakdown(ch.client, scope(s, metric({ aggregation: 'sum' })), 'model'),
    ).toEqual({
      groups: [
        { value: 'large', quantity: '30', ignoredEvents: 1n, matchedEvents: 2n },
        { value: '', quantity: '10', ignoredEvents: 0n, matchedEvents: 1n },
        { value: 'small', quantity: '10', ignoredEvents: 0n, matchedEvents: 1n },
      ],
      other: null,
    });
  });

  it(`folds groups beyond ${String(BREAKDOWN_GROUPS)} into one exact "other" row for max and unique_count`, async () => {
    const s = seed();
    const rows: EventRow[] = [];
    // 60 groups g00..g59; group gNN has NN+1 events with tokens 1..NN+1 and users u0..uNN.
    for (let g = 0; g < 60; g += 1) {
      for (let i = 0; i <= g; i += 1) {
        const name = `g${String(g).padStart(2, '0')}`;
        rows.push(
          row(
            s,
            NOV_20 + g * 100 + i,
            `{"tokens":${String(i + 1)},"model":"${name}","user":"u${String(i)}"}`,
          ),
        );
      }
    }
    await insert(rows);

    const max = await queryBreakdown(ch.client, scope(s, metric({ aggregation: 'max' })), 'model');
    expect(max.groups).toHaveLength(BREAKDOWN_GROUPS);
    expect(max.groups[0]).toMatchObject({ value: 'g59', quantity: '60' });
    expect(max.groups.at(-1)).toMatchObject({ value: 'g10', quantity: '11' });
    // The rest is g00..g09: max 10, 1+2+…+10 = 55 events.
    expect(max.other).toEqual({ quantity: '10', ignoredEvents: 0n, matchedEvents: 55n });

    const users = metric({ aggregation: 'unique_count', property: 'user' });
    const unique = await queryBreakdown(ch.client, scope(s, users), 'model');
    expect(unique.other).toEqual({ quantity: '10', ignoredEvents: 0n, matchedEvents: 55n });
  });
});

describe('single event lookup (LLD 2 §4.6, FR-ING-10)', () => {
  it('finds the event on its sort key and only for its tenant', async () => {
    const s = seed();
    const event = row(s, DEC_03, '{"tokens":42}');
    await insert([event]);
    await insert([event]);
    const key = {
      tenantId: s.tenantId,
      customerId: s.customerId,
      timestampMs: DEC_03,
      transactionId: event.transactionId,
    };
    expect(await findEvent(ch.client, key)).toMatchObject({
      code: 'llm_tokens',
      timestamp: '2026-12-03 18:00:00.000',
      properties: '{"tokens":42}',
      receivedAt: '2026-12-03 18:00:00.005',
    });
    expect(await findEvent(ch.client, { ...key, tenantId: randomUUID() })).toBeNull();
    expect(await findEvent(ch.client, { ...key, timestampMs: DEC_03 + 1 })).toBeNull();
  });
});

describe('rejection lookup (LLD 2 §4.6, ADR-019)', () => {
  it('returns one event’s rejections, newest first, only for its tenant', async () => {
    const tenantId = randomUUID();
    const base = { tenantId, transactionId: 'evt_bad', sample: '{}' };
    await insertRejections(ch.client, [
      { ...base, rejectedAtMs: DEC_03, stage: 'ingest', reason: 'unknown_customer' },
      { ...base, rejectedAtMs: DEC_03 + 60_000, stage: 'sink', reason: 'invalid_envelope' },
      { ...base, transactionId: 'evt_other', rejectedAtMs: DEC_03, stage: 'ingest', reason: 'x' },
    ]);
    expect(await findRejections(ch.client, tenantId, 'evt_bad')).toEqual([
      { stage: 'sink', reason: 'invalid_envelope', rejectedAt: '2026-12-03 18:01:00.000' },
      { stage: 'ingest', reason: 'unknown_customer', rejectedAt: '2026-12-03 18:00:00.000' },
    ]);
    expect(await findRejections(ch.client, randomUUID(), 'evt_bad')).toEqual([]);
  });

  it(`returns at most ${String(REJECTION_LOOKUP_LIMIT)} rejections`, async () => {
    const tenantId = randomUUID();
    await insertRejections(
      ch.client,
      Array.from({ length: REJECTION_LOOKUP_LIMIT + 3 }, (_, i) => ({
        tenantId,
        transactionId: 'evt_retried',
        sample: '{}',
        rejectedAtMs: DEC_03 + i,
        stage: 'ingest' as const,
        reason: 'invalid_timestamp',
      })),
    );
    const found = await findRejections(ch.client, tenantId, 'evt_retried');
    expect(found).toHaveLength(REJECTION_LOOKUP_LIMIT);
    expect(found[0]?.rejectedAt).toBe('2026-12-03 18:00:00.012');
  });
});

describe('metric preview (LLD 6 §2, blueprint S6)', () => {
  it('aggregates over every customer of the tenant and marks a recent sample', async () => {
    const tenantId = randomUUID();
    const one = { tenantId, customerId: randomUUID() };
    const two = { tenantId, customerId: randomUUID() };
    await insert([
      row(one, NOV_20, '{"tokens":1200,"model":"large"}'),
      row(two, NOV_20 + 1, '{"tokens":90,"model":"small"}'),
      row(two, NOV_20 + 2, '{"tokens":"12","model":"large"}'),
      row(one, NOV_20 + 3, '{"tokens":300,"model":"large"}', 'other_code'),
    ]);
    await insert([
      row(
        { tenantId: randomUUID(), customerId: one.customerId },
        NOV_20,
        '{"tokens":5,"model":"large"}',
      ),
    ]);
    const preview = await queryPreview(ch.client, {
      tenantId,
      metric: metric({
        aggregation: 'sum',
        filters: [{ property: 'model', op: 'eq', values: ['large'] }],
      }),
      fromMs: PERIOD_START,
      toMs: PERIOD_END,
    });
    expect(preview.aggregate).toEqual({ quantity: '1200', ignoredEvents: 1n, matchedEvents: 2n });
    expect(preview.sample.map((e) => [e.properties, e.status])).toEqual([
      ['{"tokens":"12","model":"large"}', 'ignored'],
      ['{"tokens":90,"model":"small"}', 'filtered_out'],
      ['{"tokens":1200,"model":"large"}', 'counted'],
    ]);
  });
});

describe('queryLineEvents (NFR-AUD-01)', () => {
  it('pages the counted events oldest first, with the same scope and filters', async () => {
    const s = seed();
    const other = seed();
    const metric: MetricDefinition = {
      code: 'llm_tokens',
      aggregation: 'sum',
      property: 'tokens',
      filters: [{ property: 'model', op: 'eq', values: ['large'] }],
    };
    const rows = [
      row(s, PERIOD_START, '{"tokens":1,"model":"large"}'),
      row(s, PERIOD_START, '{"tokens":2,"model":"large"}'),
      row(s, PERIOD_START + 1, '{"tokens":"x","model":"large"}'),
      row(s, PERIOD_START + 2, '{"tokens":9,"model":"small"}'),
      row(s, PERIOD_END, '{"tokens":9,"model":"large"}'),
      row(other, PERIOD_START, '{"tokens":9,"model":"large"}'),
    ];
    await insert(rows);
    const scope: UsageScope = {
      tenantId: s.tenantId,
      customerId: s.customerId,
      metric,
      fromMs: PERIOD_START,
      toMs: PERIOD_END,
    };
    const sameInstant = [rows[0], rows[1]].map((r) => r?.transactionId ?? '').sort();
    const first = await queryLineEvents(ch.client, scope, { limit: 2, after: null });
    expect(first.hasMore).toBe(true);
    expect(first.events.map((e) => e.transactionId)).toEqual(sameInstant);
    expect(first.events[0]).toMatchObject({ timestamp: '2026-11-12 00:00:00.000', usable: true });
    const last = first.events[1];
    const second = await queryLineEvents(ch.client, scope, {
      limit: 2,
      after: { timestampMs: PERIOD_START, transactionId: last?.transactionId ?? '' },
    });
    expect(second.hasMore).toBe(false);
    expect(second.events.map((e) => [e.transactionId, e.usable])).toEqual([
      [rows[2]?.transactionId, false],
    ]);
  });
});
