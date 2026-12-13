/** Tech spec §6.3 "verify". */
import { randomUUID } from 'node:crypto';

import { KafkaJS } from '@confluentinc/kafka-javascript';
import type { ClickHouseClient } from '@meterline/clickhouse';
import { decodeEnvelope, messageKey, TOPICS } from '@meterline/log';
import type pg from 'pg';

import { aggregateKey } from './generate.ts';

export interface Check {
  name: string;
  expected: string;
  actual: string;
  pass: boolean;
}

async function chRows<T>(
  ch: ClickHouseClient,
  query: string,
  params: Record<string, unknown> = {},
): Promise<T[]> {
  const result = await ch.query({ query, query_params: params, format: 'JSONEachRow' });
  return result.json<T>();
}

/** Thousandths from a decimal string (ClickHouse output or JSON number text), exactly. */
export function toMilli(text: string): bigint {
  const match = /^(-?)(\d+)(?:\.(\d+))?$/.exec(text);
  if (!match) throw new Error(`not a decimal: ${text}`);
  const [, sign = '', whole = '0', frac = ''] = match;
  if (/[1-9]/.test(frac.slice(3))) throw new Error(`more than 3 decimals: ${text}`);
  const milli = BigInt(whole) * 1000n + BigInt(frac.slice(0, 3).padEnd(3, '0'));
  return sign === '-' ? -milli : milli;
}

/** High watermark of every events.raw.v1 partition. */
export async function endOffsets(brokers: string): Promise<Map<number, bigint>> {
  const admin = new KafkaJS.Kafka({}).admin({
    'bootstrap.servers': brokers,
    kafkaJS: { logLevel: KafkaJS.logLevel.NOTHING },
  });
  await admin.connect();
  try {
    const offsets = await admin.fetchTopicOffsets(TOPICS.eventsRaw);
    return new Map(offsets.map((p) => [p.partition, BigInt(p.high)]));
  } finally {
    await admin.disconnect();
  }
}

export async function watermarks(pgAdmin: pg.Client): Promise<Map<number, bigint>> {
  const { rows } = await pgAdmin.query<{ partition: number; committed_offset: string }>(
    'SELECT partition, committed_offset FROM sink_watermarks WHERE topic = $1',
    [TOPICS.eventsRaw],
  );
  return new Map(rows.map((r) => [r.partition, BigInt(r.committed_offset)]));
}

/** LLD 3 §4: the sink has stored everything below each partition's end offset. */
export function caughtUp(ends: Map<number, bigint>, marks: Map<number, bigint>): boolean {
  return [...ends].every(([p, end]) => end === 0n || (marks.get(p) ?? 0n) >= end);
}

/**
 * Reads the whole log and keeps, per (tenant, transaction_id), the first copy in its partition:
 * every copy of one id shares a partition (ADR-003 layer 1), and the first is the one billed
 * (FR-ING-04). Returns the expected sum of `tokens` in thousandths per customer_id|code.
 */
