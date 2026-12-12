/**
 * GET /v1/events/{transaction_id} (FR-ING-10, ADR-019): what happened to one event.
 *
 * The read order is what makes "not found" sound. On a registry miss, the end offsets are read
 * first, then the sink watermarks, then the registry again and the rejections. If the watermarks
 * have reached those end offsets, every event acknowledged before the request was stored, and so
 * committed, before the second registry read: a miss there is final. Reading the watermarks
 * after the registry instead would let an event stored in between be reported as not found.
 */
import type { EventKey, StoredEvent, StoredRejection } from '@meterline/clickhouse';
import type { RegistryRecord } from '@meterline/db';
import { partitionsBehind } from '@meterline/log';

export interface EventLookupDeps {
  findRegistryEntry(tenantId: string, transactionId: string): Promise<RegistryRecord | null>;
  findEvent(key: EventKey): Promise<StoredEvent | null>;
  findRejections(tenantId: string, transactionId: string): Promise<StoredRejection[]>;
  /** Broker end offsets of events.raw.v1. */
  endOffsets(): Promise<Map<number, bigint>>;
  /** sink_watermarks of events.raw.v1, read inside the tenant's transaction. */
  readWatermarks(tenantId: string): Promise<Map<number, bigint>>;
}

export type EventLookupResult =
  | { status: 'counted'; registry: RegistryRecord; event: StoredEvent | null }
  | { status: 'rejected'; rejections: StoredRejection[] }
  | { status: 'pending' }
  | { status: 'not_found' };

export function createEventLookup(deps: EventLookupDeps) {
  async function counted(
    tenantId: string,
    transactionId: string,
    registry: RegistryRecord,
  ): Promise<EventLookupResult> {
    const event = await deps.findEvent({
      tenantId,
      customerId: registry.customerId,
      timestampMs: registry.eventTs.getTime(),
      transactionId,
    });
    return { status: 'counted', registry, event };
  }

  return {
    async lookup(tenantId: string, transactionId: string): Promise<EventLookupResult> {
      const first = await deps.findRegistryEntry(tenantId, transactionId);
      if (first) return counted(tenantId, transactionId, first);

      const targets = await deps.endOffsets();
      const watermarks = await deps.readWatermarks(tenantId);
      const second = await deps.findRegistryEntry(tenantId, transactionId);
      if (second) return counted(tenantId, transactionId, second);

      // The sink writes dead-letter rejections before it commits the watermark (LLD 3 §3.1).
      const rejections = await deps.findRejections(tenantId, transactionId);
      if (rejections.length > 0) return { status: 'rejected', rejections };

      return partitionsBehind(watermarks, targets).length > 0
        ? { status: 'pending' }
        : { status: 'not_found' };
    },
  };
}

export type EventLookup = ReturnType<typeof createEventLookup>;

/** ClickHouse text instants ('YYYY-MM-DD hh:mm:ss.sss', UTC) as ISO 8601 (LLD 6 §1). */
export function isoFromClickHouse(text: string): string {
  return `${text.replace(' ', 'T')}Z`;
}

/**
 * The 200 body. `properties` is the stored JSON text spliced in unchanged, so its numbers are
 * never parsed into floats on the way out (ADR-004).
 */
export function renderLookup(
  transactionId: string,
  result: Exclude<EventLookupResult, { status: 'not_found' }>,
): string {
  switch (result.status) {
    case 'pending':
      return JSON.stringify({ transaction_id: transactionId, status: 'pending' });
    case 'rejected':
      return JSON.stringify({
        transaction_id: transactionId,
        status: 'rejected',
        rejections: result.rejections.map((r) => ({
          stage: r.stage,
          reason: r.reason,
          rejected_at: isoFromClickHouse(r.rejectedAt),
        })),
      });
    case 'counted': {
      const { registry, event } = result;
      const head = JSON.stringify({
        transaction_id: transactionId,
        status: 'counted',
        customer: { id: registry.customerId, external_id: registry.customerExternalId },
        timestamp: registry.eventTs.toISOString(),
        first_seen_at: registry.firstSeenAt.toISOString(),
        duplicate_count: registry.duplicateCount,
        last_duplicate_at: registry.lastDuplicateAt?.toISOString() ?? null,
      });
      if (event === null) return `${head.slice(0, -1)},"event":null}`;
      const eventHead = JSON.stringify({
        code: event.code,
        received_at: isoFromClickHouse(event.receivedAt),
        stored_at: isoFromClickHouse(event.ingestedAt),
      });
      return `${head.slice(0, -1)},"event":${eventHead.slice(0, -1)},"properties":${event.properties}}}`;
    }
  }
}
