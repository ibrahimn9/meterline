import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import {
  allocateCredits,
  applyWalletCredit,
  decimal,
  toDecimalString,
  usableBalance,
} from '../../src/index.ts';
import type { InvoiceDraft, WalletLot } from '../../src/index.ts';

const DAY = 86_400_000;
const NOW = Date.parse('2026-12-15T00:00:00Z');

const lot = (
  id: string,
  remainingCents: bigint,
  createdAt: number,
  expiresAt: number | null = null,
): WalletLot => ({ id, remainingCents, createdAt, expiresAt });

function draft(totalCents: bigint): InvoiceDraft {
  return {
    lines: [
      {
        kind: 'base_fee',
        description: 'Pro — base fee',
        amountExact: decimal('0').plus(totalCents.toString()).dividedBy(100),
        amountCents: totalCents,
        prorationFactor: decimal('1'),
      },
    ],
    subtotalCents: totalCents,
    totalCents: totalCents > 0n ? totalCents : 0n,
    carryForwardCents: totalCents < 0n ? totalCents : 0n,
  };
}

describe('allocateCredits (BR-62)', () => {
  it('spends the oldest lot first and splits across lots', () => {
    const lots = [lot('b', 500n, NOW - DAY), lot('a', 300n, NOW - 2 * DAY), lot('c', 900n, NOW)];
    expect(allocateCredits(lots, 650n, NOW)).toEqual([
      { lotId: 'a', cents: 300n },
      { lotId: 'b', cents: 350n },
    ]);
  });

  it('orders lots created at the same time by id', () => {
    const lots = [lot('y', 100n, NOW), lot('x', 100n, NOW)];
    expect(allocateCredits(lots, 150n, NOW).map((d) => d.lotId)).toEqual(['x', 'y']);
  });

  it('skips lots expired at the moment, and empty ones', () => {
    const lots = [
      lot('old', 400n, NOW - 3 * DAY, NOW), // expires exactly now: no longer usable
      lot('empty', 0n, NOW - 2 * DAY),
      lot('live', 200n, NOW - DAY, NOW + 1),
    ];
    expect(allocateCredits(lots, 1000n, NOW)).toEqual([{ lotId: 'live', cents: 200n }]);
    expect(usableBalance(lots, NOW)).toBe(200n);
    expect(usableBalance(lots, NOW - 1)).toBe(600n);
  });

  it('never draws more than asked or than a lot holds (property)', () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            cents: fc.bigInt(0n, 10_000n),
            age: fc.nat(1000),
            ttl: fc.option(fc.integer({ min: -500, max: 500 })),
          }),
          { maxLength: 8 },
        ),
        fc.bigInt(0n, 50_000n),
        (specs, amount) => {
          const lots = specs.map((s, i) =>
            lot(`l${String(i)}`, s.cents, NOW - s.age, s.ttl === null ? null : NOW + s.ttl),
          );
          const draws = allocateCredits(lots, amount, NOW);
          const total = draws.reduce((sum, d) => sum + d.cents, 0n);
          const balance = usableBalance(lots, NOW);
          expect(total).toBe(amount < balance ? amount : balance);
          for (const d of draws) {
            const source = lots.find((l) => l.id === d.lotId);
            expect(d.cents > 0n && d.cents <= (source?.remainingCents ?? 0n)).toBe(true);
          }
        },
      ),
    );
  });
});

describe('applyWalletCredit (FR-WAL-02)', () => {
  it('pays part of the total and leaves the rest to charge', () => {
    const { draft: after, appliedCents } = applyWalletCredit(draft(9200n), 2500n);
    expect(appliedCents).toBe(2500n);
    expect(after.totalCents).toBe(6700n);
    expect(after.subtotalCents).toBe(6700n);
    const line = after.lines.at(-1);
    expect(line?.kind).toBe('wallet_credit');
    expect(line?.amountCents).toBe(-2500n);
    expect(toDecimalString(line?.amountExact ?? decimal('0'))).toBe('-25');
  });

  it('pays the whole total when the balance covers it', () => {
    const { draft: after, appliedCents } = applyWalletCredit(draft(9200n), 50_000n);
    expect(appliedCents).toBe(9200n);
    expect(after.totalCents).toBe(0n);
    expect(after.carryForwardCents).toBe(0n);
  });

  it('takes nothing from an empty wallet or for a zero or negative subtotal (BR-57)', () => {
    for (const [total, balance] of [
      [9200n, 0n],
      [0n, 1000n],
      [-300n, 1000n],
    ] as const) {
      const input = draft(total);
      expect(applyWalletCredit(input, balance)).toEqual({ draft: input, appliedCents: 0n });
    }
  });
});
