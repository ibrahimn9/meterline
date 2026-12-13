import { Registry } from '@meterline/observability';
import { describe, expect, it } from 'vitest';

import { createSinkMetrics, partitionLag } from '../src/metrics.ts';

describe('partitionLag (LLD 3 §6)', () => {
  it('reports messages not stored yet and how long a lagging watermark has stood still', () => {
    const targets = new Map([
      [2, 50n],
      [0, 100n],
      [1, 0n],
      [3, 10n],
    ]);
    const progress = new Map([
      [0, { committedOffset: 100n, idleSeconds: 30 }],
      [2, { committedOffset: 20n, idleSeconds: 75.5 }],
    ]);
    expect(partitionLag(targets, progress)).toEqual([
      // Caught up: no lag, however long ago the watermark moved.
      { partition: 0, messages: 0n, ageSeconds: 0 },
      // Empty partition the sink never wrote.
      { partition: 1, messages: 0n, ageSeconds: 0 },
      { partition: 2, messages: 30n, ageSeconds: 75.5 },
      // Behind and never written: the age is unknown.
      { partition: 3, messages: 10n, ageSeconds: null },
    ]);
  });
});

describe('createSinkMetrics', () => {
  it('still serves the other metrics when the lag cannot be read, and reports why', async () => {
    const registry = new Registry();
    const errors: unknown[] = [];
    const metrics = createSinkMetrics(
      registry,
      () => Promise.reject(new Error('broker down')),
      (error) => errors.push(error),
    );
    metrics.batch(4, 10, { stored: 8, duplicates: 1, invalid: 1 });

    const text = await registry.metrics();
    expect(text).toContain('sink_events_total{outcome="stored"} 8');
    expect(text).toContain('sink_batch_events_count{partition="4"} 1');
    expect(text).not.toMatch(/^sink_consumer_lag_messages\{/m);
    // Both lag gauges of one scrape share one reading, so one error.
    expect(errors).toHaveLength(1);
  });

  it('reads the lag once per scrape for both gauges', async () => {
    const registry = new Registry();
    let reads = 0;
    createSinkMetrics(
      registry,
      () => {
        reads += 1;
        return Promise.resolve([{ partition: 0, messages: 7n, ageSeconds: 12 }]);
      },
      () => undefined,
    );
    const text = await registry.metrics();
    expect(text).toContain('sink_consumer_lag_messages{partition="0"} 7');
    expect(text).toContain('sink_watermark_age_seconds{partition="0"} 12');
    expect(reads).toBe(1);
  });
});
