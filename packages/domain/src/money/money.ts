import { DomainError } from '../errors.ts';
import { currency, minorDigits } from './currency.ts';
import type { CurrencyCode } from './currency.ts';
import { decimal, Decimal } from './decimal.ts';
import type { Quantity } from './quantity.ts';

declare const moneyBrand: unique symbol;

/** Minor units (cents) as stored on invoice lines and totals (ADR-004). */
export type Cents = bigint;

/**
 * An exact amount in a currency. Not rounded: line amounts keep full precision until they are
 * rounded once, to cents, with {@link toMinorUnits} (BR-03).
 *
 * Arithmetic runs at 40 significant digits (ADR-004). That is exact for amounts in the stored
 * range, NUMERIC(38,12), and for sums of them; only beyond 40 digits would a result be rounded.
 */
export interface Money {
  readonly amount: Decimal;
  readonly currency: CurrencyCode;
  readonly [moneyBrand]: true;
}

export class CurrencyMismatchError extends DomainError {
  constructor(left: string, right: string) {
    super('currency_mismatch', `cannot combine ${left} and ${right} amounts`);
  }
}

function make(amount: Decimal, code: CurrencyCode): Money {
  currency(code);
  return Object.freeze({
    amount: amount.isZero() ? new Decimal(0) : amount,
    currency: code,
  }) as Money;
}

function sameCurrency(a: Money, b: Money): CurrencyCode {
  // Compared as strings: with EUR alone the types call this unreachable, but rows read from
  // storage are only as typed as their parser, and a second currency must not slip through.
  const left: string = a.currency;
  const right: string = b.currency;
  if (left !== right) throw new CurrencyMismatchError(left, right);
  return a.currency;
}

export function money(amount: string, code: CurrencyCode): Money {
  return make(decimal(amount), code);
}

export function moneyFromDecimal(amount: Decimal, code: CurrencyCode): Money {
  return make(amount, code);
}

export function addMoney(a: Money, b: Money): Money {
  return make(a.amount.plus(b.amount), sameCurrency(a, b));
}

export function subtractMoney(a: Money, b: Money): Money {
  return make(a.amount.minus(b.amount), sameCurrency(a, b));
}

export function negateMoney(a: Money): Money {
  return make(a.amount.negated(), a.currency);
}

/** price × quantity at full precision (40 significant digits); nothing is rounded here. */
export function multiplyMoney(price: Money, by: Quantity): Money {
  return make(price.amount.times(by), price.currency);
}

export function sumMoney(amounts: readonly Money[], code: CurrencyCode): Money {
  return amounts.reduce((total, next) => addMoney(total, next), make(new Decimal(0), code));
}

export function compareMoney(a: Money, b: Money): -1 | 0 | 1 {
  sameCurrency(a, b);
  return a.amount.comparedTo(b.amount) as -1 | 0 | 1;
}

export function isZeroMoney(a: Money): boolean {
  return a.amount.isZero();
}

export function isNegativeMoney(a: Money): boolean {
  return a.amount.isNegative() && !a.amount.isZero();
}

/**
 * Rounds an exact amount to minor units, half to even (BR-03). Rounds the decimal itself to the
 * minor digits, rather than multiplying first, so a value with more than 40 significant digits is
 * still rounded exactly once.
 */
function roundToMinor(amount: Decimal, code: CurrencyCode): Cents {
  const digits = minorDigits(currency(code));
  const rounded = amount.toDecimalPlaces(digits, Decimal.ROUND_HALF_EVEN).toFixed(digits);
  return BigInt(rounded.replace('.', ''));
}

/** The line amount in minor units, rounded once (BR-03). */
export function toMinorUnits(amount: Money): Cents {
  return roundToMinor(amount.amount, amount.currency);
}

/** LLD 4 §1: round an exact EUR amount to cents, half to even, exactly once per line. */
export function roundToCents(amount: Decimal): Cents {
  return roundToMinor(amount, 'EUR');
}

/** Minor units back to an exact amount, by moving the decimal point (no division). */
export function fromMinorUnits(minor: Cents, code: CurrencyCode): Money {
  const digits = minorDigits(currency(code));
  const negative = minor < 0n;
  const text = (negative ? -minor : minor).toString().padStart(digits + 1, '0');
  const plain = digits === 0 ? text : `${text.slice(0, -digits)}.${text.slice(-digits)}`;
  return make(new Decimal(negative ? `-${plain}` : plain), code);
}
