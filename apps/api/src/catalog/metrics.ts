/**
 * Metrics (LLD 6 §2 Catalog; FR-MET-01..05, BR-20): create (v1), list, read with versions, and
 * new versions. Versions are immutable; every change of aggregation, property or filters is a
 * new version, so periods already invoiced keep the one they were billed with.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';

import { Controller, Get, Inject, Param, Post, Req, Res, UseGuards } from '@nestjs/common';
import { createMetricSchema, metricCodeSchema, metricDefinitionSchema } from '@meterline/contracts';
import { queryPreview } from '@meterline/clickhouse';
import type { MetricPreview } from '@meterline/clickhouse';
import { addMetricVersion, createMetric, getMetric, listMetrics } from '@meterline/db';
import type { MetricRecord, MetricVersionRecord } from '@meterline/db';

import { isoFromClickHouse } from '../events/event-lookup.ts';
import type { WiredApi } from '../wire.ts';
import { parseBody, readJsonBody } from '../http/body.ts';
import { principalOf } from '../http/context.ts';
import { AdminGuard, WIRED } from '../http/guard.ts';
import { encodeCursor, pageOf } from '../http/page.ts';
import { ApiProblem } from '../http/problem.ts';
import { runWrite, sendJson } from '../http/write.ts';

function renderVersion(v: MetricVersionRecord) {
  return {
    id: v.id,
    version: v.version,
    aggregation: v.aggregation,
    property: v.property,
    filters: v.filters,
    created_at: v.createdAt.toISOString(),
  };
}

export function renderMetric(metric: MetricRecord) {
  const current = metric.versions.at(-1);
  return {
    id: metric.id,
    code: metric.code,
    name: metric.name,
    created_at: metric.createdAt.toISOString(),
    current_version: current === undefined ? null : renderVersion(current),
    versions: metric.versions.map(renderVersion),
  };
}

/** Blueprint S6: "Preview on the last 7 days of events". */
export const PREVIEW_DAYS = 7;

/** The preview body; each sample's stored properties are spliced in unchanged (ADR-004). */
export function renderPreview(code: string, fromMs: number, toMs: number, preview: MetricPreview) {
  const sample = preview.sample.map((event) => {
    const head = JSON.stringify({
      transaction_id: event.transactionId,
      timestamp: isoFromClickHouse(event.timestamp),
      status: event.status,
    });
    return `${head.slice(0, -1)},"properties":${event.properties}}`;
  });
  const head = JSON.stringify({
    code,
    from: new Date(fromMs).toISOString(),
    to: new Date(toMs).toISOString(),
    matched_events: Number(preview.aggregate.matchedEvents),
    quantity: preview.aggregate.quantity,
    ignored_events: Number(preview.aggregate.ignoredEvents),
  });
  return `${head.slice(0, -1)},"sample":[${sample.join(',')}]}`;
}

function codeOf(code: string): string {
  if (!metricCodeSchema.safeParse(code).success) {
    throw new ApiProblem('invalid_request', 'a metric code matches ^[a-z0-9_]{1,64}$');
  }
  return code;
}

function notFound(code: string): ApiProblem {
  return new ApiProblem('not_found', `no metric with code ${JSON.stringify(code)}`);
}

@Controller('v1/metrics')
@UseGuards(AdminGuard)
export class MetricsController {
  private readonly wired: WiredApi;
  constructor(@Inject(WIRED) wired: WiredApi) {
    this.wired = wired;
  }

  /** FR-MET-01..03. */
  @Post()
  async create(@Req() req: IncomingMessage, @Res() res: ServerResponse): Promise<void> {
    const { tenantId } = principalOf(req);
    const body = await readJsonBody(req);
    const input = parseBody(createMetricSchema, body.value);
    const response = await runWrite(this.wired.db, req, tenantId, body.bytes, async (tx) => {
      const metric = await createMetric(tx, tenantId, input);
      if (metric === null) {
        throw new ApiProblem(
          'already_exists',
          `a metric with code ${JSON.stringify(input.code)} exists`,
        );
      }
      return { status: 201, body: JSON.stringify(renderMetric(metric)) };
    });
    sendJson(res, response);
  }

  @Get()
  async list(@Req() req: IncomingMessage, @Res() res: ServerResponse): Promise<void> {
    const { tenantId } = principalOf(req);
    const page = pageOf(req);
    const { metrics, hasMore } = await this.wired.db.withTenantTx(tenantId, (tx) =>
      listMetrics(tx, tenantId, page),
    );
    const last = metrics.at(-1);
    sendJson(res, {
      status: 200,
      body: JSON.stringify({
        data: metrics.map(renderMetric),
        next_cursor: hasMore && last !== undefined ? encodeCursor(last.code) : null,
      }),
    });
  }

  @Get(':code')
  async read(
    @Param('code') code: string,
    @Req() req: IncomingMessage,
    @Res() res: ServerResponse,
  ): Promise<void> {
    const { tenantId } = principalOf(req);
    const metric = await this.wired.db.withTenantTx(tenantId, (tx) =>
      getMetric(tx, tenantId, codeOf(code)),
    );
    if (metric === null) throw notFound(code);
    sendJson(res, { status: 200, body: JSON.stringify(renderMetric(metric)) });
  }

  /** FR-MET-05, BR-20. */
  @Post(':code/versions')
  async addVersion(
    @Param('code') code: string,
    @Req() req: IncomingMessage,
    @Res() res: ServerResponse,
  ): Promise<void> {
    const { tenantId } = principalOf(req);
    const metricCode = codeOf(code);
    const body = await readJsonBody(req);
    const definition = parseBody(metricDefinitionSchema, body.value);
    const response = await runWrite(this.wired.db, req, tenantId, body.bytes, async (tx) => {
      const metric = await addMetricVersion(tx, tenantId, metricCode, definition);
      if (metric === null) throw notFound(code);
      return { status: 201, body: JSON.stringify(renderMetric(metric)) };
    });
    sendJson(res, response);
  }

  /**
   * UI support (LLD 6 §2, blueprint S6): a draft definition over the tenant's last 7 days of
   * events with this code, nothing saved. The code need not be a metric yet (a new metric).
   * Read-only, so an Idempotency-Key is accepted and has nothing to protect.
   */
  @Post(':code/preview')
  async preview(
    @Param('code') code: string,
    @Req() req: IncomingMessage,
    @Res() res: ServerResponse,
  ): Promise<void> {
    const { tenantId } = principalOf(req);
    const metricCode = codeOf(code);
    const body = await readJsonBody(req);
    const definition = parseBody(metricDefinitionSchema, body.value);
    const toMs = this.wired.clock.nowMs();
    const fromMs = toMs - PREVIEW_DAYS * 86_400_000;
    const preview = await queryPreview(this.wired.clickhouse, {
      tenantId,
      metric: { code: metricCode, ...definition },
      fromMs,
      toMs,
    });
    sendJson(res, { status: 200, body: renderPreview(metricCode, fromMs, toMs, preview) });
  }
}
