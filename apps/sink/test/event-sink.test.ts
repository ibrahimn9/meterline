import { createLogger } from '@meterline/observability';
import { describe, expect, it, vi } from 'vitest';

import { batchToken, createEventSink } from '../src/event-sink.ts';
import type { EventSinkDeps } from '../src/event-sink.ts';

const logger = createLogger({ service: 'test', level: 'silent' });

function deps(withSinkTx: EventSinkDeps['db']['withSinkTx']) {
  const sleep = vi.fn<(ms: number) => Promise<void>>(() => Promise.resolve());
  const d: EventSinkDeps = {
    db: { withSinkTx },
    insertEvents: () => Promise.resolve(),
    insertRejections: () => Promise.resolve(),
    sendDeadLetters: () => Promise.resolve(),
    logger,
    clock: { nowMs: () => 0 },
    sleep,
  };
  return { d, sleep };
}

const batch = {
  topic: 'events.raw.v1',
  partition: 4,
  records: [],
  firstOffset: 100n,
  lastOffset: 199n,
};

describe('batchToken (ADR-003 layer 3)', () => {
  it('is topic:partition:first-last', () => {
    expect(batchToken(batch)).toBe('events.raw.v1:4:100-199');
  });
});

describe('createEventSink', () => {
  it('backs off per partition, rethrows so the batch is redelivered, and resets after a success', async () => {
    let fail = true;
    const { d, sleep } = deps(() =>
      fail ? Promise.reject(new Error('pg down')) : Promise.resolve(0 as never),
    );
    const handle = createEventSink(d);
    await expect(handle(batch)).rejects.toThrow('pg down');
    await expect(handle(batch)).rejects.toThrow('pg down');
    // Another partition has its own back-off.
    await expect(handle({ ...batch, partition: 5 })).rejects.toThrow('pg down');
    fail = false;
    await handle(batch);
    fail = true;
    await expect(handle(batch)).rejects.toThrow('pg down');
    expect(sleep.mock.calls.map(([ms]) => ms)).toEqual([100, 200, 100, 100]);
  });
});
