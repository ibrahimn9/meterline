import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { decimal, Decimal, price, toDecimalString } from '../../src/index.ts';
import type { ChargeConfig, Decimal as DecimalValue, Tier } from '../../src/index.ts';

/** A decimal written as an integer `units` scaled by 10^-scale, e.g. (12345n, 3) → "12.345". */
function render(units: bigint, scale: number): string {
  const negative = units < 0n;
  const digits = (negative ? -units : units).toString().padStart(scale + 1, '0');
  const text = scale === 0 ? digits : `${digits.slice(0, -scale)}.${digits.slice(-scale)}`;
  return negative && units !== 0n ? `-${text}` : text;
}

/** Independent oracle: round an exact decimal to cents, half to even, in bigint arithmetic. */
function halfEvenCents(value: DecimalValue): bigint {
  const text = value.toFixed();
  const negative = text.startsWith('-');
  const [whole = '0', fraction = ''] = (negative ? text.slice(1) : text).split('.');
  const scale = fraction.length;
  const magnitude = BigInt(whole + fraction);
  const units = negative ? -magnitude : magnitude;
  if (scale <= 2) return units * 10n ** BigInt(2 - scale);
  const divisor = 10n ** BigInt(scale - 2);
  const quotient = units / divisor;
  const remainder = units % divisor;
  const twice = (remainder < 0n ? -remainder : remainder) * 2n;
  const away = units < 0n ? -1n : 1n;
  if (twice > divisor) return quotient + away;
  if (twice === divisor && quotient % 2n !== 0n) return quotient + away;
  return quotient;
}

/**
 * Sizes are bounded so that every exact product fits in 34 significant digits: quantities up to
 * 10^12 with 4 decimals (16 digits) times prices up to 10^3 with 12 decimals (15 digits). Within
 * that, the result must not depend on the precision setting (LLD 4 §2.4).
 */
const scaled = (maxUnits: bigint, maxScale: number) =>
  fc
    .integer({ min: 0, max: maxScale })
    .chain((scale) =>
      fc
        .bigInt({ min: 0n, max: maxUnits * 10n ** BigInt(scale) })
        .map((units) => decimal(render(units, scale))),
    );

const quantity = scaled(10n ** 12n, 4);
const smallQuantity = scaled(10n ** 6n, 4);
const unitPrice = scaled(10n ** 3n, 12);
const positiveSize = scaled(10n ** 6n, 4).filter((size) => size.greaterThan(0));

const tiers: fc.Arbitrary<Tier[]> = fc
  .uniqueArray(
    scaled(10n ** 7n, 2).filter((bound) => bound.greaterThan(0)),
    {
      maxLength: 4,
      comparator: (a, b) => a.equals(b),
    },
  )
  .chain((bounds) => {
    const sorted = [...bounds].sort((a, b) => a.comparedTo(b));
    return fc.tuple(
      ...[...sorted, null].map((upTo) =>
        fc
          .record({ unitPrice, flatFee: fc.option(unitPrice, { nil: undefined }) })
          .map(({ unitPrice: p, flatFee }): Tier =>
            flatFee === undefined ? { upTo, unitPrice: p } : { upTo, unitPrice: p, flatFee },
          ),
      ),
    );
  });

const usageConfig: fc.Arbitrary<ChargeConfig> = fc.oneof(
  unitPrice.map((p): ChargeConfig => ({ model: 'per_unit', unitPrice: p })),
  tiers.map((t): ChargeConfig => ({ model: 'graduated', tiers: t })),
  tiers.map((t): ChargeConfig => ({ model: 'volume', tiers: t })),
  fc
    .record({ packageSize: positiveSize, packagePrice: unitPrice })
    .map((p): ChargeConfig => ({ model: 'package', ...p })),
);
const anyConfig: fc.Arbitrary<ChargeConfig> = fc.oneof(
  usageConfig,
  unitPrice.map((amount): ChargeConfig => ({ model: 'flat', amount })),
);
const monotonicConfig = usageConfig.filter((c) => c.model !== 'volume');

const zero = decimal('0');

describe('pricing properties (LLD 4 §2.4)', () => {
  it('amount is never negative, for any raw quantity including negative totals', () => {
    fc.assert(
      fc.property(anyConfig, scaled(10n ** 12n, 4), fc.boolean(), smallQuantity, (c, q, neg, f) => {
        const line = price(c, neg ? q.negated() : q, f);
        expect(line.amountExact.isNegative() && !line.amountExact.isZero()).toBe(false);
        expect(line.amountCents >= 0n).toBe(true);
      }),
    );
  });

  it('amount is monotonic non-decreasing in quantity (graduated, per_unit, package)', () => {
    fc.assert(
      fc.property(monotonicConfig, quantity, quantity, (c, a, b) => {
        const [low, high] = a.lessThanOrEqualTo(b) ? [a, b] : [b, a];
        const lower = price(c, low, zero).amountExact;
        const higher = price(c, high, zero).amountExact;
        expect(lower.lessThanOrEqualTo(higher)).toBe(true);
      }),
    );
  });

  it('graduated breakdown units sum to the billable quantity', () => {
    fc.assert(
      fc.property(tiers, quantity, smallQuantity, (t, q, f) => {
        const line = price({ model: 'graduated', tiers: t }, q, f);
        const units = line.breakdown.reduce((sum, row) => sum.plus(row.units), new Decimal(0));
        expect(toDecimalString(units)).toBe(toDecimalString(line.billableQuantity));
        const subtotals = line.breakdown.reduce((s, row) => s.plus(row.subtotal), new Decimal(0));
        expect(toDecimalString(subtotals)).toBe(toDecimalString(line.amountExact));
      }),
    );
  });

  it('price(q, free) equals price(q − free, 0) for q ≥ free', () => {
    fc.assert(
      fc.property(usageConfig, quantity, quantity, (c, a, b) => {
        const [free, q] = a.lessThanOrEqualTo(b) ? [a, b] : [b, a];
        const withFree = price(c, q, free);
        const netted = price(c, q.minus(free), zero);
        expect(toDecimalString(withFree.amountExact)).toBe(toDecimalString(netted.amountExact));
        expect(withFree.amountCents).toBe(netted.amountCents);
      }),
    );
  });

  it('quantity 0 gives amount 0 for every usage model', () => {
    fc.assert(
      fc.property(usageConfig, (c) => {
        const line = price(c, zero, zero);
        expect(line.amountExact.isZero()).toBe(true);
        expect(line.amountCents).toBe(0n);
      }),
    );
  });

  it('the result does not depend on the precision setting above 34 digits', () => {
    fc.assert(
      fc.property(
        anyConfig,
        quantity,
        smallQuantity,
        fc.integer({ min: 34, max: 80 }),
        (c, q, f, p) => {
          const reference = price(c, q, f);
          try {
            Decimal.set({ precision: p });
            const other = price(c, q, f);
            expect(toDecimalString(other.amountExact)).toBe(toDecimalString(reference.amountExact));
            expect(other.amountCents).toBe(reference.amountCents);
          } finally {
            Decimal.set({ precision: 40 });
          }
        },
      ),
    );
  });

  it('amountCents is HALF_EVEN of the unrounded amountExact', () => {
    fc.assert(
      fc.property(anyConfig, quantity, smallQuantity, (c, q, f) => {
        const line = price(c, q, f);
        expect(line.amountCents).toBe(halfEvenCents(line.amountExact));
      }),
    );
  });
});
