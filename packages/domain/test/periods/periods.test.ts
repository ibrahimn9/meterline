import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import {
  acceptFrom,
  firstPeriod,
  nextAnchor,
  periodAfter,
  periodContaining,
  previousPeriod,
} from '../../src/index.ts';

const at = (iso: string): number => Date.parse(iso);
const iso = (ms: number): string => new Date(ms).toISOString();
const span = (p: { start: number; end: number }): [string, string] => [iso(p.start), iso(p.end)];

const DAY = 86_400_000;

describe('periodContaining (LLD 4 §3.1, BR-40, BR-41)', () => {
  it('follows the LLD example for anchor 31', () => {
    expect(span(periodContaining(31, at('2027-02-10T12:00:00Z')))).toEqual([
      '2027-01-31T00:00:00.000Z',
      '2027-02-28T00:00:00.000Z',
    ]);
    expect(span(periodContaining(31, at('2027-03-01T00:00:00Z')))).toEqual([
      '2027-02-28T00:00:00.000Z',
      '2027-03-31T00:00:00.000Z',
    ]);
    expect(span(periodContaining(31, at('2027-04-29T23:59:59.999Z')))).toEqual([
      '2027-03-31T00:00:00.000Z',
      '2027-04-30T00:00:00.000Z',
    ]);
  });

  it.each([
    [29, '2027-02-15T00:00:00Z', '2027-01-29', '2027-02-28'],
    [29, '2028-02-15T00:00:00Z', '2028-01-29', '2028-02-29'],
    [30, '2027-03-15T00:00:00Z', '2027-02-28', '2027-03-30'],
    [30, '2028-03-15T00:00:00Z', '2028-02-29', '2028-03-30'],
    [31, '2028-02-29T00:00:00Z', '2028-02-29', '2028-03-31'],
    [1, '2027-12-31T23:59:59.999Z', '2027-12-01', '2028-01-01'],
  ])('anchor %i at %s → [%s, %s) across February and year ends', (anchor, t, start, end) => {
    expect(span(periodContaining(anchor, at(t)))).toEqual([
      `${start}T00:00:00.000Z`,
      `${end}T00:00:00.000Z`,
    ]);
  });

  it('is half-open: the end instant belongs to the next period', () => {
    const p = periodContaining(15, at('2027-05-20T00:00:00Z'));
    expect(periodContaining(15, p.end).start).toBe(p.end);
    expect(periodContaining(15, p.end - 1).end).toBe(p.end);
  });

  it('contains t, lasts 28–31 days, and periods meet without gaps', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 31 }),
        fc.integer({ min: at('2000-01-01T00:00:00Z'), max: at('2100-01-01T00:00:00Z') }),
        (anchor, t) => {
          const p = periodContaining(anchor, t);
          expect(p.start).toBeLessThanOrEqual(t);
          expect(t).toBeLessThan(p.end);
          expect((p.end - p.start) / DAY).toBeGreaterThanOrEqual(28);
          expect((p.end - p.start) / DAY).toBeLessThanOrEqual(31);
          expect(periodContaining(anchor, p.end).start).toBe(p.end);
          const startDay = new Date(p.start).getUTCDate();
          const monthDays = new Date(
            Date.UTC(new Date(p.start).getUTCFullYear(), new Date(p.start).getUTCMonth() + 1, 0),
          ).getUTCDate();
          expect(startDay).toBe(Math.min(anchor, monthDays));
        },
      ),
    );
  });
});

describe('nextAnchor', () => {
  it('returns to the anchor day whenever the month has it', () => {
    let d = at('2027-01-31T00:00:00Z');
    const seen: string[] = [];
    for (let i = 0; i < 4; i++) {
      d = nextAnchor(d, 31);
      seen.push(iso(d).slice(0, 10));
    }
    expect(seen).toEqual(['2027-02-28', '2027-03-31', '2027-04-30', '2027-05-31']);
  });

  it('starts from the month of d, whatever its time of day', () => {
    expect(iso(nextAnchor(at('2027-01-31T23:59:59.999Z'), 31))).toBe('2027-02-28T00:00:00.000Z');
  });
});

