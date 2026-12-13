/**
 * Usage thresholds (ADR-027, FR-ALR-01, LLD 1 §3.10): a tenant's thresholds per customer and
 * metric, and the one notification per threshold and period that marks it reached. Quantities are
 * numeric and travel as the strings PostgreSQL prints (ADR-004).
 */
import type { BillingCharge } from './billing.ts';
import type { MetricAggregation, MetricFilterRecord } from './metrics.ts';
import type { Tx } from './tx.ts';

/** ADR-027: keeps the cron's work per customer bounded. */
export const MAX_THRESHOLDS_PER_CUSTOMER = 20;

export type UsageThresholdKind = 'absolute' | 'percent';

export interface ThresholdReached {
  periodStart: Date;
  trigger: string;
  quantity: string;
  reachedAt: Date;
}

export interface UsageThresholdRecord {
  id: string;
  customerId: string;
  metricId: string;
  metricCode: string;
  kind: UsageThresholdKind;
  /** Absolute thresholds only. */
  value: string | null;
  /** Percent thresholds only. */
  percent: string | null;
  /** Percent thresholds; null means the plan charge's free units. */
  allowance: string | null;
  createdAt: Date;
  /** The latest period in which it was reached, or null. */
  lastReached: ThresholdReached | null;
}

export interface NewUsageThreshold {
  customerId: string;
  metricId: string;
  kind: UsageThresholdKind;
  value: string | null;
  percent: string | null;
  allowance: string | null;
}

interface ThresholdRow {
  id: string;
  customer_id: string;
  metric_id: string;
  metric_code: string;
  kind: UsageThresholdKind;
  value: string | null;
  percent: string | null;
  allowance: string | null;
  created_at: Date;
  reached_period_start: Date | null;
  reached_trigger: string | null;
  reached_quantity: string | null;
  reached_at: Date | null;
}

const threshold = (row: ThresholdRow): UsageThresholdRecord => ({
  id: row.id,
  customerId: row.customer_id,
  metricId: row.metric_id,
  metricCode: row.metric_code,
  kind: row.kind,
  value: row.value,
  percent: row.percent,
  allowance: row.allowance,
  createdAt: row.created_at,
  lastReached:
    row.reached_period_start === null
      ? null
      : {
          periodStart: row.reached_period_start,
          trigger: row.reached_trigger ?? '0',
          quantity: row.reached_quantity ?? '0',
          reachedAt: row.reached_at ?? row.reached_period_start,
        },
});

const SELECT = `
  SELECT t.id, t.customer_id, t.metric_id, m.code AS metric_code, t.kind, t.value::text,
         t.percent::text, t.allowance::text, t.created_at,
         n.period_start AS reached_period_start, n.trigger::text AS reached_trigger,
         n.quantity::text AS reached_quantity, n.reached_at
  FROM usage_thresholds t
  JOIN metrics m ON m.tenant_id = t.tenant_id AND m.id = t.metric_id
  LEFT JOIN LATERAL (
    SELECT period_start, trigger, quantity, reached_at FROM usage_threshold_notifications
    WHERE tenant_id = t.tenant_id AND threshold_id = t.id
    ORDER BY period_start DESC LIMIT 1
  ) n ON true`;

