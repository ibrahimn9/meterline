/**
 * Period-close persistence (LLD 4 §4.2, §5, §6; LLD 1 §3.6). The reads run before the close
 * transaction; the writes run inside it, after {@link lockPeriodClose}.
 */
import type { MetricAggregation, MetricFilterRecord } from './metrics.ts';
import type { ChargeModel } from './plans.ts';
import type { Tx } from './tx.ts';

export interface BillingCharge {
  id: string;
  position: number;
  metricVersionId: string;
  metricVersion: number;
  metricCode: string;
  metricName: string;
  aggregation: MetricAggregation;
  property: string | null;
  filters: MetricFilterRecord[];
  model: ChargeModel;
  /** As stored; decode with the domain codec. */
  config: unknown;
  /** numeric(38,12) as PostgreSQL prints it. */
  freeUnits: string;
}

export interface BillingPlan {
  planVersionId: string;
  planName: string;
  currency: string;
  /** numeric(30,12) as PostgreSQL prints it. */
  baseFee: string;
  /** In position order. */
  charges: BillingCharge[];
}

/** A plan version with everything pricing needs: charges, their configs and metric definitions. */
export async function loadBillingPlan(
  tx: Tx,
  tenantId: string,
  planVersionId: string,
): Promise<BillingPlan | null> {
  const { rows: plans } = await tx.query<{ name: string; currency: string; base_fee: string }>(
    `SELECT p.name, p.currency, pv.base_fee
     FROM plan_versions pv JOIN plans p ON p.tenant_id = pv.tenant_id AND p.id = pv.plan_id
     WHERE pv.tenant_id = $1 AND pv.id = $2`,
    [tenantId, planVersionId],
  );
  const plan = plans[0];
  if (!plan) return null;
  const { rows } = await tx.query<{
    id: string;
    position: number;
    metric_version_id: string;
    metric_version: number;
    code: string;
    name: string;
    aggregation: MetricAggregation;
    property: string | null;
    filters: MetricFilterRecord[];
    model: ChargeModel;
    config: unknown;
    free_units: string;
  }>(
    `SELECT c.id, c.position, c.metric_version_id, mv.version AS metric_version, m.code, m.name,
            mv.aggregation, mv.property,
            mv.filters, c.model, c.config, c.free_units
     FROM charges c
     JOIN metric_versions mv ON mv.tenant_id = c.tenant_id AND mv.id = c.metric_version_id
     JOIN metrics m ON m.tenant_id = mv.tenant_id AND m.id = mv.metric_id
     WHERE c.tenant_id = $1 AND c.plan_version_id = $2
     ORDER BY c.position`,
    [tenantId, planVersionId],
  );
  return {
    planVersionId,
    planName: plan.name,
    currency: plan.currency.trim(),
    baseFee: plan.base_fee,
    charges: rows.map((row) => ({
      id: row.id,
      position: row.position,
      metricVersionId: row.metric_version_id,
      metricVersion: row.metric_version,
      metricCode: row.code,
      metricName: row.name,
      aggregation: row.aggregation,
      property: row.property,
      filters: row.filters,
      model: row.model,
      config: row.config,
      freeUnits: row.free_units,
    })),
  };
}

export interface PeriodInvoice {
  id: string;
  number: string | null;
  status: string;
  periodStart: Date;
  periodEnd: Date;
  planVersionId: string;
}

const INVOICE_COLUMNS = 'id, number, status, period_start, period_end, plan_version_id';

interface InvoiceRow {
  id: string;
  number: string | null;
  status: string;
  period_start: Date;
  period_end: Date;
  plan_version_id: string;
}

function periodInvoice(row: InvoiceRow): PeriodInvoice {
  return {
    id: row.id,
    number: row.number,
    status: row.status,
    periodStart: row.period_start,
    periodEnd: row.period_end,
    planVersionId: row.plan_version_id,
  };
}

/** The invoice of (subscription, period start), if the period was closed (BR-51). */
export async function findPeriodInvoice(
  tx: Tx,
  tenantId: string,
  subscriptionId: string,
  periodStart: Date,
): Promise<PeriodInvoice | null> {
  const { rows } = await tx.query<InvoiceRow>(
    `SELECT ${INVOICE_COLUMNS} FROM invoices
     WHERE tenant_id = $1 AND subscription_id = $2 AND period_start = $3`,
    [tenantId, subscriptionId, periodStart],
  );
  const row = rows[0];
  return row ? periodInvoice(row) : null;
}

/**
 * BR-53: the invoice of the period that ends where this one starts. Read from the invoices, not
 * computed, so a period cut short (termination, close-period-now) is found too. A voided invoice
 * is not adjusted: the customer owes nothing for it.
 */
