import { describe, expect, it } from 'vitest';

import {
  decimal,
  Decimal,
  InvalidChargeConfigError,
  InvalidFreeUnitsError,
  price,
  toDecimalString,
  validateChargeConfig,
} from '../../src/index.ts';
import type { ChargeConfig, PricedLine, Tier } from '../../src/index.ts';

const d = decimal;

/** The BR worked-example tiers (requirements/04, LLD 4 §2.3). */
const WORKED_TIERS: Tier[] = [
  { upTo: d('1000'), unitPrice: d('0.010') },
  { upTo: d('10000'), unitPrice: d('0.008') },
  { upTo: null, unitPrice: d('0.005') },
];

function priced(config: ChargeConfig, raw: string, free = '0'): PricedLine {
  return price(config, d(raw), d(free));
}

function rows(line: PricedLine) {
  return line.breakdown.map((row) => ({
    from: toDecimalString(row.from),
    to: row.to === null ? null : toDecimalString(row.to),
    units: toDecimalString(row.units),
    unitPrice: toDecimalString(row.unitPrice),
    flatFee: toDecimalString(row.flatFee),
    subtotal: toDecimalString(row.subtotal),
  }));
}

function issues(config: ChargeConfig): { path: string; message: string }[] {
  try {
    validateChargeConfig(config);
  } catch (error) {
    if (!(error instanceof InvalidChargeConfigError)) throw error;
    return error.issues.map((issue) => ({ path: issue.path.join('.'), message: issue.message }));
  }
  return [];
}

describe('fixed fixtures (LLD 4 §2.3, BR worked example)', () => {
  it('graduated: 1000×0.010 + 9000×0.008 + 2000×0.005 = €92.00', () => {
    const line = priced({ model: 'graduated', tiers: WORKED_TIERS }, '12000');
    expect(line.amountCents).toBe(9200n);
    expect(toDecimalString(line.amountExact)).toBe('92');
    expect(rows(line)).toEqual([
      { from: '0', to: '1000', units: '1000', unitPrice: '0.01', flatFee: '0', subtotal: '10' },
      {
        from: '1000',
        to: '10000',
        units: '9000',
        unitPrice: '0.008',
        flatFee: '0',
        subtotal: '72',
      },
      { from: '10000', to: null, units: '2000', unitPrice: '0.005', flatFee: '0', subtotal: '10' },
    ]);
  });

  it('volume: 12000×0.005 = €60.00', () => {
    const line = priced({ model: 'volume', tiers: WORKED_TIERS }, '12000');
    expect(line.amountCents).toBe(6000n);
    expect(rows(line)).toEqual([
      { from: '10000', to: null, units: '12000', unitPrice: '0.005', flatFee: '0', subtotal: '60' },
    ]);
  });

  it('package (1000 @ €8): 12 × 8 = €96.00', () => {
    const line = priced(
      { model: 'package', packageSize: d('1000'), packagePrice: d('8') },
      '12000',
    );
    expect(line.amountCents).toBe(9600n);
  });

  it('per_unit @ 0.000002, 1,234,567 units: 2.469134 → €2.47 (BR-03)', () => {
    const line = priced({ model: 'per_unit', unitPrice: d('0.000002') }, '1234567');
    expect(toDecimalString(line.amountExact)).toBe('2.469134');
    expect(line.amountCents).toBe(247n);
  });

  it('matches the LLD 6 §4 invoice line: graduated with 100,000 free units → €53.70', () => {
    const tiers: Tier[] = [
      { upTo: d('1000000'), unitPrice: d('0.000004') },
      { upTo: d('10000000'), unitPrice: d('0.000003') },
      { upTo: null, unitPrice: d('0.000002') },
    ];
    const line = priced({ model: 'graduated', tiers }, '21450000', '100000');
    expect(toDecimalString(line.rawQuantity)).toBe('21450000');
    expect(toDecimalString(line.freeUnits)).toBe('100000');
    expect(toDecimalString(line.billableQuantity)).toBe('21350000');
    expect(rows(line).map((row) => [row.units, row.subtotal])).toEqual([
      ['1000000', '4'],
      ['9000000', '27'],
      ['11350000', '22.7'],
    ]);
    expect(toDecimalString(line.amountExact)).toBe('53.7');
    expect(line.amountCents).toBe(5370n);
  });
});

