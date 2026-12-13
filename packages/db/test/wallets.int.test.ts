import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  dueWalletExpiries,
  expireLot,
  insertConsumption,
  insertTopUp,
  listWalletTransactions,
  lockWallet,
  reverseConsumption,
  walletConsumptionOf,
  walletLots,
} from '../src/index.ts';
import type { Tx } from '../src/index.ts';
import { seedTenant } from './seed.ts';
import type { SeededTenant } from './seed.ts';
import { createTestDatabase, expectPgError } from './support.ts';
import type { TestDatabase } from './support.ts';

let t: TestDatabase;
let a: SeededTenant;
let b: SeededTenant;

// After the seed's top-up (created now), so lots are spent seed first.
const T0 = new Date('2030-01-10T00:00:00Z');
const T1 = new Date('2030-01-20T00:00:00Z');

beforeAll(async () => {
  t = await createTestDatabase();
  a = await seedTenant(t.admin, 'ACME');
  b = await seedTenant(t.admin, 'GLOBEX');
});
afterAll(async () => {
  await t.drop();
});

const inA = <T>(work: (tx: Tx) => Promise<T>): Promise<T> => t.db.withTenantTx(a.tenantId, work);

describe('wallet ledger (ADR-028, BR-60..62)', () => {
  // The seed's lot is granted and expired (holds 0); each test tenant gets its own grants here.
  let expiring: string;

  it('records a top-up as one lot and two balanced entries', async () => {
    const { transactionId, lot } = await inA(async (tx) => {
      await lockWallet(tx, a.customerId);
      await insertTopUp(tx, a.tenantId, {
        customerId: a.customerId,
        amountCents: 1000n,
        expiresAt: null,
        reason: 'base',
        at: new Date(T0.getTime() - 86_400_000),
      });
      return insertTopUp(tx, a.tenantId, {
        customerId: a.customerId,
        amountCents: 500n,
        expiresAt: T1,
        reason: 'promo',
        at: T0,
      });
    });
    expiring = lot.id;
    const [latest] = await inA((tx) =>
      listWalletTransactions(tx, a.tenantId, a.customerId, { limit: 1, before: null }),
    );
    expect(latest).toMatchObject({
      id: transactionId,
      kind: 'top_up',
      walletCents: 500n,
      reason: 'promo',
      entries: [
        { lotId: lot.id, account: 'grants', amountCents: 500n },
        { lotId: lot.id, account: 'wallet', amountCents: -500n },
      ],
    });
    const lots = await inA((tx) => walletLots(tx, a.tenantId, a.customerId));
    expect(lots.map((l) => l.remainingCents)).toEqual([0n, 1000n, 500n]);
  });

  it('consumes for an invoice and reverses it once, back to the same lots', async () => {
    await inA(async (tx) => {
      await lockWallet(tx, a.customerId);
      const lots = await walletLots(tx, a.tenantId, a.customerId);
      await insertConsumption(tx, a.tenantId, {
        customerId: a.customerId,
        invoiceId: a.finalizedInvoiceId,
        draws: [
          { lotId: lots[1]?.id ?? '', cents: 1000n },
          { lotId: lots[2]?.id ?? '', cents: 200n },
        ],
        at: T0,
      });
    });
    expect(await inA((tx) => walletConsumptionOf(tx, a.tenantId, a.finalizedInvoiceId))).toBe(
      1200n,
    );
    let lots = await inA((tx) => walletLots(tx, a.tenantId, a.customerId));
    expect(lots.map((l) => l.remainingCents)).toEqual([0n, 0n, 300n]);

    expect(await inA((tx) => reverseConsumption(tx, a.tenantId, a.finalizedInvoiceId, T0))).toBe(
      1200n,
    );
    expect(await inA((tx) => reverseConsumption(tx, a.tenantId, a.finalizedInvoiceId, T0))).toBe(
      0n,
    );
    lots = await inA((tx) => walletLots(tx, a.tenantId, a.customerId));
    expect(lots.map((l) => l.remainingCents)).toEqual([0n, 1000n, 500n]);
  });

  it('rejects an unbalanced transaction and a lot overdrawn, at commit (BR-60, BR-61)', async () => {
    const lot = expiring;
    await expectPgError(
      inA(async (tx) => {
        const { rows } = await tx.query<{ id: string }>(
          `INSERT INTO wallet_transactions (tenant_id, customer_id, kind, reason)
           VALUES ($1, $2, 'expiry', NULL) RETURNING id`,
          [a.tenantId, a.customerId],
        );
        await tx.query(
          `INSERT INTO wallet_entries (tenant_id, transaction_id, lot_id, account, amount_cents)
           VALUES ($1, $2, $3, 'wallet', 100)`,
          [a.tenantId, rows[0]?.id, lot],
        );
      }),
      '23514',
      /does not balance/,
    );
    await expectPgError(
      inA((tx) =>
        insertConsumption(tx, a.tenantId, {
          customerId: a.customerId,
          invoiceId: a.draftInvoiceId,
          draws: [{ lotId: lot, cents: 501n }],
          at: T0,
        }),
      ),
      '23514',
      /would hold -1 of 500 cents/,
    );
  });

  it('is append-only for the application', async () => {
    for (const sql of [
      'UPDATE wallet_entries SET amount_cents = amount_cents',
      'DELETE FROM wallet_entries',
      'UPDATE wallet_lots SET granted_cents = 1',
      'DELETE FROM wallet_transactions',
    ]) {
      await expectPgError(
        inA((tx) => tx.query(sql)),
        '42501',
        /permission denied/,
      );
    }
  });

  it('expires what an expired lot holds, explicitly (BR-62)', async () => {
    const before = new Date(T1.getTime() - 1);
    expect(await t.db.withSystemTx((tx) => dueWalletExpiries(tx, before))).toEqual([]);
    const due = await t.db.withSystemTx((tx) => dueWalletExpiries(tx, T1));
    expect(due).toEqual([{ tenantId: a.tenantId, customerId: a.customerId, lotId: expiring }]);
    expect(await inA((tx) => expireLot(tx, a.tenantId, a.customerId, expiring, T1))).toBe(500n);
    expect(await inA((tx) => expireLot(tx, a.tenantId, a.customerId, expiring, T1))).toBe(0n);
    expect(await t.db.withSystemTx((tx) => dueWalletExpiries(tx, T1))).toEqual([]);
    const [latest] = await inA((tx) =>
      listWalletTransactions(tx, a.tenantId, a.customerId, { limit: 1, before: null }),
    );
    expect(latest).toMatchObject({
      kind: 'expiry',
      walletCents: -500n,
      entries: [
        { lotId: expiring, account: 'wallet', amountCents: 500n },
        { lotId: expiring, account: 'expired', amountCents: -500n },
      ],
    });
  });

  it("never touches another tenant's wallet", async () => {
    const theirs = await t.db.withTenantTx(b.tenantId, (tx) =>
      walletLots(tx, b.tenantId, b.customerId),
    );
    expect(await inA((tx) => walletLots(tx, a.tenantId, b.customerId))).toEqual([]);
    // A's transaction cannot point an entry at B's lot: the tenant-scoped key refuses it.
    await expectPgError(
      inA((tx) =>
        insertConsumption(tx, a.tenantId, {
          customerId: a.customerId,
          invoiceId: a.draftInvoiceId,
          draws: [{ lotId: theirs[0]?.id ?? '', cents: 1n }],
          at: T0,
        }),
      ),
      '23503',
      /violates foreign key constraint/,
    );
  });
});
