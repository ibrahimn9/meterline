/**
 * Prepaid credit wallets (ADR-028, LLD 1 §3.11, BR-60..62): an append-only double-entry ledger.
 * Entries are signed (debit > 0, credit < 0); a lot's remaining credit is −Σ of its `wallet`
 * entries. Every write runs after {@link lockWallet}; the commit-time trigger of migration 0021
 * rejects an unbalanced transaction or a lot outside [0, granted].
 */
import type { Tx } from './tx.ts';

export type WalletTransactionKind = 'top_up' | 'consumption' | 'reversal' | 'expiry';
export type WalletAccount = 'wallet' | 'grants' | 'invoices' | 'expired';

export interface WalletLotRecord {
  id: string;
  topUpId: string;
  grantedCents: bigint;
  remainingCents: bigint;
  expiresAt: Date | null;
  createdAt: Date;
}

export interface WalletEntryRecord {
  lotId: string;
  account: WalletAccount;
  amountCents: bigint;
}

export interface WalletTransactionRecord {
  id: string;
  customerId: string;
  kind: WalletTransactionKind;
  invoiceId: string | null;
  reason: string | null;
  createdAt: Date;
  /** The transaction's effect on the customer's wallet: + top-up / reversal, − otherwise. */
  walletCents: bigint;
  entries: WalletEntryRecord[];
}

/** Serializes every wallet write of one customer until the transaction ends (ADR-028). */
export async function lockWallet(tx: Tx, customerId: string): Promise<void> {
  await tx.query(`SELECT pg_advisory_xact_lock(hashtextextended('wallet:' || $1, 0))`, [
    customerId,
  ]);
}

interface LotRow {
  id: string;
  top_up_id: string;
  granted_cents: string;
  remaining_cents: string;
  expires_at: Date | null;
  created_at: Date;
}

/** Every lot of the customer with its remaining credit, oldest first. */
export async function walletLots(
  tx: Tx,
  tenantId: string,
  customerId: string,
): Promise<WalletLotRecord[]> {
  const { rows } = await tx.query<LotRow>(
    `SELECT l.id, l.top_up_id, l.granted_cents::text, l.expires_at, l.created_at,
            (-coalesce((SELECT sum(e.amount_cents) FROM wallet_entries e
                        WHERE e.tenant_id = l.tenant_id AND e.lot_id = l.id
                          AND e.account = 'wallet'), 0))::text AS remaining_cents
     FROM wallet_lots l
     WHERE l.tenant_id = $1 AND l.customer_id = $2
     ORDER BY l.created_at, l.id`,
    [tenantId, customerId],
  );
  return rows.map((row) => ({
    id: row.id,
    topUpId: row.top_up_id,
    grantedCents: BigInt(row.granted_cents),
    remainingCents: BigInt(row.remaining_cents),
    expiresAt: row.expires_at,
    createdAt: row.created_at,
  }));
}

