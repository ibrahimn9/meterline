/**
 * Meterline ingest client (FR-SDK-01, LLD 3 §7): queues events, sends them in batches to
 * POST /v1/events/batch, and retries a batch with the same transaction ids, so a retry after a
 * lost response is deduplicated by the server (ADR-011) and never counted twice.
 */
import { stringify } from './json.ts';
import type { RawNumber } from './json.ts';

/** Ingest's own limits (LLD 3 §1): 1000 events and 2 MiB per request. */
const SERVER_MAX_EVENTS = 1000;
const SERVER_MAX_BYTES = 2 * 1024 * 1024;

export type PropertyValue =
  | string
  | number
  | bigint
  | boolean
  | null
  | RawNumber
  | PropertyValue[]
  | { [key: string]: PropertyValue };

export interface MeterlineEvent {
  /** The tenant's own id for the customer (`customer_external_id`). */
  customerId: string;
  /** The metric code, `^[a-z0-9_]{1,64}$`. */
  code: string;
  properties: Record<string, PropertyValue>;
  /** When it happened; the server's receive time when left out. */
  timestamp?: Date | string;
  /** Idempotency key (1–128 printable ASCII); a random UUID when left out. */
  transactionId?: string;
}

export interface Rejection {
  transactionId: string;
  reason: string;
  detail?: string;
}

export class MeterlineError extends Error {
  /** HTTP status, or undefined for a network failure. */
  readonly status: number | undefined;
  /** The Problem Details `code`, when the server sent one. */
  readonly code: string | undefined;

  constructor(message: string, status?: number, code?: string) {
    super(message);
    this.name = 'MeterlineError';
    this.status = status;
    this.code = code;
  }
}

export interface MeterlineClientOptions {
  apiKey: string;
  /** For example https://ingest.example.com; the client appends /v1/events/batch. */
  baseUrl: string;
  /** Events per request, at most 1000 (default 500). */
  maxBatchEvents?: number;
  /** Bytes per request body, at most 2 MiB (default 1 MiB). */
  maxBatchBytes?: number;
  /** A partly filled batch is sent after this long (default 1000 ms). */
  flushIntervalMs?: number;
  /** `track` throws once this many events wait (default 100,000), so memory stays bounded. */
  maxQueuedEvents?: number;
  /** Attempts per batch, the first included (default 8). */
  maxAttempts?: number;
  /** Exponential backoff with full jitter: base and cap in ms (defaults 500 and 30,000). */
  backoffBaseMs?: number;
  backoffMaxMs?: number;
  /** Events the server refused one by one inside a 202 (unknown customer, bad timestamp, …). */
  onRejected?: (rejections: Rejection[]) => void;
  /** A batch given up on: a non-retryable answer, or every attempt failed. */
  onError?: (error: MeterlineError, transactionIds: string[]) => void;
  /** Overrides for tests: the fetch to use, a sleep, and a random source in [0, 1). */
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
}

export interface FlushResult {
  accepted: number;
  rejected: number;
  /** Events in batches that were given up on (see onError). */
  failed: number;
}

interface Queued {
  transactionId: string;
  json: string;
  bytes: number;
}

const encoder = new TextEncoder();
const defaultSleep = (ms: number) =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });

function retryAfterMs(response: Response): number {
  const header = response.headers.get('retry-after');
  const seconds = header === null ? NaN : Number(header);
  return Number.isFinite(seconds) && seconds >= 0 ? seconds * 1000 : 0;
}

async function problemCode(response: Response): Promise<string | undefined> {
  try {
    const body = (await response.json()) as { code?: unknown };
    return typeof body.code === 'string' ? body.code : undefined;
  } catch {
    return undefined;
  }
}

export class MeterlineClient {
  private readonly url: string;
  private readonly apiKey: string;
  private readonly maxEvents: number;
  private readonly maxBytes: number;
  private readonly intervalMs: number;
  private readonly maxQueued: number;
  private readonly maxAttempts: number;
  private readonly baseMs: number;
  private readonly capMs: number;
  private readonly options: MeterlineClientOptions;
  private readonly fetchImpl: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly random: () => number;

  private queue: Queued[] = [];
  private timer: ReturnType<typeof setTimeout> | undefined;
  private flushing: Promise<FlushResult> | undefined;
  private closed = false;

