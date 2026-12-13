/** The ingest metrics of LLD 3 §6 (NFR-OBS-01). */
import { Counter, Histogram, LATENCY_BUCKETS } from '@meterline/observability';
import type { Registry } from '@meterline/observability';

export interface IngestMetrics {
  /** One finished request: its route, HTTP status and duration. */
  request(mode: 'single' | 'batch', status: number, seconds: number): void;
  /** The events of a 202 response: how many were accepted, and the reason of each rejection. */
  events(tenantId: string, accepted: number, rejectedReasons: readonly string[]): void;
  /** One produce to the events topic, until the broker acknowledged it (acks = all). */
  produced(seconds: number): void;
}

const ROUTES = { single: '/v1/events', batch: '/v1/events/batch' } as const;

export function createIngestMetrics(registry: Registry): IngestMetrics {
  const events = new Counter({
    name: 'ingest_events_total',
    help: 'Events in 202 responses, by tenant, outcome (accepted, rejected) and rejection reason.',
    labelNames: ['tenant', 'outcome', 'reason'],
    registers: [registry],
  });
  const requests = new Histogram({
    name: 'ingest_request_duration_seconds',
    help: 'Ingest request duration by route and HTTP status.',
    labelNames: ['route', 'status'],
    buckets: LATENCY_BUCKETS,
    registers: [registry],
  });
  const produce = new Histogram({
    name: 'ingest_produce_duration_seconds',
    help: 'Time from producing a request’s events to the broker’s acknowledgement.',
    buckets: LATENCY_BUCKETS,
    registers: [registry],
  });
  return {
    request(mode, status, seconds) {
      requests.observe({ route: ROUTES[mode], status: String(status) }, seconds);
    },
    events(tenantId, accepted, rejectedReasons) {
      if (accepted > 0) events.inc({ tenant: tenantId, outcome: 'accepted', reason: '' }, accepted);
      const byReason = new Map<string, number>();
      for (const reason of rejectedReasons) byReason.set(reason, (byReason.get(reason) ?? 0) + 1);
      for (const [reason, count] of byReason) {
        events.inc({ tenant: tenantId, outcome: 'rejected', reason }, count);
      }
    },
    produced(seconds) {
      produce.observe(seconds);
    },
  };
}
