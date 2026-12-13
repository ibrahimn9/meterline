/**
 * One ingest request after authentication (LLD 3 §2): parse, rate-limit, check each event, append
 * the accepted ones to events.raw.v1 and answer. 202 is returned only after the broker has
 * acknowledged every accepted event (FR-ING-07); if that fails, nothing from the request counts
 * as accepted and the client retries safely, because the sink deduplicates (ADR-011).
 */
import {
  checkEvent,
  parseJsonKeepingNumbers,
  readBatch,
  rejectionSample,
  toEnvelope,
} from '@meterline/contracts';
import type {
  EnvelopeV1,
  EventRejection,
  IngestErrorCode,
  IngestResponse,
  RejectionRecordV1,
} from '@meterline/contracts';
import { encodeEnvelope, encodeRejection, messageKey, TOPICS } from '@meterline/log';
import type { LogProducer } from '@meterline/log';
import type { AuthenticatedKey, RateLimiter } from '@meterline/redis';

import type { CustomerResolver } from './customers.ts';
import type { TenantLimits } from './tenant-limits.ts';

export type IngestOutcome =
  | { status: 202; body: IngestResponse }
  | { status: 'error'; code: IngestErrorCode; detail?: string; retryAfterSeconds?: number };

export interface IngestDeps {
  limits: TenantLimits;
  limiter: RateLimiter;
  customers: CustomerResolver;
  producer: LogProducer;
  maxEvents: number;
  /** Rejection records are for the dashboard; losing one never fails the request. */
  onRejectionsLost: (error: unknown) => void;
  /** Seconds from producing the events to the broker's acknowledgement (LLD 3 §6). */
  onProduced?: (seconds: number) => void;
}

/** LLD 3 §1: "503 … Retry-After: 2". */
const LOG_RETRY_AFTER_SECONDS = 2;

export function createIngest(deps: IngestDeps) {
  return {
    async ingest(
      key: AuthenticatedKey,
      bodyText: string,
      mode: 'single' | 'batch',
      receivedAtMs: number,
    ): Promise<IngestOutcome> {
      let body: unknown;
      try {
        body = parseJsonKeepingNumbers(bodyText);
      } catch {
        return { status: 'error', code: 'invalid_json' };
      }
      let events: unknown[];
      if (mode === 'single') {
        events = [body];
      } else {
        const batch = readBatch(body, deps.maxEvents);
        if (!batch.ok) return { status: 'error', code: 'invalid_request', detail: batch.detail };
        events = batch.events;
      }

      const take = await deps.limiter.take(
        key.tenantId,
        events.length,
        await deps.limits.get(key.tenantId),
      );
      if (!take.allowed) {
        return { status: 'error', code: 'rate_limited', retryAfterSeconds: take.retryAfterSeconds };
      }

      const rejected: EventRejection[] = [];
      const records: RejectionRecordV1[] = [];
      const envelopes: EnvelopeV1[] = [];
      const reject = (
        index: number,
        raw: unknown,
        problem: Omit<EventRejection, 'index'>,
      ): void => {
        rejected.push({ index, ...problem });
        records.push({
          v: 1,
          tenant_id: key.tenantId,
          rejected_at: receivedAtMs,
          stage: 'ingest',
          reason: problem.reason,
          transaction_id: problem.transaction_id ?? '',
          sample: rejectionSample(raw),
        });
      };

      const checked = events.map((raw) => checkEvent(raw, receivedAtMs));
      // One lookup per distinct customer, however many of its events the batch carries.
      const externalIds = new Set(
        checked.flatMap((c) => (c.ok ? [c.event.customerExternalId] : [])),
      );
      const customers = new Map(
        await Promise.all(
          [...externalIds].map(
            async (id) =>
              [id, await deps.customers.resolve(key.tenantId, id, receivedAtMs)] as const,
          ),
        ),
      );

      checked.forEach((check, index) => {
        const raw = events[index];
        if (!check.ok) {
          const { reason, detail, transactionId } = check.problem;
          reject(index, raw, {
            transaction_id: transactionId,
            reason,
            ...(detail === undefined ? {} : { detail }),
          });
          return;
        }
        const { event } = check;
        const customer = customers.get(event.customerExternalId);
        if (!customer || customer.status !== 'active') {
          // BR-13: unknown and archived customers are rejected alike.
          reject(index, raw, { transaction_id: event.transactionId, reason: 'unknown_customer' });
          return;
        }
        if (event.timestampMs < customer.acceptFrom) {
          reject(index, raw, {
            transaction_id: event.transactionId,
            reason: 'invalid_timestamp',
            detail: `older than ${new Date(customer.acceptFrom).toISOString()}, the start of the oldest open period`,
          });
          return;
        }
        envelopes.push(
          toEnvelope(
            event,
            { tenantId: key.tenantId, customerId: customer.customerId },
            receivedAtMs,
          ),
        );
      });

      const produceStarted = performance.now();
      const sendEvents =
        envelopes.length === 0
          ? Promise.resolve()
          : deps.producer
              .send(
                TOPICS.eventsRaw,
                envelopes.map((e) => ({
                  key: messageKey(e.tenant_id, e.txn),
                  value: encodeEnvelope(e),
                })),
              )
              .then(() => {
                try {
                  deps.onProduced?.((performance.now() - produceStarted) / 1000);
                } catch {
                  // A metric never fails a request whose events the broker acknowledged.
                }
              });
      const sendRejections =
        records.length === 0
          ? Promise.resolve()
          : deps.producer
              .send(
                TOPICS.ingestRejections,
                records.map((r) => ({ key: r.tenant_id, value: encodeRejection(r) })),
              )
              .catch(deps.onRejectionsLost);
      const [eventsSent] = await Promise.allSettled([sendEvents, sendRejections]);
      if (eventsSent.status === 'rejected') {
        return {
          status: 'error',
          code: 'service_unavailable',
          detail:
            'the event log did not acknowledge the events; nothing from this request was accepted',
          retryAfterSeconds: LOG_RETRY_AFTER_SECONDS,
        };
      }
      return { status: 202, body: { accepted: envelopes.length, rejected } };
    },
  };
}

export type Ingest = ReturnType<typeof createIngest>;
