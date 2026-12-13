/** Request metrics of the management API (NFR-OBS-01: rate, errors and latency per route). */
import type { IncomingMessage } from 'node:http';

import { Histogram, LATENCY_BUCKETS } from '@meterline/observability';
import type { Registry } from '@meterline/observability';

export interface ApiMetrics {
  request(method: string, route: string, status: number, seconds: number): void;
}

export function createApiMetrics(registry: Registry): ApiMetrics {
  const requests = new Histogram({
    name: 'api_request_duration_seconds',
    help: 'Management API request duration by method, route template and HTTP status.',
    labelNames: ['method', 'route', 'status'],
    buckets: LATENCY_BUCKETS,
    registers: [registry],
  });
  return {
    request(method, route, status, seconds) {
      requests.observe({ method, route, status: String(status) }, seconds);
    },
  };
}

/**
 * The matched route's template (`/v1/customers/:customer`), which the router sets on the request like
 * Express does. Never the raw path: ids would make every request a series of its own, and any
 * client could add series with made-up paths, so unmatched requests share one label.
 */
export function routeOf(req: IncomingMessage): string {
  const { route } = req as IncomingMessage & { route?: { path?: unknown } };
  return typeof route?.path === 'string' ? route.path : 'unmatched';
}
