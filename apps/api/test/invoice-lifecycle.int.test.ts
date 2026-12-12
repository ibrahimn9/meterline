import { randomUUID } from 'node:crypto';

import { enqueueJob } from '@meterline/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { startApi } from './support.ts';
import type { ApiHarness, Tenant } from './support.ts';

let api: ApiHarness;
let a: Tenant;
let b: Tenant;
let nextMonth = 0;

beforeAll(async () => {
  api = await startApi();
  a = await api.tenant('ACME');
  b = await api.tenant('GLOBEX');
});
afterAll(async () => {
  await api.close();
});

/** A finalized invoice of 10.00 for a fresh period, with its charge job queued (LLD 4 §4.2). */
async function finalized(status: 'finalized' | 'paid' | 'payment_failed' = 'finalized') {
  nextMonth += 1;
  const start = new Date(Date.UTC(2020, nextMonth, 1)).toISOString();
  const { rows } = await api.t.admin.query<{ id: string }>(
    `INSERT INTO invoices (tenant_id, customer_id, subscription_id, number, period_start,
                           period_end, subtotal_cents, total_cents, plan_version_id)
     VALUES ($1, $2, $3, $4, $5::timestamptz, $5::timestamptz + interval '1 month', 1000, 1000, $6)
     RETURNING id`,
    [
      a.tenantId,
      a.customerId,
      a.subscriptionId,
      `ACME-2020-${String(nextMonth).padStart(6, '0')}`,
      start,
      a.planVersionId,
    ],
  );
  const id = rows[0]?.id ?? '';
  await api.t.admin.query(
    `UPDATE invoices SET status = 'finalized', finalized_at = now() WHERE id = $1`,
    [id],
  );
  if (status !== 'finalized') {
    await api.t.admin.query(`UPDATE invoices SET status = $2::invoice_status WHERE id = $1`, [
      id,
      status,
    ]);
  }
  await api.t.db.withTenantTx(a.tenantId, (tx) =>
    enqueueJob(tx, {
      task: 'charge_invoice',
      payload: { tenantId: a.tenantId, invoiceId: id, attempt: 1 },
      jobKey: `charge:${id}`,
    }),
  );
  return id;
}

async function jobKeys(invoiceId: string): Promise<string[]> {
  const { rows } = await api.t.admin.query<{ key: string }>(
    `SELECT key FROM graphile_worker._private_jobs WHERE key LIKE '%' || $1 ORDER BY id`,
    [invoiceId],
  );
  return rows.map((r) => r.key);
}

/** The webhook messages written for an object (LLD 5 §B.1), oldest first. */
async function messageTypes(objectId: string): Promise<string[]> {
  const { rows } = await api.t.admin.query<{ type: string }>(
    `SELECT type FROM webhook_messages WHERE payload -> 'data' ->> 'id' = $1 ORDER BY id`,
    [objectId],
  );
  return rows.map((r) => r.type);
}

function post(url: string, body: unknown, token = a.adminKey, headers = {}) {
  return api.request('POST', url, { token, body, headers });
}

interface InvoiceBody {
  status: string;
  voided_at: string | null;
  void_reason: string | null;
  paid_at: string | null;
  credited_cents: number;
}

