import { insertTopUp, lockWallet, walletLots } from '@meterline/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { closePeriod } from '../src/close-period.ts';
import type { CloseOutcome } from '../src/close-period.ts';
import { CRONTAB } from '../src/tasks.ts';
import { expireWalletCredits } from '../src/wallets.ts';
import { createHarness, seedBilling, usage } from './support.ts';
import type { Billing, Harness } from './support.ts';

let h: Harness;
let acme: Billing;
let globex: Billing;

// Full November periods: base fee 30 + 0.5 × (110 − 10 free) tokens = 80.00 EUR.
const START = '2026-11-01T00:00:00.000Z';
const END = '2026-12-01T00:00:00.000Z';
const CLOSE_AT = '2026-12-03T00:00:00.000Z';

beforeAll(async () => {
  h = await createHarness();
  const period = { startedAt: START, anchorDay: 1, firstPeriodEnd: END };
  acme = await seedBilling(h.t, 'ACME', period);
  globex = await seedBilling(h.t, 'GLOBEX', period);
  for (const billing of [acme, globex]) {
    await usage(h.ch.client, billing, [{ at: '2026-11-15T00:00:00Z', tokens: 110 }]);
  }
  h.setEndOffsets({ 0: 5n });
  await h.setWatermark(0, 5n);
  h.setNow(CLOSE_AT);
});
afterAll(async () => {
  await h.close();
});

async function grant(
  billing: Billing,
  cents: bigint,
  at: string,
  expiresAt: string | null = null,
): Promise<string> {
  const { lot } = await h.t.db.withTenantTx(billing.tenantId, async (tx) => {
    await lockWallet(tx, billing.customerId);
    return insertTopUp(tx, billing.tenantId, {
      customerId: billing.customerId,
      amountCents: cents,
      expiresAt: expiresAt === null ? null : new Date(expiresAt),
      reason: 'test grant',
      at: new Date(at),
    });
  });
  return lot.id;
}

function closed(outcome: CloseOutcome) {
  if (outcome.kind !== 'closed') throw new Error(`expected closed, got ${JSON.stringify(outcome)}`);
  return outcome;
}

async function remaining(billing: Billing): Promise<bigint[]> {
  const lots = await h.t.db.withTenantTx(billing.tenantId, (tx) =>
    walletLots(tx, billing.tenantId, billing.customerId),
  );
  return lots.map((l) => l.remainingCents);
}

async function invoiceRow(id: string) {
  const { rows } = await h.t.admin.query<Record<string, unknown>>(
    `SELECT status, subtotal_cents::text, total_cents::text, paid_at IS NOT NULL AS paid
     FROM invoices WHERE id = $1`,
    [id],
  );
  return rows[0];
}

async function walletLine(id: string) {
  const { rows } = await h.t.admin.query<Record<string, unknown>>(
    `SELECT kind, description, amount_cents::text, amount_exact::text FROM invoice_lines
     WHERE invoice_id = $1 AND kind = 'wallet_credit'`,
    [id],
  );
  return rows;
}

async function jobKeys(invoiceId: string): Promise<string[]> {
  const { rows } = await h.t.admin.query<{ key: string }>(
    `SELECT key FROM graphile_worker._private_jobs WHERE key LIKE '%' || $1`,
    [invoiceId],
  );
  return rows.map((r) => r.key);
}

async function messageTypes(invoiceId: string): Promise<string[]> {
  const { rows } = await h.t.admin.query<{ type: string }>(
    `SELECT type FROM webhook_messages WHERE payload -> 'data' ->> 'id' = $1 ORDER BY id`,
    [invoiceId],
  );
  return rows.map((r) => r.type);
}

describe('prepaid credits at period close (ADR-028, FR-WAL-02)', () => {
  let expired: string;

  it('pays part of the invoice oldest lot first, skips an expired lot, and charges the rest', async () => {
    await grant(acme, 2000n, '2026-10-01T00:00:00Z');
    expired = await grant(acme, 1000n, '2026-10-15T00:00:00Z', '2026-12-02T00:00:00Z');
    await grant(acme, 3000n, '2026-11-20T00:00:00Z', '2027-06-30T00:00:00Z');

    const done = closed(
      await closePeriod(h.deps, {
        tenantId: acme.tenantId,
        subscriptionId: acme.subscriptionId,
        periodStart: START,
      }),
    );
    expect(done.totalCents).toBe(3000n);
    expect(await invoiceRow(done.invoiceId)).toEqual({
      status: 'finalized',
      subtotal_cents: '3000',
      total_cents: '3000',
      paid: false,
    });
    expect(await walletLine(done.invoiceId)).toEqual([
      {
        kind: 'wallet_credit',
        description: 'Prepaid credits applied',
        amount_cents: '-5000',
        amount_exact: '-50.000000000000',
      },
    ]);
    // The expired lot is untouched; the other two are empty.
    expect(await remaining(acme)).toEqual([0n, 1000n, 0n]);
    expect(await jobKeys(done.invoiceId)).toEqual([`${acme.tenantId}:charge:${done.invoiceId}`]);
  });

  it('marks an invoice paid without a charge when credits cover it', async () => {
    await grant(globex, 20_000n, '2026-10-01T00:00:00Z');
    const done = closed(
      await closePeriod(h.deps, {
        tenantId: globex.tenantId,
        subscriptionId: globex.subscriptionId,
        periodStart: START,
      }),
    );
    expect(done.totalCents).toBe(0n);
    expect(await invoiceRow(done.invoiceId)).toMatchObject({
      status: 'paid',
      subtotal_cents: '0',
      total_cents: '0',
      paid: true,
    });
    expect(await jobKeys(done.invoiceId)).toEqual([]);
    expect(await messageTypes(done.invoiceId)).toEqual([
      'invoice.created',
      'invoice.finalized',
      'invoice.paid',
    ]);
    expect(await remaining(globex)).toEqual([12_000n]);
  });

  it('removes expired credit hourly with an explicit expiry (BR-62)', async () => {
    expect(CRONTAB).toContain('41 * * * * expire_wallet_credits ?max=1');
    expect(await expireWalletCredits(h.deps)).toEqual({
      expiredLots: 1,
      expiredCents: 1000n,
      failed: 0,
    });
    expect(await remaining(acme)).toEqual([0n, 0n, 0n]);
    expect(await expireWalletCredits(h.deps)).toEqual({
      expiredLots: 0,
      expiredCents: 0n,
      failed: 0,
    });
    const { rows } = await h.t.admin.query<{ kind: string }>(
      `SELECT t.kind FROM wallet_transactions t JOIN wallet_entries e ON e.transaction_id = t.id
       WHERE e.lot_id = $1 AND e.account = 'expired'`,
      [expired],
    );
    expect(rows).toEqual([{ kind: 'expiry' }]);
  });
});
