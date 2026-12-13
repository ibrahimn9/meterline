import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { sinkInsertSettings } from '../src/index.ts';
import { createTestClickHouse, statements } from './support.ts';
import type { TestClickHouse } from './support.ts';

let ch: TestClickHouse;

beforeAll(async () => {
  ch = await createTestClickHouse();
});
afterAll(async () => {
  await ch.drop();
});

const tenantId = randomUUID();
const customerId = randomUUID();

interface EventRow {
  tenant_id: string;
  customer_id: string;
  code: string;
  timestamp: string;
  transaction_id: string;
  properties: string;
  received_at: string;
  source_partition: number;
  source_offset: number;
}

/** Three events across two monthly partitions (Nov and Dec), from log partition 7. */
function batch(firstOffset: number): EventRow[] {
  const at = ['2026-11-30 23:59:59.999', '2026-12-01 00:00:00.000', '2026-12-15 12:00:00.000'];
  return at.map((timestamp, i) => ({
    tenant_id: tenantId,
    customer_id: customerId,
    code: 'tokens',
    timestamp,
    transaction_id: `evt_${i + 1}`,
    // evt_3 sends its value as a string, which a sum metric ignores and counts (FR-MET-04).
    properties: JSON.stringify({ tokens: i === 2 ? '3000' : 1000 * (i + 1), model: 'large' }),
    received_at: timestamp,
    source_partition: 7,
    source_offset: firstOffset + i,
  }));
}

async function scalar(query: string, params: Record<string, unknown> = {}): Promise<string> {
  const result = await ch.client.query({ query, query_params: params, format: 'JSONEachRow' });
  const rows = await result.json<Record<string, string>>();
  return Object.values(rows[0] ?? {})[0] ?? '';
}

const physicalRows = () =>
  scalar('SELECT count() FROM events WHERE tenant_id = {tenantId:UUID}', { tenantId });

describe('events table (LLD 2 §1)', () => {
  it('is a ReplacingMergeTree by month, sorted by tenant…transaction_id, with the dedup window', async () => {
    const ddl = await scalar('SHOW CREATE TABLE events');
    expect(ddl).toContain('ENGINE = ReplacingMergeTree');
    expect(ddl).toContain('PARTITION BY toYYYYMM(timestamp)');
    expect(ddl).toContain('ORDER BY (tenant_id, customer_id, code, timestamp, transaction_id)');
    expect(ddl).toContain('non_replicated_deduplication_window = 1000');
  });

  it('accepts the sink insert settings of LLD 2 §3 by name', async () => {
    const result = await ch.client.query({
      query: `SELECT name, value, changed FROM system.settings
              WHERE name IN ('async_insert', 'deduplicate_insert', 'insert_deduplication_token')
              ORDER BY name`,
      format: 'JSONEachRow',
    });
    const names = (await result.json<{ name: string }>()).map((row) => row.name);
    expect(names).toEqual(['async_insert', 'deduplicate_insert', 'insert_deduplication_token']);
  });
});

describe('insert-token deduplication (ADR-003 layer 3)', () => {
  it('stores a batch inserted twice with the same token once', async () => {
    const token = 'events.raw.v1:7:100-102';
    await ch.client.insert({
      table: 'events',
      values: batch(100),
      format: 'JSONEachRow',
      clickhouse_settings: sinkInsertSettings(token),
    });
    // The sink crashed after the insert and before the PostgreSQL commit: same batch, same token.
    await ch.client.insert({
      table: 'events',
      values: batch(100),
      format: 'JSONEachRow',
      clickhouse_settings: sinkInsertSettings(token),
    });
    expect(await physicalRows()).toBe('3');
  });
});

