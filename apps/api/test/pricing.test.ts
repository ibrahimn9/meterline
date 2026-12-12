import { Decimal } from '@meterline/domain';
import { describe, expect, it } from 'vitest';

import { curveQuantities } from '../src/catalog/pricing.ts';
import { stringifyExact } from '../src/http/json.ts';

describe('stringifyExact (ADR-004)', () => {
  it('writes bigints as JSON integers with every digit', () => {
    const big = 123_456_789_012_345_678_901n;
    expect(stringifyExact({ total_cents: big, n: [-5n, 0n], s: '7' })).toBe(
      '{"total_cents":123456789012345678901,"n":[-5,0],"s":"7"}',
    );
  });

  it('leaves other values as JSON.stringify writes them', () => {
    const value = { a: 'x"y', b: null, c: [1, true], d: 'bigint:1' };
    expect(stringifyExact(value)).toBe(JSON.stringify(value));
  });
});

describe('curveQuantities', () => {
  it('spaces points evenly from 0 and ends exactly at max', () => {
    expect(curveQuantities(new Decimal('30000000'), 4).map((d) => d.toFixed())).toEqual([
      '0',
      '10000000',
      '20000000',
      '30000000',
    ]);
  });

  it('cuts repeating fractions at 12 decimals, rounding down', () => {
    const points = curveQuantities(new Decimal('1'), 4).map((d) => d.toFixed());
    expect(points).toEqual(['0', '0.333333333333', '0.666666666666', '1']);
  });
});