export async function previousPeriodInvoice(
  tx: Tx,
  tenantId: string,
  subscriptionId: string,
  periodStart: Date,
): Promise<PeriodInvoice | null> {
  const { rows } = await tx.query<InvoiceRow>(
    `SELECT ${INVOICE_COLUMNS} FROM invoices
     WHERE tenant_id = $1 AND subscription_id = $2 AND period_end = $3
       AND status NOT IN ('draft', 'voided')
     ORDER BY period_start DESC LIMIT 1`,
    [tenantId, subscriptionId, periodStart],
  );
  const row = rows[0];
  return row ? periodInvoice(row) : null;
}

export interface BilledSnapshot {
  seq: number;
  /** numeric(38,12) as PostgreSQL prints it. */
  billedQuantity: string;
}

/** BR-53: per charge, the latest cumulative quantity billed for (subscription, period). */
export async function latestSnapshots(
  tx: Tx,
  tenantId: string,
  subscriptionId: string,
  periodStart: Date,
): Promise<Map<string, BilledSnapshot>> {
  const { rows } = await tx.query<{ charge_id: string; seq: number; billed_quantity: string }>(
    `SELECT DISTINCT ON (charge_id) charge_id, seq, billed_quantity
     FROM usage_snapshots
     WHERE tenant_id = $1 AND subscription_id = $2 AND period_start = $3
     ORDER BY charge_id, seq DESC`,
    [tenantId, subscriptionId, periodStart],
  );
  return new Map(
    rows.map((row) => [row.charge_id, { seq: row.seq, billedQuantity: row.billed_quantity }]),
  );
}

export interface CarriedCredit {
  invoiceId: string;
  invoiceNumber: string;
  /** The negative subtotal not yet carried to a later invoice. */
  remainderCents: bigint;
}

/**
 * BR-57 (ADR-017): invoices of the subscription with a negative subtotal whose remainder no later
 * invoice has taken yet. A carried line references its source invoice and has no charge.
 */
export async function carriedCredits(
  tx: Tx,
  tenantId: string,
  subscriptionId: string,
): Promise<CarriedCredit[]> {
  const { rows } = await tx.query<{ id: string; number: string; subtotal_cents: string }>(
    `SELECT i.id, i.number, i.subtotal_cents
     FROM invoices i
     WHERE i.tenant_id = $1 AND i.subscription_id = $2 AND i.subtotal_cents < 0
       AND i.number IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM invoice_lines l
                       WHERE l.tenant_id = i.tenant_id AND l.adjusts_invoice_id = i.id
                         AND l.charge_id IS NULL)
     ORDER BY i.period_start`,
    [tenantId, subscriptionId],
  );
  return rows.map((row) => ({
    invoiceId: row.id,
    invoiceNumber: row.number,
    remainderCents: BigInt(row.subtotal_cents),
  }));
}

/**
 * LLD 4 §4.2 step 6: serialises closes of one period. Held until the transaction ends; with the
 * "invoice exists" check after it, two concurrent runs can both compute but only one inserts.
 */
export async function lockPeriodClose(
  tx: Tx,
  subscriptionId: string,
  periodStart: Date,
): Promise<void> {
  await tx.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [
    `close:${subscriptionId}${periodStart.toISOString()}`,
  ]);
}

export interface NewInvoiceLine {
  kind: 'base_fee' | 'usage' | 'adjustment' | 'wallet_credit';
  description: string;
  chargeId: string | null;
  metricVersionId: string | null;
  /** Decimal strings; null where the kind has no quantity. */
  quantity: string | null;
  freeUnits: string | null;
  billableQuantity: string | null;
  amountExact: string;
  amountCents: bigint;
  breakdown: unknown;
  adjustsPeriodStart: Date | null;
  adjustsInvoiceId: string | null;
  /** The usage_snapshots row this line records (BR-53): usage lines and late adjustments. */
  snapshot: { periodStart: Date; chargeId: string; seq: number; billedQuantity: string } | null;
}

export interface NewInvoice {
  subscriptionId: string;
  customerId: string;
  planVersionId: string;
  periodStart: Date;
  periodEnd: Date;
  currency: string;
  subtotalCents: bigint;
  totalCents: bigint;
  lines: NewInvoiceLine[];
}