describe('POST /v1/invoices/{id}/void (FR-INV-09)', () => {
  it('voids an unpaid invoice, keeps its number and cancels its charge (BR-56)', async () => {
    const id = await finalized();
    const res = await post(`/v1/invoices/${id}/void`, { reason: 'Wrong customer' });
    expect(res.statusCode).toBe(200);
    expect(res.json<InvoiceBody>()).toMatchObject({
      status: 'voided',
      number: expect.stringMatching(/^ACME-2020-/) as unknown,
      void_reason: 'Wrong customer',
    });
    expect(res.json<InvoiceBody>().voided_at).not.toBeNull();
    expect(await jobKeys(id)).toEqual([]);
    expect(await messageTypes(id)).toEqual(['invoice.voided']);
    const audit = await api.t.admin.query(
      `SELECT action, before, after FROM audit_log WHERE target_id = $1`,
      [id],
    );
    expect(audit.rows).toEqual([
      {
        action: 'invoice.voided',
        before: { status: 'finalized' },
        after: { status: 'voided', reason: 'Wrong customer' },
      },
    ]);
  });

  it('refuses paid, voided and draft invoices', async () => {
    const paid = await finalized('paid');
    const voided = await finalized();
    await post(`/v1/invoices/${voided}/void`, { reason: 'dup' });
    for (const id of [paid, voided, a.draftInvoiceId]) {
      const res = await post(`/v1/invoices/${id}/void`, { reason: 'again' });
      expect(res.statusCode, id).toBe(409);
      expect(res.json<{ code: string }>().code).toBe('invoice_not_voidable');
    }
  });

  it('needs a reason', async () => {
    const id = await finalized();
    expect((await post(`/v1/invoices/${id}/void`, {})).statusCode).toBe(400);
    expect((await post(`/v1/invoices/${id}/void`, { reason: '  ' })).statusCode).toBe(400);
  });

  it('replays the response for the same Idempotency-Key', async () => {
    const id = await finalized();
    const key = { 'idempotency-key': randomUUID() };
    const first = await post(`/v1/invoices/${id}/void`, { reason: 'x' }, a.adminKey, key);
    const again = await post(`/v1/invoices/${id}/void`, { reason: 'x' }, a.adminKey, key);
    expect(again.statusCode).toBe(200);
    expect(again.body).toBe(first.body);
  });
});

describe('POST /v1/invoices/{id}/mark-paid (FR-PAY-05)', () => {
  it('marks an unpaid invoice paid and cancels its charge', async () => {
    const id = await finalized('payment_failed');
    const res = await post(`/v1/invoices/${id}/mark-paid`, { note: 'Bank transfer' });
    expect(res.statusCode).toBe(200);
    expect(res.json<InvoiceBody>().status).toBe('paid');
    expect(res.json<InvoiceBody>().paid_at).not.toBeNull();
    expect(await jobKeys(id)).toEqual([]);
    expect(await messageTypes(id)).toEqual(['invoice.paid']);
  });

  it('records the manual payment after the Stripe attempts, listed by GET payments', async () => {
    const id = await finalized('payment_failed');
    await api.t.admin.query(
      `INSERT INTO payment_attempts (tenant_id, invoice_id, attempt_no, status, failure_code,
                                     stripe_payment_intent_id)
       VALUES ($1, $2, 1, 'failed', 'card_declined', 'pi_test_declined')`,
      [a.tenantId, id],
    );
    expect(
      (await post(`/v1/invoices/${id}/mark-paid`, { note: 'Bank transfer 2026-12-14' })).statusCode,
    ).toBe(200);
    const res = await api.request('GET', `/v1/invoices/${id}/payments`, { token: a.adminKey });
    expect(res.statusCode).toBe(200);
    const body = res.json<{ data: Record<string, unknown>[]; next_cursor: null }>();
    expect(body.next_cursor).toBeNull();
    expect(body.data.map((p) => [p.attempt, p.status, p.failure_code, p.manual, p.note])).toEqual([
      [1, 'failed', 'card_declined', false, null],
      [2, 'succeeded', null, true, 'Bank transfer 2026-12-14'],
    ]);
    expect(body.data[0]).toMatchObject({
      object: 'payment_attempt',
      invoice_id: id,
      stripe_payment_intent_id: 'pi_test_declined',
    });
  });

  it('lists no payments for a new invoice and 404s for an unknown one', async () => {
    const id = await finalized();
    const res = await api.request('GET', `/v1/invoices/${id}/payments`, { token: a.adminKey });
    expect(res.json<{ data: unknown[] }>().data).toEqual([]);
    for (const unknown of [randomUUID(), 'not-a-uuid']) {
      const missing = await api.request('GET', `/v1/invoices/${unknown}/payments`, {
        token: a.adminKey,
      });
      expect(missing.statusCode).toBe(404);
    }
  });

  it('refuses an invoice that is already paid or voided', async () => {
    const paid = await finalized('paid');
    const voided = await finalized();
    await post(`/v1/invoices/${voided}/void`, { reason: 'dup' });
    for (const id of [paid, voided]) {
      const res = await post(`/v1/invoices/${id}/mark-paid`, { note: 'x' });
      expect(res.statusCode, id).toBe(409);
      expect(res.json<{ code: string }>().code).toBe('invoice_not_payable');
    }
  });
});

