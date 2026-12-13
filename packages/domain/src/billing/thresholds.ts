import { decimal, Decimal } from '../money/decimal.ts';

/** A usage threshold as stored (ADR-027): decimal strings, never numbers. */
export interface ThresholdRule {
  kind: 'absolute' | 'percent';
  value: string | null;
  percent: string | null;
  /** Percent thresholds: null means the free units of the plan charge on the metric. */
  allowance: string | null;
}

export interface ResolvedThreshold {
  /** The quantity at which the threshold counts as reached. */
  trigger: Decimal;
  /** The allowance a percentage applied to; null for absolute thresholds. */
  allowance: Decimal | null;
}

/**
 * ADR-027: absolute → `value`; percent → `allowance × percent / 100`, rounded up to the 12
 * decimals a quantity is stored with, so a rounded trigger never fires below the exact one.
 * Without an explicit allowance the plan's free units apply; when they are absent or 0 there is
 * nothing to take a percentage of, and the threshold is not evaluated (null).
 */
export function resolveThreshold(
  rule: ThresholdRule,
  planFreeUnits: string | null,
): ResolvedThreshold | null {
  if (rule.kind === 'absolute') {
    return rule.value === null ? null : { trigger: decimal(rule.value), allowance: null };
  }
  if (rule.percent === null) return null;
  const allowance = decimal(rule.allowance ?? planFreeUnits ?? '0');
  if (!allowance.isPositive() || allowance.isZero()) return null;
  const trigger = allowance
    .times(decimal(rule.percent))
    .dividedBy(100)
    .toDecimalPlaces(12, Decimal.ROUND_CEIL);
  return { trigger, allowance };
}

/** Reached at the trigger itself: "alert at 1,000" fires when the count is 1,000. */
export function thresholdReached(quantity: Decimal, threshold: ResolvedThreshold): boolean {
  return quantity.greaterThanOrEqualTo(threshold.trigger);
}
