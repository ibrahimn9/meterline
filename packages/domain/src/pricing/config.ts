import { DomainError } from '../errors.ts';
import { Decimal } from '../money/decimal.ts';

/** A pricing tier. `upTo` is inclusive (BR-35); `null` is the open-ended last tier. */
export interface Tier {
  readonly upTo: Decimal | null;
  readonly unitPrice: Decimal;
  readonly flatFee?: Decimal;
}

/** LLD 4 §1: one charge's pricing model and its parameters (BR-30 to BR-34). */
export type ChargeConfig =
  | { readonly model: 'flat'; readonly amount: Decimal }
  | { readonly model: 'per_unit'; readonly unitPrice: Decimal }
  | { readonly model: 'graduated'; readonly tiers: readonly Tier[] }
  | { readonly model: 'volume'; readonly tiers: readonly Tier[] }
  | { readonly model: 'package'; readonly packageSize: Decimal; readonly packagePrice: Decimal };

export type PricingModel = ChargeConfig['model'];

/**
 * Where in the config a problem is, as property names and array indexes written as strings (the
 * API maps the segments to a JSON pointer).
 */
export interface ConfigIssue {
  readonly path: readonly string[];
  readonly message: string;
}

export class InvalidChargeConfigError extends DomainError {
  readonly issues: readonly ConfigIssue[];

  constructor(issues: readonly ConfigIssue[]) {
    super(
      'invalid_charge_config',
      issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '),
    );
    this.issues = issues;
  }
}

/** FR-PLN-05, BR-01: prices have up to 12 decimal places. */
const PRICE_DECIMALS = 12;

function checkPrice(value: Decimal, path: string[], out: ConfigIssue[]): void {
  if (!value.isFinite()) {
    out.push({ path, message: 'must be a finite number' });
    return;
  }
  if (value.isNegative() && !value.isZero()) out.push({ path, message: 'must be ≥ 0' });
  if (value.decimalPlaces() > PRICE_DECIMALS) {
    out.push({ path, message: `must have at most ${String(PRICE_DECIMALS)} decimal places` });
  }
}

function checkTiers(tiers: readonly Tier[], out: ConfigIssue[]): void {
  if (tiers.length === 0) {
    out.push({ path: ['tiers'], message: 'must have at least one tier' });
    return;
  }
  // The first tier starts at 0 implicitly (BR-35), so its bound must be above 0.
  let previous = new Decimal(0);
  tiers.forEach((tier, index) => {
    const last = index === tiers.length - 1;
    const at = String(index);
    const path = ['tiers', at, 'upTo'];
    if (tier.upTo === null) {
      if (!last) out.push({ path, message: 'only the last tier may be open-ended' });
    } else if (last) {
      out.push({ path, message: 'the last tier must be open-ended (null)' });
    } else if (!tier.upTo.isFinite()) {
      out.push({ path, message: 'must be a finite number' });
    } else {
      if (tier.upTo.lessThanOrEqualTo(previous)) {
        out.push({
          path,
          message: `must be greater than the previous bound (${previous.toFixed()})`,
        });
      } else {
        previous = tier.upTo;
      }
    }
    checkPrice(tier.unitPrice, ['tiers', at, 'unitPrice'], out);
    if (tier.flatFee !== undefined) checkPrice(tier.flatFee, ['tiers', at, 'flatFee'], out);
  });
}

/** LLD 4 §2.1: throws {@link InvalidChargeConfigError} listing every problem found. */
export function validateChargeConfig(config: ChargeConfig): void {
  const issues: ConfigIssue[] = [];
  switch (config.model) {
    case 'flat':
      checkPrice(config.amount, ['amount'], issues);
      break;
    case 'per_unit':
      checkPrice(config.unitPrice, ['unitPrice'], issues);
      break;
    case 'graduated':
    case 'volume':
      checkTiers(config.tiers, issues);
      break;
    case 'package':
      if (!config.packageSize.isFinite()) {
        issues.push({ path: ['packageSize'], message: 'must be a finite number' });
      } else if (!config.packageSize.greaterThan(0)) {
        issues.push({ path: ['packageSize'], message: 'must be > 0' });
      }
      checkPrice(config.packagePrice, ['packagePrice'], issues);
      break;
  }
  if (issues.length > 0) throw new InvalidChargeConfigError(issues);
}