describe('query-time net (ADR-003 layer 4, LLD 2 §4.3)', () => {
  it('collapses physical duplicates under FINAL with partition pruning on', async () => {
    // A rebalance changed the batch boundaries: same events, different token → written twice.
    await ch.client.insert({
      table: 'events',
      values: batch(100),
      format: 'JSONEachRow',
      clickhouse_settings: sinkInsertSettings('events.raw.v1:7:99-102'),
    });
    expect(await physicalRows()).toBe('6');

    const deduplicated = await scalar(
      `SELECT count() FROM events FINAL WHERE tenant_id = {tenantId:UUID}
       SETTINGS do_not_merge_across_partitions_select_final = 1`,
      { tenantId },
    );
    expect(deduplicated).toBe('3');

    // The billing aggregate of LLD 2 §4.3 over December only: evt_2 and evt_3, each once.
    // evt_3's string value is ignored, so the quantity is evt_2's 2000.
    const result = await ch.client.query({
      query: `SELECT
                sum(toDecimal128OrNull(JSONExtractRaw(properties, {prop:String}), 12)) AS quantity,
                countIf(toDecimal128OrNull(JSONExtractRaw(properties, {prop:String}), 12) IS NULL) AS ignored_events,
                count() AS matched_events
              FROM events FINAL
              WHERE tenant_id   = {tenantId:UUID}
                AND customer_id = {customerId:UUID}
                AND code        = {code:String}
                AND timestamp  >= {periodStart:DateTime64(3, 'UTC')}
                AND timestamp  <  {periodEnd:DateTime64(3, 'UTC')}
              SETTINGS do_not_merge_across_partitions_select_final = 1`,
      query_params: {
        prop: 'tokens',
        tenantId,
        customerId,
        code: 'tokens',
        periodStart: '2026-12-01 00:00:00.000',
        periodEnd: '2027-01-01 00:00:00.000',
      },
      format: 'JSONEachRow',
    });
    expect(await result.json()).toEqual([
      { quantity: '2000', ignored_events: '1', matched_events: '2' },
    ]);
  });

  it('shows the duplicates to the nightly reconciliation query (LLD 2 §4.7)', async () => {
    const result = await ch.client.query({
      query: `SELECT tenant_id, toDate(timestamp) AS day, count() AS rows, uniqExact(transaction_id) AS unique_events
              FROM events
              WHERE ingested_at >= now64(3) - INTERVAL 1 DAY
              GROUP BY tenant_id, day
              HAVING rows != unique_events
              ORDER BY day`,
      format: 'JSONEachRow',
    });
    expect(await result.json()).toEqual([
      { tenant_id: tenantId, day: '2026-11-30', rows: '2', unique_events: '1' },
      { tenant_id: tenantId, day: '2026-12-01', rows: '2', unique_events: '1' },
      { tenant_id: tenantId, day: '2026-12-15', rows: '2', unique_events: '1' },
    ]);
  });
});

describe('createClickHouseClient (ADR-004)', () => {
  it('returns decimals and 64-bit integers as strings, never as JSON numbers', async () => {
    const result = await ch.client.query({
      query: `SELECT toDecimal128('12345678901234567890.123456789012', 12) AS quantity,
                     toUInt64('18446744073709551615') AS big`,
      format: 'JSONEachRow',
    });
    expect(await result.json()).toEqual([
      { quantity: '12345678901234567890.123456789012', big: '18446744073709551615' },
    ]);
  });
});

describe('ingest_rejections (LLD 2 §2)', () => {
  it('stores rejections with a 30-day TTL', async () => {
    await ch.client.insert({
      table: 'ingest_rejections',
      values: [
        {
          tenant_id: tenantId,
          rejected_at: '2026-12-11 10:00:00.000',
          stage: 'ingest',
          reason: 'unknown_customer',
          transaction_id: 'evt_bad',
          sample: '{"customer_id":"nope"}',
        },
      ],
      format: 'JSONEachRow',
    });
    expect(
      await scalar('SELECT count() FROM ingest_rejections WHERE tenant_id = {tenantId:UUID}', {
        tenantId,
      }),
    ).toBe('1');
    expect(await scalar('SHOW CREATE TABLE ingest_rejections')).toContain(
      'TTL toDateTime(rejected_at) + toIntervalDay(30)',
    );
  });
});

