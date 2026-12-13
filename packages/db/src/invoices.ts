/**
 * Invoices as the API reads and changes them (LLD 1 §3.6, LLD 6 §2 "Invoices and payments").
 * The close job writes them (./billing.ts); after finalization only lifecycle columns change,
 * enforced by the invoices_guard trigger (BR-52).
 */
import type { Tx } from './tx.ts';

export type InvoiceStatus = 'draft' | 'finalized' | 'payment_failed' | 'paid' | 'voided';

export interface InvoiceRecord {
  id: string;
  number: string | null;
  status: InvoiceStatus;
  customerId: string;
  customerExternalId: string;
  customerName: string | null;
  subscriptionId: string;
  planVersionId: string;
  periodStart: Date;
  periodEnd: Date;
  currency: string;
  subtotalCents: bigint;
  totalCents: bigint;
  creditedCents: bigint;
  finalizedAt: Date | null;
  paidAt: Date | null;
  voidedAt: Date | null;
  voidReason: string | null;
  createdAt: Date;
}

interface InvoiceRow {
  id: string;
  number: string | null;
  status: InvoiceStatus;
  customer_id: string;
  external_id: string;
  name: string | null;
  subscription_id: string;
  plan_version_id: string;
  period_start: Date;
  period_end: Date;
  currency: string;
  subtotal_cents: string;
  total_cents: string;
  credited_cents: string;
  finalized_at: Date | null;
  paid_at: Date | null;
  voided_at: Date | null;
  void_reason: string | null;
  created_at: Date;
}

const SELECT = `
  SELECT i.id, i.number, i.status, i.customer_id, c.external_id, c.name, i.subscription_id,
         i.plan_version_id, i.period_start, i.period_end, i.currency, i.subtotal_cents,
         i.total_cents, i.credited_cents, i.finalized_at, i.paid_at, i.voided_at, i.void_reason,
         i.created_at
  FROM invoices i JOIN customers c ON c.tenant_id = i.tenant_id AND c.id = i.customer_id`;

function invoice(row: InvoiceRow): InvoiceRecord {
  return {
    id: row.id,
    number: row.number,
    status: row.status,
    customerId: row.customer_id,
    customerExternalId: row.external_id,
    customerName: row.name,
    subscriptionId: row.subscription_id,
    planVersionId: row.plan_version_id,
    periodStart: row.period_start,
    periodEnd: row.period_end,
    currency: row.currency.trim(),
    subtotalCents: BigInt(row.subtotal_cents),
    totalCents: BigInt(row.total_cents),
    creditedCents: BigInt(row.credited_cents),
    finalizedAt: row.finalized_at,
    paidAt: row.paid_at,
    voidedAt: row.voided_at,
    voidReason: row.void_reason,
    createdAt: row.created_at,
  };
}

/** Locks only the invoice row (FOR UPDATE OF i) when asked. */
export async function getInvoice(
  tx: Tx,
  tenantId: string,
  id: string,
  options: { forUpdate?: boolean } = {},
): Promise<InvoiceRecord | null> {
  const { rows } = await tx.query<InvoiceRow>(
    `${SELECT} WHERE i.tenant_id = $1 AND i.id = $2::uuid
     ${options.forUpdate === true ? 'FOR UPDATE OF i' : ''}`,
    [tenantId, id],
  );
  const row = rows[0];
  return row ? invoice(row) : null;
}

export interface InvoiceFilter {
  status: InvoiceStatus | null;
  customerId: string | null;
  /** period_start ≥ from and < to. */
  from: Date | null;
  to: Date | null;
}

/** Newest first (ids are UUIDv7); one row more than `limit` tells there is a next page. */
export async function listInvoices(
  tx: Tx,
  tenantId: string,
  filter: InvoiceFilter,
  page: { after: string | null; limit: number },
): Promise<{ invoices: InvoiceRecord[]; hasMore: boolean }> {
  const { rows } = await tx.query<InvoiceRow>(
    `${SELECT}
     WHERE i.tenant_id = $1
       AND ($2::invoice_status IS NULL OR i.status = $2)
       AND ($3::uuid IS NULL OR i.customer_id = $3)
       AND ($4::timestamptz IS NULL OR i.period_start >= $4)
       AND ($5::timestamptz IS NULL OR i.period_start < $5)
       AND ($6::uuid IS NULL OR i.id < $6)
     ORDER BY i.id DESC LIMIT $7`,
    [
      tenantId,
      filter.status,
      filter.customerId,
      filter.from,
      filter.to,
      page.after,
      page.limit + 1,
    ],
  );
  const hasMore = rows.length > page.limit;
  return { invoices: rows.slice(0, page.limit).map(invoice), hasMore };
}

