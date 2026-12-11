import { DomainError } from '../errors.ts';

/** v1 bills in one currency (BR-04). */
export type CurrencyCode = 'EUR';

export interface Currency {
  readonly code: CurrencyCode;
  /** 100n for cents. */
  readonly minorUnitsPerUnit: bigint;
}

export const EUR: Currency = Object.freeze({ code: 'EUR', minorUnitsPerUnit: 100n });

const CURRENCIES: Readonly<Record<CurrencyCode, Currency>> = Object.freeze({ EUR });

export class UnknownCurrencyError extends DomainError {
  constructor(code: string) {
    super('unknown_currency', `unsupported currency ${JSON.stringify(code)}; v1 bills in EUR only`);
  }
}

export function currency(code: string): Currency {
  if (!Object.hasOwn(CURRENCIES, code)) throw new UnknownCurrencyError(code);
  return CURRENCIES[code as CurrencyCode];
}

/** Decimal digits of the minor unit: 2 for cents. */
export function minorDigits(of: Currency) {
  return of.minorUnitsPerUnit.toString().length - 1;
}
