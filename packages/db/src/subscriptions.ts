/**
 * Subscriptions (LLD 1 §3.4, FR-SUB-01..05): at most one live subscription per customer
 * (unique partial index), monthly periods anchored on the start day (BR-41).
 */
import type { Tx } from './tx.ts';

export type SubscriptionStatus = 'pending' | 'active' | 'terminating' | 'terminated';

export interface SubscriptionRecord {
  id: string;
  customerId: string;
  customerExternalId: string;
  planVersionId: string;
  planCode: string;
  planName: string;
  planVersion: number;
  status: SubscriptionStatus;
  startedAt: Date;
  anchorDay: number;
  currentPeriodStart: Date;
  currentPeriodEnd: Date;
  terminateAt: Date | null;
  terminatedAt: Date | null;
  createdAt: Date;
  /** ADR-029: the plan the next period starts on, set by a mid-period change until its close. */
  nextPlanVersionId: string | null;
  nextPlan: { code: string; name: string; version: number } | null;
}

interface SubscriptionRow {
  id: string;
  customer_id: string;
  external_id: string;
  plan_version_id: string;
  plan_code: string;
  plan_name: string;
  plan_version: number;
  status: SubscriptionStatus;
  started_at: Date;
  anchor_day: number;
  current_period_start: Date;
  current_period_end: Date;
  terminate_at: Date | null;
  terminated_at: Date | null;
  created_at: Date;
  next_plan_version_id: string | null;
  next_plan_code: string | null;
  next_plan_name: string | null;
  next_plan_version: number | null;
}

const SELECT = `
  SELECT s.id, s.customer_id, c.external_id, s.plan_version_id, p.code AS plan_code,
         p.name AS plan_name, pv.version AS plan_version, s.status, s.started_at, s.anchor_day,
         s.current_period_start, s.current_period_end, s.terminate_at, s.terminated_at,
         s.created_at, s.next_plan_version_id, np.code AS next_plan_code,
         np.name AS next_plan_name, npv.version AS next_plan_version
  FROM subscriptions s
  JOIN customers c ON c.tenant_id = s.tenant_id AND c.id = s.customer_id
  JOIN plan_versions pv ON pv.tenant_id = s.tenant_id AND pv.id = s.plan_version_id
  JOIN plans p ON p.tenant_id = pv.tenant_id AND p.id = pv.plan_id
  LEFT JOIN plan_versions npv
    ON npv.tenant_id = s.tenant_id AND npv.id = s.next_plan_version_id
  LEFT JOIN plans np ON np.tenant_id = npv.tenant_id AND np.id = npv.plan_id`;

function subscription(row: SubscriptionRow): SubscriptionRecord {
  return {
    id: row.id,
    customerId: row.customer_id,
    customerExternalId: row.external_id,
    planVersionId: row.plan_version_id,
    planCode: row.plan_code,
    planName: row.plan_name,
    planVersion: row.plan_version,
    status: row.status,
    startedAt: row.started_at,
    anchorDay: row.anchor_day,
    currentPeriodStart: row.current_period_start,
    currentPeriodEnd: row.current_period_end,
    terminateAt: row.terminate_at,
    terminatedAt: row.terminated_at,
    createdAt: row.created_at,
    nextPlanVersionId: row.next_plan_version_id,
    nextPlan:
      row.next_plan_code === null || row.next_plan_name === null || row.next_plan_version === null
        ? null
        : { code: row.next_plan_code, name: row.next_plan_name, version: row.next_plan_version },
  };
}

/** Locks only the subscription row (FOR UPDATE OF s), not its customer or plan. */
export async function getSubscription(
  tx: Tx,
  tenantId: string,
  id: string,
  options: { forUpdate?: boolean } = {},
): Promise<SubscriptionRecord | null> {
  const { rows } = await tx.query<SubscriptionRow>(
    `${SELECT} WHERE s.tenant_id = $1 AND s.id = $2::uuid
     ${options.forUpdate === true ? 'FOR UPDATE OF s' : ''}`,
    [tenantId, id],
  );
  const row = rows[0];
  return row ? subscription(row) : null;
}