export interface InvoiceLineRecord {
  id: string;
  position: number;
  kind: 'base_fee' | 'usage' | 'adjustment' | 'wallet_credit';
  description: string;
  chargeId: string | null;
  metricVersionId: string | null;
  metricVersion: number | null;
  /** numeric(38,12) as PostgreSQL prints it; null where the kind has none. */
  quantity: string | null;
  freeUnits: string | null;
  billableQuantity: string | null;
  amountExact: string;
  amountCents: bigint;
  breakdown: unknown;
  adjustsPeriodStart: Date | null;
  adjustsInvoiceId: string | null;
}

/** The lines of an invoice in position order (FR-INV-02). */
export async function invoiceLines(
  tx: Tx,
  tenantId: string,
  invoiceId: string,
): Promise<InvoiceLineRecord[]> {
  const { rows } = await tx.query<{
    id: string;
    position: number;
    kind: InvoiceLineRecord['kind'];
    description: string;
    charge_id: string | null;
    metric_version_id: string | null;
    metric_version: number | null;
    quantity: string | null;
    free_units: string | null;
    billable_quantity: string | null;
    amount_exact: string;
    amount_cents: string;
    breakdown: unknown;
    adjusts_period_start: Date | null;
    adjusts_invoice_id: string | null;
  }>(
    `SELECT l.id, l.position, l.kind, l.description, l.charge_id, l.metric_version_id,
            mv.version AS metric_version, l.quantity, l.free_units, l.billable_quantity,
            l.amount_exact, l.amount_cents, l.breakdown, l.adjusts_period_start,
            l.adjusts_invoice_id
     FROM invoice_lines l
     LEFT JOIN metric_versions mv ON mv.tenant_id = l.tenant_id AND mv.id = l.metric_version_id
     WHERE l.tenant_id = $1 AND l.invoice_id = $2
     ORDER BY l.position`,
    [tenantId, invoiceId],
  );
  return rows.map((row) => ({
    id: row.id,
    position: row.position,
    kind: row.kind,
    description: row.description,
    chargeId: row.charge_id,
    metricVersionId: row.metric_version_id,
    metricVersion: row.metric_version,
    quantity: row.quantity,
    freeUnits: row.free_units,
    billableQuantity: row.billable_quantity,
    amountExact: row.amount_exact,
    amountCents: BigInt(row.amount_cents),
    breakdown: row.breakdown,
    adjustsPeriodStart: row.adjusts_period_start,
    adjustsInvoiceId: row.adjusts_invoice_id,
  }));
}

/** FR-INV-09, BR-56: the number stays; only finalized or payment_failed invoices reach here. */
export async function voidInvoice(
  tx: Tx,
  tenantId: string,
  id: string,
  { reason, at }: { reason: string; at: Date },
): Promise<void> {
  await tx.query(
    `UPDATE invoices SET status = 'voided', voided_at = $3, void_reason = $4
     WHERE tenant_id = $1 AND id = $2`,
    [tenantId, id, at, reason],
  );
}

/** FR-PAY-05 and the payment flow: paid, with the instant it was paid. */
export async function markInvoicePaid(
  tx: Tx,
  tenantId: string,
  id: string,
  at: Date,
): Promise<void> {
  await tx.query(
    `UPDATE invoices SET status = 'paid', paid_at = $3 WHERE tenant_id = $1 AND id = $2`,
    [tenantId, id, at],
  );
}

export interface CreditNoteRecord {
  id: string;
  invoiceId: string;
  number: string;
  amountCents: bigint;
  reason: string;
  createdAt: Date;
}

