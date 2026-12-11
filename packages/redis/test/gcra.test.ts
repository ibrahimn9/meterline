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

  it('never allows more than burst + rate × elapsed', () => {
    fc.assert(
      fc.property(
        fc.array(fc.record({ gapUs: fc.nat(300_000), cost: fc.integer({ min: 1, max: 6 }) }), {
          maxLength: 60,
        }),
        (requests) => {
          let tat: number | undefined;
          let now = 0;
          let allowed = 0;
          for (const { gapUs, cost } of requests) {
            now += gapUs;
            const step = gcraStep(tat, now, cost, limit);
            tat = step.tat;
            if (step.result.allowed) allowed += cost;
          }
          expect(allowed).toBeLessThanOrEqual(limit.burst + (limit.ratePerSecond * now) / SECOND);
        },
      ),
    );
  });
});