describe('tier bounds belong to the lower tier (BR-35)', () => {
  it('graduated: exactly 1,000 units stay entirely in tier 1', () => {
    const line = priced({ model: 'graduated', tiers: WORKED_TIERS }, '1000');
    expect(rows(line)).toHaveLength(1);
    expect(line.amountCents).toBe(1000n);
  });

  it('graduated: 1,001 units put one unit in tier 2', () => {
    const line = priced({ model: 'graduated', tiers: WORKED_TIERS }, '1001');
    expect(toDecimalString(line.amountExact)).toBe('10.008');
    expect(line.amountCents).toBe(1001n);
  });

  it('volume: exactly 1,000 is priced at tier 1, 1,001 at tier 2', () => {
    expect(priced({ model: 'volume', tiers: WORKED_TIERS }, '1000').amountCents).toBe(1000n);
    const above = priced({ model: 'volume', tiers: WORKED_TIERS }, '1001');
    expect(toDecimalString(above.amountExact)).toBe('8.008');
    expect(above.amountCents).toBe(801n);
  });

  it('volume: a fractional quantity just above a bound moves to the next tier', () => {
    const line = priced({ model: 'volume', tiers: WORKED_TIERS }, '1000.5');
    expect(toDecimalString(line.amountExact)).toBe('8.004');
  });
});

describe('free units and floors (BR-36, BR-22)', () => {
  it('subtracts free units before pricing', () => {
    const line = priced({ model: 'per_unit', unitPrice: d('0.5') }, '10', '4');
    expect(toDecimalString(line.billableQuantity)).toBe('6');
    expect(line.amountCents).toBe(300n);
  });

  it('floors at 0 when free units exceed the raw quantity', () => {
    const line = priced({ model: 'graduated', tiers: WORKED_TIERS }, '500', '1000');
    expect(toDecimalString(line.billableQuantity)).toBe('0');
    expect(line.amountCents).toBe(0n);
    expect(line.breakdown).toEqual([]);
  });

  it('floors a negative period total (SUM corrections) at 0 and keeps the raw value', () => {
    const line = priced({ model: 'per_unit', unitPrice: d('1') }, '-25');
    expect(toDecimalString(line.rawQuantity)).toBe('-25');
    expect(toDecimalString(line.billableQuantity)).toBe('0');
    expect(line.amountCents).toBe(0n);
  });

  it('rejects negative free units', () => {
    expect(() => priced({ model: 'per_unit', unitPrice: d('1') }, '10', '-1')).toThrow(
      InvalidFreeUnitsError,
    );
  });
});

describe('package rounding (BR-34)', () => {
  const config: ChargeConfig = { model: 'package', packageSize: d('1000'), packagePrice: d('8') };

  it.each([
    ['0', 0n],
    ['0.5', 800n],
    ['1000', 800n],
    ['1000.000000000001', 1600n],
    ['12001', 10400n],
  ])('%s units → %i cents (partial blocks round up)', (raw, cents) => {
    expect(priced(config, raw).amountCents).toBe(cents);
  });

  it('is exact for a block size whose quotient does not terminate', () => {
    const third: ChargeConfig = { model: 'package', packageSize: d('3'), packagePrice: d('1') };
    expect(priced(third, '9').amountCents).toBe(300n);
    expect(priced(third, '9.000000000001').amountCents).toBe(400n);
    expect(priced(third, '8.999999999999').amountCents).toBe(300n);
  });
});

describe('flat fee (BR-30)', () => {
  it('is independent of usage', () => {
    const config: ChargeConfig = { model: 'flat', amount: d('49.99') };
    expect(priced(config, '0').amountCents).toBe(4999n);
    expect(priced(config, '1000000').amountCents).toBe(4999n);
    expect(priced(config, '-3').amountCents).toBe(4999n);
    expect(priced(config, '0').breakdown).toEqual([]);
  });
});

describe('tier flat fees', () => {
  const tiers: Tier[] = [
    { upTo: d('100'), unitPrice: d('0'), flatFee: d('5') },
    { upTo: null, unitPrice: d('0.1'), flatFee: d('2') },
  ];

  it('graduated adds a tier fee once units fall in that tier', () => {
    expect(priced({ model: 'graduated', tiers }, '1').amountCents).toBe(500n);
    expect(priced({ model: 'graduated', tiers }, '100').amountCents).toBe(500n);
    expect(priced({ model: 'graduated', tiers }, '110').amountCents).toBe(800n);
  });

  it('volume adds the matched tier fee', () => {
    expect(priced({ model: 'volume', tiers }, '50').amountCents).toBe(500n);
    expect(priced({ model: 'volume', tiers }, '110').amountCents).toBe(1300n);
  });

  it('charges nothing at 0 billable units, like graduated (LLD 4 §2.2)', () => {
    for (const model of ['graduated', 'volume'] as const) {
      const line = priced({ model, tiers }, '0');
      expect(line.amountCents).toBe(0n);
      expect(line.breakdown).toEqual([]);
    }
  });
});

