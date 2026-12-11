import { describe, expect, it } from 'vitest';

import {
  addMoney,
  compareMoney,
  CurrencyMismatchError,
  currency,
  decimal,
  EUR,
  fromMinorUnits,
  InvalidDecimalError,
  isNegativeMoney,
  isZeroMoney,
  money,
  moneyFromDecimal,
  multiplyMoney,
  negateMoney,
  nonNegative,
  quantity,
  roundToCents,
  subtractMoney,
  sumMoney,
  toDecimalString,
  toMinorUnits,
  toQuantity,
  UnknownCurrencyError,
} from '../../src/index.ts';

describe('decimal (ADR-004: decimal strings in, never JavaScript numbers)', () => {
  it.each([
    ['0', '0'],
    ['-0', '0'],
    ['42', '42'],
    ['0.000002', '0.000002'],
    ['-12.50', '-12.5'],
    ['123456789012345678901234567890.123456789012', '123456789012345678901234567890.123456789012'],
  ])('parses %s exactly', (text, expected) => {
    expect(toDecimalString(decimal(text))).toBe(expected);
  });

  it.each([
    '',
    ' 1',
    '1 ',
    '+1',
    '1e3',
    '1E-7',
    '.5',
    '5.',
    '0x10',
    '01',
    '1,5',
    'NaN',
    'Infinity',
    '-',
    '--1',
  ])('rejects %j', (text) => {
    expect(() => decimal(text)).toThrow(InvalidDecimalError);
  });

  it('never prints exponents, even for very small or large values', () => {
    expect(toDecimalString(decimal('0.000000000001'))).toBe('0.000000000001');
    expect(toDecimalString(decimal('100000000000000000000000000000'))).toBe(
      '100000000000000000000000000000',
    );
  });
});

describe('roundToCents (BR-03: once per line, half to even)', () => {
  it('rounds the BR-03 example 1,234,567 × €0.000002 = €2.469134 to €2.47', () => {
    const amount = multiplyMoney(money('0.000002', 'EUR'), quantity('1234567'));
    expect(toDecimalString(amount.amount)).toBe('2.469134');
    expect(toMinorUnits(amount)).toBe(247n);
  });

  it.each([
    ['0.125', 12n],
    ['0.135', 14n],
    ['0.005', 0n],
    ['0.015', 2n],
    ['0.0050000000001', 1n],
    ['0.124999999999', 12n],
    ['2.5', 250n],
    ['-0.125', -12n],
    ['-0.135', -14n],
    ['-0.0051', -1n],
    ['92', 9200n],
    ['0', 0n],
  ])('%s → %s cents', (text, cents) => {
    expect(roundToCents(decimal(text))).toBe(cents);
  });

  it('keeps magnitudes beyond the float range exact', () => {
    expect(roundToCents(decimal('90071992547409930.125'))).toBe(9007199254740993012n);
  });
});

describe('currency (BR-04)', () => {
  it('knows EUR with 2 minor digits', () => {
    expect(currency('EUR')).toBe(EUR);
    expect(EUR).toEqual({ code: 'EUR', minorUnitsPerUnit: 100n });
  });

  it('rejects other currencies in v1', () => {
    expect(() => currency('USD')).toThrow(UnknownCurrencyError);
  });

  it('converts minor units both ways', () => {
    expect(toDecimalString(fromMinorUnits(9200n, 'EUR').amount)).toBe('92');
    expect(toDecimalString(fromMinorUnits(-5n, 'EUR').amount)).toBe('-0.05');
    expect(toMinorUnits(fromMinorUnits(123456789n, 'EUR'))).toBe(123456789n);
  });
});

describe('Money arithmetic is exact', () => {
  it('adds, subtracts, negates and sums without float error', () => {
    const a = money('0.1', 'EUR');
    const b = money('0.2', 'EUR');
    expect(toDecimalString(addMoney(a, b).amount)).toBe('0.3');
    expect(toDecimalString(subtractMoney(a, b).amount)).toBe('-0.1');
    expect(toDecimalString(negateMoney(a).amount)).toBe('-0.1');
    expect(toDecimalString(sumMoney([a, b, a], 'EUR').amount)).toBe('0.4');
    expect(toDecimalString(sumMoney([], 'EUR').amount)).toBe('0');
  });

  it('multiplies by a quantity at full precision before any rounding', () => {
    const price = money('0.000000000001', 'EUR');
    expect(toDecimalString(multiplyMoney(price, quantity('123456789012')).amount)).toBe(
      '0.123456789012',
    );
  });

  it('compares and classifies', () => {
    expect(compareMoney(money('1.10', 'EUR'), money('1.1', 'EUR'))).toBe(0);
    expect(compareMoney(money('1', 'EUR'), money('2', 'EUR'))).toBe(-1);
    expect(compareMoney(money('2', 'EUR'), money('1', 'EUR'))).toBe(1);
    expect(isZeroMoney(money('-0.000', 'EUR'))).toBe(true);
    expect(isNegativeMoney(money('-0.01', 'EUR'))).toBe(true);
    expect(isNegativeMoney(money('0', 'EUR'))).toBe(false);
  });

  it('refuses to mix currencies', () => {
    const eur = money('1', 'EUR');
    // A second currency only exists as forged data in v1; the guard must still hold.
    const forged = { ...eur, currency: 'USD' } as unknown as typeof eur;
    expect(() => addMoney(eur, forged)).toThrow(CurrencyMismatchError);
    expect(() => compareMoney(eur, forged)).toThrow(CurrencyMismatchError);
    expect(() => sumMoney([eur, forged], 'EUR')).toThrow(CurrencyMismatchError);
  });
});

describe('constructors from Decimal', () => {
  it('wraps an exact Decimal as Money or Quantity without changing it', () => {
    const exact = decimal('12.345678901234');
    expect(toDecimalString(moneyFromDecimal(exact, 'EUR').amount)).toBe('12.345678901234');
    expect(toDecimalString(toQuantity(exact))).toBe('12.345678901234');
    expect(() => moneyFromDecimal(exact, 'USD' as 'EUR')).toThrow(UnknownCurrencyError);
  });
});

describe('Quantity', () => {
  it('floors at zero (BR-22: a negative period total bills nothing)', () => {
    expect(toDecimalString(nonNegative(quantity('-3.5')))).toBe('0');
    expect(toDecimalString(nonNegative(quantity('3.5')))).toBe('3.5');
  });
});
