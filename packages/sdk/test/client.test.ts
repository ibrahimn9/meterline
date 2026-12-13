import { afterEach, describe, expect, it, vi } from 'vitest';

import { MeterlineClient, MeterlineError, rawNumber } from '../src/index.ts';
import type { MeterlineClientOptions, Rejection } from '../src/index.ts';

interface Sent {
  url: string;
  auth: string | null;
  events: Record<string, unknown>[];
  body: string;
}

/** A fetch that answers from `replies` in order (the last one repeats) and records requests. */
function fakeFetch(replies: (Response | Error | ((body: string) => Response))[]) {
  const sent: Sent[] = [];
  let i = 0;
  // The client always calls fetch with a URL string and a string body.
  const impl = vi.fn((url: string, init?: { body?: string; headers?: Record<string, string> }) => {
    const body = init?.body ?? '';
    const headers = new Headers(init?.headers);
    sent.push({
      url,
      auth: headers.get('authorization'),
      events: (JSON.parse(body) as { events: Record<string, unknown>[] }).events,
      body,
    });
    const reply = replies[Math.min(i, replies.length - 1)];
    i += 1;
    if (reply instanceof Error) return Promise.reject(reply);
    return Promise.resolve(typeof reply === 'function' ? reply(body) : (reply as Response));
  });
  return { impl: impl as unknown as typeof fetch, sent };
}

const accepted = (body: string) => {
  const { events } = JSON.parse(body) as { events: unknown[] };
  return Response.json({ accepted: events.length, rejected: [] }, { status: 202 });
};
const problem = (status: number, code: string, retryAfter?: string) =>
  Response.json(
    { code, status },
    {
      status,
      headers: {
        'content-type': 'application/problem+json',
        ...(retryAfter === undefined ? {} : { 'retry-after': retryAfter }),
      },
    },
  );

const clients: MeterlineClient[] = [];
function client(options: Partial<MeterlineClientOptions> & Pick<MeterlineClientOptions, 'fetch'>) {
  const c = new MeterlineClient({
    apiKey: 'ml_ingest_test',
    baseUrl: 'https://ingest.example/',
    flushIntervalMs: 60_000,
    sleep: () => Promise.resolve(),
    random: () => 1,
    ...options,
  });
  clients.push(c);
  return c;
}
afterEach(async () => {
  for (const c of clients.splice(0)) await c.close();
  vi.useRealTimers();
});

const event = (n: number) => ({
  customerId: 'cust-1',
  code: 'api_calls',
  properties: { n },
});

