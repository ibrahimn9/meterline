import { createHash } from 'node:crypto';

import type { Tx } from './tx.ts';

export interface RegistryEntry {
  transactionId: string;
  customerId: string;
  eventTs: Date;
}

export interface RegistryOutcome {
  txnKey: string;
  /** true: first time this (tenant, transaction_id) was seen; false: a duplicate (counted). */
  inserted: boolean;
}

/** LLD 1 §3.5: txn_key = first 16 bytes of SHA-256(transaction_id) as uuid. */
export function txnKey(transactionId: string): string {
  const hex = createHash('sha256').update(transactionId, 'utf8').digest('hex').slice(0, 32);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/**
 * The registry's insert-or-count statement (ADR-003 layer 2, LLD 1 §3.5, ADR-013), for one tenant's
 * events inside `withTenantTx(tenantId, …)`. Entries must have distinct transaction ids: the sink
 * removes in-batch duplicates first (LLD 3 §3.1), and PostgreSQL rejects an upsert that touches
 * the same row twice.
 */
export async function registerEvents(
  tx: Tx,
  tenantId: string,
  entries: readonly RegistryEntry[],
): Promise<RegistryOutcome[]> {
  if (entries.length === 0) return [];
  const { rows } = await tx.query<{ txn_key: string; inserted: boolean }>(
    `INSERT INTO event_registry AS r (tenant_id, txn_key, customer_id, event_ts)
     SELECT * FROM unnest($1::uuid[], $2::uuid[], $3::uuid[], $4::timestamptz[])
     ON CONFLICT (tenant_id, txn_key) DO UPDATE
       SET duplicate_count = r.duplicate_count + 1,
           last_duplicate_at = now()
     RETURNING txn_key, (r.duplicate_count = 0) AS inserted`,
    [
      entries.map(() => tenantId),
      entries.map((entry) => txnKey(entry.transactionId)),
      entries.map((entry) => entry.customerId),
      entries.map((entry) => entry.eventTs),
    ],
  );
  return rows.map((row) => ({ txnKey: row.txn_key, inserted: row.inserted }));
}

/**
 * FR-UI-06: later copies of an event that arrived in the same sink batch as its first copy. The
 * batch keeps only the first (LLD 3 §3.1 keepFirstByKey), and registerEvents cannot touch a row
 * twice in one statement, so the copies are added here, in the same transaction, after it: a retry
 * then counts the same whether or not it shared a batch with the original.
 */
export async function recordBatchCopies(
  tx: Tx,
  tenantId: string,
  copies: ReadonlyMap<string, number>,
): Promise<void> {
  if (copies.size === 0) return;
  const entries = [...copies];
  await tx.query(
    `UPDATE event_registry r
        SET duplicate_count = r.duplicate_count + d.n,
            last_duplicate_at = now()
       FROM unnest($2::uuid[], $3::int[]) AS d(txn_key, n)
      WHERE r.tenant_id = $1 AND r.txn_key = d.txn_key`,
    [tenantId, entries.map(([transactionId]) => txnKey(transactionId)), entries.map(([, n]) => n)],
  );
}

/** What the registry knows about one event (FR-ING-10, ADR-019). */
export interface RegistryRecord {
  customerId: string;
  customerExternalId: string;
  eventTs: Date;
  firstSeenAt: Date;
  /** Copies of the event seen after the first, all discarded (BR-10). */
  duplicateCount: number;
  lastDuplicateAt: Date | null;
}

/** One primary-key read inside `withTenantTx(tenantId, …)`; null when the event was never stored. */
export async function findRegistryEntry(
  tx: Tx,
  tenantId: string,
  transactionId: string,
): Promise<RegistryRecord | null> {
  const { rows } = await tx.query<{
    customer_id: string;
    external_id: string;
    event_ts: Date;
    first_seen_at: Date;
    duplicate_count: number;
    last_duplicate_at: Date | null;
  }>(
    `SELECT r.customer_id, c.external_id, r.event_ts, r.first_seen_at,
            r.duplicate_count, r.last_duplicate_at
     FROM event_registry r
     JOIN customers c ON c.tenant_id = r.tenant_id AND c.id = r.customer_id
     WHERE r.tenant_id = $1 AND r.txn_key = $2`,
    [tenantId, txnKey(transactionId)],
  );
  const row = rows[0];
  if (row === undefined) return null;
  return {
    customerId: row.customer_id,
    customerExternalId: row.external_id,
    eventTs: row.event_ts,
    firstSeenAt: row.first_seen_at,
    duplicateCount: row.duplicate_count,
    lastDuplicateAt: row.last_duplicate_at,
  };
}

/**
 * FR-UI-06: the tenant's stored events that were received again, deduplicated, with their latest
 * duplicate in [from, to). Each event counts once however often it was retried: the registry keeps
 * only the latest duplicate's time. Served by event_registry_duplicates (migration 0019).
 */
export async function countRetriedEvents(
  tx: Tx,
  tenantId: string,
  from: Date,
  to: Date,
): Promise<bigint> {
  const { rows } = await tx.query<{ n: string }>(
    `SELECT count(*)::text AS n FROM event_registry
      WHERE tenant_id = $1 AND last_duplicate_at >= $2 AND last_duplicate_at < $3`,
    [tenantId, from, to],
  );
  return BigInt(rows[0]?.n ?? '0');
}
