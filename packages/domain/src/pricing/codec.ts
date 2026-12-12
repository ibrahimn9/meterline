/**
 * The stored form of a charge config: `charges.config` jsonb next to the `model` column (LLD 1
 * §3.3). Field names are the domain's (LLD 4 §1) and every number is a decimal string, so no
 * price ever passes through a JavaScript number (ADR-004).
 */
import { Decimal } from '../money/decimal.ts';
import { InvalidChargeConfigError, validateChargeConfig } from './config.ts';
import type { ChargeConfig, ConfigIssue, PricingModel, Tier } from './config.ts';

export type StoredTier = { upTo: string | null; unitPrice: string; flatFee?: string };

export type StoredChargeConfig =
  | { amount: string }
  | { unitPrice: string }
  | { tiers: StoredTier[] }
  | { packageSize: string; packagePrice: string };

/** Plain decimal notation: digits, an optional fraction, an optional leading minus. */
const DECIMAL = /^-?(0|[1-9][0-9]*)(\.[0-9]+)?$/;

const FIELDS: Record<PricingModel, readonly string[]> = {
  flat: ['amount'],
  per_unit: ['unitPrice'],
  graduated: ['tiers'],
  volume: ['tiers'],
  package: ['packageSize', 'packagePrice'],
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

class Reader {
  readonly issues: ConfigIssue[] = [];

  decimal(value: unknown, path: string[]): Decimal {
    if (typeof value === 'string' && DECIMAL.test(value)) return new Decimal(value);
    this.issues.push({ path, message: 'must be a decimal string' });
    return new Decimal(0);
  }

  exactKeys(value: Record<string, unknown>, allowed: readonly string[], path: string[]): void {
    for (const key of Object.keys(value)) {
      if (!allowed.includes(key))
        this.issues.push({ path: [...path, key], message: 'unknown field' });
    }
  }

  tiers(value: unknown): Tier[] {
    if (!Array.isArray(value)) {
      this.issues.push({ path: ['tiers'], message: 'must be an array' });
      return [];
    }
    return value.map((raw: unknown, index): Tier => {
      const at = ['tiers', String(index)];
      if (!isRecord(raw)) {
        this.issues.push({ path: at, message: 'must be an object' });
        return { upTo: null, unitPrice: new Decimal(0) };
      }
      this.exactKeys(raw, ['upTo', 'unitPrice', 'flatFee'], at);
      const upTo = raw['upTo'] === null ? null : this.decimal(raw['upTo'], [...at, 'upTo']);
      const unitPrice = this.decimal(raw['unitPrice'], [...at, 'unitPrice']);
      return raw['flatFee'] === undefined
        ? { upTo, unitPrice }
        : { upTo, unitPrice, flatFee: this.decimal(raw['flatFee'], [...at, 'flatFee']) };
    });
  }
}

/**
 * Reads and validates a stored config. Throws {@link InvalidChargeConfigError} listing every
 * problem: a stored config that no longer validates must stop billing, never be guessed at.
 */
export function decodeChargeConfig(model: PricingModel, stored: unknown): ChargeConfig {
  const reader = new Reader();
  if (!isRecord(stored))
    throw new InvalidChargeConfigError([{ path: [], message: 'must be an object' }]);
  reader.exactKeys(stored, FIELDS[model], []);
  let config: ChargeConfig;
  switch (model) {
    case 'flat':
      config = { model, amount: reader.decimal(stored['amount'], ['amount']) };
      break;
    case 'per_unit':
      config = { model, unitPrice: reader.decimal(stored['unitPrice'], ['unitPrice']) };
      break;
    case 'graduated':
    case 'volume':
      config = { model, tiers: reader.tiers(stored['tiers']) };
      break;
    case 'package':
      config = {
        model,
        packageSize: reader.decimal(stored['packageSize'], ['packageSize']),
        packagePrice: reader.decimal(stored['packagePrice'], ['packagePrice']),
      };
      break;
  }
  if (reader.issues.length > 0) throw new InvalidChargeConfigError(reader.issues);
  validateChargeConfig(config);
  return config;
}

/** The stored form, in canonical decimal notation (no exponent, no trailing zeros). */
export function encodeChargeConfig(config: ChargeConfig): StoredChargeConfig {
  const text = (d: Decimal): string => d.toFixed();
  switch (config.model) {
    case 'flat':
      return { amount: text(config.amount) };
    case 'per_unit':
      return { unitPrice: text(config.unitPrice) };
    case 'graduated':
    case 'volume':
      return {
        tiers: config.tiers.map((tier) => ({
          upTo: tier.upTo === null ? null : text(tier.upTo),
          unitPrice: text(tier.unitPrice),
          ...(tier.flatFee === undefined ? {} : { flatFee: text(tier.flatFee) }),
        })),
      };
    case 'package':
      return { packageSize: text(config.packageSize), packagePrice: text(config.packagePrice) };
  }
}
