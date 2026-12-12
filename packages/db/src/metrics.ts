/**
 * Billable metrics and their immutable versions (LLD 1 §3.3, FR-MET-01..05, BR-20). A change to
 * the aggregation, property or filters is a new version; versions are never updated (the app role
 * has INSERT and SELECT only on metric_versions).
 */
import type { Tx } from './tx.ts';

export type MetricAggregation = 'count' | 'sum' | 'max' | 'unique_count';

export interface MetricFilterRecord {
  property: string;
  op: 'eq' | 'in';
  values: string[];
}

export interface MetricDefinitionInput {
  aggregation: MetricAggregation;
  property: string | null;
  filters: MetricFilterRecord[];
}

export interface MetricVersionRecord extends MetricDefinitionInput {
  id: string;
  version: number;
  createdAt: Date;
}

export interface MetricRecord {
  id: string;
  code: string;
  name: string;
  createdAt: Date;
  /** Oldest first; the last one is current. */
  versions: MetricVersionRecord[];
}

interface MetricRow {
  id: string;
  code: string;
  name: string;
  created_at: Date;
}

interface VersionRow {
  id: string;
  metric_id: string;
  version: number;
  aggregation: MetricAggregation;
  property: string | null;
  filters: MetricFilterRecord[];
  created_at: Date;
}

function version(row: VersionRow): MetricVersionRecord {
  return {
    id: row.id,
    version: row.version,
    aggregation: row.aggregation,
    property: row.property,
    filters: row.filters,
    createdAt: row.created_at,
  };
}

async function versionsOf(tx: Tx, tenantId: string, metricIds: string[]): Promise<VersionRow[]> {
  if (metricIds.length === 0) return [];
  const { rows } = await tx.query<VersionRow>(
    `SELECT id, metric_id, version, aggregation, property, filters, created_at
     FROM metric_versions WHERE tenant_id = $1 AND metric_id = ANY($2::uuid[])
     ORDER BY metric_id, version`,
    [tenantId, metricIds],
  );
  return rows;
}

async function withVersions(
  tx: Tx,
  tenantId: string,
  metrics: MetricRow[],
): Promise<MetricRecord[]> {
  const rows = await versionsOf(
    tx,
    tenantId,
    metrics.map((m) => m.id),
  );
  return metrics.map((m) => ({
    id: m.id,
    code: m.code,
    name: m.name,
    createdAt: m.created_at,
    versions: rows.filter((r) => r.metric_id === m.id).map(version),
  }));
}

async function insertVersion(
  tx: Tx,
  tenantId: string,
  metricId: string,
  number: number,
  definition: MetricDefinitionInput,
): Promise<void> {
  await tx.query(
    `INSERT INTO metric_versions (tenant_id, metric_id, version, aggregation, property, filters)
     VALUES ($1, $2, $3, $4, $5, $6::jsonb)`,
    [
      tenantId,
      metricId,
      number,
      definition.aggregation,
      definition.property,
      JSON.stringify(definition.filters),
    ],
  );
}

/** Creates the metric with version 1; null when the tenant already has a metric with this code. */
export async function createMetric(
  tx: Tx,
  tenantId: string,
  input: { code: string; name: string } & MetricDefinitionInput,
): Promise<MetricRecord | null> {
  const { rows } = await tx.query<MetricRow>(
    `INSERT INTO metrics (tenant_id, code, name) VALUES ($1, $2, $3)
     ON CONFLICT (tenant_id, code) DO NOTHING
     RETURNING id, code, name, created_at`,
    [tenantId, input.code, input.name],
  );
  const metric = rows[0];
  if (metric === undefined) return null;
  await insertVersion(tx, tenantId, metric.id, 1, input);
  const [record] = await withVersions(tx, tenantId, [metric]);
  return record ?? null;
}

/**
 * Adds the next version (FR-MET-05). The metric row is locked first, so two concurrent new
 * versions get consecutive numbers instead of colliding. null when the code is unknown.
 */
export async function addMetricVersion(
  tx: Tx,
  tenantId: string,
  code: string,
  definition: MetricDefinitionInput,
): Promise<MetricRecord | null> {
  const { rows } = await tx.query<MetricRow>(
    `SELECT id, code, name, created_at FROM metrics
     WHERE tenant_id = $1 AND code = $2 FOR UPDATE`,
    [tenantId, code],
  );
  const metric = rows[0];
  if (metric === undefined) return null;
  const { rows: last } = await tx.query<{ version: number }>(
    'SELECT max(version) AS version FROM metric_versions WHERE tenant_id = $1 AND metric_id = $2',
    [tenantId, metric.id],
  );
  await insertVersion(tx, tenantId, metric.id, (last[0]?.version ?? 0) + 1, definition);
  const [record] = await withVersions(tx, tenantId, [metric]);
  return record ?? null;
}

export async function getMetric(
  tx: Tx,
  tenantId: string,
  code: string,
): Promise<MetricRecord | null> {
  const { rows } = await tx.query<MetricRow>(
    'SELECT id, code, name, created_at FROM metrics WHERE tenant_id = $1 AND code = $2',
    [tenantId, code],
  );
  const [record] = await withVersions(tx, tenantId, rows);
  return record ?? null;
}

/** One page by code, after `after` (exclusive); one row more than `limit` tells there is a next page. */
export async function listMetrics(
  tx: Tx,
  tenantId: string,
  page: { after: string | null; limit: number },
): Promise<{ metrics: MetricRecord[]; hasMore: boolean }> {
  const { rows } = await tx.query<MetricRow>(
    `SELECT id, code, name, created_at FROM metrics
     WHERE tenant_id = $1 AND ($2::text IS NULL OR code > $2)
     ORDER BY code LIMIT $3`,
    [tenantId, page.after, page.limit + 1],
  );
  const shown = rows.slice(0, page.limit);
  return { metrics: await withVersions(tx, tenantId, shown), hasMore: rows.length > page.limit };
}
