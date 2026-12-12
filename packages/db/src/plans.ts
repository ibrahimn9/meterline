/**
 * Plans, their immutable versions and charges (LLD 1 §3.3, FR-PLN-01..06, BR-20). Every change
 * is a new plan version; subscriptions keep the version they were created on (FR-PLN-06), and
 * the app role has INSERT and SELECT only on plan_versions and charges.
 */
import type { Tx } from './tx.ts';

export type ChargeModel = 'flat' | 'per_unit' | 'graduated' | 'volume' | 'package';

export interface ChargeInput {
  metricCode: string;
  /** null: the metric's current version. */
  metricVersion: number | null;
  model: ChargeModel;
  /** Decimal string. */
  freeUnits: string;
  /** The stored config (domain encodeChargeConfig). */
  config: unknown;
}

export interface PlanVersionInput {
  /** Decimal string. */
  baseFee: string;
  charges: ChargeInput[];
}

export interface ChargeRecord {
  id: string;
  position: number;
  metricCode: string;
  metricVersion: number;
  metricVersionId: string;
  model: ChargeModel;
  /** numeric(38,12) as PostgreSQL prints it. */
  freeUnits: string;
  config: unknown;
}

export interface PlanVersionRecord {
  id: string;
  version: number;
  /** numeric(30,12) as PostgreSQL prints it. */
  baseFee: string;
  createdAt: Date;
  charges: ChargeRecord[];
}

export interface PlanRecord {
  id: string;
  code: string;
  name: string;
  currency: string;
  createdAt: Date;
  /** Oldest first; the last one is current. */
  versions: PlanVersionRecord[];
}

/** Why a plan write was not made; the API maps each to a problem. */
export type PlanWriteRefusal =
  | { kind: 'exists' }
  | { kind: 'not_found' }
  /** charges[index] names a metric or metric version the tenant does not have. */
  | { kind: 'unknown_metric'; index: number };

export type PlanWriteResult = { kind: 'ok'; plan: PlanRecord } | PlanWriteRefusal;

interface PlanRow {
  id: string;
  code: string;
  name: string;
  currency: string;
  created_at: Date;
}

const PLAN_COLUMNS = 'id, code, name, currency, created_at';

async function withVersions(tx: Tx, tenantId: string, plans: PlanRow[]): Promise<PlanRecord[]> {
  if (plans.length === 0) return [];
  const ids = plans.map((p) => p.id);
  const { rows: versions } = await tx.query<{
    id: string;
    plan_id: string;
    version: number;
    base_fee: string;
    created_at: Date;
  }>(
    `SELECT id, plan_id, version, base_fee, created_at FROM plan_versions
     WHERE tenant_id = $1 AND plan_id = ANY($2::uuid[]) ORDER BY plan_id, version`,
    [tenantId, ids],
  );
  const { rows: charges } = await tx.query<{
    id: string;
    plan_version_id: string;
    position: number;
    code: string;
    metric_version: number;
    metric_version_id: string;
    model: ChargeModel;
    free_units: string;
    config: unknown;
  }>(
    `SELECT c.id, c.plan_version_id, c.position, m.code, mv.version AS metric_version,
            c.metric_version_id, c.model, c.free_units, c.config
     FROM charges c
     JOIN plan_versions pv ON pv.tenant_id = c.tenant_id AND pv.id = c.plan_version_id
     JOIN metric_versions mv ON mv.tenant_id = c.tenant_id AND mv.id = c.metric_version_id
     JOIN metrics m ON m.tenant_id = mv.tenant_id AND m.id = mv.metric_id
     WHERE c.tenant_id = $1 AND pv.plan_id = ANY($2::uuid[])
     ORDER BY c.plan_version_id, c.position`,
    [tenantId, ids],
  );
  return plans.map((plan) => ({
    id: plan.id,
    code: plan.code,
    name: plan.name,
    currency: plan.currency,
    createdAt: plan.created_at,
    versions: versions
      .filter((v) => v.plan_id === plan.id)
      .map((v) => ({
        id: v.id,
        version: v.version,
        baseFee: v.base_fee,
        createdAt: v.created_at,
        charges: charges
          .filter((c) => c.plan_version_id === v.id)
          .map((c) => ({
            id: c.id,
            position: c.position,
            metricCode: c.code,
            metricVersion: c.metric_version,
            metricVersionId: c.metric_version_id,
            model: c.model,
            freeUnits: c.free_units,
            config: c.config,
          })),
      })),
  }));
}

/** The metric_versions.id of each charge, or the index of the first charge that names none. */
async function resolveMetricVersions(
  tx: Tx,
  tenantId: string,
  charges: ChargeInput[],
): Promise<{ ids: string[] } | { unknown: number }> {
  if (charges.length === 0) return { ids: [] };
  const { rows } = await tx.query<{ code: string; version: number; id: string }>(
    `SELECT m.code, mv.version, mv.id
     FROM metrics m
     JOIN metric_versions mv ON mv.tenant_id = m.tenant_id AND mv.metric_id = m.id
     WHERE m.tenant_id = $1 AND m.code = ANY($2::text[])`,
    [tenantId, [...new Set(charges.map((c) => c.metricCode))]],
  );
  const ids: string[] = [];
  for (const [index, charge] of charges.entries()) {
    const candidates = rows.filter((r) => r.code === charge.metricCode);
    const wanted =
      charge.metricVersion === null
        ? candidates.reduce<(typeof rows)[number] | undefined>(
            (best, r) => (best === undefined || r.version > best.version ? r : best),
            undefined,
          )
        : candidates.find((r) => r.version === charge.metricVersion);
    if (wanted === undefined) return { unknown: index };
    ids.push(wanted.id);
  }
  return { ids };
}