export async function insertUsageThreshold(
  tx: Tx,
  tenantId: string,
  input: NewUsageThreshold,
): Promise<UsageThresholdRecord> {
  const { rows } = await tx.query<{ id: string }>(
    `INSERT INTO usage_thresholds (tenant_id, customer_id, metric_id, kind, value, percent, allowance)
     VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
    [
      tenantId,
      input.customerId,
      input.metricId,
      input.kind,
      input.value,
      input.percent,
      input.allowance,
    ],
  );
  const id = (rows[0] as { id: string }).id;
  return (await getUsageThreshold(tx, tenantId, input.customerId, id)) as UsageThresholdRecord;
}

export async function countUsageThresholds(
  tx: Tx,
  tenantId: string,
  customerId: string,
): Promise<number> {
  const { rows } = await tx.query<{ n: number }>(
    'SELECT count(*)::integer AS n FROM usage_thresholds WHERE tenant_id = $1 AND customer_id = $2',
    [tenantId, customerId],
  );
  return rows[0]?.n ?? 0;
}

/** The customer's thresholds, oldest first. */
export async function listUsageThresholds(
  tx: Tx,
  tenantId: string,
  customerId: string,
): Promise<UsageThresholdRecord[]> {
  const { rows } = await tx.query<ThresholdRow>(
    `${SELECT} WHERE t.tenant_id = $1 AND t.customer_id = $2 ORDER BY t.id`,
    [tenantId, customerId],
  );
  return rows.map(threshold);
}

/** A threshold of this customer; null when the id belongs to no threshold of it. */
export async function getUsageThreshold(
  tx: Tx,
  tenantId: string,
  customerId: string,
  id: string,
): Promise<UsageThresholdRecord | null> {
  const { rows } = await tx.query<ThresholdRow>(
    `${SELECT} WHERE t.tenant_id = $1 AND t.customer_id = $2 AND t.id = $3`,
    [tenantId, customerId, id],
  );
  return rows[0] === undefined ? null : threshold(rows[0]);
}

/** Deletes the threshold and, by cascade, its notifications. Returns whether it existed. */
export async function deleteUsageThreshold(
  tx: Tx,
  tenantId: string,
  customerId: string,
  id: string,
): Promise<boolean> {
  const result = await tx.query(
    'DELETE FROM usage_thresholds WHERE tenant_id = $1 AND customer_id = $2 AND id = $3',
    [tenantId, customerId, id],
  );
  return (result.rowCount ?? 0) > 0;
}

/** A threshold with the latest version of its metric, as the cron measures it without a charge. */
export interface ThresholdForEvaluation extends UsageThresholdRecord {
  latestMetric: {
    versionId: string;
    aggregation: MetricAggregation;
    property: string | null;
    filters: MetricFilterRecord[];
  };
}

export async function thresholdsForEvaluation(
  tx: Tx,
  tenantId: string,
  ids: readonly string[],
): Promise<ThresholdForEvaluation[]> {
  const { rows } = await tx.query<
    ThresholdRow & {
      version_id: string;
      aggregation: MetricAggregation;
      property: string | null;
      filters: MetricFilterRecord[];
    }
  >(
    `SELECT x.*, v.id AS version_id, v.aggregation, v.property, v.filters
     FROM (${SELECT} WHERE t.tenant_id = $1 AND t.id = ANY($2::uuid[])) x
     JOIN LATERAL (
       SELECT id, aggregation, property, filters FROM metric_versions
       WHERE tenant_id = $1 AND metric_id = x.metric_id ORDER BY version DESC LIMIT 1
     ) v ON true
     ORDER BY x.id`,
    [tenantId, ids],
  );
  return rows.map((row) => ({
    ...threshold(row),
    latestMetric: {
      versionId: row.version_id,
      aggregation: row.aggregation,
      property: row.property,
      filters: row.filters,
    },
  }));
}

/**
 * ADR-027: records that the threshold was reached in the period starting `periodStart`. Returns
 * false when it already was: the caller emits the webhook only on true, so it goes out once.
 */
export async function recordThresholdReached(
  tx: Tx,
  tenantId: string,
  input: {
    thresholdId: string;
    subscriptionId: string;
    periodStart: Date;
    trigger: string;
    quantity: string;
    reachedAt: Date;
  },
): Promise<boolean> {
  const result = await tx.query(
    `INSERT INTO usage_threshold_notifications
       (tenant_id, threshold_id, subscription_id, period_start, trigger, quantity, reached_at)
     SELECT $1, $2, $3, $4, $5, $6, $7
     WHERE EXISTS (SELECT 1 FROM usage_thresholds WHERE tenant_id = $1 AND id = $2)
     ON CONFLICT (threshold_id, period_start) DO NOTHING`,
    [
      tenantId,
      input.thresholdId,
      input.subscriptionId,
      input.periodStart,
      input.trigger,
      input.quantity,
      input.reachedAt,
    ],
  );
  return (result.rowCount ?? 0) > 0;
}

export interface DueThreshold {
  tenantId: string;
  thresholdId: string;
  customerId: string;
  subscriptionId: string;
  periodStart: Date;
  periodEnd: Date;
}

/** ADR-027 (system transaction): thresholds not yet reached in their customer's current period. */
export async function dueUsageThresholds(tx: Tx, now: Date): Promise<DueThreshold[]> {
  const { rows } = await tx.query<{
    tenant_id: string;
    threshold_id: string;
    customer_id: string;
    subscription_id: string;
    period_start: Date;
    period_end: Date;
  }>(
    `SELECT tenant_id, threshold_id, customer_id, subscription_id, period_start, period_end
     FROM due_usage_thresholds($1)`,
    [now],
  );
  return rows.map((row) => ({
    tenantId: row.tenant_id,
    thresholdId: row.threshold_id,
    customerId: row.customer_id,
    subscriptionId: row.subscription_id,
    periodStart: row.period_start,
    periodEnd: row.period_end,
  }));
}

/**
 * ADR-027: the plan charge a threshold measures with, the first by position on the metric; null
 * when the plan does not price the metric.
 */
export function thresholdCharge(
  plan: { charges: readonly BillingCharge[] } | null,
  metricCode: string,
): BillingCharge | null {
  return plan?.charges.find((charge) => charge.metricCode === metricCode) ?? null;
}
