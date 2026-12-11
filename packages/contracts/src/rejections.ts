/**
 * Rejection records: ingest produces them to ingest.rejections.v1 and the sink writes them, with
 * its own, to ClickHouse ingest_rejections (LLD 2 §2, FR-UI-06).
 */
import { z } from 'zod';

import type { RejectionReason } from './events.ts';
import { REJECTION_REASONS } from './events.ts';
import { truncateUtf8 } from './json.ts';

/** A sink-stage rejection: the message value was not a valid envelope (LLD 3 §3.3). */
export type SinkRejectionReason = 'invalid_envelope';

export interface RejectionRecordV1 {
  v: 1;
  tenant_id: string;
  /** Epoch milliseconds. */
  rejected_at: number;
  stage: 'ingest' | 'sink';
  reason: RejectionReason | SinkRejectionReason;
  /** '' when the event had no valid transaction_id (the column is not nullable). */
  transaction_id: string;
  /** First 512 bytes of the offending event as JSON, for debugging. */
  sample: string;
}

export const REJECTION_SAMPLE_BYTES = 512;

/** What the sink accepts from ingest.rejections.v1. */
export const rejectionRecordV1Schema = z.strictObject({
  v: z.literal(1),
  tenant_id: z.uuid(),
  rejected_at: z.int(),
  stage: z.enum(['ingest', 'sink']),
  reason: z.enum([...REJECTION_REASONS, 'invalid_envelope']),
  transaction_id: z.string(),
  sample: z.string(),
}) satisfies z.ZodType<RejectionRecordV1>;

/** The `sample` column: the start of the event's JSON text, cut on a character boundary. */
export function rejectionSample(rawEvent: unknown): string {
  // JSON.stringify returns undefined for undefined, despite its lib type, and throws for BigInt.
  let text: string | undefined;
  try {
    text = JSON.stringify(rawEvent);
  } catch {
    text = undefined;
  }
  return truncateUtf8(text ?? '', REJECTION_SAMPLE_BYTES);
}