async function insertVersion(
  tx: Tx,
  tenantId: string,
  planId: string,
  number: number,
  input: PlanVersionInput,
  metricVersionIds: string[],
): Promise<void> {
  const { rows } = await tx.query<{ id: string }>(
    `INSERT INTO plan_versions (tenant_id, plan_id, version, base_fee)
     VALUES ($1, $2, $3, $4::numeric) RETURNING id`,
    [tenantId, planId, number, input.baseFee],
  );
  const versionId = rows[0]?.id;
  if (versionId === undefined) throw new Error('plan_versions insert returned no row');
  for (const [position, charge] of input.charges.entries()) {
    await tx.query(
      `INSERT INTO charges
         (tenant_id, plan_version_id, metric_version_id, model, config, free_units, position)
       VALUES ($1, $2, $3, $4, $5::jsonb, $6::numeric, $7)`,
      [
        tenantId,
        versionId,
        metricVersionIds[position],
        charge.model,
        JSON.stringify(charge.config),
        charge.freeUnits,
        position,
      ],
    );
  }
}

async function reload(tx: Tx, tenantId: string, plan: PlanRow): Promise<PlanWriteResult> {
  const [record] = await withVersions(tx, tenantId, [plan]);
  if (record === undefined) throw new Error('plan vanished inside its own transaction');
  return { kind: 'ok', plan: record };
}

/** FR-PLN-01..05: the plan and its version 1. */
export async function createPlan(
  tx: Tx,
  tenantId: string,
  input: { code: string; name: string; currency: string } & PlanVersionInput,
): Promise<PlanWriteResult> {
  const resolved = await resolveMetricVersions(tx, tenantId, input.charges);
  if ('unknown' in resolved) return { kind: 'unknown_metric', index: resolved.unknown };
  const { rows } = await tx.query<PlanRow>(
    `INSERT INTO plans (tenant_id, code, name, currency) VALUES ($1, $2, $3, $4)
     ON CONFLICT (tenant_id, code) DO NOTHING
     RETURNING ${PLAN_COLUMNS}`,
    [tenantId, input.code, input.name, input.currency],
  );
  const plan = rows[0];
  if (plan === undefined) return { kind: 'exists' };
  await insertVersion(tx, tenantId, plan.id, 1, input, resolved.ids);
  return reload(tx, tenantId, plan);
}

/**
 * FR-PLN-06: the next version. The plan row is locked first so concurrent versions get
 * consecutive numbers.
 */
export async function addPlanVersion(
  tx: Tx,
  tenantId: string,
  code: string,
  input: PlanVersionInput,
): Promise<PlanWriteResult> {
  const { rows } = await tx.query<PlanRow>(
    `SELECT ${PLAN_COLUMNS} FROM plans WHERE tenant_id = $1 AND code = $2 FOR UPDATE`,
    [tenantId, code],
  );
  const plan = rows[0];
  if (plan === undefined) return { kind: 'not_found' };
  const resolved = await resolveMetricVersions(tx, tenantId, input.charges);
  if ('unknown' in resolved) return { kind: 'unknown_metric', index: resolved.unknown };
  const { rows: last } = await tx.query<{ version: number | null }>(
    'SELECT max(version) AS version FROM plan_versions WHERE tenant_id = $1 AND plan_id = $2',
    [tenantId, plan.id],
  );
  await insertVersion(tx, tenantId, plan.id, (last[0]?.version ?? 0) + 1, input, resolved.ids);
  return reload(tx, tenantId, plan);
}

export async function getPlan(tx: Tx, tenantId: string, code: string): Promise<PlanRecord | null> {
  const { rows } = await tx.query<PlanRow>(
    `SELECT ${PLAN_COLUMNS} FROM plans WHERE tenant_id = $1 AND code = $2`,
    [tenantId, code],
  );
  const [record] = await withVersions(tx, tenantId, rows);
  return record ?? null;
}

/** One page by code, after `after` (exclusive); one row more than `limit` tells there is a next page. */
export async function listPlans(
  tx: Tx,
  tenantId: string,
  page: { after: string | null; limit: number },
): Promise<{ plans: PlanRecord[]; hasMore: boolean }> {
  const { rows } = await tx.query<PlanRow>(
    `SELECT ${PLAN_COLUMNS} FROM plans
     WHERE tenant_id = $1 AND ($2::text IS NULL OR code > $2)
     ORDER BY code LIMIT $3`,
    [tenantId, page.after, page.limit + 1],
  );
  const hasMore = rows.length > page.limit;
  return { plans: await withVersions(tx, tenantId, rows.slice(0, page.limit)), hasMore };
}

/** A plan version by plan code and number; null version means the plan's current one. */
export async function findPlanVersion(
  tx: Tx,
  tenantId: string,
  code: string,
  version: number | null,
): Promise<{ id: string; code: string; version: number } | null> {
  const { rows } = await tx.query<{ id: string; code: string; version: number }>(
    `SELECT pv.id, p.code, pv.version
     FROM plans p JOIN plan_versions pv ON pv.tenant_id = p.tenant_id AND pv.plan_id = p.id
     WHERE p.tenant_id = $1 AND p.code = $2 AND ($3::int IS NULL OR pv.version = $3)
     ORDER BY pv.version DESC LIMIT 1`,
    [tenantId, code, version],
  );
  return rows[0] ?? null;
}
