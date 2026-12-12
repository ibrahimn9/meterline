import type { ClickHouseClient } from '@clickhouse/client';

import type { CompiledQuery } from './usage.ts';

/** How many rejections of one transaction_id the event lookup shows (ADR-019). */
export const REJECTION_LOOKUP_LIMIT = 10;

export interface StoredRejection {
  readonly stage: 'ingest' | 'sink';
  readonly reason: string;
  /** ClickHouse text form, 'YYYY-MM-DD hh:mm:ss.sss' UTC. */
  readonly rejectedAt: string;
}

/** LLD 2 §4.6 (rejections): the most recent rejections of one event, for its tenant only. */
export function compileRejectionLookup(tenantId: string, transactionId: string): CompiledQuery {
  return {
    query: `SELECT stage, reason, toString(rejected_at) AS rejected
FROM ingest_rejections
WHERE tenant_id = {tenantId:UUID} AND transaction_id = {txn:String}
ORDER BY rejected_at DESC
LIMIT ${String(REJECTION_LOOKUP_LIMIT)}`,
    params: { tenantId, txn: transactionId },
  };
}

export async function findRejections(
  client: ClickHouseClient,
  tenantId: string,
  transactionId: string,
): Promise<StoredRejection[]> {
  const compiled = compileRejectionLookup(tenantId, transactionId);
  const result = await client.query({
    query: compiled.query,
    query_params: compiled.params,
    format: 'JSONEachRow',
  });
  const rows = await result.json<{ stage: 'ingest' | 'sink'; reason: string; rejected: string }>();
  return rows.map((row) => ({ stage: row.stage, reason: row.reason, rejectedAt: row.rejected }));
}
