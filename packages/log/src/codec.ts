/** Bytes on the wire: the events.raw.v1 envelope (LLD 3 §2.5) and ingest.rejections.v1 records. */
import { checkEnvelope, rejectionRecordV1Schema } from '@meterline/contracts';
import type { EnvelopeV1, RejectionRecordV1 } from '@meterline/contracts';

export function encodeEnvelope(envelope: EnvelopeV1): Buffer {
  return Buffer.from(JSON.stringify(envelope), 'utf8');
}

/**
 * Plain JSON.parse is safe here: props stays a string, and ts and received_at are epoch
 * milliseconds, far below 2^53.
 */
export function decodeEnvelope(
  value: Buffer | null,
): { ok: true; envelope: EnvelopeV1 } | { ok: false; error: string } {
  if (value === null) return { ok: false, error: 'message has no value' };
  let parsed: unknown;
  try {
    parsed = JSON.parse(value.toString('utf8'));
  } catch {
    return { ok: false, error: 'value is not JSON' };
  }
  return checkEnvelope(parsed);
}

export function encodeRejection(record: RejectionRecordV1): Buffer {
  return Buffer.from(JSON.stringify(record), 'utf8');
}

export function decodeRejection(
  value: Buffer | null,
): { ok: true; record: RejectionRecordV1 } | { ok: false; error: string } {
  if (value === null) return { ok: false, error: 'message has no value' };
  let parsed: unknown;
  try {
    parsed = JSON.parse(value.toString('utf8'));
  } catch {
    return { ok: false, error: 'value is not JSON' };
  }
  const result = rejectionRecordV1Schema.safeParse(parsed);
  if (result.success) return { ok: true, record: result.data };
  const issue = result.error.issues[0];
  return {
    ok: false,
    error: issue ? `${issue.path.join('.')}: ${issue.message}` : 'invalid rejection record',
  };
}
