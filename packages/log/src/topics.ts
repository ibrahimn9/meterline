/** Topic names and consumer groups (ADR-005, LLD 3; created by infra/redpanda/bootstrap-topics.sh). */
export const TOPICS = {
  eventsRaw: 'events.raw.v1',
  eventsDlq: 'events.dlq.v1',
  ingestRejections: 'ingest.rejections.v1',
} as const;

export const SINK_GROUP = 'meterline-sink';
/** The sink's second consumer: ingest.rejections.v1 → ClickHouse ingest_rejections (LLD 2 §2). */
export const SINK_REJECTIONS_GROUP = 'meterline-sink-rejections';

/**
 * Message key of an event (ADR-003 layer 1): every copy of one tenant's transaction_id lands on
 * the same partition, so the sink sees retries in order and in one place.
 */
export function messageKey(tenantId: string, transactionId: string): string {
  return `${tenantId}:${transactionId}`;
}
