import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { gcraStep } from '../src/index.ts';
import type { RateLimit } from '../src/index.ts';

const limit: RateLimit = { ratePerSecond: 10, burst: 5 };
const SECOND = 1_000_000;

describe('gcraStep', () => {
  it('allows the burst at once, then refuses with the wait in whole seconds', () => {
    const first = gcraStep(undefined, 0, 5, limit);
    expect(first.result).toEqual({ allowed: true });
    const next = gcraStep(first.tat, 0, 1, limit);
    expect(next.result).toEqual({ allowed: false, retryAfterSeconds: 1 });
    expect(next.tat).toBe(first.tat);
  });

  it('refills at the sustained rate', () => {
    const full = gcraStep(undefined, 0, 5, limit).tat;
    expect(gcraStep(full, SECOND / 10 - 1, 1, limit).result.allowed).toBe(false);
    expect(gcraStep(full, SECOND / 10, 1, limit).result.allowed).toBe(true);
  });

  it('never stores more allowance than the burst after a long pause', () => {
    const later = gcraStep(0, 3600 * SECOND, 5, limit);
    expect(later.result.allowed).toBe(true);
    expect(gcraStep(later.tat, 3600 * SECOND, 1, limit).result.allowed).toBe(false);
  });

  it('allows a request larger than the burst only when the allowance is full, at its full cost (ADR-016)', () => {
    const big = gcraStep(undefined, 0, 12, limit);
    expect(big.result).toEqual({ allowed: true });
    // tat = 1.2 s; one more event fits once tat + 0.1 s - 0.5 s of burst <= now, at 0.8 s.
    expect(gcraStep(big.tat, 0.8 * SECOND - 1, 1, limit).result.allowed).toBe(false);
    expect(gcraStep(big.tat, 0.8 * SECOND, 1, limit).result.allowed).toBe(true);
    // Another oversized request waits until the allowance is full again (1.2 s).
    expect(gcraStep(big.tat, SECOND, 12, limit).result).toEqual({
      allowed: false,
      retryAfterSeconds: 1,
    });
    expect(gcraStep(big.tat, 1.2 * SECOND, 12, limit).result.allowed).toBe(true);
  });

  it('never allows more than max(burst, largest request) + rate × elapsed', () => {
    fc.assert(
      fc.property(
        fc.array(fc.record({ gapUs: fc.nat(300_000), cost: fc.integer({ min: 1, max: 12 }) }), {
          maxLength: 60,
        }),
        (requests) => {
          let tat: number | undefined;
          let now = 0;
          let allowed = 0;
          let largest = 0;
          for (const { gapUs, cost } of requests) {
            now += gapUs;
            const step = gcraStep(tat, now, cost, limit);
            tat = step.tat;
            if (step.result.allowed) {
              allowed += cost;
              largest = Math.max(largest, cost);
            }
          }
          expect(allowed).toBeLessThanOrEqual(
            Math.max(limit.burst, largest) + (limit.ratePerSecond * now) / SECOND,
          );
        },
      ),
    );
  });
});
