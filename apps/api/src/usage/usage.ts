/**
 * Customer usage over a date range (LLD 6 §2 "Ingestion and usage", LLD 2 §4.4 and §4.5):
 * the daily series (FR-USG-03) and the breakdown by one property (FR-USG-04). Both read
 * ClickHouse only; PostgreSQL resolves the customer and the metric version first, so a
 * customer or metric of another tenant is a 404 before any query runs (FR-TEN-07).
 */
import type { IncomingMessage, ServerResponse } from 'node:http';

import { Controller, Get, Inject, Param, Req, Res, UseGuards } from '@nestjs/common';
import {
  customerExternalIdSchema,
  metricCodeSchema,
  propertyNameSchema,
} from '@meterline/contracts';
import { queryBreakdown, queryDaily } from '@meterline/clickhouse';
import type { DailyUsage, MetricDefinition, UsageAggregate } from '@meterline/clickhouse';
import { findCustomer, getMetric } from '@meterline/db';
import type { CustomerRef, CustomerSummary, MetricVersionRecord } from '@meterline/db';

import { principalOf } from '../http/context.ts';
import { AdminGuard, WIRED } from '../http/guard.ts';
import { ApiProblem } from '../http/problem.ts';
import { sendJson } from '../http/write.ts';
import type { WiredApi } from '../wire.ts';

const DAY_MS = 86_400_000;

/** The range when `from` and `to` are omitted: the last 30 days up to now. */
export const DEFAULT_RANGE_DAYS = 30;
/** At most a year and a day, so one daily series is at most 367 points. */
export const MAX_RANGE_DAYS = 366;
/** Inside ClickHouse's DateTime64 range and wide enough for any billing data. */
const EARLIEST_MS = Date.UTC(1970, 0, 1);
const LATEST_MS = Date.UTC(2100, 0, 1);

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE_ONLY = /^(\d{4})-(\d{2})-(\d{2})$/;
const INSTANT =
  /^(\d{4})-(\d{2})-(\d{2})T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/;

/**
 * `{id}` in a customer path: a UUID, or `ext:` and the external id. Anything else cannot name a
 * customer, so it is a 404 like an unknown one rather than a 400.
 */
export function parseCustomerRef(segment: string): CustomerRef | null {
  if (segment.startsWith('ext:')) {
    const externalId = segment.slice(4);
    return customerExternalIdSchema.safeParse(externalId).success ? { externalId } : null;
  }
  return UUID.test(segment) ? { id: segment.toLowerCase() } : null;
}

export function instantOf(name: string, text: string): number {
  const dateOnly = DATE_ONLY.exec(text);
  const match = dateOnly ?? INSTANT.exec(text);
  const [, year = '', month = '', day = ''] = match ?? [];
  const ms =
    match === null
      ? Number.NaN
      : dateOnly !== null
        ? Date.parse(`${text}T00:00:00Z`)
        : Date.parse(text);
  // Some engines roll 2026-02-30 over into March instead of refusing it.
  const realDay =
    new Date(Date.UTC(Number(year), Number(month) - 1, Number(day))).getUTCDate() === Number(day);
  if (Number.isNaN(ms) || !realDay) {
    throw new ApiProblem(
      'invalid_request',
      `${name} must be a date (YYYY-MM-DD, UTC midnight) or an ISO 8601 instant with an offset`,
      [{ pointer: `/${name}`, message: 'not a date or instant' }],
    );
  }
  if (ms < EARLIEST_MS || ms >= LATEST_MS) {
    throw new ApiProblem('invalid_request', `${name} must lie in 1970–2099`, [
      { pointer: `/${name}`, message: 'out of range' },
    ]);
  }
  return ms;
}

export interface UsageRange {
  fromMs: number;
  toMs: number;
}

/** `?from=&to=`, half-open [from, to) like every usage range (BR-40). */
export function parseRange(query: URLSearchParams, nowMs: number): UsageRange {
  const fromText = query.get('from');
  const toText = query.get('to');
  const toMs = toText === null ? nowMs : instantOf('to', toText);
  const fromMs =
    fromText === null ? toMs - DEFAULT_RANGE_DAYS * DAY_MS : instantOf('from', fromText);
  if (fromMs >= toMs) {
    throw new ApiProblem('invalid_request', 'from must be before to', [
      { pointer: '/from', message: 'not before to' },
    ]);
  }
  if (toMs - fromMs > MAX_RANGE_DAYS * DAY_MS) {
    throw new ApiProblem(
      'invalid_request',
      `a usage range spans at most ${String(MAX_RANGE_DAYS)} days`,
      [{ pointer: '/from', message: 'range too long' }],
    );
  }
  return { fromMs: Math.max(fromMs, EARLIEST_MS), toMs };
}

/**
 * Every UTC day the range touches, oldest first, with 0 where no event matched: a chart needs
 * the gaps, and ClickHouse returns only days with events (LLD 2 §4.4).
 */
export function dailySeries(range: UsageRange, rows: readonly DailyUsage[]): DailyUsage[] {
  const byDay = new Map(rows.map((row) => [row.day, row.quantity]));
  const series: DailyUsage[] = [];
  const first = Math.floor(range.fromMs / DAY_MS) * DAY_MS;
  for (let day = first; day < range.toMs; day += DAY_MS) {
    const key = new Date(day).toISOString().slice(0, 10);
    series.push({ day: key, quantity: byDay.get(key) ?? '0' });
  }
  return series;
}