describe('rounding once, half to even (BR-03)', () => {
  it.each([
    ['0.125', 12n],
    ['0.135', 14n],
    ['0.124999999999', 12n],
    ['0.005', 0n],
    ['0.015', 2n],
  ])('per_unit 1 × %s → %i cents', (unitPrice, cents) => {
    expect(priced({ model: 'per_unit', unitPrice: d(unitPrice) }, '1').amountCents).toBe(cents);
  });

  it('rounds the line total, not each tier subtotal', () => {
    // Each tier subtotal is 0.005 (rounds to 0.00 alone); the line total 0.01 must not lose it.
    const tiers: Tier[] = [
      { upTo: d('1'), unitPrice: d('0.005') },
      { upTo: null, unitPrice: d('0.005') },
    ];
    const line = priced({ model: 'graduated', tiers }, '2');
    expect(toDecimalString(line.amountExact)).toBe('0.01');
    expect(line.amountCents).toBe(1n);
  });
});

describe('config validation (LLD 4 §2.1, FR-PLN-05)', () => {
  it('accepts every valid model', () => {
    expect(issues({ model: 'flat', amount: d('0') })).toEqual([]);
    expect(issues({ model: 'per_unit', unitPrice: d('0.000000000001') })).toEqual([]);
    expect(issues({ model: 'graduated', tiers: WORKED_TIERS })).toEqual([]);
    expect(issues({ model: 'volume', tiers: [{ upTo: null, unitPrice: d('1') }] })).toEqual([]);
    expect(issues({ model: 'package', packageSize: d('0.5'), packagePrice: d('1') })).toEqual([]);
  });

  it('rejects negative prices and prices with more than 12 decimals', () => {
    expect(issues({ model: 'flat', amount: d('-1') })).toEqual([
      { path: 'amount', message: 'must be ≥ 0' },
    ]);
    expect(issues({ model: 'per_unit', unitPrice: d('0.0000000000001') })).toEqual([
      { path: 'unitPrice', message: 'must have at most 12 decimal places' },
    ]);
    expect(
      issues({ model: 'package', packageSize: d('10'), packagePrice: d('-0.000000000000001') }),
    ).toEqual([
      { path: 'packagePrice', message: 'must be ≥ 0' },
      { path: 'packagePrice', message: 'must have at most 12 decimal places' },
    ]);
  });

  it('rejects a package size that is not positive', () => {
    expect(issues({ model: 'package', packageSize: d('0'), packagePrice: d('1') })).toEqual([
      { path: 'packageSize', message: 'must be > 0' },
    ]);
  });

  it('rejects an empty tier list', () => {
    expect(issues({ model: 'graduated', tiers: [] })).toEqual([
      { path: 'tiers', message: 'must have at least one tier' },
    ]);
  });

  it('rejects tiers whose bounds do not strictly increase from 0', () => {
    expect(
      issues({
        model: 'volume',
        tiers: [
          { upTo: d('0'), unitPrice: d('1') },
          { upTo: d('10'), unitPrice: d('1') },
          { upTo: d('10'), unitPrice: d('1') },
          { upTo: null, unitPrice: d('1') },
        ],
      }),
    ).toEqual([
      { path: 'tiers.0.upTo', message: 'must be greater than the previous bound (0)' },
      { path: 'tiers.2.upTo', message: 'must be greater than the previous bound (10)' },
    ]);
  });

  it('requires an open-ended last tier and only there', () => {
    expect(
      issues({
        model: 'graduated',
        tiers: [
          { upTo: null, unitPrice: d('1') },
          { upTo: d('10'), unitPrice: d('1') },
        ],
      }),
    ).toEqual([
      { path: 'tiers.0.upTo', message: 'only the last tier may be open-ended' },
      { path: 'tiers.1.upTo', message: 'the last tier must be open-ended (null)' },
    ]);
  });

  it('checks tier prices and flat fees', () => {
    expect(
      issues({
        model: 'graduated',
        tiers: [{ upTo: null, unitPrice: d('-1'), flatFee: d('0.0000000000001') }],
      }),
    ).toEqual([
      { path: 'tiers.0.unitPrice', message: 'must be ≥ 0' },
      { path: 'tiers.0.flatFee', message: 'must have at most 12 decimal places' },
    ]);
  });

  it('rejects values that are not finite numbers', () => {
    expect(issues({ model: 'per_unit', unitPrice: new Decimal(NaN) })).toEqual([
      { path: 'unitPrice', message: 'must be a finite number' },
    ]);
    expect(issues({ model: 'flat', amount: new Decimal(Infinity) })).toEqual([
      { path: 'amount', message: 'must be a finite number' },
    ]);
    expect(
      issues({ model: 'package', packageSize: new Decimal(Infinity), packagePrice: d('1') }),
    ).toEqual([{ path: 'packageSize', message: 'must be a finite number' }]);
    expect(
      issues({
        model: 'graduated',
        tiers: [
          { upTo: new Decimal(NaN), unitPrice: d('1') },
          { upTo: null, unitPrice: d('1') },
        ],
      }),
    ).toEqual([{ path: 'tiers.0.upTo', message: 'must be a finite number' }]);
  });

  it('price() refuses an invalid config', () => {
    expect(() => priced({ model: 'graduated', tiers: [] }, '1')).toThrow(InvalidChargeConfigError);
  });
});
