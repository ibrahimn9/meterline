/**
 * Prometheus metrics (NFR-OBS-01, LLD 3 §6) through @prometheus-io/client, the successor of the
 * deprecated prom-client that tech spec §1 names. Each process builds its metrics on a registry
 * of its own and serves it on METRICS_PORT, never on its public port.
 */
import { createServer } from 'node:http';
import type { Server } from 'node:http';

import { collectDefaultMetrics, Counter, Gauge, Histogram, Registry } from '@prometheus-io/client';

export { Counter, Gauge, Histogram, Registry };

/** Seconds, for request and I/O timings: 2.5 ms to 10 s. */
export const LATENCY_BUCKETS = [0.0025, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10];

/** A registry with the process metrics (CPU, memory, event loop lag, GC) of the running service. */
export function createProcessRegistry(): Registry {
  const registry = new Registry();
  collectDefaultMetrics({ register: registry });
  return registry;
}

/** GET /metrics in the Prometheus text format; everything else is 404 (or 405). */
export function createMetricsServer(registry: Registry, onError: (error: unknown) => void): Server {
  return createServer((req, res) => {
    if (req.url !== '/metrics') {
      res.writeHead(404).end();
      return;
    }
    if (req.method !== 'GET') {
      res.writeHead(405, { allow: 'GET' }).end();
      return;
    }
    registry.metrics().then(
      (text) => {
        res.writeHead(200, { 'content-type': registry.contentType });
        res.end(text);
      },
      (error: unknown) => {
        onError(error);
        res.writeHead(500).end();
      },
    );
  });
}

/** Seconds since `started` (a performance.now() reading). */
export function secondsSince(started: number): number {
  return (performance.now() - started) / 1000;
}
