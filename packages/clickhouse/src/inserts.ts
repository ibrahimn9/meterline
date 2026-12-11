import type { ClickHouseClient } from '@clickhouse/client';

import { sinkInsertSettings } from './settings.ts';

/** One `events` row (LLD 2 §1). Instants are UTC epoch milliseconds; ingested_at is the default. */
export interface EventRow {
  tenantId: string;
  customerId: string;
  code: string;
  timestampMs: number;
  transactionId: string;
  /** The raw properties JSON text, stored as received (LLD 3 §2.5). */
  properties: string;
  receivedAtMs: number;
  sourcePartition: number;
  sourceOffset: bigint;
}

/** One `ingest_rejections` row (LLD 2 §2). */
export interface RejectionRow {
  tenantId: string;
  rejectedAtMs: number;
  stage: 'ingest' | 'sink';
  reason: string;
  transactionId: string;
  sample: string;
}

/** DateTime64(3) range (1900-01-01 … 2299-12-31 23:59:59.999 UTC): outside it an insert fails. */
export const DATETIME64_MIN_MS = Date.UTC(1900, 0, 1);
export const DATETIME64_MAX_MS = Date.UTC(2300, 0, 1) - 1;

/** 'YYYY-MM-DD hh:mm:ss.sss' in UTC: the text form DateTime64(3, 'UTC') parses without guessing. */
export function dateTime64(epochMs: number): string {
  if (!Number.isInteger(epochMs) || epochMs < DATETIME64_MIN_MS || epochMs > DATETIME64_MAX_MS) {
    throw new RangeError(`instant ${String(epochMs)} is outside the DateTime64 range`);
  }
  return new Date(epochMs).toISOString().replace('T', ' ').slice(0, 23);
}

/**
 * The sink's synchronous `INSERT INTO events` (LLD 2 §3, LLD 3 §3.1). It resolves only once
 * ClickHouse has stored the rows; `token` makes a retry of the same batch a no-op (ADR-003 layer 3).
 */
export async function insertEvents(
  client: ClickHouseClient,
  rows: readonly EventRow[],
  token: string,
): Promise<void> {
  if (rows.length === 0) return;
  await client.insert({
    table: 'events',
    format: 'JSONEachRow',
    values: rows.map((row) => ({
      tenant_id: row.tenantId,
      customer_id: row.customerId,
      code: row.code,
      timestamp: dateTime64(row.timestampMs),
      transaction_id: row.transactionId,
      properties: row.properties,
      received_at: dateTime64(row.receivedAtMs),
      source_partition: row.sourcePartition,
      // UInt64 as a string: ClickHouse parses it exactly, a JS number could not hold every offset.
      source_offset: row.sourceOffset.toString(),
    })),
    clickhouse_settings: sinkInsertSettings(token),
  });
}

/**
 * Rejection rows for the dashboard (FR-UI-06). The table keeps no insert tokens, so a batch the
 * sink retries can be counted twice; these rows are never billed from.
 */
export async function insertRejections(
  client: ClickHouseClient,
  rows: readonly RejectionRow[],
): Promise<void> {
  if (rows.length === 0) return;
  await client.insert({
    table: 'ingest_rejections',
    format: 'JSONEachRow',
    values: rows.map((row) => ({
      tenant_id: row.tenantId,
      rejected_at: dateTime64(row.rejectedAtMs),
      stage: row.stage,
      reason: row.reason,
      transaction_id: row.transactionId,
      sample: row.sample,
    })),
    clickhouse_settings: { async_insert: 0 },
  });
}
