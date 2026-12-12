/**
 * The ingestion overview (LLD 6 §2, FR-UI-06): accepted events per hour and rejections by
 * reason from ClickHouse, deduplicated retries from the registry, and the sink lag.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';

import { Controller, Get, Inject, Req, Res, UseGuards } from '@nestjs/common';
import {
  queryAcceptedHourly,
  queryRecentRejections,
  queryRejectionsHourly,
} from '@meterline/clickhouse';
import { PAGE_LIMITS } from '@meterline/contracts';
import { countRetriedEvents } from '@meterline/db';

import { isoFromClickHouse } from '../events/event-lookup.ts';
import { principalOf } from '../http/context.ts';
import { AdminGuard, WIRED } from '../http/guard.ts';
import { ApiProblem } from '../http/problem.ts';
import { sendJson } from '../http/write.ts';
import type { WiredApi } from '../wire.ts';

const HOUR_MS = 3_600_000;
const RANGES = { '24h': 24, '7d': 168 } as const;
type Range = keyof typeof RANGES;
const REASON_MAX = 64;

function isRange(value: string): value is Range {
  return Object.hasOwn(RANGES, value);
}

/** Counts arrive as decimal strings (UInt64); a tenant's hourly count is far below 2^53. */
function countOf(text: string): number {
  return Number(text);
}

function queryOf(req: IncomingMessage): URLSearchParams {
  return new URL(req.url ?? '/', 'http://localhost').searchParams;
}

@Controller('v1/ingestion')
@UseGuards(AdminGuard)
export class IngestionController {
  private readonly wired: WiredApi;
  constructor(@Inject(WIRED) wired: WiredApi) {
    this.wired = wired;
  }

  /** Whole hours, oldest first, every hour present: a chart needs no gaps to interpret. */
  @Get('stats')
  async stats(@Req() req: IncomingMessage, @Res() res: ServerResponse): Promise<void> {
    const { tenantId } = principalOf(req);
    const rangeText = queryOf(req).get('range') ?? '24h';
    if (!isRange(rangeText)) throw new ApiProblem('invalid_request', 'range must be 24h or 7d');
    const hours = RANGES[rangeText];
    const toMs = this.wired.clock.nowMs();
    const fromMs = Math.floor(toMs / HOUR_MS) * HOUR_MS - (hours - 1) * HOUR_MS;
    const window = { tenantId, fromMs, toMs: toMs + 1 };

    const [accepted, rejected, duplicates, sink] = await Promise.all([
      queryAcceptedHourly(this.wired.clickhouse, window),
      queryRejectionsHourly(this.wired.clickhouse, window),
      this.wired.db.withTenantTx(tenantId, (tx) =>
        countRetriedEvents(tx, tenantId, new Date(fromMs), new Date(toMs + 1)),
      ),
      this.wired.sinkLag(tenantId),
    ]);

    const hourly = Array.from({ length: hours }, (_, i) => ({
      hourMs: fromMs + i * HOUR_MS,
      accepted: 0,
      rejected: 0,
    }));
    const slot = (hourSeconds: number) => hourly[(hourSeconds * 1000 - fromMs) / HOUR_MS];
    for (const row of accepted) {
      const bucket = slot(row.hour);
      if (bucket !== undefined) bucket.accepted += countOf(row.count);
    }
    const byReason = new Map<string, number>();
    for (const row of rejected) {
      const n = countOf(row.count);
      const bucket = slot(row.hour);
      if (bucket !== undefined) bucket.rejected += n;
      byReason.set(row.reason, (byReason.get(row.reason) ?? 0) + n);
    }
    const sum = (pick: (h: (typeof hourly)[number]) => number) =>
      hourly.reduce((total, h) => total + pick(h), 0);

    sendJson(res, {
      status: 200,
      body: JSON.stringify({
        object: 'ingestion_stats',
        range: rangeText,
        from: new Date(fromMs).toISOString(),
        to: new Date(toMs).toISOString(),
        totals: {
          accepted: sum((h) => h.accepted),
          duplicates: Number(duplicates),
          rejected: sum((h) => h.rejected),
        },
        hourly: hourly.map((h) => ({
          hour: new Date(h.hourMs).toISOString(),
          accepted: h.accepted,
          rejected: h.rejected,
        })),
        rejections_by_reason: [...byReason]
          .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
          .map(([reason, count]) => ({ reason, count })),
        sink: { caught_up: sink.caughtUp, lag_seconds: sink.lagSeconds },
      }),
    });
  }

  /** The newest rejections; samples are the tenant's own events as received (LLD 2 §2). */
  @Get('rejections')
  async rejections(@Req() req: IncomingMessage, @Res() res: ServerResponse): Promise<void> {
    const { tenantId } = principalOf(req);
    const query = queryOf(req);
    const limitText = query.get('limit');
    let limit: number = PAGE_LIMITS.default;
    if (limitText !== null) {
      if (!/^[1-9][0-9]{0,2}$/.test(limitText) || Number(limitText) > PAGE_LIMITS.max) {
        throw new ApiProblem(
          'invalid_request',
          `limit must be an integer from 1 to ${String(PAGE_LIMITS.max)}`,
        );
      }
      limit = Number(limitText);
    }
    const reason = query.get('reason');
    if (reason !== null && (reason.length === 0 || reason.length > REASON_MAX)) {
      throw new ApiProblem(
        'invalid_request',
        `reason must be 1 to ${String(REASON_MAX)} characters`,
      );
    }
    const rows = await queryRecentRejections(this.wired.clickhouse, tenantId, limit, reason);
    sendJson(res, {
      status: 200,
      body: JSON.stringify({
        data: rows.map((r) => ({
          object: 'ingest_rejection',
          rejected_at: isoFromClickHouse(r.rejectedAt),
          stage: r.stage,
          reason: r.reason,
          transaction_id: r.transactionId,
          sample: r.sample,
        })),
        next_cursor: null,
      }),
    });
  }
}
