/**
 * Tech spec §6.3 "generate": unique events over customers and metrics from a fixed seed, plus
 * duplicates that reuse a transaction_id, half identical and half with a changed timestamp and
 * changed properties.
 */
import { createRng, shuffle } from './prng.ts';

export const METRIC_CODES = ['api_calls', 'llm_tokens', 'storage_gb'] as const;

export interface GeneratedEvent {
  transactionId: string;
  customerExternalId: string;
  code: string;
  timestampMs: number;
  /** Thousandths of a token: the exact value of the `tokens` property (BigInt-safe sums). */
  tokensMilli: number;
  model: string;
}

export interface GenerateOptions {
  seed: number;
  uniqueEvents: number;
  duplicateRatio: number;
  customers: number;
  /** Latest event time; events spread over the 20 days before it (inside the 35-day window). */
  nowMs: number;
}

export interface Generated {
  customers: string[];
  /** Every request payload event, uniques and duplicates, in send order (shuffled). */
  sends: GeneratedEvent[];
  uniqueEvents: number;
  duplicates: { identical: number; changed: number };
  /** Unique events per `${customerExternalId}|${code}`: the expected count() under FINAL. */
  expectedCounts: Map<string, number>;
}

const DAY_MS = 86_400_000;
const MODELS = ['small', 'large', 'xl'];

export function aggregateKey(customerExternalId: string, code: string): string {
  return `${customerExternalId}|${code}`;
}

/** The `tokens` property as JSON number text with up to three decimals, e.g. 1234.005. */
export function tokensText(milli: number): string {
  const whole = Math.floor(milli / 1000);
  const frac = milli % 1000;
  return frac === 0
    ? String(whole)
    : `${String(whole)}.${String(frac).padStart(3, '0').replace(/0+$/, '')}`;
}

export function generate(options: GenerateOptions): Generated {
  const rng = createRng(options.seed);
  const customers = Array.from({ length: options.customers }, (_, i) => `replay-cust-${String(i)}`);
  const uniques: GeneratedEvent[] = [];
  const expectedCounts = new Map<string, number>();
  for (let i = 0; i < options.uniqueEvents; i += 1) {
    const event: GeneratedEvent = {
      transactionId: `rp-${String(options.seed)}-${String(i)}`,
      customerExternalId: customers[rng.int(customers.length)] as string,
      code: METRIC_CODES[rng.int(METRIC_CODES.length)] as string,
      timestampMs: options.nowMs - rng.int(20 * DAY_MS),
      tokensMilli: rng.int(5_000_000),
      model: MODELS[rng.int(MODELS.length)] as string,
    };
    uniques.push(event);
    const key = aggregateKey(event.customerExternalId, event.code);
    expectedCounts.set(key, (expectedCounts.get(key) ?? 0) + 1);
  }

  const duplicateCount = Math.round(options.uniqueEvents * options.duplicateRatio);
  const duplicates: GeneratedEvent[] = [];
  let identical = 0;
  for (let i = 0; i < duplicateCount; i += 1) {
    const original = uniques[rng.int(uniques.length)] as GeneratedEvent;
    if (rng.next() < 0.5) {
      duplicates.push({ ...original });
      identical += 1;
    } else {
      // Up to an hour earlier: still inside the accept window, never in the future.
      duplicates.push({
        ...original,
        timestampMs: original.timestampMs - 1 - rng.int(3_600_000),
        tokensMilli: rng.int(5_000_000),
      });
    }
  }

  return {
    customers,
    sends: shuffle([...uniques, ...duplicates], rng),
    uniqueEvents: uniques.length,
    duplicates: { identical, changed: duplicateCount - identical },
    expectedCounts,
  };
}
