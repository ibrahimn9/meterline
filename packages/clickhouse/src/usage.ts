import type { ClickHouseClient } from '@clickhouse/client';

import { dateTime64 } from './inserts.ts';

/** BR-21. */
export type Aggregation = 'count' | 'sum' | 'max' | 'unique_count';

/**
 * A metric filter as stored in `metric_versions.filters` (LLD 1 §3.3). `eq` takes exactly one
 * value; both compare string values only (FR-MET-03, LLD 2 §4.2).
 */
export interface MetricFilter {
  readonly property: string;
  readonly op: 'eq' | 'in';
  readonly values: readonly string[];
}

/** The parts of a metric version a usage query needs. `code` is also the event code. */
export interface MetricDefinition {
  readonly code: string;
  readonly aggregation: Aggregation;
  /** Required for every aggregation except `count` (FR-MET-02). */
  readonly property: string | null;
  readonly filters: readonly MetricFilter[];
}

/** One customer's events of one metric in the half-open range [fromMs, toMs) (BR-40). */
export interface UsageScope {
  readonly tenantId: string;
  readonly customerId: string;
  readonly metric: MetricDefinition;
  readonly fromMs: number;
  readonly toMs: number;
}

/** SQL with `{name:Type}` placeholders and the values bound to them. Nothing is interpolated. */
export interface CompiledQuery {
  readonly query: string;
  readonly params: Readonly<Record<string, unknown>>;
}

/** A plain decimal string, e.g. "1234.5" or "0": never a JavaScript number (ADR-004). */
export type DecimalString = string;

export class InvalidMetricDefinitionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidMetricDefinitionError';
  }
}

/**
 * LLD 2 §4.3: since 26.3 FINAL no longer prunes partitions on its own. Copies of an event share
 * their timestamp and hence their month partition, so deduplicating each partition separately is
 * exact here. Set on every query instead of relying on the automatic decision.
 */
const FINAL_SETTINGS = 'SETTINGS do_not_merge_across_partitions_select_final = 1';

/**
 * LLD 2 §4.1. The JSON functions read numbers as doubles before the cast (measured on 26.8):
 * values are exact for integers up to 2^63 and decimals up to 15 significant digits; longer ones
 * are rounded to the nearest double and cut at 12 decimals, the same way on every run (ADR-018).
 */
const NUMERIC_VALUE = 'toDecimal128OrNull(JSONExtractRaw(properties, {prop:String}), 12)';
/** JSONExtractRaw gives '' for a missing key and 'null' for a JSON null: neither is a value. */
const RAW_VALUE = 'JSONExtractRaw(properties, {prop:String})';
const NO_RAW_VALUE = `${RAW_VALUE} IN ('', 'null')`;

interface Expressions {
  readonly quantity: string;
  readonly ignored: string;
}

function expressions(metric: MetricDefinition): Expressions {
  if ((metric.aggregation === 'count') !== (metric.property === null)) {
    throw new InvalidMetricDefinitionError(
      `aggregation ${metric.aggregation} ${metric.property === null ? 'needs' : 'takes no'} property`,
    );
  }
  switch (metric.aggregation) {
    case 'count':
      return { quantity: 'count()', ignored: 'toUInt64(0)' };
    case 'sum':
      return { quantity: `sum(${NUMERIC_VALUE})`, ignored: `countIf(${NUMERIC_VALUE} IS NULL)` };
    case 'max':
      return { quantity: `max(${NUMERIC_VALUE})`, ignored: `countIf(${NUMERIC_VALUE} IS NULL)` };
    case 'unique_count':
      return {
        quantity: `uniqExactIf(${RAW_VALUE}, NOT (${NO_RAW_VALUE}))`,
        ignored: `countIf(${NO_RAW_VALUE})`,
      };
  }
}

function filterClauses(filters: readonly MetricFilter[], params: Record<string, unknown>): string {
  return filters
    .map((filter, i) => {
      const prop = `f${String(i)}_prop`;
      params[prop] = filter.property;
      if (filter.op === 'eq') {
        if (filter.values.length !== 1) {
          throw new InvalidMetricDefinitionError('an eq filter takes exactly one value');
        }
        params[`f${String(i)}_value`] = filter.values[0];
        return `\n  AND JSONExtractString(properties, {${prop}:String}) = {f${String(i)}_value:String}`;
      }
      params[`f${String(i)}_values`] = filter.values;
      return `\n  AND JSONExtractString(properties, {${prop}:String}) IN {f${String(i)}_values:Array(String)}`;
    })
    .join('');
}

