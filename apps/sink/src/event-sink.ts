import type { EventRow, RejectionRow } from '@meterline/clickhouse';
import { advanceWatermark, recordBatchCopies, registerEvents, txnKey } from '@meterline/db';
import type { Db } from '@meterline/db';
import type { Clock } from '@meterline/domain';
import type { LogMessage, PartitionBatch } from '@meterline/log';
import type { Logger } from '@meterline/observability';

import { createBackoff } from './backoff.ts';
import type { Backoff } from './backoff.ts';
import { decodeBatch, sinkRejection } from './decode.ts';
import type { DecodedEvent } from './decode.ts';
import type { EventSinkMetrics } from './metrics.ts';

export interface EventSinkDeps {
  db: Pick<Db, 'withSinkTx'>;
  /** Synchronous, token-deduplicated insert into ClickHouse events (LLD 2 §3). */
  insertEvents(rows: readonly EventRow[], token: string): Promise<void>;
  insertRejections(rows: readonly RejectionRow[]): Promise<void>;
  /** Resolves once the broker has acknowledged the messages (acks = all). */
  sendDeadLetters(messages: LogMessage[]): Promise<void>;
  logger: Logger;
  clock: Clock;
  sleep(ms: number): Promise<void>;
  /** LLD 3 §6 metrics; observing never changes what is stored or committed. */
  metrics?: EventSinkMetrics;
}

export interface BatchOutcome {
  stored: number;
  duplicates: number;
  invalid: number;
}

/** Records a metric; a failing metric never rolls back or retries a batch. */
function observe(record: () => void): void {
  try {
    record();
  } catch {
    // Metrics are best effort; the batch outcome is what counts.
  }
}

/** ADR-003 layer 3: one token per batch of one partition, the same every time it is retried. */
export function batchToken(
  batch: Pick<PartitionBatch, 'topic' | 'partition' | 'firstOffset' | 'lastOffset'>,
): string {
  return `${batch.topic}:${String(batch.partition)}:${String(batch.firstOffset)}-${String(batch.lastOffset)}`;
}

function groupByTenant(events: readonly DecodedEvent[]): Map<string, DecodedEvent[]> {
  const groups = new Map<string, DecodedEvent[]>();
  for (const event of events) {
    const group = groups.get(event.envelope.tenant_id);
    if (group) group.push(event);
    else groups.set(event.envelope.tenant_id, [event]);
  }
  return groups;
}

/** Later copies per tenant, as transaction id → number of copies. */
function countCopies(copies: readonly DecodedEvent[]): Map<string, Map<string, number>> {
  const byTenant = new Map<string, Map<string, number>>();
  for (const { envelope } of copies) {
    const counts = byTenant.get(envelope.tenant_id) ?? new Map<string, number>();
    counts.set(envelope.txn, (counts.get(envelope.txn) ?? 0) + 1);
    byTenant.set(envelope.tenant_id, counts);
  }
  return byTenant;
}

function toRow(event: DecodedEvent, partition: number): EventRow {
  const { envelope } = event;
  return {
    tenantId: envelope.tenant_id,
    customerId: envelope.customer_id,
    code: envelope.code,
    timestampMs: envelope.ts,
    transactionId: envelope.txn,
    properties: envelope.props,
    receivedAtMs: envelope.received_at,
    sourcePartition: partition,
    sourceOffset: event.offset,
  };
}

/**
 * One batch of LLD 3 §3.1, from decode to the PostgreSQL commit. The caller commits the Kafka
 * offset only after this resolves. Every crash position is covered by ADR-003:
 * - before the commit, PostgreSQL rolls back and the batch is redelivered;
 * - after the ClickHouse insert, the retry carries the same token and ClickHouse drops it
 *   (or, if the broker cut the batch differently, FINAL collapses the copies);
 * - after the commit, the registry reports every event as a duplicate and nothing is inserted.
 */
