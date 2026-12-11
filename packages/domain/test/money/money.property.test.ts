import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import {
  addMoney,
  decimal,
  fromMinorUnits,
  money,
  negateMoney,
  roundToCents,
  subtractMoney,
  toDecimalString,
  toMinorUnits,
} from '../../src/index.ts';

/** A decimal written as an integer `units` scaled by 10^-scale, e.g. (12345n, 3) → "12.345". */
function render(units: bigint, scale: number): string {
  const negative = units < 0n;
  const digits = (negative ? -units : units).toString().padStart(scale + 1, '0');
  const text = scale === 0 ? digits : `${digits.slice(0, -scale)}.${digits.slice(-scale)}`;
  return negative && units !== 0n ? `-${text}` : text;
}

/** Independent oracle: round units×10^-scale to cents, half to even, in pure bigint arithmetic. */
function halfEvenCents(units: bigint, scale: number): bigint {
  if (scale <= 2) return units * 10n ** BigInt(2 - scale);
  const divisor = 10n ** BigInt(scale - 2);
  const quotient = units / divisor; // truncates toward zero
  const remainder = units % divisor;
  const twice = (remainder < 0n ? -remainder : remainder) * 2n;
  const away = units < 0n ? -1n : 1n;
  if (twice > divisor) return quotient + away;
  if (twice === divisor && quotient % 2n !== 0n) return quotient + away;
  return quotient;
}

// Up to 30 integer digits and 14 decimals: wider than NUMERIC(38,12) line amounts.
const scaledDecimal = fc.record({
  units: fc.bigInt({ min: -(10n ** 44n), max: 10n ** 44n }),
  scale: fc.integer({ min: 0, max: 14 }),
});
// Values that sit exactly on a half cent, where half-even matters most.
const halfCent = fc.bigInt({ min: -(10n ** 20n), max: 10n ** 20n }).map((n) => ({
  units: n * 10n + 5n,
  scale: 3,
}));
/**
 * Amounts in the stored range of NUMERIC(38,12): at most 26 integer digits and 12 decimals.
 * Arithmetic runs at 40 significant digits (ADR-004), so it is exact for these and for sums of a
 * few of them; far larger magnitudes would be rounded at the 40th digit.
 */
const amount = fc
  .integer({ min: 0, max: 12 })
  .chain((scale) =>
    fc
      .bigInt({ min: -(10n ** BigInt(26 + scale)) + 1n, max: 10n ** BigInt(26 + scale) - 1n })
      .map((units) => money(render(units, scale), 'EUR')),
  );

describe('rounding properties (BR-03, LLD 4 §2.4)', () => {
  it('matches the bigint half-even oracle', () => {
    fc.assert(
      fc.property(fc.oneof(scaledDecimal, halfCent), ({ units, scale }) => {
        expect(roundToCents(decimal(render(units, scale)))).toBe(halfEvenCents(units, scale));
      }),
      { numRuns: 2000 },
    );
  });

  it('never moves a value by more than half a cent', () => {
    fc.assert(
      fc.property(scaledDecimal, ({ units, scale }) => {
        const exact = decimal(render(units, scale));
        const rounded = fromMinorUnits(roundToCents(exact), 'EUR').amount;
        expect(rounded.minus(exact).abs().lte(decimal('0.005'))).toBe(true);
      }),
    );
  });

  it('is symmetric around zero', () => {
    fc.assert(
      fc.property(scaledDecimal, ({ units, scale }) => {
        expect(roundToCents(decimal(render(-units, scale)))).toBe(
          -roundToCents(decimal(render(units, scale))),
        );
      }),
    );
  });

  it('leaves whole cents unchanged (idempotent)', () => {
    fc.assert(
      fc.property(fc.bigInt({ min: -(10n ** 30n), max: 10n ** 30n }), (cents) => {
        expect(toMinorUnits(fromMinorUnits(cents, 'EUR'))).toBe(cents);
      }),
    );
  });
});

describe('arithmetic properties (NFR-COR-04/05)', () => {
  it('parses and prints decimals losslessly', () => {
    fc.assert(
      fc.property(scaledDecimal, ({ units, scale }) => {
        const value = decimal(render(units, scale));
        expect(decimal(toDecimalString(value)).eq(value)).toBe(true);
      }),
    );
  });

  it('adds exactly: commutative, associative, and subtraction undoes addition', () => {
    fc.assert(
      fc.property(amount, amount, amount, (a, b, c) => {
        expect(addMoney(a, b).amount.eq(addMoney(b, a).amount)).toBe(true);
        expect(addMoney(addMoney(a, b), c).amount.eq(addMoney(a, addMoney(b, c)).amount)).toBe(
          true,
        );
        expect(subtractMoney(addMoney(a, b), b).amount.eq(a.amount)).toBe(true);
        expect(addMoney(a, negateMoney(a)).amount.isZero()).toBe(true);
      }),
    );
  });
});
