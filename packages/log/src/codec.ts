/** Bytes on the wire for the events.raw.v1 envelope (LLD 3 §2.5). */
import { checkEnvelope } from '@meterline/contracts';
import type { EnvelopeV1 } from '@meterline/contracts';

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