export async function storeBatch(
  deps: EventSinkDeps,
  batch: PartitionBatch,
): Promise<BatchOutcome> {
  const { unique, copies, invalid } = decodeBatch(batch.records);
  const copiesByTenant = countCopies(copies);

  if (invalid.length > 0) {
    await deps.sendDeadLetters(
      invalid.map(({ record, error }) => ({
        key: record.key?.toString('utf8') ?? '',
        value: record.value ?? Buffer.alloc(0),
        headers: {
          'x-error': error,
          'x-source-topic': batch.topic,
          'x-source-partition': String(batch.partition),
          'x-source-offset': String(record.offset),
        },
      })),
    );
    const now = deps.clock.nowMs();
    const mirror = invalid
      .map((item) => sinkRejection(item, now))
      .filter((row): row is RejectionRow => row !== null);
    await deps.insertRejections(mirror);
  }

  const stored = await deps.db.withSinkTx(async (tx) => {
    const fresh: DecodedEvent[] = [];
    const registryStarted = performance.now();
    for (const [tenantId, group] of groupByTenant(unique)) {
      const outcomes = await tx.asTenant(tenantId, async (tenantTx) => {
        const registered = await registerEvents(
          tenantTx,
          tenantId,
          group.map(({ envelope }) => ({
            transactionId: envelope.txn,
            customerId: envelope.customer_id,
            eventTs: new Date(envelope.ts),
          })),
        );
        // After the upsert, so the first copy's row exists; rolled back with the batch.
        await recordBatchCopies(tenantTx, tenantId, copiesByTenant.get(tenantId) ?? new Map());
        return registered;
      });
      // RETURNING order is not the input order: match by key.
      const inserted = new Set(outcomes.filter((o) => o.inserted).map((o) => o.txnKey));
      for (const event of group) {
        if (inserted.has(txnKey(event.envelope.txn))) fresh.push(event);
      }
    }
    observe(() => deps.metrics?.registryInsert((performance.now() - registryStarted) / 1000));
    // Offset order, so the rows (and the token's meaning) do not depend on tenant grouping.
    fresh.sort((a, b) => (a.offset < b.offset ? -1 : 1));
    const insertStarted = performance.now();
    await deps.insertEvents(
      fresh.map((event) => toRow(event, batch.partition)),
      batchToken(batch),
    );
    observe(() => deps.metrics?.clickhouseInsert((performance.now() - insertStarted) / 1000));
    await advanceWatermark(tx, batch.topic, batch.partition, batch.lastOffset + 1n);
    return fresh.length;
  });

  return {
    stored,
    duplicates: unique.length - stored + copies.length,
    invalid: invalid.length,
  };
}

/**
 * The consumer's batch handler: stores the batch, or backs off and throws so the consumer
 * delivers the same records again from the last committed offset (LLD 3 §3.1).
 */
export function createEventSink(deps: EventSinkDeps): (batch: PartitionBatch) => Promise<void> {
  const backoffs = new Map<number, Backoff>();
  return async (batch) => {
    let backoff = backoffs.get(batch.partition);
    if (!backoff) {
      backoff = createBackoff();
      backoffs.set(batch.partition, backoff);
    }
    const started = performance.now();
    try {
      const outcome = await storeBatch(deps, batch);
      backoff.succeeded();
      observe(() => deps.metrics?.batch(batch.partition, batch.records.length, outcome));
      deps.logger.debug(
        {
          topic: batch.topic,
          partition: batch.partition,
          firstOffset: String(batch.firstOffset),
          lastOffset: String(batch.lastOffset),
          ...outcome,
          durationMs: Math.round(performance.now() - started),
        },
        'batch stored',
      );
      if (outcome.invalid > 0) {
        deps.logger.warn(
          { topic: batch.topic, partition: batch.partition, invalid: outcome.invalid },
          'messages dead-lettered',
        );
      }
    } catch (error) {
      const waitMs = backoff.failed();
      deps.logger.error(
        {
          err: error,
          topic: batch.topic,
          partition: batch.partition,
          firstOffset: String(batch.firstOffset),
          retryInMs: waitMs,
        },
        'batch failed, will retry',
      );
      await deps.sleep(waitMs);
      throw error;
    }
  };
}
