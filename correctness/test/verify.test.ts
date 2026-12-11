import { describe, expect, it } from 'vitest';

import { caughtUp, toMilli } from '../src/verify.ts';

describe('toMilli', () => {
  it('reads decimals exactly, beyond 2^53', () => {
    expect(toMilli('0')).toBe(0n);
    expect(toMilli('1234.5')).toBe(1_234_500n);
    expect(toMilli('0.005')).toBe(5n);
    expect(toMilli('-2.25')).toBe(-2250n);
    expect(toMilli('9007199254740993.001')).toBe(9_007_199_254_740_993_001n);
    expect(toMilli('7.120000000000')).toBe(7120n);
  });

  it('refuses what it cannot represent', () => {
    expect(() => toMilli('1.0001')).toThrow(/3 decimals/);
    expect(() => toMilli('1e3')).toThrow(/not a decimal/);
  });
});

describe('caughtUp (LLD 3 §4)', () => {
  it('needs every non-empty partition stored up to its end offset', () => {
    const ends = new Map([
      [0, 10n],
      [1, 0n],
    ]);
    expect(caughtUp(ends, new Map([[0, 10n]]))).toBe(true);
    expect(caughtUp(ends, new Map([[0, 9n]]))).toBe(false);
    expect(caughtUp(ends, new Map())).toBe(false);
  });
});