describe('POST /v1/invoices/{id}/credit-notes (FR-INV-08)', () => {
  interface NoteBody {
    id: string;
    number: string;
    invoice_id: string;
    amount_cents: number;
    amount: string;
  }

  it('issues partial credit notes up to the total, numbered in their own scope (BR-55)', async () => {
    const id = await finalized('paid');
    const first = await post(`/v1/invoices/${id}/credit-notes`, {
      amount_cents: 300,
      reason: 'Outage',
    });
    expect(first.statusCode).toBe(201);
    const note = first.json<NoteBody>();
    expect(note).toMatchObject({ invoice_id: id, amount_cents: 300, amount: '3.00' });
    const match = /^ACME-CN-(\d{4})-(\d{6})$/.exec(note.number);
    expect(match).not.toBeNull();

    const second = await post(`/v1/invoices/${id}/credit-notes`, {
      amount_cents: 700,
      reason: 'Goodwill',
    });
    expect(second.statusCode).toBe(201);
    const [, year, seq] = match ?? [];
    expect(second.json<NoteBody>().number).toBe(
      `ACME-CN-${year ?? ''}-${String(Number(seq) + 1).padStart(6, '0')}`,
    );

    const read = await api.request('GET', `/v1/invoices/${id}`, { token: a.adminKey });
    expect(read.json<InvoiceBody>().credited_cents).toBe(1000);
    const over = await post(`/v1/invoices/${id}/credit-notes`, { amount_cents: 1, reason: 'x' });
    expect(over.statusCode).toBe(422);
    expect(over.json<{ code: string; errors: unknown[] }>()).toMatchObject({
      code: 'credit_exceeds_invoice',
      errors: [{ pointer: '/amount_cents' }],
    });
    expect(await messageTypes(note.id)).toEqual(['credit_note.created']);
  });

  it('refuses draft and voided invoices', async () => {
    const voided = await finalized();
    await post(`/v1/invoices/${voided}/void`, { reason: 'dup' });
    for (const id of [a.draftInvoiceId, voided]) {
      const res = await post(`/v1/invoices/${id}/credit-notes`, { amount_cents: 1, reason: 'x' });
      expect(res.statusCode, id).toBe(409);
      expect(res.json<{ code: string }>().code).toBe('invoice_not_creditable');
    }
  });

  it('refuses a non-integer or non-positive amount', async () => {
    const id = await finalized();
    for (const amount_cents of [0, -5, 1.5, '100']) {
      const res = await post(`/v1/invoices/${id}/credit-notes`, { amount_cents, reason: 'x' });
      expect(res.statusCode, String(amount_cents)).toBe(400);
    }
  });
});

describe('cross-tenant isolation (FR-TEN-07)', () => {
  it('answers 404 to every lifecycle call on another tenant’s invoice', async () => {
    const id = await finalized();
    const calls: [string, unknown][] = [
      ['void', { reason: 'x' }],
      ['mark-paid', { note: 'x' }],
      ['credit-notes', { amount_cents: 1, reason: 'x' }],
    ];
    for (const [action, body] of calls) {
      const res = await post(`/v1/invoices/${id}/${action}`, body, b.adminKey);
      expect(res.statusCode, action).toBe(404);
    }
    const payments = await api.request('GET', `/v1/invoices/${id}/payments`, {
      token: b.adminKey,
    });
    expect(payments.statusCode).toBe(404);
    const unchanged = await api.request('GET', `/v1/invoices/${id}`, { token: a.adminKey });
    expect(unchanged.json<InvoiceBody>()).toMatchObject({ status: 'finalized', credited_cents: 0 });
  });
});
