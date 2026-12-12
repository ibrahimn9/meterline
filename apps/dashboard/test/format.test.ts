import { describe, expect, it } from 'vitest';

import {
  ago,
  amountOfCents,
  centsOf,
  count,
  date,
  dateTime,
  interval,
  money,
  parseEuros,
  period,
  quantity,
  shortId,
  time,
  unitPrice,
  until,
} from '../src/lib/format.ts';

describe('money', () => {
  it('groups digits and keeps two decimals', () => {
    expect(money('1234567.50')).toBe('€1,234,567.50');
    expect(money('0.05')).toBe('€0.05');
    expect(money('12')).toBe('€12.00');
  });

  it('uses a true minus sign, never for zero', () => {
    expect(money('-12.00')).toBe('−€12.00');
    expect(money('-0.00')).toBe('€0.00');
  });

  it('formats amounts beyond 2^53 exactly, as text', () => {
    expect(money('90071992547409931.23')).toBe('€90,071,992,547,409,931.23');
  });
});

describe('unitPrice', () => {
  it('keeps the stored precision without trailing zeros', () => {
    expect(unitPrice('0.000150000000')).toBe('€0.00015');
    expect(unitPrice('2.500000000000')).toBe('€2.50');
    expect(unitPrice('3')).toBe('€3.00');
  });
});

describe('quantity', () => {
  it('drops zero decimals and groups', () => {
    expect(quantity('1500000.000000')).toEqual({ text: '1,500,000', full: '1,500,000' });
  });

  it('shows six decimals at most, the full value apart', () => {
    expect(quantity('1.123456789')).toEqual({ text: '1.123456…', full: '1.123456789' });
    expect(quantity('-2.5')).toEqual({ text: '−2.5', full: '−2.5' });
  });
});

describe('dates (UTC)', () => {
  it('formats days, times and periods in UTC', () => {
    expect(date('2026-12-12T23:30:00Z')).toBe('12 Dec 2026');
    expect(dateTime('2026-12-12T14:03:09Z')).toBe('12 Dec 2026, 14:03 UTC');
    expect(time('2026-12-12T04:03:09Z')).toBe('04:03:09');
  });

  it('repeats the year only when the period spans two', () => {
    expect(period('2026-11-12T00:00:00Z', '2026-12-12T00:00:00Z')).toBe('12 Nov – 12 Dec 2026');
    expect(period('2026-12-01T00:00:00Z', '2027-01-01T00:00:00Z')).toBe('1 Dec 2026 – 1 Jan 2027');
  });

  it('shows the half-open interval exactly', () => {
    expect(interval('2026-11-12T00:00:00Z', '2026-12-12T00:00:00Z')).toBe(
      '[12 Nov 2026 00:00, 12 Dec 2026 00:00) UTC',
    );
  });
});

describe('relative times', () => {
  const now = Date.parse('2026-12-12T12:00:00Z');

  it('counts back from now', () => {
    expect(ago('2026-12-12T11:59:58Z', now)).toBe('2 s ago');
    expect(ago('2026-12-12T11:57:00Z', now)).toBe('3 min ago');
    expect(ago('2026-12-12T09:00:00Z', now)).toBe('3 h ago');
    expect(ago('2026-12-10T12:00:00Z', now)).toBe('2 d ago');
    expect(ago('2026-12-12T12:00:05Z', now)).toBe('0 s ago');
  });

  it('counts forward to an expiry', () => {
    expect(until('2026-12-12T12:00:30Z', now)).toBe('in 1 min');
    expect(until('2026-12-13T11:00:00Z', now)).toBe('in 23 h');
    expect(until('2026-12-19T12:00:00Z', now)).toBe('in 7 d');
  });
});

describe('entered amounts', () => {
  it('accepts a comma or a dot and rejects the rest', () => {
    expect(parseEuros(' 12,50 ')).toBe('12.50');
    expect(parseEuros('0.000001')).toBe('0.000001');
    expect(parseEuros('01')).toBeNull();
    expect(parseEuros('-1')).toBeNull();
    expect(parseEuros('1e3')).toBeNull();
    expect(parseEuros('')).toBeNull();
  });

  it('converts to integer cents only at two decimals or fewer', () => {
    expect(centsOf('12,5')).toBe(1250);
    expect(centsOf('0.07')).toBe(7);
    expect(centsOf('1.005')).toBeNull();
    expect(centsOf('99999999999999')).toBeNull();
  });

  it('writes cents back as an exact amount', () => {
    expect(amountOfCents(123405)).toBe('1234.05');
    expect(amountOfCents(-7)).toBe('-0.07');
    expect(amountOfCents(0)).toBe('0.00');
  });
});

describe('identifiers and counts', () => {
  it('truncates long ids in the middle', () => {
    expect(shortId('0193b2c4-0000-7000-8000-0000000a7f2a')).toBe('0193b2c4…7f2a');
    expect(shortId('cust-1')).toBe('cust-1');
  });

  it('groups counts', () => {
    expect(count(1234567)).toBe('1,234,567');
  });
});
