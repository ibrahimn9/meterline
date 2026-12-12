import { describe, expect, it } from 'vitest';

import {
  Decimal,
  decodeChargeConfig,
  encodeChargeConfig,
  InvalidChargeConfigError,
  price,
} from '../../src/index.ts';
import type { ChargeConfig, ConfigIssue, PricingModel } from '../../src/index.ts';

function issuesOf(model: PricingModel, stored: unknown): readonly ConfigIssue[] {
  try {
    decodeChargeConfig(model, stored);
  } catch (error) {
    if (error instanceof InvalidChargeConfigError) return error.issues;
    throw error;
  }
  throw new Error('expected InvalidChargeConfigError');
}

describe('decodeChargeConfig / encodeChargeConfig (LLD 1 §3.3, LLD 4 §1)', () => {
  const graduated = {
    tiers: [
      { upTo: '1000', unitPrice: '0.010' },
      { upTo: '10000', unitPrice: '0.008', flatFee: '5.00' },
      { upTo: null, unitPrice: '0.005' },
    ],
  };

  it('decodes a stored graduated config and prices it like the domain fixture (€92.00 + fee)', () => {
    const config = decodeChargeConfig('graduated', graduated);
    expect(price(config, new Decimal(12_000), new Decimal(0)).amountCents).toBe(9700n);
  });

  it('round-trips every model, in canonical notation', () => {
    const cases: [PricingModel, unknown, unknown][] = [
      ['flat', { amount: '49.00' }, { amount: '49' }],
      ['per_unit', { unitPrice: '0.000002000' }, { unitPrice: '0.000002' }],
      [
        'graduated',
        graduated,
        {
          tiers: [
            { upTo: '1000', unitPrice: '0.01' },
            { upTo: '10000', unitPrice: '0.008', flatFee: '5' },
            { upTo: null, unitPrice: '0.005' },
          ],
        },
      ],
      [
        'volume',
        { tiers: [{ upTo: null, unitPrice: '1' }] },
        { tiers: [{ upTo: null, unitPrice: '1' }] },
      ],
      [
        'package',
        { packageSize: '1000', packagePrice: '2.50' },
        { packageSize: '1000', packagePrice: '2.5' },
      ],
    ];
    for (const [model, stored, canonical] of cases) {
      const config: ChargeConfig = decodeChargeConfig(model, stored);
      expect(config.model).toBe(model);
      expect(encodeChargeConfig(config)).toEqual(canonical);
      expect(encodeChargeConfig(decodeChargeConfig(model, canonical))).toEqual(canonical);
    }
  });

  it('keeps 12-decimal prices exact', () => {
    const config = decodeChargeConfig('per_unit', { unitPrice: '0.000000000001' });
    expect(encodeChargeConfig(config)).toEqual({ unitPrice: '0.000000000001' });
  });

  it('refuses numbers, exponents and other non-decimal text', () => {
    expect(issuesOf('per_unit', { unitPrice: 0.5 })).toEqual([
      { path: ['unitPrice'], message: 'must be a decimal string' },
    ]);
    for (const text of ['1e-6', '.5', '01', '1.', ' 1', 'NaN', 'Infinity', '']) {
      expect(issuesOf('flat', { amount: text }), text).toHaveLength(1);
    }
  });

  it('refuses unknown fields, a missing field and non-objects', () => {
    expect(issuesOf('flat', { amount: '1', unitPrice: '2' })).toEqual([
      { path: ['unitPrice'], message: 'unknown field' },
    ]);
    expect(issuesOf('package', { packageSize: '10' })).toEqual([
      { path: ['packagePrice'], message: 'must be a decimal string' },
    ]);
    expect(issuesOf('flat', null)).toEqual([{ path: [], message: 'must be an object' }]);
    expect(issuesOf('graduated', { tiers: {} })).toEqual([
      { path: ['tiers'], message: 'must be an array' },
    ]);
    expect(
      issuesOf('graduated', { tiers: ['x', { upTo: null, unitPrice: '1', extra: 1 }] }),
    ).toEqual([
      { path: ['tiers', '0'], message: 'must be an object' },
      { path: ['tiers', '1', 'extra'], message: 'unknown field' },
    ]);
  });

  it('runs the LLD 4 §2.1 validation after reading', () => {
    expect(issuesOf('per_unit', { unitPrice: '-1' })).toEqual([
      { path: ['unitPrice'], message: 'must be ≥ 0' },
    ]);
    expect(issuesOf('package', { packageSize: '0', packagePrice: '1' })).toEqual([
      { path: ['packageSize'], message: 'must be > 0' },
    ]);
    expect(
      issuesOf('volume', {
        tiers: [
          { upTo: '10', unitPrice: '1' },
          { upTo: '5', unitPrice: '1' },
          { upTo: null, unitPrice: '1' },
        ],
      }).map((i) => i.path.join('.')),
    ).toEqual(['tiers.1.upTo']);
  });
});