/**
 * The one place a usage WHERE clause is built: the tenant comes first and is always bound
 * (ADR-009, LLD 2 §4). Returns the clause and the parameters it binds.
 */
function scoped(scope: UsageScope): { where: string; params: Record<string, unknown> } {
  if (scope.toMs <= scope.fromMs) {
    throw new InvalidMetricDefinitionError('the range end must be after its start');
  }
  const params: Record<string, unknown> = {
    tenantId: scope.tenantId,
    customerId: scope.customerId,
    code: scope.metric.code,
    from: dateTime64(scope.fromMs),
    to: dateTime64(scope.toMs),
  };
  if (scope.metric.property !== null) params.prop = scope.metric.property;
  const where = `WHERE tenant_id   = {tenantId:UUID}
  AND customer_id = {customerId:UUID}
  AND code        = {code:String}
  AND timestamp  >= {from:DateTime64(3, 'UTC')}
  AND timestamp  <  {to:DateTime64(3, 'UTC')}${filterClauses(scope.metric.filters, params)}`;
  return { where, params };
}

/** LLD 2 §4.3: the billing aggregate (period close, estimate, recomputation). */
export function compileAggregate(scope: UsageScope): CompiledQuery {
  const { quantity, ignored } = expressions(scope.metric);
  const { where, params } = scoped(scope);
  return {
    query: `SELECT
    ${quantity} AS quantity,
    ${ignored} AS ignored_events,
    count() AS matched_events
FROM events FINAL
${where}
${FINAL_SETTINGS}`,
    params,
  };
}

/** LLD 2 §4.4: one value per UTC day with events (FR-USG-03). */
export function compileDaily(scope: UsageScope): CompiledQuery {
  const { quantity } = expressions(scope.metric);
  const { where, params } = scoped(scope);
  return {
    query: `SELECT toString(toDate(timestamp)) AS day, ${quantity} AS quantity
FROM events FINAL
${where}
GROUP BY day ORDER BY day
${FINAL_SETTINGS}`,
    params,
  };
}

/** How many groups a breakdown returns before the rest is folded into one "other" row. */
export const BREAKDOWN_GROUPS = 50;

/** LLD 2 §4.5: the largest groups by one property, largest first, ties by value (FR-USG-04). */
export function compileBreakdown(scope: UsageScope, groupBy: string): CompiledQuery {
  const { quantity, ignored } = expressions(scope.metric);
  const { where, params } = scoped(scope);
  return {
    query: `SELECT
    JSONExtractString(properties, {groupBy:String}) AS group_value,
    ${quantity} AS quantity,
    ${ignored} AS ignored_events,
    count() AS matched_events
FROM events FINAL
${where}
GROUP BY group_value
ORDER BY quantity DESC, group_value ASC
LIMIT ${String(BREAKDOWN_GROUPS)}
${FINAL_SETTINGS}`,
    params: { ...params, groupBy },
  };
}

/**
 * The groups beyond the first {@link BREAKDOWN_GROUPS}, aggregated together. A separate query
 * because MAX and UNIQUE_COUNT of the rest cannot be derived from the top groups and the total.
 */
export function compileBreakdownRest(
  scope: UsageScope,
  groupBy: string,
  shown: readonly string[],
): CompiledQuery {
  const { quantity, ignored } = expressions(scope.metric);
  const { where, params } = scoped(scope);
  return {
    query: `SELECT
    ${quantity} AS quantity,
    ${ignored} AS ignored_events,
    count() AS matched_events
FROM events FINAL
${where}
  AND JSONExtractString(properties, {groupBy:String}) NOT IN {shown:Array(String)}
${FINAL_SETTINGS}`,
    params: { ...params, groupBy, shown },
  };
}

export interface EventKey {
  readonly tenantId: string;
  readonly customerId: string;
  readonly timestampMs: number;
  readonly transactionId: string;
}