/** Inserts the draft invoice, its lines in order and their snapshots. Returns the invoice id. */
export async function insertDraftInvoice(
  tx: Tx,
  tenantId: string,
  invoice: NewInvoice,
): Promise<string> {
  const { rows } = await tx.query<{ id: string }>(
    `INSERT INTO invoices (tenant_id, customer_id, subscription_id, period_start, period_end,
                           currency, subtotal_cents, total_cents, plan_version_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id`,
    [
      tenantId,
      invoice.customerId,
      invoice.subscriptionId,
      invoice.periodStart,
      invoice.periodEnd,
      invoice.currency,
      invoice.subtotalCents.toString(),
      invoice.totalCents.toString(),
      invoice.planVersionId,
    ],
  );
  const id = rows[0]?.id;
  if (id === undefined) throw new Error('invoice insert returned no id');
  let position = 0;
  for (const line of invoice.lines) {
    position += 1;
    const inserted = await tx.query<{ id: string }>(
      `INSERT INTO invoice_lines (tenant_id, invoice_id, position, kind, description, charge_id,
                                  metric_version_id, quantity, free_units, billable_quantity,
                                  amount_exact, amount_cents, breakdown, adjusts_period_start,
                                  adjusts_invoice_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13::jsonb, $14, $15)
       RETURNING id`,
      [
        tenantId,
        id,
        position,
        line.kind,
        line.description,
        line.chargeId,
        line.metricVersionId,
        line.quantity,
        line.freeUnits,
        line.billableQuantity,
        line.amountExact,
        line.amountCents.toString(),
        JSON.stringify(line.breakdown),
        line.adjustsPeriodStart,
        line.adjustsInvoiceId,
      ],
    );
    const lineId = inserted.rows[0]?.id;
    if (lineId === undefined) throw new Error('invoice line insert returned no id');
    if (line.snapshot) {
      await tx.query(
        `INSERT INTO usage_snapshots (tenant_id, subscription_id, period_start, charge_id, seq,
                                      billed_quantity, invoice_line_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [
          tenantId,
          invoice.subscriptionId,
          line.snapshot.periodStart,
          line.snapshot.chargeId,
          line.snapshot.seq,
          line.snapshot.billedQuantity,
          lineId,
        ],
      );
    }
  }
  return id;
}

/** LLD 4 §4.2: number it and leave draft; paid at once when nothing is owed (BR-57). */
export async function finalizeInvoice(
  tx: Tx,
  tenantId: string,
  id: string,
  { number, paid, at }: { number: string; paid: boolean; at: Date },
): Promise<void> {
  await tx.query(
    `UPDATE invoices
     SET number = $3, status = $4::invoice_status, finalized_at = $5::timestamptz,
         paid_at = CASE WHEN $6::boolean THEN $5::timestamptz END
     WHERE tenant_id = $1 AND id = $2 AND status = 'draft'`,
    [tenantId, id, number, paid ? 'paid' : 'finalized', at, paid],
  );
}

/** tenants.invoice_prefix and grace_hours, for numbering (BR-54) and the barrier (BR-50). */
export async function tenantBillingSettings(
  tx: Tx,
  tenantId: string,
): Promise<{ prefix: string; graceHours: number } | null> {
  const { rows } = await tx.query<{ invoice_prefix: string; grace_hours: number }>(
    'SELECT invoice_prefix, grace_hours FROM tenants WHERE id = $1',
    [tenantId],
  );
  const row = rows[0];
  return row ? { prefix: row.invoice_prefix, graceHours: row.grace_hours } : null;
}

export interface SnapshotRecord {
  periodStart: Date;
  chargeId: string;
  seq: number;
  billedQuantity: string;
  invoiceLineId: string;
}

/** Every usage snapshot of a subscription (FR-INV-11 recomputation), oldest first. */
export async function subscriptionSnapshots(
  tx: Tx,
  tenantId: string,
  subscriptionId: string,
): Promise<SnapshotRecord[]> {
  const { rows } = await tx.query<{
    period_start: Date;
    charge_id: string;
    seq: number;
    billed_quantity: string;
    invoice_line_id: string;
  }>(
    `SELECT period_start, charge_id, seq, billed_quantity, invoice_line_id
     FROM usage_snapshots
     WHERE tenant_id = $1 AND subscription_id = $2
     ORDER BY period_start, charge_id, seq`,
    [tenantId, subscriptionId],
  );
  return rows.map((row) => ({
    periodStart: row.period_start,
    chargeId: row.charge_id,
    seq: row.seq,
    billedQuantity: row.billed_quantity,
    invoiceLineId: row.invoice_line_id,
  }));
}

export interface SubscriptionInvoice extends PeriodInvoice {
  subtotalCents: bigint;
}

/** Every invoice of a subscription, by period (FR-INV-11 recomputation). */
export async function subscriptionInvoices(
  tx: Tx,
  tenantId: string,
  subscriptionId: string,
): Promise<SubscriptionInvoice[]> {
  const { rows } = await tx.query<InvoiceRow & { subtotal_cents: string }>(
    `SELECT ${INVOICE_COLUMNS}, subtotal_cents FROM invoices
     WHERE tenant_id = $1 AND subscription_id = $2 ORDER BY period_start`,
    [tenantId, subscriptionId],
  );
  return rows.map((row) => ({
    ...periodInvoice(row),
    subtotalCents: BigInt(row.subtotal_cents),
  }));
}
