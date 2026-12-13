/**
 * The ingestion overview (FR-UI-06, LLD 2 §2): what one tenant's events did per hour. Counts are
 * 64-bit, so they come back as decimal strings; hours as Unix seconds (UInt32, a JSON number).
 */
import type { ClickHouseClient } from '@clickhouse/client';

import { dateTime64 } from './inserts.ts';
import type { CompiledQuery } from './usage.ts';

export interface HourWindow {
  readonly tenantId: string;
  readonly fromMs: number;
  readonly toMs: number;
}

export interface HourlyCount {
  /** Start of the hour, Unix seconds UTC. */
  readonly hour: number;
  readonly count: string;
}

export interface HourlyRejections extends HourlyCount {
  readonly reason: string;
}

export interface RecentRejection {
  readonly stage: 'ingest' | 'sink';
  readonly reason: string;
  readonly transactionId: string;
  readonly sample: string;
  /** ClickHouse text form, 'YYYY-MM-DD hh:mm:ss.sss' UTC. */
  readonly rejectedAt: string;
}

function windowParams(window: HourWindow): Record<string, unknown> {
  if (window.toMs <= window.fromMs) throw new Error('the window end must be after its start');
  return {
    tenantId: window.tenantId,
    from: dateTime64(window.fromMs),
    to: dateTime64(window.toMs),
  };
}

const HOUR_MS = 3_600_000;

/**
 * Stored events by the hour ingest accepted them, from the hourly rollup (LLD 2 §1.1, ADR-026):
 * one row per tenant and hour instead of the tenant's raw events. The rollup counts rows as they
 * are inserted, so a copy written after a sink crash (ADR-003 failure row 3) stays counted; the
 * nightly reconciliation (LLD 2 §4.7) reports every such copy. The rollup holds whole hours, so
 * the window must start on one; its end may fall inside an hour, which then counts in full.
 */
export function compileAcceptedHourly(window: HourWindow): CompiledQuery {
  if (window.fromMs % HOUR_MS !== 0) throw new Error('the window must start on a whole hour');
  return {
    query: `SELECT toUnixTimestamp(hour_start) AS hour, toString(sum(events)) AS count
FROM events_hourly
WHERE tenant_id = {tenantId:UUID}
  AND hour_start >= {from:DateTime64(3, 'UTC')}
  AND hour_start <  {to:DateTime64(3, 'UTC')}
GROUP BY hour_start ORDER BY hour_start`,
    params: windowParams(window),
  };
}

/** LLD 2 §2: "a plain GROUP BY toStartOfHour(rejected_at), reason". */
export function compileRejectionsHourly(window: HourWindow): CompiledQuery {
  return {
    query: `SELECT toUnixTimestamp(toStartOfHour(rejected_at)) AS hour, reason,
       toString(count()) AS count
FROM ingest_rejections
WHERE tenant_id = {tenantId:UUID}
  AND rejected_at >= {from:DateTime64(3, 'UTC')}
  AND rejected_at <  {to:DateTime64(3, 'UTC')}
GROUP BY hour, reason ORDER BY hour, reason`,
    params: windowParams(window),
  };
}

/** The newest rejections of a tenant, optionally of one reason; sorted by the table's key. */
export function compileRecentRejections(
  tenantId: string,
  limit: number,
  reason: string | null,
): CompiledQuery {
  return {
    query: `SELECT stage, reason, transaction_id, sample, toString(rejected_at) AS rejected
FROM ingest_rejections
WHERE tenant_id = {tenantId:UUID}${reason === null ? '' : '\n  AND reason = {reason:String}'}
ORDER BY rejected_at DESC
LIMIT {limit:UInt32}`,
    params: { tenantId, limit, ...(reason === null ? {} : { reason }) },
  };
}

async function select<T>(client: ClickHouseClient, compiled: CompiledQuery): Promise<T[]> {
  const result = await client.query({
    query: compiled.query,
    query_params: compiled.params,
    format: 'JSONEachRow',
  });
  return result.json<T>();
}

export function queryAcceptedHourly(
  client: ClickHouseClient,
  window: HourWindow,
): Promise<HourlyCount[]> {
  return select<HourlyCount>(client, compileAcceptedHourly(window));
}

export function queryRejectionsHourly(
  client: ClickHouseClient,
  window: HourWindow,
): Promise<HourlyRejections[]> {
  return select<HourlyRejections>(client, compileRejectionsHourly(window));
}

export async function queryRecentRejections(
  client: ClickHouseClient,
  tenantId: string,
  limit: number,
  reason: string | null,
): Promise<RecentRejection[]> {
  const rows = await select<{
    stage: 'ingest' | 'sink';
    reason: string;
    transaction_id: string;
    sample: string;
    rejected: string;
  }>(client, compileRecentRejections(tenantId, limit, reason));
  return rows.map((row) => ({
    stage: row.stage,
    reason: row.reason,
    transactionId: row.transaction_id,
    sample: row.sample,
    rejectedAt: row.rejected,
  }));
}