/**
 * FR-INV-08: inserts the credit note and adds it to the invoice's credited amount. The caller
 * holds the invoice lock and has checked BR-55; the CHECK on credited_cents is the last guard.
 */
export async function createCreditNote(
  tx: Tx,
  tenantId: string,
  note: { invoiceId: string; number: string; amountCents: bigint; reason: string },
): Promise<CreditNoteRecord> {
  const { rows } = await tx.query<{ id: string; created_at: Date }>(
    `INSERT INTO credit_notes (tenant_id, invoice_id, number, amount_cents, reason)
     VALUES ($1, $2, $3, $4, $5) RETURNING id, created_at`,
    [tenantId, note.invoiceId, note.number, note.amountCents.toString(), note.reason],
  );
  const row = rows[0];
  if (!row) throw new Error('credit note insert returned no row');
  await tx.query(
    `UPDATE invoices SET credited_cents = credited_cents + $3 WHERE tenant_id = $1 AND id = $2`,
    [tenantId, note.invoiceId, note.amountCents.toString()],
  );
  return { ...note, id: row.id, createdAt: row.created_at };
}

export interface BilledTotals {
  invoiceCount: number;
  billedCents: bigint;
}

export interface InvoiceSummary {
  current: BilledTotals;
  previous: BilledTotals;
  byPlan: (BilledTotals & { planCode: string; planName: string })[];
  failed: { invoiceCount: number; atRiskCents: bigint };
}

/**
 * The overview's figures (FR-UI-06 screen S1): invoices issued in [from, to) and in the window of
 * the same length just before, billed per plan, and every unpaid failed invoice. Issued means
 * finalized, payment_failed or paid; drafts and voided invoices are not billed. At risk is what
 * the failed invoices still ask for after their credit notes.
 */
export async function invoiceSummary(
  tx: Tx,
  tenantId: string,
  from: Date,
  to: Date,
): Promise<InvoiceSummary> {
  const previousFrom = new Date(from.getTime() - (to.getTime() - from.getTime()));
  const { rows: windows } = await tx.query<{ current: boolean; n: string; billed: string }>(
    `SELECT finalized_at >= $2 AS current, count(*)::text AS n,
            coalesce(sum(total_cents), 0)::text AS billed
       FROM invoices
      WHERE tenant_id = $1 AND status IN ('finalized', 'payment_failed', 'paid')
        AND finalized_at >= $4 AND finalized_at < $3
      GROUP BY 1`,
    [tenantId, from, to, previousFrom],
  );
  const totals = (current: boolean): BilledTotals => {
    const row = windows.find((w) => w.current === current);
    return { invoiceCount: Number(row?.n ?? 0), billedCents: BigInt(row?.billed ?? '0') };
  };
  const { rows: plans } = await tx.query<{
    code: string;
    name: string;
    n: string;
    billed: string;
  }>(
    `SELECT p.code, p.name, count(*)::text AS n, sum(i.total_cents)::text AS billed
       FROM invoices i
       JOIN plan_versions pv ON pv.tenant_id = i.tenant_id AND pv.id = i.plan_version_id
       JOIN plans p ON p.tenant_id = pv.tenant_id AND p.id = pv.plan_id
      WHERE i.tenant_id = $1 AND i.status IN ('finalized', 'payment_failed', 'paid')
        AND i.finalized_at >= $2 AND i.finalized_at < $3
      GROUP BY p.code, p.name
      ORDER BY sum(i.total_cents) DESC, p.code`,
    [tenantId, from, to],
  );
  const { rows: failed } = await tx.query<{ n: string; at_risk: string }>(
    `SELECT count(*)::text AS n,
            coalesce(sum(greatest(total_cents - credited_cents, 0)), 0)::text AS at_risk
       FROM invoices WHERE tenant_id = $1 AND status = 'payment_failed'`,
    [tenantId],
  );
  return {
    current: totals(true),
    previous: totals(false),
    byPlan: plans.map((p) => ({
      planCode: p.code,
      planName: p.name,
      invoiceCount: Number(p.n),
      billedCents: BigInt(p.billed),
    })),
    failed: {
      invoiceCount: Number(failed[0]?.n ?? 0),
      atRiskCents: BigInt(failed[0]?.at_risk ?? '0'),
    },
  };
}
