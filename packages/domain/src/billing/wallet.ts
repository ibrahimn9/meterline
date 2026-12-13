/**
 * Prepaid credits (ADR-028, FR-WAL-02, BR-61, BR-62): how much of a wallet an invoice uses, and
 * which lots it comes from. Pure: the caller reads the lots under the wallet lock and writes the
 * ledger entries.
 */
import { Decimal } from '../money/decimal.ts';
import type { Cents } from '../money/money.ts';
import type { InvoiceDraft } from './invoice.ts';

export interface WalletLot {
  readonly id: string;
  /** What the lot still holds, > 0. */
  readonly remainingCents: Cents;
  readonly createdAt: number;
  /** null: never expires. */
  readonly expiresAt: number | null;
}

export interface LotDraw {
  readonly lotId: string;
  readonly cents: Cents;
}

/** BR-62: a lot can be spent strictly before its expiry. */
export function usableAt(lot: WalletLot, atMs: number): boolean {
  return lot.remainingCents > 0n && (lot.expiresAt === null || lot.expiresAt > atMs);
}

/** BR-62: oldest lot first (creation time, then id), skipping lots expired at `atMs`. */
export function allocateCredits(
  lots: readonly WalletLot[],
  amountCents: Cents,
  atMs: number,
): LotDraw[] {
  const ordered = lots
    .filter((lot) => usableAt(lot, atMs))
    .toSorted((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const draws: LotDraw[] = [];
  let left = amountCents;
  for (const lot of ordered) {
    if (left <= 0n) break;
    const cents = lot.remainingCents < left ? lot.remainingCents : left;
    draws.push({ lotId: lot.id, cents });
    left -= cents;
  }
  return draws;
}

/** The usable balance at `atMs` (BR-61: never below 0, since lots hold ≥ 0). */
export function usableBalance(lots: readonly WalletLot[], atMs: number): Cents {
  return lots.filter((lot) => usableAt(lot, atMs)).reduce((sum, l) => sum + l.remainingCents, 0n);
}

export const WALLET_LINE_DESCRIPTION = 'Prepaid credits applied';

/**
 * FR-WAL-02: applies up to `balanceCents` of credit to a draft with a positive total, as one
 * negative `wallet_credit` line. A total at or below 0 (BR-57) takes nothing, so the subtotal never
 * turns negative through credits.
 */
export function applyWalletCredit(
  draft: InvoiceDraft,
  balanceCents: Cents,
): { draft: InvoiceDraft; appliedCents: Cents } {
  const applied = draft.totalCents < balanceCents ? draft.totalCents : balanceCents;
  if (applied <= 0n) return { draft, appliedCents: 0n };
  const subtotalCents = draft.subtotalCents - applied;
  return {
    appliedCents: applied,
    draft: {
      lines: [
        ...draft.lines,
        {
          kind: 'wallet_credit',
          description: WALLET_LINE_DESCRIPTION,
          amountExact: new Decimal((-applied).toString()).dividedBy(100),
          amountCents: -applied,
        },
      ],
      subtotalCents,
      totalCents: subtotalCents,
      carryForwardCents: 0n,
    },
  };
}