describe('MeterlineClient (FR-SDK-01)', () => {
  it('sends queued events as one batch with the key and a transaction id for each', async () => {
    const f = fakeFetch([accepted]);
    const c = client({ fetch: f.impl });
    const ids = [c.track(event(1)), c.track({ ...event(2), transactionId: 'mine-2' })];
    expect(await c.flush()).toEqual({ accepted: 2, rejected: 0, failed: 0 });
    expect(f.sent).toHaveLength(1);
    expect(f.sent[0]?.url).toBe('https://ingest.example/v1/events/batch');
    expect(f.sent[0]?.auth).toBe('Bearer ml_ingest_test');
    expect(ids[0]).toMatch(/^[0-9a-f-]{36}$/);
    expect(ids[1]).toBe('mine-2');
    expect(f.sent[0]?.events).toEqual([
      {
        transaction_id: ids[0],
        customer_external_id: 'cust-1',
        code: 'api_calls',
        properties: { n: 1 },
      },
      {
        transaction_id: 'mine-2',
        customer_external_id: 'cust-1',
        code: 'api_calls',
        properties: { n: 2 },
      },
    ]);
  });

  it('writes Date timestamps as ISO 8601 and leaves a missing one out', async () => {
    const f = fakeFetch([accepted]);
    const c = client({ fetch: f.impl });
    c.track({ ...event(1), timestamp: new Date('2026-12-13T10:00:00Z') });
    c.track({ ...event(2), timestamp: '2026-12-13T11:00:00+01:00' });
    await c.flush();
    expect(f.sent[0]?.events.map((e) => e.timestamp)).toEqual([
      '2026-12-13T10:00:00.000Z',
      '2026-12-13T11:00:00+01:00',
    ]);
  });

  it('sends rawNumber and bigint values as exact number text (ADR-004)', async () => {
    const f = fakeFetch([accepted]);
    const c = client({ fetch: f.impl });
    c.track({
      ...event(0),
      properties: { tokens: rawNumber('12345678901234567891'), cost: rawNumber('0.1'), n: 10n },
    });
    await c.flush();
    expect(f.sent[0]?.body).toContain(
      '"properties":{"tokens":12345678901234567891,"cost":0.1,"n":10}',
    );
    expect(() => rawNumber('1.')).toThrow(TypeError);
    expect(() => rawNumber('"1"')).toThrow(TypeError);
  });

  it('splits batches at the event limit and at the byte limit', async () => {
    const f = fakeFetch([accepted]);
    const c = client({ fetch: f.impl, maxBatchEvents: 3 });
    for (let i = 0; i < 7; i++) c.track(event(i));
    await c.flush();
    expect(f.sent.map((s) => s.events.length)).toEqual([3, 3, 1]);

    const g = fakeFetch([accepted]);
    const big = client({ fetch: g.impl, maxBatchBytes: 300 });
    for (let i = 0; i < 5; i++) big.track({ ...event(i), properties: { pad: 'x'.repeat(100) } });
    await big.flush();
    expect(g.sent.every((s) => new TextEncoder().encode(s.body).length <= 300)).toBe(true);
    expect(g.sent.flatMap((s) => s.events)).toHaveLength(5);
  });

  it('sends a full batch at once and a partial one after the interval', async () => {
    vi.useFakeTimers();
    const f = fakeFetch([accepted]);
    const c = client({ fetch: f.impl, maxBatchEvents: 2, flushIntervalMs: 1000 });
    c.track(event(1));
    c.track(event(2));
    await vi.advanceTimersByTimeAsync(0);
    expect(f.sent).toHaveLength(1);
    c.track(event(3));
    await vi.advanceTimersByTimeAsync(999);
    expect(f.sent).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(f.sent.map((s) => s.events.length)).toEqual([2, 1]);
  });

  it('retries 429, 503 and network errors with the same body, waiting at least Retry-After', async () => {
    const waits: number[] = [];
    const f = fakeFetch([
      problem(429, 'rate_limited', '3'),
      new TypeError('fetch failed'),
      problem(503, 'service_unavailable', '2'),
      accepted,
    ]);
    const c = client({
      fetch: f.impl,
      random: () => 0.5,
      sleep: (ms) => {
        waits.push(ms);
        return Promise.resolve();
      },
    });
    c.track(event(1));
    expect(await c.flush()).toEqual({ accepted: 1, rejected: 0, failed: 0 });
    expect(f.sent).toHaveLength(4);
    expect(new Set(f.sent.map((s) => s.body)).size).toBe(1);
    // Full jitter: 0.5 × 500 × 2^(attempt − 1), but never less than Retry-After.
    expect(waits).toEqual([3000, 500, 2000]);
  });

  it('gives up after maxAttempts and reports the batch to onError', async () => {
    const errors: [MeterlineError, string[]][] = [];
    const f = fakeFetch([() => problem(503, 'service_unavailable', '0')]);
    const c = client({
      fetch: f.impl,
      maxAttempts: 3,
      onError: (error, ids) => errors.push([error, ids]),
    });
    const id = c.track(event(1));
    expect(await c.flush()).toEqual({ accepted: 0, rejected: 0, failed: 1 });
    expect(f.sent).toHaveLength(3);
    expect(errors).toHaveLength(1);
    expect(errors[0]?.[0]).toMatchObject({ status: 503, code: 'service_unavailable' });
    expect(errors[0]?.[1]).toEqual([id]);
  });

  it('does not retry a request the server refuses for good', async () => {
    const errors: MeterlineError[] = [];
    const f = fakeFetch([problem(401, 'unauthorized')]);
    const c = client({ fetch: f.impl, onError: (error) => errors.push(error) });
    c.track(event(1));
    await c.flush();
    expect(f.sent).toHaveLength(1);
    expect(errors[0]).toMatchObject({ status: 401, code: 'unauthorized' });
  });

  it('splits a batch the server finds too large (413)', async () => {
    const f = fakeFetch([
      (body) =>
        (JSON.parse(body) as { events: unknown[] }).events.length > 2
          ? problem(413, 'payload_too_large')
          : accepted(body),
    ]);
    const c = client({ fetch: f.impl });
    for (let i = 0; i < 5; i++) c.track(event(i));
    expect(await c.flush()).toEqual({ accepted: 5, rejected: 0, failed: 0 });
    expect(f.sent.map((s) => s.events.length)).toEqual([5, 3, 2, 1, 2]);
  });

  it('reports events rejected inside a 202 by transaction id', async () => {
    const rejections: Rejection[] = [];
    const f = fakeFetch([
      Response.json(
        {
          accepted: 1,
          rejected: [{ index: 1, transaction_id: 'b', reason: 'unknown_customer' }],
        },
        { status: 202 },
      ),
    ]);
    const c = client({ fetch: f.impl, onRejected: (r) => rejections.push(...r) });
    c.track({ ...event(1), transactionId: 'a' });
    c.track({ ...event(2), transactionId: 'b' });
    expect(await c.flush()).toEqual({ accepted: 1, rejected: 1, failed: 0 });
    expect(rejections).toEqual([{ transactionId: 'b', reason: 'unknown_customer' }]);
  });

  it('bounds the queue, refuses events after close, and never rejects a flush', async () => {
    const errors: MeterlineError[] = [];
    const f = fakeFetch([new Response('not json', { status: 202 })]);
    const c = client({
      fetch: f.impl,
      maxQueuedEvents: 2,
      onError: (error) => errors.push(error),
    });
    c.track(event(1));
    c.track(event(2));
    expect(() => c.track(event(3))).toThrow(MeterlineError);
    expect(await c.close()).toEqual({ accepted: 0, rejected: 0, failed: 2 });
    expect(errors).toHaveLength(1);
    expect(() => c.track(event(4))).toThrow('the client is closed');
  });
});
