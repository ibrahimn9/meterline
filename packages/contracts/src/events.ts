/**
 * Ingest API contract: POST /v1/events and /v1/events/batch (LLD 3 §1, FR-ING-01…06, BR-12, BR-13).
 * Everything here is a pure check on the request; the customer lookup and its accept_from window
 * need I/O and live in apps/ingest.
 */
import { z } from 'zod';

import { exceedsDepth, isJsonObject, utf8Length } from './json.ts';

export const INGEST_LIMITS = {
  maxEventsPerBatch: 1000,
  /** 413 above this (LLD 3 §1: "2 MB"), checked before the body is parsed. */
  maxBodyBytes: 2 * 1024 * 1024,
  /** Serialized `properties` (FR-ING-03: "≤ 8 KB"). */
  maxPropertiesBytes: 8 * 1024,
  maxPropertiesDepth: 5,
  /** Clock-skew allowance for timestamps in the future (BR-12). */
  maxFutureSkewMs: 5 * 60 * 1000,
} as const;

export const REJECTION_REASONS = [
  'unknown_customer',
  'invalid_timestamp',
  'payload_too_large',
  'invalid_schema',
] as const;
export type RejectionReason = (typeof REJECTION_REASONS)[number];

export const transactionIdSchema = z
  .string()
  .regex(/^[\x20-\x7e]{1,128}$/, 'must be 1 to 128 printable ASCII characters');

export const metricCodeSchema = z
  .string()
  .regex(/^[a-z0-9_]{1,64}$/, 'must match ^[a-z0-9_]{1,64}$');

/** Same bounds as customers.external_id (LLD 1 §3.2); PostgreSQL text cannot hold U+0000. */
export const customerExternalIdSchema = z.string().refine((s) => {
  // Code points, which is what PostgreSQL length() counts.
  const chars = Array.from(s).length;
  return chars >= 1 && chars <= 255 && !s.includes('\u0000');
}, 'must be 1 to 255 characters');

/** ISO 8601 with Z or an offset; zod also refuses impossible dates such as 2026-02-29. */
const timestampSchema = z.iso.datetime({ offset: true });

const eventSchema = z.strictObject({
  transaction_id: transactionIdSchema,
  customer_external_id: customerExternalIdSchema,
  code: metricCodeSchema,
  // Checked below: their failures have their own reason codes.
  timestamp: z.unknown().optional(),
  properties: z.unknown(),
});

const REQUIRED_FIELDS = ['transaction_id', 'customer_external_id', 'code', 'properties'] as const;

/** An event that passed every check that needs no I/O. */
export interface CheckedEvent {
  transactionId: string;
  customerExternalId: string;
  code: string;
  /** Event time in epoch milliseconds; the receive time when the event had none. */
  timestampMs: number;
  /** `properties` serialized once; stored and billed as is (LLD 3 §2.5). */
  propertiesJson: string;
}

export interface EventProblem {
  reason: RejectionReason;
  detail?: string;
  /** The event's transaction_id if it was itself valid, so the client can match the rejection. */
  transactionId: string | null;
}

export type EventCheck = { ok: true; event: CheckedEvent } | { ok: false; problem: EventProblem };

/**
 * Checks one event. Parse the body with `parseJsonKeepingNumbers` first so `properties` keeps the
 * client's number text. When several rules fail, the first in this order wins: schema, size,
 * timestamp.
 */
export function checkEvent(raw: unknown, receivedAtMs: number): EventCheck {
  if (!isJsonObject(raw)) {
    return reject('invalid_schema', 'event must be a JSON object', null);
  }
  const txn = transactionIdSchema.safeParse(raw.transaction_id);
  const transactionId = txn.success ? txn.data : null;

  const missing = REQUIRED_FIELDS.find((field) => raw[field] === undefined);
  if (missing) return reject('invalid_schema', `${missing} is required`, transactionId);

  const parsed = eventSchema.safeParse(raw);
  if (!parsed.success) {
    return reject('invalid_schema', describe(parsed.error.issues[0]), transactionId);
  }
  const event = parsed.data;

  if (!isJsonObject(event.properties)) {
    return reject('invalid_schema', 'properties must be a JSON object', transactionId);
  }
  if (exceedsDepth(event.properties, INGEST_LIMITS.maxPropertiesDepth)) {
    return reject(
      'invalid_schema',
      `properties nest deeper than ${String(INGEST_LIMITS.maxPropertiesDepth)} levels`,
      transactionId,
    );
  }
  const propertiesJson = JSON.stringify(event.properties);
  const propertiesBytes = utf8Length(propertiesJson);
  if (propertiesBytes > INGEST_LIMITS.maxPropertiesBytes) {
    return reject(
      'payload_too_large',
      `properties is ${String(propertiesBytes)} bytes; the limit is ${String(INGEST_LIMITS.maxPropertiesBytes)}`,
      transactionId,
    );
  }

  const timestampMs = checkTimestamp(event.timestamp, receivedAtMs);
  if (typeof timestampMs === 'string') {
    return reject('invalid_timestamp', timestampMs, transactionId);
  }

  return {
    ok: true,
    event: {
      transactionId: event.transaction_id,
      customerExternalId: event.customer_external_id,
      code: event.code,
      timestampMs,
      propertiesJson,
    },
  };
}

/** Epoch milliseconds, or the reason the timestamp is refused. */
function checkTimestamp(value: unknown, receivedAtMs: number): number | string {
  if (value === undefined) return receivedAtMs;
  const iso = timestampSchema.safeParse(value);
  const ms = iso.success ? Date.parse(iso.data) : Number.NaN;
  if (Number.isNaN(ms)) {
    return 'timestamp must be ISO 8601 with Z or an offset, e.g. 2026-12-11T14:03:22.418Z';
  }
  if (ms > receivedAtMs + INGEST_LIMITS.maxFutureSkewMs) {
    return 'more than 5 minutes in the future';
  }
  return ms;
}

function describe(issue: z.core.$ZodIssue | undefined): string {
  if (!issue) return 'invalid event';
  if (issue.code === 'unrecognized_keys') return `unknown field ${issue.keys.join(', ')}`;
  const field = issue.path.join('.');
  if (issue.code === 'invalid_type') return `${field} must be a ${issue.expected}`;
  return `${field} ${issue.message}`;
}

function reject(reason: RejectionReason, detail: string, transactionId: string | null): EventCheck {
  return { ok: false, problem: { reason, detail, transactionId } };
}

/** The batch envelope `{ "events": [...] }`; a failure here is a 400 for the whole request. */
export function readBatch(
  body: unknown,
  maxEvents: number = INGEST_LIMITS.maxEventsPerBatch,
): { ok: true; events: unknown[] } | { ok: false; detail: string } {
  if (!isJsonObject(body)) return { ok: false, detail: 'body must be a JSON object' };
  const unknown = Object.keys(body).filter((key) => key !== 'events');
  if (unknown.length > 0) return { ok: false, detail: `unknown field ${unknown.join(', ')}` };
  const { events } = body;
  if (!Array.isArray(events)) return { ok: false, detail: 'events must be an array' };
  if (events.length === 0 || events.length > maxEvents) {
    return {
      ok: false,
      detail: `events must hold 1 to ${String(maxEvents)} events; got ${String(events.length)}`,
    };
  }
  return { ok: true, events };
}

/** One rejected event in a 202 response (LLD 3 §1). */
export interface EventRejection {
  index: number;
  transaction_id: string | null;
  reason: RejectionReason;
  detail?: string;
}

/** The 202 body of both ingest endpoints. */
export interface IngestResponse {
  accepted: number;
  rejected: EventRejection[];
}