describe('previousPeriod', () => {
  const startedAt = at('2027-01-31T23:59:59.999Z');

  it('is null during the first, partial period', () => {
    expect(previousPeriod({ startedAt, anchorDay: 31, currentPeriodStart: startedAt })).toBeNull();
  });

  it('is the partial first period [started_at, next anchor) once the second has begun', () => {
    const p = previousPeriod({
      startedAt,
      anchorDay: 31,
      currentPeriodStart: at('2027-02-28T00:00:00Z'),
    });
    expect(p && span(p)).toEqual(['2027-01-31T23:59:59.999Z', '2027-02-28T00:00:00.000Z']);
  });

  it('is a full period later on', () => {
    const p = previousPeriod({
      startedAt,
      anchorDay: 31,
      currentPeriodStart: at('2027-04-30T00:00:00Z'),
    });
    expect(p && span(p)).toEqual(['2027-03-31T00:00:00.000Z', '2027-04-30T00:00:00.000Z']);
  });
});

describe('acceptFrom (LLD 3 §2.3, BR-12, BR-50)', () => {
  const subscription = {
    startedAt: at('2027-01-15T10:00:00Z'),
    anchorDay: 15,
    currentPeriodStart: at('2027-03-15T00:00:00Z'),
  };

  it('accepts the last 35 days for a customer without a live subscription', () => {
    const now = at('2027-03-20T00:00:00Z');
    expect(acceptFrom({ now, subscription: null, graceHours: 24 })).toBe(now - 35 * DAY);
  });

  it('accepts the previous period while its grace window is open', () => {
    const now = at('2027-03-15T23:59:59.999Z');
    expect(iso(acceptFrom({ now, subscription, graceHours: 24 }))).toBe('2027-02-15T00:00:00.000Z');
  });

  it('accepts only the current period once the grace window has passed', () => {
    const now = at('2027-03-16T00:00:00Z');
    expect(iso(acceptFrom({ now, subscription, graceHours: 24 }))).toBe('2027-03-15T00:00:00.000Z');
  });

  it('with no grace, the previous period closes at its end', () => {
    const now = at('2027-03-15T00:00:00Z');
    expect(iso(acceptFrom({ now, subscription, graceHours: 0 }))).toBe('2027-03-15T00:00:00.000Z');
  });

  it('accepts from started_at during the first period', () => {
    const first = { ...subscription, currentPeriodStart: subscription.startedAt };
    const now = at('2027-01-20T00:00:00Z');
    expect(acceptFrom({ now, subscription: first, graceHours: 24 })).toBe(subscription.startedAt);
  });
});

describe('firstPeriod and periodAfter (LLD 4 §3.1, FR-SUB-07)', () => {
  it('anchors on the start day and runs from the exact start to the next anchor', () => {
    const { anchorDay, period } = firstPeriod(at('2027-01-31T15:20:00.123Z'));
    expect(anchorDay).toBe(31);
    expect(span(period)).toEqual(['2027-01-31T15:20:00.123Z', '2027-02-28T00:00:00.000Z']);
  });

  it('starts at the last instant of a day', () => {
    const { anchorDay, period } = firstPeriod(at('2028-02-29T23:59:59.999Z'));
    expect(anchorDay).toBe(29);
    expect(span(period)).toEqual(['2028-02-29T23:59:59.999Z', '2028-03-29T00:00:00.000Z']);
  });

  it('follows a full period with the next full one', () => {
    expect(span(periodAfter(at('2027-02-28T00:00:00Z'), 31))).toEqual([
      '2027-02-28T00:00:00.000Z',
      '2027-03-31T00:00:00.000Z',
    ]);
  });

  it('follows a period cut short with the rest of its anchor period', () => {
    expect(span(periodAfter(at('2027-03-10T12:00:00Z'), 31))).toEqual([
      '2027-03-10T12:00:00.000Z',
      '2027-03-31T00:00:00.000Z',
    ]);
  });

  it('chains periods without gaps or overlaps (property)', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: Date.UTC(2020, 0, 1), max: Date.UTC(2035, 0, 1) }),
        fc.integer({ min: 1, max: 40 }),
        (start, count) => {
          const { anchorDay, period } = firstPeriod(start);
          let current = period;
          for (let i = 0; i < count; i += 1) {
            const next = periodAfter(current.end, anchorDay);
            if (next.start !== current.end || next.end <= next.start) return false;
            if (next.end - next.start > 31 * DAY) return false;
            current = next;
          }
          return true;
        },
      ),
    );
  });
});
