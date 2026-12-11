import { DomainError } from '../errors.ts';
import { Decimal } from '../money/decimal.ts';
import { roundToCents } from '../money/money.ts';
import type { Cents } from '../money/money.ts';
import { validateChargeConfig } from './config.ts';
import type { ChargeConfig, Tier } from './config.ts';

/** One tier's share of a line, for the invoice UI (FR-UI-04). `to` is null for the open tier. */
export interface BreakdownRow {
  readonly from: Decimal;
  readonly to: Decimal | null;
  readonly units: Decimal;
  readonly unitPrice: Decimal;
  readonly flatFee: Decimal;
  /** units × unitPrice + flatFee, unrounded. */
  readonly subtotal: Decimal;
}

/** LLD 4 §1. */
export interface PricedLine {
  /** The period aggregate from ClickHouse; may be negative for SUM corrections (BR-22). */
  readonly rawQuantity: Decimal;
  readonly freeUnits: Decimal;
  /** max(0, raw − free) (BR-36, BR-22). */
  readonly billableQuantity: Decimal;
  /** Before rounding. */
  readonly amountExact: Decimal;
  /** Rounded once, half to even (BR-03). */
  readonly amountCents: Cents;
  /** Tier rows for graduated and volume charges; empty for the other models. */
  readonly breakdown: readonly BreakdownRow[];
}

export class InvalidFreeUnitsError extends DomainError {
  constructor(value: Decimal) {
    super('invalid_free_units', `free units must be a finite number ≥ 0, got ${value.toString()}`);
  }
}

function row(from: Decimal, tier: Tier, units: Decimal): BreakdownRow {
  const flatFee = tier.flatFee ?? new Decimal(0);
  return {
    from,
    to: tier.upTo,
    units,
    unitPrice: tier.unitPrice,
    flatFee,
    subtotal: units.times(tier.unitPrice).plus(flatFee),
  };
}

/** Each unit at the rate of the tier it falls in (BR-32); a bound belongs to the lower tier. */
function graduated(tiers: readonly Tier[], billable: Decimal): BreakdownRow[] {
  const rows: BreakdownRow[] = [];
  let lower = new Decimal(0);
  for (const tier of tiers) {
    const above = Decimal.max(billable.minus(lower), 0);
    const inTier = tier.upTo === null ? above : Decimal.min(above, tier.upTo.minus(lower));
    if (inTier.greaterThan(0)) rows.push(row(lower, tier, inTier));
    if (tier.upTo === null || billable.lessThanOrEqualTo(tier.upTo)) break;
    lower = tier.upTo;
  }
  return rows;
}

/**
 * All units at the rate of the first tier whose bound is ≥ billable (BR-33, BR-35). Zero billable
 * units charge nothing, flat fee included, as in graduated (LLD 4 §2.2).
 */
function volume(tiers: readonly Tier[], billable: Decimal): BreakdownRow[] {
  if (billable.isZero()) return [];
  let lower = new Decimal(0);
  for (const tier of tiers) {
    if (tier.upTo === null || billable.lessThanOrEqualTo(tier.upTo)) {
      return [row(lower, tier, billable)];
    }
    lower = tier.upTo;
  }
  // Unreachable for a validated config: its last tier is open-ended.
  throw new DomainError('invalid_charge_config', 'no tier contains the quantity');
}

/**
 * ceil(billable / size) without trusting a rounded quotient: the integer part comes from an
 * integer division and is then checked by multiplication, which is exact (BR-34).
 */
function packages(billable: Decimal, size: Decimal): Decimal {
  let blocks = billable.dividedToIntegerBy(size);
  while (blocks.times(size).lessThan(billable)) blocks = blocks.plus(1);
  while (blocks.greaterThan(0) && blocks.minus(1).times(size).greaterThanOrEqualTo(billable)) {
    blocks = blocks.minus(1);
  }
  return blocks;
}

function sumSubtotals(rows: readonly BreakdownRow[]): Decimal {
  return rows.reduce((total, r) => total.plus(r.subtotal), new Decimal(0));
}

/** LLD 4 §2.2: prices one charge for one period and rounds the line once (BR-03). */
export function price(config: ChargeConfig, rawQuantity: Decimal, freeUnits: Decimal): PricedLine {
  validateChargeConfig(config);
  if (!freeUnits.isFinite() || (freeUnits.isNegative() && !freeUnits.isZero())) {
    throw new InvalidFreeUnitsError(freeUnits);
  }
  const billable = Decimal.max(rawQuantity.minus(freeUnits), 0);

  let amountExact: Decimal;
  let breakdown: readonly BreakdownRow[] = [];
  switch (config.model) {
    case 'flat':
      amountExact = config.amount;
      break;
    case 'per_unit':
      amountExact = billable.times(config.unitPrice);
      break;
    case 'graduated':
      breakdown = graduated(config.tiers, billable);
      amountExact = sumSubtotals(breakdown);
      break;
    case 'volume':
      breakdown = volume(config.tiers, billable);
      amountExact = sumSubtotals(breakdown);
      break;
    case 'package':
      amountExact = packages(billable, config.packageSize).times(config.packagePrice);
      break;
  }

  return {
    rawQuantity,
    freeUnits,
    billableQuantity: billable,
    amountExact,
    amountCents: roundToCents(amountExact),
    breakdown,
  };
}
