import { describe, expect, it } from 'vitest';

import { ApiProblem } from '../src/http/problem.ts';
import { dailySeries, parseCustomerRef, parseRange } from '../src/usage/usage.ts';

const DAY = 86_400_000;
const NOW = Date.parse('2026-12-12T15:30:00.000Z');

function range(params: Record<string, string>) {
  return parseRange(new URLSearchParams(params), NOW);
}

function refused(params: Record<string, string>): ApiProblem {
  try {
    range(params);
  } catch (error) {
    if (error instanceof ApiProblem) return error;
    throw error;
  }
  throw new Error('expected an ApiProblem');
}

describe('parseCustomerRef (LLD 6 §1)', () => {
  it('takes a UUID, lower-cased', () => {
    expect(parseCustomerRef('0193D4A8-0000-7000-8000-000000000001')).toEqual({
      id: '0193d4a8-0000-7000-8000-000000000001',
    });
  });

  it('takes ext: and the external id, which may contain colons and slashes', () => {
    expect(parseCustomerRef('ext:acme-prod')).toEqual({ externalId: 'acme-prod' });
    expect(parseCustomerRef('ext:org:42/eu')).toEqual({ externalId: 'org:42/eu' });
  });

  it('names no customer for anything else', () => {
    expect(parseCustomerRef('acme-prod')).toBeNull();
    expect(parseCustomerRef('ext:')).toBeNull();
    expect(parseCustomerRef(`ext:${'x'.repeat(256)}`)).toBeNull();
    expect(parseCustomerRef('0193d4a8-0000-7000-8000-00000000000')).toBeNull();
  });
});

describe('parseRange (BR-40: half-open)', () => {
  it('defaults to the last 30 days up to now', () => {
    expect(range({})).toEqual({ fromMs: NOW - 30 * DAY, toMs: NOW });
  });

  it('reads dates as UTC midnight and instants with their offset', () => {
    expect(range({ from: '2026-11-01', to: '2026-12-01' })).toEqual({
      fromMs: Date.parse('2026-11-01T00:00:00Z'),
      toMs: Date.parse('2026-12-01T00:00:00Z'),
    });
    expect(range({ from: '2026-11-01T02:00:00+02:00', to: '2026-11-02T00:00:00.5Z' })).toEqual({
      fromMs: Date.parse('2026-11-01T00:00:00Z'),
      toMs: Date.parse('2026-11-02T00:00:00.500Z'),
    });
  });

  it('defaults from to 30 days before an explicit to', () => {
    expect(range({ to: '2026-06-30' }).fromMs).toBe(Date.parse('2026-05-31T00:00:00Z'));
  });

  it.each([
    ['2026-02-30'],
    ['2026-13-01'],
    ['2026-11-01T00:00:00'],
    ['yesterday'],
    ['1700000000000'],
    ['2026-11-01T25:00:00Z'],
  ])('refuses from=%s with 400 and a pointer', (from) => {
    const problem = refused({ from, to: '2026-12-01' });
    expect(problem.code).toBe('invalid_request');
    expect(problem.errors?.map((e) => e.pointer)).toEqual(['/from']);
  });

  it('refuses an empty or reversed range', () => {
    expect(refused({ from: '2026-12-01', to: '2026-12-01' }).detail).toBe('from must be before to');
    expect(refused({ from: '2026-12-02', to: '2026-12-01' }).code).toBe('invalid_request');
  });

  it('allows 366 days and refuses more', () => {
    expect(range({ from: '2025-12-01', to: '2026-12-02' }).fromMs).toBe(
      Date.parse('2025-12-01T00:00:00Z'),
    );
    expect(refused({ from: '2025-12-01', to: '2026-12-03' }).detail).toContain('366 days');
  });

  it('refuses instants outside 1970–2099', () => {
    expect(refused({ from: '1969-12-31', to: '1970-01-02' }).detail).toContain('1970');
    expect(refused({ from: '2099-12-31', to: '2100-01-01' }).errors?.[0]?.pointer).toBe('/to');
  });
});

describe('dailySeries (LLD 2 §4.4)', () => {
  it('fills every UTC day the range touches, zeros included', () => {
    const series = dailySeries(
      { fromMs: Date.parse('2026-11-01T12:00:00Z'), toMs: Date.parse('2026-11-04T00:00:00Z') },
      [{ day: '2026-11-02', quantity: '15.5' }],
    );
    expect(series).toEqual([
      { day: '2026-11-01', quantity: '0' },
      { day: '2026-11-02', quantity: '15.5' },
      { day: '2026-11-03', quantity: '0' },
    ]);
  });

  it('includes the day of a range that ends mid-day', () => {
    const series = dailySeries(
      { fromMs: Date.parse('2026-11-01T00:00:00Z'), toMs: Date.parse('2026-11-02T00:00:00.001Z') },
      [],
    );
    expect(series.map((d) => d.day)).toEqual(['2026-11-01', '2026-11-02']);
  });
});