/** LLD 2 §4.6: a point query on the sort key, using what the registry knows (FR-ING-10). */
export function compileEventLookup(key: EventKey): CompiledQuery {
  return {
    // Aliases differ from the column names: ClickHouse resolves aliases in WHERE too.
    query: `SELECT code, toString(timestamp) AS event_ts, properties,
       toString(received_at) AS received, toString(ingested_at) AS ingested
FROM events FINAL
WHERE tenant_id = {tenantId:UUID} AND customer_id = {customerId:UUID}
  AND timestamp = {ts:DateTime64(3, 'UTC')} AND transaction_id = {txn:String}
LIMIT 1
${FINAL_SETTINGS}`,
    params: {
      tenantId: key.tenantId,
      customerId: key.customerId,
      ts: dateTime64(key.timestampMs),
      txn: key.transactionId,
    },
  };
}

export interface UsageAggregate {
  readonly quantity: DecimalString;
  /** Matched events without a usable value: not numeric for SUM/MAX, absent for UNIQUE_COUNT. */
  readonly ignoredEvents: bigint;
  readonly matchedEvents: bigint;
}

export interface DailyUsage {
  /** UTC day, YYYY-MM-DD. */
  readonly day: string;
  readonly quantity: DecimalString;
}

export interface BreakdownGroup extends UsageAggregate {
  /** The property's string value; '' when the event has no such string property. */
  readonly value: string;
}

export interface UsageBreakdown {
  readonly groups: readonly BreakdownGroup[];
  /** Everything outside `groups`, or null when there are no more groups. */
  readonly other: UsageAggregate | null;
}

export interface StoredEvent {
  readonly code: string;
  /** ClickHouse text form, 'YYYY-MM-DD hh:mm:ss.sss' UTC. */
  readonly timestamp: string;
  readonly properties: string;
  readonly receivedAt: string;
  readonly ingestedAt: string;
}

interface AggregateRow {
  quantity: string | null;
  ignored_events: string;
  matched_events: string;
}

/** SUM and MAX over no numeric value return NULL: no usable value is a quantity of 0. */
function aggregate(row: AggregateRow): UsageAggregate {
  return {
    quantity: row.quantity ?? '0',
    ignoredEvents: BigInt(row.ignored_events),
    matchedEvents: BigInt(row.matched_events),
  };
}

async function select<T>(client: ClickHouseClient, compiled: CompiledQuery): Promise<T[]> {
  const result = await client.query({
    query: compiled.query,
    query_params: compiled.params,
    format: 'JSONEachRow',
  });
  return result.json<T>();
}

export async function queryAggregate(
  client: ClickHouseClient,
  scope: UsageScope,
): Promise<UsageAggregate> {
  const [row] = await select<AggregateRow>(client, compileAggregate(scope));
  if (row === undefined) throw new Error('aggregate query returned no row');
  return aggregate(row);
}

export async function queryDaily(
  client: ClickHouseClient,
  scope: UsageScope,
): Promise<DailyUsage[]> {
  const rows = await select<{ day: string; quantity: string | null }>(client, compileDaily(scope));
  return rows.map((row) => ({ day: row.day, quantity: row.quantity ?? '0' }));
}

export async function queryBreakdown(
  client: ClickHouseClient,
  scope: UsageScope,
  groupBy: string,
): Promise<UsageBreakdown> {
  const rows = await select<AggregateRow & { group_value: string }>(
    client,
    compileBreakdown(scope, groupBy),
  );
  const groups = rows.map((row) => ({ value: row.group_value, ...aggregate(row) }));
  if (groups.length < BREAKDOWN_GROUPS) return { groups, other: null };
  const [rest] = await select<AggregateRow>(
    client,
    compileBreakdownRest(
      scope,
      groupBy,
      groups.map((g) => g.value),
    ),
  );
  if (rest === undefined || rest.matched_events === '0') return { groups, other: null };
  return { groups, other: aggregate(rest) };
}

export async function findEvent(
  client: ClickHouseClient,
  key: EventKey,
): Promise<StoredEvent | null> {
  const [row] = await select<{
    code: string;
    event_ts: string;
    properties: string;
    received: string;
    ingested: string;
  }>(client, compileEventLookup(key));
  if (row === undefined) return null;
  return {
    code: row.code,
    timestamp: row.event_ts,
    properties: row.properties,
    receivedAt: row.received,
    ingestedAt: row.ingested,
  };
}