  constructor(options: MeterlineClientOptions) {
    if (options.apiKey === '') throw new TypeError('apiKey is required');
    this.options = options;
    this.url = `${options.baseUrl.replace(/\/+$/, '')}/v1/events/batch`;
    this.apiKey = options.apiKey;
    this.maxEvents = Math.min(options.maxBatchEvents ?? 500, SERVER_MAX_EVENTS);
    this.maxBytes = Math.min(options.maxBatchBytes ?? 1024 * 1024, SERVER_MAX_BYTES);
    this.intervalMs = options.flushIntervalMs ?? 1000;
    this.maxQueued = options.maxQueuedEvents ?? 100_000;
    this.maxAttempts = Math.max(1, options.maxAttempts ?? 8);
    this.baseMs = options.backoffBaseMs ?? 500;
    this.capMs = options.backoffMaxMs ?? 30_000;
    this.fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis);
    this.sleep = options.sleep ?? defaultSleep;
    this.random = options.random ?? Math.random;
    if (this.maxEvents < 1) throw new TypeError('maxBatchEvents must be at least 1');
  }

  /** Queues one event and returns its transaction id. Sends happen in the background. */
  track(event: MeterlineEvent): string {
    if (this.closed) throw new MeterlineError('the client is closed');
    if (this.queue.length >= this.maxQueued) {
      throw new MeterlineError(`${String(this.maxQueued)} events are already waiting`);
    }
    const transactionId = event.transactionId ?? crypto.randomUUID();
    const timestamp =
      event.timestamp instanceof Date ? event.timestamp.toISOString() : event.timestamp;
    const json = stringify({
      transaction_id: transactionId,
      customer_external_id: event.customerId,
      code: event.code,
      ...(timestamp === undefined ? {} : { timestamp }),
      properties: event.properties,
    });
    this.queue.push({ transactionId, json, bytes: encoder.encode(json).length });
    if (this.queue.length >= this.maxEvents) void this.flush();
    else this.schedule();
    return transactionId;
  }

  /**
   * Sends everything queued so far; resolves once each batch is accepted or given up on. The
   * counts cover only the batches this call sent: a background flush may already have sent some.
   */
  flush(): Promise<FlushResult> {
    this.clearTimer();
    // One sender at a time keeps batches in order and requests few; a flush asked for while one
    // runs follows it and picks up what was queued meanwhile.
    const previous = this.flushing ?? Promise.resolve(undefined);
    const run = previous.then(() => this.drain());
    this.flushing = run;
    void run.finally(() => {
      if (this.flushing === run) this.flushing = undefined;
    });
    return run;
  }

  /** Flushes and stops the timer; call it before the process exits. */
  async close(): Promise<FlushResult> {
    this.closed = true;
    return this.flush();
  }

  /** Events waiting to be sent. */
  get pending(): number {
    return this.queue.length;
  }

  private schedule(): void {
    if (this.timer !== undefined || this.queue.length === 0) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.flush();
    }, this.intervalMs);
    // A timer alone must not keep a Node process alive; close() sends what is left.
    (this.timer as { unref?: () => void }).unref?.();
  }

  private clearTimer(): void {
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
  }

  private async drain(): Promise<FlushResult> {
    const total: FlushResult = { accepted: 0, rejected: 0, failed: 0 };
    while (this.queue.length > 0) {
      const batch = this.takeBatch();
      let result: FlushResult;
      try {
        result = await this.send(batch);
      } catch (error) {
        // Never a rejected flush: a background flush has nobody to catch it.
        this.options.onError?.(
          new MeterlineError(error instanceof Error ? error.message : String(error)),
          batch.map((item) => item.transactionId),
        );
        result = { accepted: 0, rejected: 0, failed: batch.length };
      }
      total.accepted += result.accepted;
      total.rejected += result.rejected;
      total.failed += result.failed;
    }
    return total;
  }

  /** As many events as fit the event and byte limits; at least one. */
  private takeBatch(): Queued[] {
    let bytes = '{"events":[]}'.length;
    let count = 0;
    for (const item of this.queue) {
      if (count >= this.maxEvents) break;
      const added = item.bytes + (count > 0 ? 1 : 0);
      if (count > 0 && bytes + added > this.maxBytes) break;
      bytes += added;
      count += 1;
    }
    return this.queue.splice(0, count);
  }

  private backoff(attempt: number): number {
    return this.random() * Math.min(this.capMs, this.baseMs * 2 ** (attempt - 1));
  }

  private async send(batch: Queued[]): Promise<FlushResult> {
    const ids = batch.map((item) => item.transactionId);
    const body = `{"events":[${batch.map((item) => item.json).join(',')}]}`;
    let lastError = new MeterlineError('not sent');
    for (let attempt = 1; attempt <= this.maxAttempts; attempt += 1) {
      let response: Response;
      try {
        response = await this.fetchImpl(this.url, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${this.apiKey}`,
            'content-type': 'application/json',
          },
          body,
        });
      } catch (error) {
        lastError = new MeterlineError(
          `network error: ${error instanceof Error ? error.message : String(error)}`,
        );
        if (attempt < this.maxAttempts) await this.sleep(this.backoff(attempt));
        continue;
      }

      if (response.status === 202) {
        const result = (await response.json()) as {
          accepted: number;
          rejected: { index: number; reason: string; detail?: string }[];
        };
        if (result.rejected.length > 0) {
          this.options.onRejected?.(
            result.rejected.map((r) => ({
              transactionId: ids[r.index] ?? '',
              reason: r.reason,
              ...(r.detail === undefined ? {} : { detail: r.detail }),
            })),
          );
        }
        return { accepted: result.accepted, rejected: result.rejected.length, failed: 0 };
      }

      if (response.status === 413 && batch.length > 1) {
        // Too large for this server's limit: send each half on its own.
        const half = Math.ceil(batch.length / 2);
        const first = await this.send(batch.slice(0, half));
        const second = await this.send(batch.slice(half));
        return {
          accepted: first.accepted + second.accepted,
          rejected: first.rejected + second.rejected,
          failed: first.failed + second.failed,
        };
      }

      const code = await problemCode(response);
      lastError = new MeterlineError(
        `ingest answered ${String(response.status)}${code === undefined ? '' : ` ${code}`}`,
        response.status,
        code,
      );
      const retryable =
        response.status === 408 || response.status === 429 || response.status >= 500;
      if (!retryable) break;
      if (attempt < this.maxAttempts) {
        await this.sleep(Math.max(retryAfterMs(response), this.backoff(attempt)));
      }
    }
    this.options.onError?.(lastError, ids);
    return { accepted: 0, rejected: 0, failed: batch.length };
  }
}
