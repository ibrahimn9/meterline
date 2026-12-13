import type { AddressInfo } from 'node:net';

import { afterEach, describe, expect, it } from 'vitest';

import {
  Counter,
  createMetricsServer,
  createProcessRegistry,
  envSchema,
  loadEnv,
  Registry,
} from '../src/index.ts';
import type { Server } from 'node:http';

let server: Server | undefined;
afterEach(async () => {
  await new Promise<void>((resolve) => {
    if (server)
      server.close(() => {
        resolve();
      });
    else resolve();
  });
  server = undefined;
});

async function serve(registry: Registry, onError: (error: unknown) => void = () => undefined) {
  server = createMetricsServer(registry, onError);
  await new Promise<void>((resolve) => {
    server?.listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address() as AddressInfo;
  return `http://127.0.0.1:${String(port)}`;
}

describe('createMetricsServer (NFR-OBS-01)', () => {
  it('serves the registry in the Prometheus text format on GET /metrics', async () => {
    const registry = new Registry();
    const counter = new Counter({
      name: 'test_events_total',
      help: 'test',
      labelNames: ['outcome'],
      registers: [registry],
    });
    counter.inc({ outcome: 'stored' }, 3);
    const base = await serve(registry);

    const res = await fetch(`${base}/metrics`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/plain');
    expect(await res.text()).toContain('test_events_total{outcome="stored"} 3');
  });

  it('answers 404 elsewhere and 405 to other methods', async () => {
    const base = await serve(new Registry());
    expect((await fetch(`${base}/`)).status).toBe(404);
    expect((await fetch(`${base}/metrics`, { method: 'POST' })).status).toBe(405);
  });

  it('answers 500 and reports the error when a collector fails', async () => {
    const registry = new Registry();
    new Counter({
      name: 'test_broken_total',
      help: 'test',
      registers: [registry],
      collect() {
        throw new Error('collector failed');
      },
    });
    const errors: unknown[] = [];
    const base = await serve(registry, (error) => errors.push(error));
    expect((await fetch(`${base}/metrics`)).status).toBe(500);
    expect(errors).toHaveLength(1);
  });

  it('registers the process metrics of the running service', async () => {
    const text = await createProcessRegistry().metrics();
    expect(text).toContain('process_cpu_seconds_total');
    expect(text).toContain('nodejs_eventloop_lag_seconds');
  });
});

describe('METRICS_PORT', () => {
  it('is optional, and a positive integer when set', () => {
    const schema = envSchema('METRICS_PORT');
    expect(loadEnv(schema, { source: {} }).METRICS_PORT).toBeUndefined();
    expect(loadEnv(schema, { source: { METRICS_PORT: '9464' } }).METRICS_PORT).toBe(9464);
    expect(() =>
      loadEnv(schema, {
        source: { METRICS_PORT: '0' },
        onInvalid: (report) => {
          throw new Error(report);
        },
      }),
    ).toThrow('METRICS_PORT');
  });
});