describe('events_hourly rollup (LLD 2 §1.1, ADR-026)', () => {
  const rollupTenant = randomUUID();

  /** `count` events received in the hour of `hour`, from log partition 3. */
  function received(hour: string, count: number, firstOffset: number): EventRow[] {
    return Array.from({ length: count }, (_, i) => ({
      tenant_id: rollupTenant,
      customer_id: customerId,
      code: 'tokens',
      timestamp: '2026-12-10 08:00:00.000',
      transaction_id: `roll_${String(firstOffset + i)}`,
      properties: '{"tokens":1}',
      received_at: `${hour}:${String(i % 60).padStart(2, '0')}.000`,
      source_partition: 3,
      source_offset: firstOffset + i,
    }));
  }

  async function insert(rows: EventRow[], token: string): Promise<void> {
    await ch.client.insert({
      table: 'events',
      values: rows,
      format: 'JSONEachRow',
      clickhouse_settings: sinkInsertSettings(token),
    });
  }

  async function hourly(): Promise<Record<string, string>[]> {
    const result = await ch.client.query({
      query: `SELECT toString(hour_start) AS hour, toString(sum(events)) AS events
              FROM events_hourly WHERE tenant_id = {tenant:UUID}
              GROUP BY hour_start ORDER BY hour_start`,
      query_params: { tenant: rollupTenant },
      format: 'JSONEachRow',
    });
    return result.json();
  }

  it('counts every stored row by tenant and hour received, and skips a token-deduplicated retry', async () => {
    await insert(received('2026-12-10 09:15', 4, 0), 'events.raw.v1:3:0-3');
    await insert(received('2026-12-10 11:40', 2, 4), 'events.raw.v1:3:4-5');
    // The sink retried the first batch after a crash: same offsets, same token.
    await insert(received('2026-12-10 09:15', 4, 0), 'events.raw.v1:3:0-3');
    expect(await hourly()).toEqual([
      { hour: '2026-12-10 09:00:00', events: '4' },
      { hour: '2026-12-10 11:00:00', events: '2' },
    ]);
  });

  it('counts a copy written under another token, which never merges out of the rollup', async () => {
    // A rebalance changed the batch boundaries (ADR-003 failure row 3): one event stored twice.
    await insert(received('2026-12-10 11:40', 1, 4), 'events.raw.v1:3:4-4');
    await ch.client.command({ query: 'OPTIMIZE TABLE events FINAL' });
    await ch.client.command({ query: 'OPTIMIZE TABLE events_hourly FINAL' });
    expect(await hourly()).toEqual([
      { hour: '2026-12-10 09:00:00', events: '4' },
      { hour: '2026-12-10 11:00:00', events: '3' },
    ]);
  });

  it('backfills from events when the file runs again, without counting twice', async () => {
    await ch.client.command({ query: 'TRUNCATE TABLE events' });
    await insert(received('2026-12-10 09:15', 3, 100), 'events.raw.v1:3:100-102');
    const file = await readFile(
      new URL('../../../infra/clickhouse/schema/003_events_hourly.sql', import.meta.url),
      'utf8',
    );
    for (const query of statements(file)) await ch.client.command({ query });
    for (const query of statements(file)) await ch.client.command({ query });
    expect(await hourly()).toEqual([{ hour: '2026-12-10 09:00:00', events: '3' }]);
    const ddl = await scalar('SHOW CREATE TABLE events_hourly');
    expect(ddl).toContain('ENGINE = SummingMergeTree');
    expect(ddl).toContain('non_replicated_deduplication_window = 1000');
  });

  it('counts two different inserts without a token that give the same hourly row', async () => {
    // Bulk loads insert without a token; the rollup's dedup must not mistake one for the other.
    await ch.client.insert({
      table: 'events',
      values: received('2026-12-10 14:05', 1, 200),
      format: 'JSONEachRow',
    });
    await ch.client.insert({
      table: 'events',
      values: received('2026-12-10 14:05', 1, 201),
      format: 'JSONEachRow',
    });
    expect(await hourly()).toEqual([
      { hour: '2026-12-10 09:00:00', events: '3' },
      { hour: '2026-12-10 14:00:00', events: '2' },
    ]);
  });
});
