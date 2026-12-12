import { DATETIME64_MAX_MS, DATETIME64_MIN_MS } from '@meterline/clickhouse';
import type { RejectionRow } from '@meterline/clickhouse';
import type { EnvelopeV1 } from '@meterline/contracts';
import { REJECTION_SAMPLE_BYTES, transactionIdSchema, truncateUtf8 } from '@meterline/contracts';
import { decodeEnvelope, messageKey } from '@meterline/log';
import type { LogRecord } from '@meterline/log';

export interface DecodedEvent {
  envelope: EnvelopeV1;
  offset: bigint;
}

export interface InvalidRecord {
  record: LogRecord;
  error: string;
}

export interface DecodedBatch {
  /** Valid envelopes, first copy of each (tenant, transaction_id) only, in offset order. */
  unique: DecodedEvent[];
  /**
   * Later copies within the batch (LLD 3 §3.1 keepFirstByKey): never stored, but counted as
   * duplicates, in the outcome and on the first copy's registry row.
   */
  copies: DecodedEvent[];
  invalid: InvalidRecord[];
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function storable(epochMs: number): boolean {
  return epochMs >= DATETIME64_MIN_MS && epochMs <= DATETIME64_MAX_MS;
}

/**
 * Re-validates every message (LLD 3 §3.1 decode). Beyond the envelope schema, the instants must fit
 * ClickHouse's DateTime64: a value it cannot store would fail the insert on every retry and stop
 * the partition, so it goes to the dead-letter queue instead.
 */
export function decodeBatch(records: readonly LogRecord[]): DecodedBatch {
  const unique: DecodedEvent[] = [];
  const invalid: InvalidRecord[] = [];
  const seen = new Set<string>();
  const copies: DecodedEvent[] = [];
  for (const record of records) {
    const decoded = decodeEnvelope(record.value);
    if (!decoded.ok) {
      invalid.push({ record, error: decoded.error });
      continue;
    }
    const { envelope } = decoded;
    if (!storable(envelope.ts) || !storable(envelope.received_at)) {
      invalid.push({ record, error: 'ts or received_at is outside the storable range' });
      continue;
    }
    const key = messageKey(envelope.tenant_id, envelope.txn);
    if (seen.has(key)) {
      copies.push({ envelope, offset: record.offset });
      continue;
    }
    seen.add(key);
    unique.push({ envelope, offset: record.offset });
  }
  return { unique, copies, invalid };
}

/**
 * The ingest_rejections mirror of a dead-lettered message (LLD 3 §3.3), or null when the message
 * names no tenant: a row no tenant can see is not worth storing, and the DLQ keeps the message.
 */
export function sinkRejection(invalid: InvalidRecord, rejectedAtMs: number): RejectionRow | null {
  const text = invalid.record.value?.toString('utf8') ?? '';
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null) return null;
  const { tenant_id: tenantId, txn } = parsed as { tenant_id?: unknown; txn?: unknown };
  if (typeof tenantId !== 'string' || !UUID.test(tenantId)) return null;
  return {
    tenantId: tenantId.toLowerCase(),
    rejectedAtMs,
    stage: 'sink',
    reason: 'invalid_envelope',
    transactionId: transactionIdSchema.safeParse(txn).success ? (txn as string) : '',
    sample: truncateUtf8(text, REJECTION_SAMPLE_BYTES),
  };
}