async function insertTransaction(
  tx: Tx,
  tenantId: string,
  input: {
    customerId: string;
    kind: WalletTransactionKind;
    invoiceId: string | null;
    reason: string | null;
    at: Date;
  },
): Promise<string> {
  const { rows } = await tx.query<{ id: string }>(
    `INSERT INTO wallet_transactions (tenant_id, customer_id, kind, invoice_id, reason, created_at)
     VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
    [tenantId, input.customerId, input.kind, input.invoiceId, input.reason, input.at],
  );
  return (rows[0] as { id: string }).id;
}

async function insertEntries(
  tx: Tx,
  tenantId: string,
  transactionId: string,
  entries: readonly WalletEntryRecord[],
): Promise<void> {
  if (entries.length === 0) return;
  await tx.query(
    `INSERT INTO wallet_entries (tenant_id, transaction_id, lot_id, account, amount_cents)
     SELECT $1, $2, e.lot_id, e.account::wallet_account, e.amount_cents
     FROM unnest($3::uuid[], $4::text[], $5::bigint[]) AS e(lot_id, account, amount_cents)`,
    [
      tenantId,
      transactionId,
      entries.map((e) => e.lotId),
      entries.map((e) => e.account),
      entries.map((e) => e.amountCents.toString()),
    ],
  );
}

/** A tenant grant (FR-WAL-01): one transaction, one lot, `grants` debited and `wallet` credited. */
export async function insertTopUp(
  tx: Tx,
  tenantId: string,
  input: {
    customerId: string;
    amountCents: bigint;
    expiresAt: Date | null;
    reason: string;
    at: Date;
  },
): Promise<{ transactionId: string; lot: WalletLotRecord }> {
  const transactionId = await insertTransaction(tx, tenantId, {
    customerId: input.customerId,
    kind: 'top_up',
    invoiceId: null,
    reason: input.reason,
    at: input.at,
  });
  const { rows } = await tx.query<{ id: string }>(
    `INSERT INTO wallet_lots (tenant_id, customer_id, top_up_id, granted_cents, expires_at, created_at)
     VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
    [
      tenantId,
      input.customerId,
      transactionId,
      input.amountCents.toString(),
      input.expiresAt,
      input.at,
    ],
  );
  const lotId = (rows[0] as { id: string }).id;
  await insertEntries(tx, tenantId, transactionId, [
    { lotId, account: 'grants', amountCents: input.amountCents },
    { lotId, account: 'wallet', amountCents: -input.amountCents },
  ]);
  return {
    transactionId,
    lot: {
      id: lotId,
      topUpId: transactionId,
      grantedCents: input.amountCents,
      remainingCents: input.amountCents,
      expiresAt: input.expiresAt,
      createdAt: input.at,
    },
  };
}

/** FR-WAL-02: credits an invoice used, lot by lot: `wallet` debited, `invoices` credited. */
export async function insertConsumption(
  tx: Tx,
  tenantId: string,
  input: {
    customerId: string;
    invoiceId: string;
    draws: readonly { lotId: string; cents: bigint }[];
    at: Date;
  },
): Promise<string | null> {
  if (input.draws.length === 0) return null;
  const transactionId = await insertTransaction(tx, tenantId, {
    customerId: input.customerId,
    kind: 'consumption',
    invoiceId: input.invoiceId,
    reason: null,
    at: input.at,
  });
  await insertEntries(
    tx,
    tenantId,
    transactionId,
    input.draws.flatMap((draw) => [
      { lotId: draw.lotId, account: 'wallet' as const, amountCents: draw.cents },
      { lotId: draw.lotId, account: 'invoices' as const, amountCents: -draw.cents },
    ]),
  );
  return transactionId;
}

/**
 * ADR-028: a void returns the invoice's credits to the lots they came from. Returns the cents
 * returned, 0n when the invoice used no credit or was already reversed.
 */
export async function reverseConsumption(
  tx: Tx,
  tenantId: string,
  invoiceId: string,
  at: Date,
): Promise<bigint> {
  const { rows } = await tx.query<{ customer_id: string; lot_id: string; cents: string }>(
    `SELECT t.customer_id, e.lot_id, sum(e.amount_cents)::text AS cents
     FROM wallet_transactions t JOIN wallet_entries e
       ON e.tenant_id = t.tenant_id AND e.transaction_id = t.id AND e.account = 'wallet'
     WHERE t.tenant_id = $1 AND t.invoice_id = $2 AND t.kind = 'consumption'
       AND NOT EXISTS (SELECT 1 FROM wallet_transactions r
                       WHERE r.tenant_id = $1 AND r.invoice_id = $2 AND r.kind = 'reversal')
     GROUP BY t.customer_id, e.lot_id
     ORDER BY e.lot_id`,
    [tenantId, invoiceId],
  );
  const first = rows[0];
  if (first === undefined) return 0n;
  await lockWallet(tx, first.customer_id);
  const transactionId = await insertTransaction(tx, tenantId, {
    customerId: first.customer_id,
    kind: 'reversal',
    invoiceId,
    reason: null,
    at,
  });
  let total = 0n;
  const entries = rows.flatMap((row) => {
    const cents = BigInt(row.cents);
    total += cents;
    return [
      { lotId: row.lot_id, account: 'invoices' as const, amountCents: cents },
      { lotId: row.lot_id, account: 'wallet' as const, amountCents: -cents },
    ];
  });
  await insertEntries(tx, tenantId, transactionId, entries);
  return total;
}

