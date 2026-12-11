/** The events.raw.v1 message value (LLD 3 §2.5): produced by ingest, re-checked by the sink. */
import { z } from 'zod';

import type { CheckedEvent } from './events.ts';
import { INGEST_LIMITS, metricCodeSchema, transactionIdSchema } from './events.ts';
import { isJsonObject, parseJsonKeepingNumbers, utf8Length } from './json.ts';

export const envelopeV1Schema = z.strictObject({
  v: z.literal(1),
  tenant_id: z.uuid(),
  customer_id: z.uuid(),
  code: metricCodeSchema,
  /** Event time, epoch milliseconds. */
  ts: z.int(),
  txn: transactionIdSchema,
  /** The original properties JSON text, never re-serialized after ingest. */
  props: z.string().refine(isPropertiesText, 'must be a JSON object of at most 8 KB'),
  /** Receive time at ingest, epoch milliseconds. */
  received_at: z.int(),
});

export type EnvelopeV1 = z.infer<typeof envelopeV1Schema>;

export function toEnvelope(
  event: CheckedEvent,
  ids: { tenantId: string; customerId: string },
  receivedAtMs: number,
): EnvelopeV1 {
  return {
    v: 1,
    tenant_id: ids.tenantId,
    customer_id: ids.customerId,
    code: event.code,
    ts: event.timestampMs,
    txn: event.transactionId,
    props: event.propertiesJson,
    received_at: receivedAtMs,
  };
}

/** For the sink: a decoded message value that is not a valid v1 envelope goes to the DLQ. */
export function checkEnvelope(
  value: unknown,
): { ok: true; envelope: EnvelopeV1 } | { ok: false; error: string } {
  const parsed = envelopeV1Schema.safeParse(value);
  if (parsed.success) return { ok: true, envelope: parsed.data };
  const issue = parsed.error.issues[0];
  return {
    ok: false,
    error: issue ? `${issue.path.join('.')}: ${issue.message}` : 'invalid envelope',
  };
}

function isPropertiesText(text: string): boolean {
  if (utf8Length(text) > INGEST_LIMITS.maxPropertiesBytes) return false;
  try {
    return isJsonObject(parseJsonKeepingNumbers(text));
  } catch {
    return false;
  }
}
