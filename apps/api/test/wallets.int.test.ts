import { insertConsumption, lockWallet, walletLots } from '@meterline/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { startApi } from './support.ts';
import type { ApiHarness, Tenant } from './support.ts';

let api: ApiHarness;
let a: Tenant;
let b: Tenant;

// The seed gives each customer one granted and already expired lot: a wallet holding 0.
beforeAll(async () => {
  api = await startApi();
  a = await api.tenant('ACME');
  b = await api.tenant('GLOBEX');
});
afterAll(async () => {
  await api.close();
});

const BASE = '/v1/customers/ext:cust-1/wallet';

interface Wallet {
  balance_cents: number;
  balance: string;
  lots: { id: string; remaining_cents: number; expires_at: string | null }[];
}

interface Transaction {
  id: string;
  kind: string;
  amount_cents: number;
  invoice_id: string | null;
  entries: { lot_id: string; account: string; amount_cents: number }[];
}

function topUp(body: unknown, tenant: Tenant = a, path = `${BASE}/top-ups`) {
  return api.request('POST', path, { token: tenant.adminKey, body });
}

async function wallet(tenant: Tenant = a): Promise<Wallet> {
  const res = await api.request('GET', BASE, { token: tenant.adminKey });
  expect(res.statusCode).toBe(200);
  return res.json<Wallet>();
}

async function transactions(
  query = '',
): Promise<{ data: Transaction[]; next_cursor: string | null }> {
  const res = await api.request('GET', `${BASE}/transactions${query}`, { token: a.adminKey });
  expect(res.statusCode).toBe(200);
  return res.json();
}

