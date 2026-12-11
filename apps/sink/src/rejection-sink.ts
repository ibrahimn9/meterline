import { DATETIME64_MAX_MS, DATETIME64_MIN_MS } from '@meterline/clickhouse';
import type { RejectionRow } from '@meterline/clickhouse';
import { decodeRejection } from '@meterline/log';
import type { PartitionBatch } from '@meterline/log';
import type { Logger } from '@meterline/observability';

import { createBackoff } from './backoff.ts';
import type { Backoff } from './backoff.ts';

export interface RejectionSinkDeps {
  insertRejections(rows: readonly RejectionRow[]): Promise<void>;
  logger: Logger;
  sleep(ms: number): Promise<void>;
}

/**
 * ingest.rejections.v1 → ClickHouse ingest_rejections (LLD 2 §2), so ingest never waits on
 * ClickHouse. Dashboard data, not billing data: a record that does not decode is logged (without
 * its value, which holds event content) and skipped, and a retried batch may be stored twice.
 */
export function createRejectionSink(
  deps: RejectionSinkDeps,
): (batch: PartitionBatch) => Promise<void> {
  const backoffs = new Map<number, Backoff>();
  return async (batch) => {
    let backoff = backoffs.get(batch.partition);
    if (!backoff) {
      backoff = createBackoff();
      backoffs.set(batch.partition, backoff);
    }
    const rows: RejectionRow[] = [];
    for (const record of batch.records) {
      const decoded = storableRejection(decodeRejection(record.value));
      if (!decoded.ok) {
        deps.logger.warn(
          {
            topic: batch.topic,
            partition: batch.partition,
            offset: String(record.offset),
            error: decoded.error,
          },
          'skipping a rejection record that does not decode',
        );
        continue;
      }
      const { record: r } = decoded;
      rows.push({
        tenantId: r.tenant_id,
        rejectedAtMs: r.rejected_at,
        stage: r.stage,
        reason: r.reason,
        transactionId: r.transaction_id,
        sample: r.sample,
      });
    }
    try {
      await deps.insertRejections(rows);
      backoff.succeeded();
    } catch (error) {
      const waitMs = backoff.failed();
      deps.logger.error(
        { err: error, topic: batch.topic, partition: batch.partition, retryInMs: waitMs },
        'rejection batch failed, will retry',
      );
      await deps.sleep(waitMs);
      throw error;
    }
  };
}

/** A rejected_at ClickHouse cannot store would fail the insert on every retry: skip it instead. */
function storableRejection(
  decoded: ReturnType<typeof decodeRejection>,
): ReturnType<typeof decodeRejection> {
  if (!decoded.ok) return decoded;
  const at = decoded.record.rejected_at;
  return at >= DATETIME64_MIN_MS && at <= DATETIME64_MAX_MS
    ? decoded
    : { ok: false, error: 'rejected_at is outside the storable range' };
}
