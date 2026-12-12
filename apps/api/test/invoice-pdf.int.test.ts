import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { startApi } from './support.ts';
import type { ApiHarness, Tenant } from './support.ts';

let api: ApiHarness;
let a: Tenant;
let b: Tenant;
let nextMonth = 0;

beforeAll(async () => {
  api = await startApi();
  a = await api.tenant('PDFA');
  b = await api.tenant('PDFB');
  await api.t.admin.query(`UPDATE customers SET name = $2, email = $3 WHERE id = $1`, [
    a.customerId,
    'Müller (GmbH) 漢',
    'billing@mueller.example',
  ]);
});
afterAll(async () => {
  await api.close();
});

/** A draft with two lines; `finalize` numbers it as period close would (BR-54). */
async function invoice(finalize: boolean): Promise<{ id: string; number: string }> {
  nextMonth += 1;
  const number = `PDFA-2021-${String(nextMonth).padStart(6, '0')}`;
  const { rows } = await api.t.admin.query<{ id: string }>(
    `INSERT INTO invoices (tenant_id, customer_id, subscription_id, period_start, period_end,
                           subtotal_cents, total_cents, plan_version_id)
     VALUES ($1, $2, $3, $4::timestamptz, $4::timestamptz + interval '1 month', 17245, 17245, $5)
     RETURNING id`,
    [
      a.tenantId,
      a.customerId,
      a.subscriptionId,
      new Date(Date.UTC(2021, nextMonth, 1)).toISOString(),
      a.planVersionId,
    ],
  );
  const id = rows[0]?.id ?? '';
  await api.t.admin.query(
    `INSERT INTO invoice_lines (tenant_id, invoice_id, position, kind, description, quantity,
                                billable_quantity, amount_exact, amount_cents)
     VALUES ($1, $2, 1, 'base_fee', 'Pro plan – base fee', NULL, NULL, 49, 4900),
            ($1, $2, 2, 'usage', 'LLM tokens (large)', 21450000, 21450000, 123.45, 12345)`,
    [a.tenantId, id],
  );
  if (finalize) {
    await api.t.admin.query(
      `UPDATE invoices SET status = 'finalized', number = $2, finalized_at = now() WHERE id = $1`,
      [id, number],
    );
  }
  return { id, number };
}

const pdfOf = (id: string, token = a.adminKey) =>
  api.request('GET', `/v1/invoices/${id}/pdf`, { token });

describe('GET /v1/invoices/{id}/pdf (FR-INV-10)', () => {
  it('downloads a finalized invoice as a PDF named after its number', async () => {
    const { id, number } = await invoice(true);
    const res = await pdfOf(id);
    expect(res.statusCode, res.body).toBe(200);
    expect(res.headers['content-type']).toBe('application/pdf');
    expect(res.headers['content-disposition']).toBe(`attachment; filename="${number}.pdf"`);
    expect(res.headers['cache-control']).toBe('private, no-store');
    const bytes = res.rawPayload;
    expect(Number(res.headers['content-length'])).toBe(bytes.length);
    const text = bytes.toString('latin1');
    expect(text.startsWith('%PDF-1.4')).toBe(true);
    expect(text.endsWith('%%EOF\n')).toBe(true);
    for (const expected of [
      `(${number})`,
      '(Open)',
      '(M\xfcller \\(GmbH\\) ?)',
      '(billing@mueller.example)',
      '(Pro plan \x96 base fee)',
      '(21,450,000)',
      '(\x80123.45)',
      '(\x80172.45)',
    ]) {
      expect(text).toContain(expected);
    }
  });

  it('shows the current status after a void', async () => {
    const { id } = await invoice(true);
    const voided = await api.request('POST', `/v1/invoices/${id}/void`, {
      token: a.adminKey,
      body: { reason: 'Issued twice' },
    });
    expect(voided.statusCode, voided.body).toBe(200);
    const text = (await pdfOf(id)).rawPayload.toString('latin1');
    expect(text).toContain('(Void)');
    expect(text).toContain('(Void: Issued twice)');
  });

  it('refuses a draft with 409 invoice_not_finalized', async () => {
    const { id } = await invoice(false);
    const res = await pdfOf(id);
    expect(res.statusCode).toBe(409);
    expect(res.json<{ code: string }>().code).toBe('invoice_not_finalized');
  });

  it("answers 404 for another tenant's invoice and for an unknown id", async () => {
    const { id } = await invoice(true);
    expect((await pdfOf(id, b.adminKey)).statusCode).toBe(404);
    expect((await pdfOf('not-a-uuid')).statusCode).toBe(404);
    expect((await pdfOf('0193b2c4-0000-7000-8000-000000000000')).statusCode).toBe(404);
  });
});