describe('prepaid credit wallet API (ADR-028, FR-WAL-01)', () => {
  it('grants credits as a lot and shows the balance derived from the ledger', async () => {
    expect(await wallet()).toMatchObject({ balance_cents: 0, balance: '0.00', lots: [] });
    const res = await topUp({ amount_cents: 2500, reason: 'Launch promotion' });
    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({
      object: 'wallet_transaction',
      kind: 'top_up',
      customer: { id: a.customerId, external_id: 'cust-1' },
      amount_cents: 2500,
      amount: '25.00',
      reason: 'Launch promotion',
      lot: { granted_cents: 2500, remaining_cents: 2500, expires_at: null },
      balance_cents: 2500,
    });
    const expiring = await topUp({
      amount_cents: 1000,
      reason: 'Goodwill',
      expires_at: '2099-01-01T00:00:00+01:00',
    });
    expect(expiring.json<{ lot: { expires_at: string } }>().lot.expires_at).toBe(
      '2098-12-31T23:00:00.000Z',
    );
    const now = await wallet();
    expect(now).toMatchObject({ balance_cents: 3500, balance: '35.00' });
    expect(now.lots.map((l) => l.remaining_cents)).toEqual([2500, 1000]);
  });

  it('lists the ledger newest first, every transaction balanced (BR-60)', async () => {
    const first = await transactions('?limit=3');
    expect(first.data.map((t) => [t.kind, t.amount_cents])).toEqual([
      ['top_up', 1000],
      ['top_up', 2500],
      ['expiry', -1000],
    ]);
    for (const t of first.data) {
      expect(
        t.entries.reduce((sum, e) => sum + e.amount_cents, 0),
        t.id,
      ).toBe(0);
    }
    expect(first.next_cursor).not.toBeNull();
    const rest = await transactions(`?limit=3&cursor=${first.next_cursor ?? ''}`);
    expect(rest).toMatchObject({
      data: [{ kind: 'top_up', amount_cents: 1000 }],
      next_cursor: null,
    });
  });

  it('rejects bad grants', async () => {
    for (const body of [
      { amount_cents: 0, reason: 'x' },
      { amount_cents: -5, reason: 'x' },
      { amount_cents: 1.5, reason: 'x' },
      { amount_cents: '100', reason: 'x' },
      { amount_cents: 100 },
      { amount_cents: 100, reason: '  ' },
      { amount_cents: 1_000_000_001, reason: 'x' },
      { amount_cents: 100, reason: 'x', expires_at: '2020-01-01T00:00:00Z' },
      { amount_cents: 100, reason: 'x', expires_at: 'tomorrow' },
    ]) {
      expect((await topUp(body)).statusCode, JSON.stringify(body)).toBe(400);
    }
    expect((await wallet()).balance_cents).toBe(3500);
  });

  it('audits grants and refuses them for an archived customer', async () => {
    const audit = await api.request(
      'GET',
      `/v1/audit-log?target_type=customer&target_id=${a.customerId}`,
      { token: a.adminKey },
    );
    const actions = audit.json<{ data: { action: string }[] }>().data.map((e) => e.action);
    expect(actions.filter((x) => x === 'wallet.topped_up')).toHaveLength(2);

    await api.t.admin.query(`UPDATE customers SET status = 'archived' WHERE id = $1`, [
      b.customerId,
    ]);
    const res = await topUp({ amount_cents: 100, reason: 'x' }, b);
    expect(res.statusCode).toBe(409);
    expect(res.json<{ code: string }>().code).toBe('customer_archived');
    await api.t.admin.query(`UPDATE customers SET status = 'active' WHERE id = $1`, [b.customerId]);
  });

  it('returns an invoice’s credits to their lots when it is voided', async () => {
    await api.t.db.withTenantTx(a.tenantId, async (tx) => {
      await lockWallet(tx, a.customerId);
      const lots = (await walletLots(tx, a.tenantId, a.customerId)).filter(
        (lot) => lot.remainingCents > 0n,
      );
      await insertConsumption(tx, a.tenantId, {
        customerId: a.customerId,
        invoiceId: a.finalizedInvoiceId,
        draws: [
          { lotId: lots[0]?.id ?? '', cents: 2500n },
          { lotId: lots[1]?.id ?? '', cents: 300n },
        ],
        at: new Date(),
      });
    });
    expect((await wallet()).balance_cents).toBe(700);
    const voided = await api.request('POST', `/v1/invoices/${a.finalizedInvoiceId}/void`, {
      token: a.adminKey,
      body: { reason: 'Billed in error' },
    });
    expect(voided.statusCode).toBe(200);
    expect(await wallet()).toMatchObject({ balance_cents: 3500 });
    const [reversal] = (await transactions('?limit=1')).data;
    expect(reversal).toMatchObject({
      kind: 'reversal',
      amount_cents: 2800,
      invoice_id: a.finalizedInvoiceId,
    });
    const audit = await api.request(
      'GET',
      `/v1/audit-log?target_type=invoice&target_id=${a.finalizedInvoiceId}`,
      { token: a.adminKey },
    );
    expect(audit.json<{ data: { after: unknown }[] }>().data[0]?.after).toMatchObject({
      status: 'voided',
      wallet_credit_returned_cents: '2800',
    });
  });

  it('shows in the upcoming invoice what the wallet would pay now (LLD 4 §7)', async () => {
    const res = await api.request('GET', '/v1/customers/ext:cust-1/upcoming-invoice', {
      token: a.adminKey,
    });
    expect(res.statusCode).toBe(200);
    const body = res.json<{
      total_cents: number;
      lines: { kind: string; amount_cents: number; description: string }[];
    }>();
    // The seed plan's base fee is 10.00 and the period has no usage: the wallet covers it all.
    expect(body.total_cents).toBe(0);
    expect(body.lines.at(-1)).toMatchObject({
      kind: 'wallet_credit',
      description: 'Prepaid credits applied',
      amount_cents: -1000,
    });
  });

  it("never reaches another tenant's wallet (FR-TEN-07)", async () => {
    const theirs = `/v1/customers/${b.customerId}/wallet`;
    expect((await api.request('GET', theirs, { token: a.adminKey })).statusCode).toBe(404);
    expect(
      (await api.request('GET', `${theirs}/transactions`, { token: a.adminKey })).statusCode,
    ).toBe(404);
    expect(
      (await topUp({ amount_cents: 100, reason: 'x' }, a, `${theirs}/top-ups`)).statusCode,
    ).toBe(404);
    expect((await wallet(b)).balance_cents).toBe(0);
  });
});
