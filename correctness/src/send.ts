/**
 * Tech spec §6.3 "send": parallel senders over the shuffled events, a share of requests cut off by
 * a client-side timeout and retried, and every failure (ingest killed, 503, 429) retried until the
 * request is answered 202. An event counts as acknowledged only from a 202 that did not list it.
 */
import type { GeneratedEvent } from './generate.ts';
import { tokensText } from './generate.ts';
import type { Rng } from './prng.ts';

export interface SendOptions {
  url: string;
  apiKey: string;
  events: GeneratedEvent[];
  batchSize: number;
  senders: number;
  /** Overall pace in events per second, so chaos has time to act during the send. */
  eventsPerSecond: number;
  /** Share of requests whose first attempt is aborted after a few milliseconds. */
  timeoutRetryRatio: number;
  rng: Rng;
}

export interface SendResult {
  acknowledged: Set<string>;
  rejected: { transactionId: string; reason: string }[];
  requests: number;
  attempts: number;
  clientTimeouts: number;
  failedAttempts: Record<string, number>;
  durationMs: number;
  /** Milliseconds of each request answered 202, as the client saw it. */
  latenciesMs: number[];
}

const sleep = (ms: number) =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });

function body(events: GeneratedEvent[]): string {
  return JSON.stringify({
    events: events.map((e) => ({
      transaction_id: e.transactionId,
      customer_external_id: e.customerExternalId,
      code: e.code,
      timestamp: new Date(e.timestampMs).toISOString(),
      // Raw JSON text: the exact decimal reaches ingest, as a client would send it.
      properties: { tokens: JSON.rawJSON(tokensText(e.tokensMilli)), model: e.model },
    })),
  });
}

interface IngestReply {
  accepted: number;
  rejected: { index: number; reason: string }[];
}

export async function sendAll(options: SendOptions): Promise<SendResult> {
  const batches: GeneratedEvent[][] = [];
  for (let i = 0; i < options.events.length; i += options.batchSize) {
    batches.push(options.events.slice(i, i + options.batchSize));
  }
  const result: SendResult = {
    acknowledged: new Set(),
    rejected: [],
    requests: batches.length,
    attempts: 0,
    clientTimeouts: 0,
    failedAttempts: {},
    durationMs: 0,
    latenciesMs: [],
  };
  const fail = (kind: string) => {
    result.failedAttempts[kind] = (result.failedAttempts[kind] ?? 0) + 1;
  };
  const started = performance.now();
  let nextSlot = started;
  const slotMs = (options.batchSize / options.eventsPerSecond) * 1000;
  let next = 0;

  const sendBatch = async (batch: GeneratedEvent[]) => {
    const payload = body(batch);
    let cutShort = options.rng.next() < options.timeoutRetryRatio;
    let backoffMs = 50;
    for (;;) {
      result.attempts += 1;
      const controller = new AbortController();
      const timer = setTimeout(
        () => {
          controller.abort();
        },
        cutShort ? 1 + options.rng.int(20) : 30_000,
      );
      const attemptStart = performance.now();
      try {
        const res = await fetch(options.url, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${options.apiKey}`,
            'content-type': 'application/json',
          },
          body: payload,
          signal: controller.signal,
        });
        const text = await res.text();
        if (res.status === 202) {
          result.latenciesMs.push(performance.now() - attemptStart);
          const reply = JSON.parse(text) as IngestReply;
          const rejected = new Set(reply.rejected.map((r) => r.index));
          batch.forEach((event, index) => {
            if (rejected.has(index)) return;
            result.acknowledged.add(event.transactionId);
          });
          for (const r of reply.rejected) {
            result.rejected.push({
              transactionId: batch[r.index]?.transactionId ?? '?',
              reason: r.reason,
            });
          }
          return;
        }
        fail(`http_${String(res.status)}`);
      } catch {
        if (cutShort) result.clientTimeouts += 1;
        else fail('network');
      } finally {
        clearTimeout(timer);
      }
      cutShort = false;
      await sleep(backoffMs);
      backoffMs = Math.min(backoffMs * 2, 1000);
    }
  };

  const worker = async () => {
    for (;;) {
      const index = next;
      next += 1;
      const batch = batches[index];
      if (!batch) return;
      const slot = Math.max(performance.now(), nextSlot);
      nextSlot = slot + slotMs;
      await sleep(Math.max(0, slot - performance.now()));
      await sendBatch(batch);
    }
  };
  await Promise.all(Array.from({ length: options.senders }, () => worker()));
  result.durationMs = performance.now() - started;
  return result;
}