/** The customer's pending, active or terminating subscription (FR-SUB-02: at most one). */
export async function liveSubscriptionOf(
  tx: Tx,
  tenantId: string,
  customerId: string,
): Promise<SubscriptionRecord | null> {
  const { rows } = await tx.query<SubscriptionRow>(
    `${SELECT} WHERE s.tenant_id = $1 AND s.customer_id = $2
       AND s.status IN ('pending', 'active', 'terminating')`,
    [tenantId, customerId],
  );
  const row = rows[0];
  return row ? subscription(row) : null;
}

/** The live subscription of each of these customers that has one, in one query (FR-UI-02). */
export async function liveSubscriptionsOf(
  tx: Tx,
  tenantId: string,
  customerIds: readonly string[],
): Promise<Map<string, SubscriptionRecord>> {
  if (customerIds.length === 0) return new Map();
  const { rows } = await tx.query<SubscriptionRow>(
    `${SELECT} WHERE s.tenant_id = $1 AND s.customer_id = ANY($2::uuid[])
       AND s.status IN ('pending', 'active', 'terminating')`,
    [tenantId, customerIds],
  );
  return new Map(rows.map((row) => [row.customer_id, subscription(row)]));
}

export interface NewSubscription {
  customerId: string;
  planVersionId: string;
  status: 'pending' | 'active';
  startedAt: Date;
  anchorDay: number;
  currentPeriodStart: Date;
  currentPeriodEnd: Date;
}

/**
 * FR-SUB-01. The caller holds the customer row lock and has checked for a live subscription,
 * so the unique index (FR-SUB-02) is a last guard, not the expected path.
 */
export async function createSubscription(
  tx: Tx,
  tenantId: string,
  input: NewSubscription,
): Promise<SubscriptionRecord> {
  const { rows } = await tx.query<{ id: string }>(
    `INSERT INTO subscriptions (tenant_id, customer_id, plan_version_id, status, started_at,
                                anchor_day, current_period_start, current_period_end)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
    [
      tenantId,
      input.customerId,
      input.planVersionId,
      input.status,
      input.startedAt,
      input.anchorDay,
      input.currentPeriodStart,
      input.currentPeriodEnd,
    ],
  );
  const id = rows[0]?.id;
  if (id === undefined) throw new Error('subscription insert returned no row');
  const created = await getSubscription(tx, tenantId, id);
  if (created === null) throw new Error('subscription vanished inside its own transaction');
  return created;
}

export interface SubscriptionChange {
  status: SubscriptionStatus;
  currentPeriodStart?: Date;
  currentPeriodEnd?: Date;
  terminateAt?: Date | null;
  terminatedAt?: Date | null;
  /** ADR-029: the close moves the subscription onto its next plan. */
  planVersionId?: string;
  nextPlanVersionId?: string | null;
}

/** Lifecycle changes (FR-SUB-04/05); fields left out keep their values. */
export async function updateSubscription(
  tx: Tx,
  tenantId: string,
  id: string,
  change: SubscriptionChange,
): Promise<SubscriptionRecord> {
  await tx.query(
    `UPDATE subscriptions
     SET status = $3,
         current_period_start = COALESCE($4, current_period_start),
         current_period_end = COALESCE($5, current_period_end),
         terminate_at = CASE WHEN $6 THEN $7 ELSE terminate_at END,
         terminated_at = CASE WHEN $8 THEN $9 ELSE terminated_at END,
         plan_version_id = COALESCE($10, plan_version_id),
         next_plan_version_id = CASE WHEN $11 THEN $12 ELSE next_plan_version_id END
     WHERE tenant_id = $1 AND id = $2`,
    [
      tenantId,
      id,
      change.status,
      change.currentPeriodStart ?? null,
      change.currentPeriodEnd ?? null,
      change.terminateAt !== undefined,
      change.terminateAt ?? null,
      change.terminatedAt !== undefined,
      change.terminatedAt ?? null,
      change.planVersionId ?? null,
      change.nextPlanVersionId !== undefined,
      change.nextPlanVersionId ?? null,
    ],
  );
  const updated = await getSubscription(tx, tenantId, id);
  if (updated === null) throw new Error('subscription vanished inside its own transaction');
  return updated;
}

/** tenants.grace_hours (BR-50). */
export async function tenantGraceHours(tx: Tx, tenantId: string): Promise<number> {
  const { rows } = await tx.query<{ grace_hours: number }>(
    'SELECT grace_hours FROM tenants WHERE id = $1',
    [tenantId],
  );
  const row = rows[0];
  if (!row) throw new Error('tenant not visible in this transaction');
  return row.grace_hours;
}
