import { describe, expect, it } from 'vitest';

import { decimal, resolveThreshold, thresholdReached, toDecimalString } from '../../src/index.ts';
import type { ThresholdRule } from '../../src/index.ts';

const absolute = (value: string): ThresholdRule => ({
  kind: 'absolute',
  value,
  percent: null,
  allowance: null,
});
const percent = (pct: string, allowance: string | null = null): ThresholdRule => ({
  kind: 'percent',
  value: null,
  percent: pct,
  allowance,
});

function trigger(rule: ThresholdRule, freeUnits: string | null = null): string | null {
  const resolved = resolveThreshold(rule, freeUnits);
  return resolved === null ? null : toDecimalString(resolved.trigger);
}

describe('resolveThreshold (ADR-027)', () => {
  it('uses the value of an absolute threshold, whatever the plan', () => {
    expect(trigger(absolute('1000000'), '5')).toBe('1000000');
    expect(resolveThreshold(absolute('7.5'), null)?.allowance).toBeNull();
  });

  it('takes a percentage of the explicit allowance before the plan’s free units', () => {
    expect(trigger(percent('80', '1000'), '50')).toBe('800');
    expect(trigger(percent('150', '1000'))).toBe('1500');
    expect(
      toDecimalString(resolveThreshold(percent('80', '1000'), '50')?.allowance ?? decimal('0')),
    ).toBe('1000');
  });

  it('falls back to the plan’s free units', () => {
    expect(trigger(percent('80'), '1000000')).toBe('800000');
    expect(toDecimalString(resolveThreshold(percent('80'), '250')?.allowance ?? decimal('0'))).toBe(
      '250',
    );
  });

  it('is not evaluated without an allowance to take a percentage of', () => {
    expect(resolveThreshold(percent('80'), null)).toBeNull();
    expect(resolveThreshold(percent('80'), '0')).toBeNull();
    expect(resolveThreshold(percent('80'), '0.000000000000')).toBeNull();
    expect(resolveThreshold({ ...percent('80'), percent: null }, '10')).toBeNull();
    expect(resolveThreshold({ ...absolute('1'), value: null }, '10')).toBeNull();
  });

  it('rounds a trigger with more than 12 decimals up, never down', () => {
    // 33.3333 % of 0.000000000001 = 0.000000000000333333 → 0.000000000001
    expect(trigger(percent('33.3333', '0.000000000001'))).toBe('0.000000000001');
    // 33.3333 % of 0.000000000007 = 0.0000000000023333… → 0.000000000003, not …002
    expect(trigger(percent('33.3333', '0.000000000007'))).toBe('0.000000000003');
    expect(trigger(percent('33.33333', '10'))).toBe('3.333333');
    expect(trigger(percent('0.0001', '1'))).toBe('0.000001');
  });
});

describe('thresholdReached', () => {
  const at1000 = resolveThreshold(absolute('1000'), null);
  it('is reached at the trigger itself and above it', () => {
    if (at1000 === null) throw new Error('resolved');
    expect(thresholdReached(decimal('999.999999999999'), at1000)).toBe(false);
    expect(thresholdReached(decimal('1000'), at1000)).toBe(true);
    expect(thresholdReached(decimal('12345678901234567891'), at1000)).toBe(true);
  });
});