/** BR-62: removes what an expired lot still holds. Returns the cents removed (0n if none). */
export async function expireLot(
  tx: Tx,
  tenantId: string,
  customerId: string,
  lotId: string,
  now: Date,
): Promise<bigint> {
  await lockWallet(tx, customerId);
  const lot = (await walletLots(tx, tenantId, customerId)).find((l) => l.id === lotId);
  if (
    lot === undefined ||
    lot.remainingCents <= 0n ||
    lot.expiresAt === null ||
    lot.expiresAt.getTime() > now.getTime()
  ) {
    return 0n;
  }
  const transactionId = await insertTransaction(tx, tenantId, {
    customerId,
    kind: 'expiry',
    invoiceId: null,
    reason: null,
    at: now,
  });
  await insertEntries(tx, tenantId, transactionId, [
    { lotId, account: 'wallet', amountCents: lot.remainingCents },
    { lotId, account: 'expired', amountCents: -lot.remainingCents },
  ]);
  return lot.remainingCents;
}

/** Credits the close applied to an invoice (its consumption), 0n if none (FR-INV-11). */
export async function walletConsumptionOf(
  tx: Tx,
  tenantId: string,
  invoiceId: string,
): Promise<bigint> {
  const { rows } = await tx.query<{ cents: string | null }>(
    `SELECT sum(e.amount_cents)::text AS cents
     FROM wallet_transactions t JOIN wallet_entries e
       ON e.tenant_id = t.tenant_id AND e.transaction_id = t.id AND e.account = 'wallet'
     WHERE t.tenant_id = $1 AND t.invoice_id = $2 AND t.kind = 'consumption'`,
    [tenantId, invoiceId],
  );
  return BigInt(rows[0]?.cents ?? '0');
}

/** The customer's transactions, newest first, before the id `before` (exclusive) if given. */
export async function listWalletTransactions(
  tx: Tx,
  tenantId: string,
  customerId: string,
  page: { limit: number; before: string | null },
): Promise<WalletTransactionRecord[]> {
  const { rows } = await tx.query<{
    id: string;
    customer_id: string;
    kind: WalletTransactionKind;
    invoice_id: string | null;
    reason: string | null;
    created_at: Date;
    entries: { lot_id: string; account: WalletAccount; amount_cents: string }[];
  }>(
    `SELECT t.id, t.customer_id, t.kind, t.invoice_id, t.reason, t.created_at,
            (SELECT json_agg(json_build_object('lot_id', e.lot_id, 'account', e.account,
                                               'amount_cents', e.amount_cents::text)
                             ORDER BY e.id)
             FROM wallet_entries e
             WHERE e.tenant_id = t.tenant_id AND e.transaction_id = t.id) AS entries
     FROM wallet_transactions t
     WHERE t.tenant_id = $1 AND t.customer_id = $2 AND ($3::uuid IS NULL OR t.id < $3::uuid)
     ORDER BY t.id DESC
     LIMIT $4`,
    [tenantId, customerId, page.before, page.limit],
  );
  return rows.map((row) => {
    const entries = row.entries.map((e) => ({
      lotId: e.lot_id,
      account: e.account,
      amountCents: BigInt(e.amount_cents),
    }));
    return {
      id: row.id,
      customerId: row.customer_id,
      kind: row.kind,
      invoiceId: row.invoice_id,
      reason: row.reason,
      createdAt: row.created_at,
      walletCents: -entries
        .filter((e) => e.account === 'wallet')
        .reduce((sum, e) => sum + e.amountCents, 0n),
      entries,
    };
  });
}

export interface DueExpiry {
  tenantId: string;
  customerId: string;
  lotId: string;
}

/** BR-62 (system transaction): expired lots that still hold credit, across tenants. */
export async function dueWalletExpiries(tx: Tx, now: Date): Promise<DueExpiry[]> {
  const { rows } = await tx.query<{ tenant_id: string; customer_id: string; lot_id: string }>(
    'SELECT tenant_id, customer_id, lot_id FROM due_wallet_expiries($1)',
    [now],
  );
  return rows.map((row) => ({
    tenantId: row.tenant_id,
    customerId: row.customer_id,
    lotId: row.lot_id,
  }));
}