function required(query: URLSearchParams, name: string): string {
  const value = query.get(name);
  if (value === null || value === '') {
    throw new ApiProblem('invalid_request', `the query parameter ${name} is required`, [
      { pointer: `/${name}`, message: 'required' },
    ]);
  }
  return value;
}

interface Resolved {
  customer: CustomerSummary;
  code: string;
  version: MetricVersionRecord;
  range: UsageRange;
}

function renderAggregate(aggregate: UsageAggregate) {
  return {
    quantity: aggregate.quantity,
    matched_events: Number(aggregate.matchedEvents),
    ignored_events: Number(aggregate.ignoredEvents),
  };
}

function renderHead(resolved: Resolved) {
  return {
    customer: { id: resolved.customer.id, external_id: resolved.customer.externalId },
    metric: {
      code: resolved.code,
      version: resolved.version.version,
      aggregation: resolved.version.aggregation,
    },
    from: new Date(resolved.range.fromMs).toISOString(),
    to: new Date(resolved.range.toMs).toISOString(),
  };
}

@Controller('v1/customers/:customer/usage')
@UseGuards(AdminGuard)
export class UsageController {
  private readonly wired: WiredApi;
  constructor(@Inject(WIRED) wired: WiredApi) {
    this.wired = wired;
  }

  /**
   * `?metric={code}` (required), `&metric_version=` (default: the current one), `&from=&to=`.
   * Metrics are resolved per request so a usage chart can show an older version's view.
   */
  private async resolve(
    tenantId: string,
    segment: string,
    query: URLSearchParams,
  ): Promise<Resolved> {
    const ref = parseCustomerRef(segment);
    const code = required(query, 'metric');
    if (!metricCodeSchema.safeParse(code).success) {
      throw new ApiProblem('invalid_request', 'metric must match ^[a-z0-9_]{1,64}$', [
        { pointer: '/metric', message: 'not a metric code' },
      ]);
    }
    const versionText = query.get('metric_version');
    if (versionText !== null && !/^[1-9][0-9]{0,8}$/.test(versionText)) {
      throw new ApiProblem('invalid_request', 'metric_version must be a positive integer', [
        { pointer: '/metric_version', message: 'not a positive integer' },
      ]);
    }
    const range = parseRange(query, this.wired.clock.nowMs());
    const { customer, metric } = await this.wired.db.withTenantTx(tenantId, async (tx) => ({
      customer: ref === null ? null : await findCustomer(tx, tenantId, ref),
      metric: await getMetric(tx, tenantId, code),
    }));
    if (customer === null)
      throw new ApiProblem('not_found', `no customer ${JSON.stringify(segment)}`);
    if (metric === null) {
      throw new ApiProblem('not_found', `no metric with code ${JSON.stringify(code)}`);
    }
    const version =
      versionText === null
        ? metric.versions.at(-1)
        : metric.versions.find((v) => v.version === Number(versionText));
    if (version === undefined) {
      throw new ApiProblem(
        'not_found',
        `metric ${code} has no version ${versionText ?? ''}`.trim(),
      );
    }
    return { customer, code, version, range };
  }

  private scope(tenantId: string, resolved: Resolved) {
    const metric: MetricDefinition = {
      code: resolved.code,
      aggregation: resolved.version.aggregation,
      property: resolved.version.property,
      filters: resolved.version.filters,
    };
    return { tenantId, customerId: resolved.customer.id, metric, ...resolved.range };
  }

  /** FR-USG-03. For max and unique_count the days do not add up to a period (LLD 2 §4.4). */
  @Get('daily')
  async daily(
    @Param('customer') segment: string,
    @Req() req: IncomingMessage,
    @Res() res: ServerResponse,
  ): Promise<void> {
    const { tenantId } = principalOf(req);
    const query = new URL(req.url ?? '/', 'http://localhost').searchParams;
    const resolved = await this.resolve(tenantId, segment, query);
    const rows = await queryDaily(this.wired.clickhouse, this.scope(tenantId, resolved));
    sendJson(res, {
      status: 200,
      body: JSON.stringify({ ...renderHead(resolved), data: dailySeries(resolved.range, rows) }),
    });
  }

  /** FR-USG-04: `?group_by={property}`; the 50 largest groups and the rest as `other`. */
  @Get('breakdown')
  async breakdown(
    @Param('customer') segment: string,
    @Req() req: IncomingMessage,
    @Res() res: ServerResponse,
  ): Promise<void> {
    const { tenantId } = principalOf(req);
    const query = new URL(req.url ?? '/', 'http://localhost').searchParams;
    const groupBy = required(query, 'group_by');
    if (!propertyNameSchema.safeParse(groupBy).success) {
      throw new ApiProblem('invalid_request', 'group_by must match ^[A-Za-z0-9_]{1,64}$', [
        { pointer: '/group_by', message: 'not a property name' },
      ]);
    }
    const resolved = await this.resolve(tenantId, segment, query);
    const breakdown = await queryBreakdown(
      this.wired.clickhouse,
      this.scope(tenantId, resolved),
      groupBy,
    );
    sendJson(res, {
      status: 200,
      body: JSON.stringify({
        ...renderHead(resolved),
        group_by: groupBy,
        groups: breakdown.groups.map((g) => ({ value: g.value, ...renderAggregate(g) })),
        other: breakdown.other === null ? null : renderAggregate(breakdown.other),
      }),
    });
  }
}
