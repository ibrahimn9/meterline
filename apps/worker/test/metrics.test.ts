import { Registry } from '@meterline/observability';
import { describe, expect, it } from 'vitest';

import { createWorkerMetrics } from '../src/metrics.ts';

describe('createWorkerMetrics', () => {
  it('serves the job queue by task and state', async () => {
    const registry = new Registry();
    createWorkerMetrics(
      registry,
      () =>
        Promise.resolve([
          { task: 'close_period', state: 'queued', count: 3 },
          { task: 'close_period', state: 'failed', count: 1 },
        ]),
      () => undefined,
    );
    const text = await registry.metrics();
    expect(text).toContain('worker_jobs{task="close_period",state="queued"} 3');
    expect(text).toContain('worker_jobs{task="close_period",state="failed"} 1');
  });

  it('still serves the other metrics when the queue cannot be read, and reports why', async () => {
    const registry = new Registry();
    const errors: unknown[] = [];
    const metrics = createWorkerMetrics(
      registry,
      () => Promise.reject(new Error('database down')),
      (error) => errors.push(error),
    );
    metrics.webhookAttempt('dead_lettered');
    const text = await registry.metrics();
    expect(text).toContain('worker_webhook_attempts_total{outcome="dead_lettered"} 1');
    expect(text).not.toMatch(/^worker_jobs\{/m);
    expect(errors).toHaveLength(1);
  });
});
