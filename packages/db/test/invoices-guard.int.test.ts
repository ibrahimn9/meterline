import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { seedTenant } from './seed.ts';
import type { SeededTenant } from './seed.ts';
import { createTestDatabase, expectPgError } from './support.ts';
import type { TestDatabase } from './support.ts';

let t: TestDatabase;
let a: SeededTenant;

beforeAll(async () => {
  t = await createTestDatabase();
  a = await seedTenant(t.admin, 'ACME');
});
afterAll(async () => {
  await t.drop();
});

const asA = (sql: string, values: unknown[] = []) =>
  t.db.withTenantTx(a.tenantId, (tx) => tx.query(sql, values));

let period = 0;
/** A fresh finalized invoice in its own period, so tests do not depend on each other. */
async function finalizedInvoice(status = 'finalized'): Promise<string> {
  period += 1;
  const start = new Date(Date.UTC(2025, period, 1)).toISOString();
  const { rows } = await t.admin.query<{ id: string }>(
    `INSERT INTO invoices (tenant_id, customer_id, subscription_id, period_start, period_end,
                           subtotal_cents, total_cents, plan_version_id)
     VALUES ($1, $2, $3, $4::timestamptz, $4::timestamptz + interval '1 month', 500, 500, $5)
     RETURNING id`,
    [a.tenantId, a.customerId, a.subscriptionId, start, a.planVersionId],
  );
  const id = rows[0]?.id;
  if (id === undefined) throw new Error('invoice not created');
  await asA(
    `UPDATE invoices SET status = 'finalized', number = $2, finalized_at = now() WHERE id = $1`,
    [id, `ACME-2025-${String(period).padStart(6, '0')}`],
  );
  if (status !== 'finalized')
    await asA('UPDATE invoices SET status = $2 WHERE id = $1', [id, status]);
  return id;
}

describe('invoices_guard (LLD 1 §3.6, NFR-AUD-02)', () => {
  it('lets a draft change freely, including its finalization', async () => {
    await asA('UPDATE invoices SET total_cents = 1234, subtotal_cents = 1234 WHERE id = $1', [
      a.draftInvoiceId,
    ]);
    const { rows } = await t.admin.query('SELECT total_cents FROM invoices WHERE id = $1', [
      a.draftInvoiceId,
    ]);
    expect(rows).toEqual([{ total_cents: '1234' }]);
  });

  it.each([
    ['total_cents', 'total_cents = total_cents + 1'],
    ['subtotal_cents', 'subtotal_cents = subtotal_cents + 1'],
    ['number', "number = 'ACME-2025-999999'"],
    ['period_start', "period_start = period_start - interval '1 day'"],
    ['period_end', "period_end = period_end + interval '1 day'"],
  ])('blocks changing %s on an issued invoice', async (_column, assignment) => {
    const id = await finalizedInvoice();
    await expectPgError(
      asA(`UPDATE invoices SET ${assignment} WHERE id = $1`, [id]),
      '23514',
      /finalized and immutable/,
    );
  });

  it.each([
    ['finalized', 'paid'],
    ['finalized', 'payment_failed'],
    ['finalized', 'voided'],
    ['payment_failed', 'paid'],
    ['payment_failed', 'voided'],
  ])('allows %s → %s', async (from, to) => {
    const id = await finalizedInvoice(from);
    await asA('UPDATE invoices SET status = $2 WHERE id = $1', [id, to]);
    const { rows } = await t.admin.query('SELECT status FROM invoices WHERE id = $1', [id]);
    expect(rows).toEqual([{ status: to }]);
  });

  it.each([
    ['finalized', 'draft'],
    ['paid', 'voided'],
    ['paid', 'payment_failed'],
    ['voided', 'paid'],
    ['voided', 'finalized'],
  ])('rejects %s → %s', async (from, to) => {
    const id = await finalizedInvoice(from);
    await expect(asA('UPDATE invoices SET status = $2 WHERE id = $1', [id, to])).rejects.toThrow(
      /illegal invoice transition/,
    );
  });

  it('still allows lifecycle columns to change (credits, payment and void details)', async () => {
    const id = await finalizedInvoice();
    await asA(
      `UPDATE invoices SET credited_cents = 100, status = 'voided', voided_at = now(), void_reason = 'dup'
       WHERE id = $1`,
      [id],
    );
    const { rows } = await t.admin.query(
      'SELECT status, credited_cents FROM invoices WHERE id = $1',
      [id],
    );
    expect(rows).toEqual([{ status: 'voided', credited_cents: '100' }]);
  });

  it('accepts invoice lines only while the invoice is a draft', async () => {
    const line = (invoiceId: string, position: number) =>
      asA(
        `INSERT INTO invoice_lines (tenant_id, invoice_id, position, kind, description, amount_exact, amount_cents)
         VALUES ($1, $2, $3, 'base_fee', 'Base fee', '10', 1000)`,
        [a.tenantId, invoiceId, position],
      );
    await line(a.draftInvoiceId, 1);
    await expectPgError(line(a.finalizedInvoiceId, 2), '23514', /not a draft/);
  });
});

describe('append-only grants (LLD 1 §3, BR-20, NFR-AUD-02)', () => {
  it.each([
    ['DELETE FROM invoices'],
    ['DELETE FROM credit_notes'],
    ['UPDATE credit_notes SET reason = reason'],
    ['UPDATE invoice_lines SET description = description'],
    ['DELETE FROM invoice_lines'],
    ['UPDATE metric_versions SET version = version'],
    ['UPDATE plan_versions SET base_fee = base_fee'],
    ['DELETE FROM charges'],
    ['UPDATE usage_snapshots SET seq = seq'],
    ['UPDATE audit_log SET action = action'],
    ['DELETE FROM audit_log'],
    ['DELETE FROM event_registry'],
  ])('denies meterline_app: %s', async (sql) => {
    await expectPgError(asA(sql), '42501', /permission denied/);
  });
});
