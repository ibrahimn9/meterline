import { describe, expect, it } from 'vitest';

import { generate, tokensText } from '../src/generate.ts';

const options = {
  seed: 7,
  uniqueEvents: 2000,
  duplicateRatio: 0.1,
  customers: 10,
  nowMs: Date.UTC(2026, 11, 11),
};

describe('generate (tech spec §6.3)', () => {
  it('is deterministic for a seed', () => {
    expect(generate(options).sends).toEqual(generate(options).sends);
    expect(generate({ ...options, seed: 8 }).sends).not.toEqual(generate(options).sends);
  });

  it('adds 10% duplicates, about half identical and half changed', () => {
    const g = generate(options);
    expect(g.sends).toHaveLength(2200);
    expect(new Set(g.sends.map((e) => e.transactionId)).size).toBe(2000);
    expect(g.duplicates.identical + g.duplicates.changed).toBe(200);
    expect(g.duplicates.identical).toBeGreaterThan(70);
    expect(g.duplicates.changed).toBeGreaterThan(70);
    expect([...g.expectedCounts.values()].reduce((a, b) => a + b, 0)).toBe(2000);
  });

  it('keeps every timestamp inside the last 20 days and 1 hour, never in the future', () => {
    for (const e of generate(options).sends) {
      expect(e.timestampMs).toBeLessThanOrEqual(options.nowMs);
      expect(e.timestampMs).toBeGreaterThan(options.nowMs - 21 * 86_400_000);
    }
  });
});

describe('tokensText', () => {
  it('writes thousandths as exact JSON number text', () => {
    expect([0, 5, 1000, 1234005, 1234500, 999].map(tokensText)).toEqual([
      '0',
      '0.005',
      '1',
      '1234.005',
      '1234.5',
      '0.999',
    ]);
  });
});