export async function firstCopySums(
  brokers: string,
  total: bigint,
): Promise<{ sums: Map<string, bigint>; messages: number }> {
  const seen = new Set<string>();
  const sums = new Map<string, bigint>();
  let messages = 0;
  const consumer = new KafkaJS.Kafka({}).consumer({
    'bootstrap.servers': brokers,
    kafkaJS: {
      groupId: `replay-verify.${randomUUID()}`,
      fromBeginning: true,
      autoCommit: false,
      logLevel: KafkaJS.logLevel.NOTHING,
    },
  });
  await consumer.connect();
  try {
    await consumer.subscribe({ topics: [TOPICS.eventsRaw] });
    await consumer.run({
      eachBatch: ({ batch }) => {
        for (const message of batch.messages) {
          messages += 1;
          const decoded = decodeEnvelope(message.value);
          if (!decoded.ok) continue;
          const e = decoded.envelope;
          const key = messageKey(e.tenant_id, e.txn);
          if (seen.has(key)) continue;
          seen.add(key);
          const tokens = /"tokens":(-?[0-9.]+)/.exec(e.props)?.[1];
          if (tokens === undefined) throw new Error(`no tokens in ${e.txn}`);
          const agg = aggregateKey(e.customer_id, e.code);
          sums.set(agg, (sums.get(agg) ?? 0n) + toMilli(tokens));
        }
        return Promise.resolve();
      },
    });
    const deadline = Date.now() + 300_000;
    while (BigInt(messages) < total) {
      if (Date.now() > deadline)
        throw new Error(`read ${String(messages)} of ${String(total)} messages`);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    return { sums, messages };
  } finally {
    await consumer.disconnect();
  }
}

export interface VerifyInput {
  ch: ClickHouseClient;
  pgAdmin: pg.Client;
  brokers: string;
  tenantId: string;
  uniqueEvents: number;
  /** Expected count per external_id|code, from the generator. */
  expectedCounts: Map<string, number>;
  customerIds: Map<string, string>;
  acknowledged: Set<string>;
  /** Merges on events were paused for the run, so every copy written is still a row. */
  mergesPaused: boolean;
}

export interface VerifyResult {
  checks: Check[];
  physicalBeforeOptimize: number;
  logMessages: number;
}

export async function verify(input: VerifyInput): Promise<VerifyResult> {
  const checks: Check[] = [];
  const check = (name: string, expected: unknown, actual: unknown) => {
    checks.push({
      name,
      expected: String(expected),
      actual: String(actual),
      pass: String(expected) === String(actual),
    });
  };
  const tenant = { tenantId: input.tenantId };
  const FINAL_SETTINGS = 'SETTINGS do_not_merge_across_partitions_select_final = 1';

  const [finalCount] = await chRows<{ n: string }>(
    input.ch,
    `SELECT count() AS n FROM events FINAL WHERE tenant_id = {tenantId:UUID} ${FINAL_SETTINGS}`,
    tenant,
  );
  check(
    '1. ClickHouse count() FINAL = unique events (NFR-COR-01)',
    input.uniqueEvents,
    finalCount?.n,
  );

  const registry = await input.pgAdmin.query<{ n: string }>(
    'SELECT count(*) AS n FROM event_registry WHERE tenant_id = $1',
    [input.tenantId],
  );
  check('2. Registry rows = unique events', input.uniqueEvents, registry.rows[0]?.n);

  const perKey = await chRows<{ customer_id: string; code: string; n: string; tokens: string }>(
    input.ch,
    `SELECT customer_id, code, count() AS n,
            sum(toDecimal128OrNull(JSONExtractRaw(properties, 'tokens'), 12)) AS tokens
       FROM events FINAL WHERE tenant_id = {tenantId:UUID}
      GROUP BY customer_id, code ${FINAL_SETTINGS}`,
    tenant,
  );
  const actualCounts = new Map(
    perKey.map((r) => [aggregateKey(r.customer_id, r.code), Number(r.n)]),
  );
  const countMismatches = [...input.expectedCounts].filter(([key, expected]) => {
    const [ext = '', code = ''] = key.split('|');
    return actualCounts.get(aggregateKey(input.customerIds.get(ext) ?? '', code)) !== expected;
  }).length;
  check(
    '3a. count() per customer and metric = generator (NFR-COR-01)',
    `0 of ${String(input.expectedCounts.size)} differ`,
    `${String(countMismatches)} of ${String(input.expectedCounts.size)} differ`,
  );

  const ends = await endOffsets(input.brokers);
  const total = [...ends.values()].reduce((a, b) => a + b, 0n);
  const { sums, messages } = await firstCopySums(input.brokers, total);
  const actualSums = new Map(
    perKey.map((r) => [aggregateKey(r.customer_id, r.code), toMilli(r.tokens)]),
  );
  const sumMismatches = [...sums].filter(
    ([key, expected]) => actualSums.get(key) !== expected,
  ).length;
  check(
    '3b. sum(tokens) per customer and metric = first copy in the log, exact decimals (FR-ING-04)',
    `0 of ${String(sums.size)} differ`,
    `${String(sumMismatches)} of ${String(sums.size)} differ`,
  );

  const stored = new Set(
    (
      await chRows<{ transaction_id: string }>(
        input.ch,
        `SELECT transaction_id FROM events FINAL WHERE tenant_id = {tenantId:UUID} ${FINAL_SETTINGS}`,
        tenant,
      )
    ).map((r) => r.transaction_id),
  );
  const missing = [...input.acknowledged].filter((id) => !stored.has(id)).length;
  check(
    '4. Every 202-acknowledged transaction_id is stored (NFR-COR-02)',
    `0 of ${String(input.acknowledged.size)} missing`,
    `${String(missing)} of ${String(input.acknowledged.size)} missing`,
  );

  const marks = await watermarks(input.pgAdmin);
  check(
    'Watermark = end offset on every partition (LLD 3 §4)',
    true,
    caughtUp(ends, marks) && [...ends].every(([p, end]) => end === 0n || marks.get(p) === end),
  );

  const [physical] = await chRows<{ n: string }>(
    input.ch,
    'SELECT count() AS n FROM events WHERE tenant_id = {tenantId:UUID}',
    tenant,
  );
  // The rollup counts every row inserted into events once, a sink batch retried under its own
  // token included (ADR-026). With merges paused, the rows of events are exactly those inserted.
  const [rollup] = await chRows<{ n: string }>(
    input.ch,
    'SELECT sum(events) AS n FROM events_hourly WHERE tenant_id = {tenantId:UUID}',
    tenant,
  );
  if (input.mergesPaused) await input.ch.command({ query: 'SYSTEM START MERGES events' });
  await input.ch.command({ query: 'OPTIMIZE TABLE events FINAL' });
  const reconciliation = await chRows(
    input.ch,
    `SELECT tenant_id, toDate(timestamp) AS day, count() AS rows, uniqExact(transaction_id) AS unique_events
       FROM events
      WHERE ingested_at >= now64(3) - INTERVAL 1 DAY
      GROUP BY tenant_id, day
     HAVING rows != unique_events`,
  );
  check(
    '5. Reconciliation (LLD 2 §4.7) after OPTIMIZE … FINAL returns no rows',
    0,
    reconciliation.length,
  );
  if (input.mergesPaused) {
    check(
      '6. Hourly rollup = rows stored in ClickHouse, crash copies included (ADR-026)',
      physical?.n ?? -1,
      rollup?.n ?? -1,
    );
  }

  return { checks, physicalBeforeOptimize: Number(physical?.n ?? -1), logMessages: messages };
}
