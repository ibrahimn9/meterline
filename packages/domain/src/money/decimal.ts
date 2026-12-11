import { Decimal as DecimalJs } from 'decimal.js';

import { DomainError } from '../errors.ts';

/**
 * The only Decimal constructor Meterline uses: 40 significant digits, half-to-even
 * (ADR-004, LLD 4 §1). decimal.js's own default is 20 digits, so code outside the domain must use
 * this one rather than importing decimal.js.
 */
export const Decimal = DecimalJs.clone({ precision: 40, rounding: DecimalJs.ROUND_HALF_EVEN });
export type Decimal = DecimalJs;

export class InvalidDecimalError extends DomainError {
  constructor(text: string) {
    super('invalid_decimal', `not a plain decimal number: ${JSON.stringify(text.slice(0, 64))}`);
  }
}

// Plain notation only: no exponent, no leading '+' or zeros, no bare '.5' or '5.'.
const PLAIN_DECIMAL = /^-?(0|[1-9][0-9]*)(\.[0-9]+)?$/;

/** Parses a decimal string such as "0.000002" exactly. Numbers are not accepted on purpose. */
export function decimal(text: string): Decimal {
  if (!PLAIN_DECIMAL.test(text)) throw new InvalidDecimalError(text);
  const value = new Decimal(text);
  return value.isZero() ? new Decimal(0) : value;
}

/** Plain notation, no exponent, no trailing zeros, "0" for zero: the form stored and sent. */
export function toDecimalString(value: Decimal): string {
  return value.isZero() ? '0' : value.toFixed();
}
