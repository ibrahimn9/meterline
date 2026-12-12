/**
 * The delivery log and manual redelivery (LLD 6 §2, FR-WHK-05/06, LLD 5 §B.6): every message an
 * endpoint was sent, with the request body and each attempt's status, timing and response.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';

import { Controller, Get, Inject, Param, Post, Req, Res, UseGuards } from '@nestjs/common';
import {
  enqueueDelivery,
  getDelivery,
  getEndpoint,
  listDeliveries,
  recordAudit,
  setDeliveryState,
} from '@meterline/db';
import type { DeliveryRecord, DeliveryStatus } from '@meterline/db';

import { readEmptyBody } from '../http/body.ts';
import { principalOf, requestIdOf } from '../http/context.ts';
import { AdminGuard, WIRED } from '../http/guard.ts';
import { encodeCursor, pageOf } from '../http/page.ts';
import { ApiProblem } from '../http/problem.ts';
import { runWrite, sendJson } from '../http/write.ts';
import type { WiredApi } from '../wire.ts';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const STATUSES: readonly DeliveryStatus[] = [
  'pending',
  'retrying',
  'delivered',
  'dead_lettered',
  'endpoint_disabled',
];

export function renderDelivery(d: DeliveryRecord) {
  return {
    id: d.id,
    object: 'webhook_delivery' as const,
    message_id: d.messageId,
    webhook_id: `msg_${d.messageId}`,
    type: d.type,
    endpoint: { id: d.endpointId, url: d.endpointUrl },
    status: d.status,
    attempt_count: d.attemptCount,
    next_attempt_at: d.nextAttemptAt?.toISOString() ?? null,
    last_status_code: d.lastStatusCode,
    created_at: d.createdAt.toISOString(),
    request: { body: d.body },
    attempts: d.attempts.map((a) => ({
      attempted_at: a.attemptedAt.toISOString(),
      duration_ms: a.durationMs,
      status_code: a.statusCode,
      error: a.error,
      response_snippet: a.responseSnippet,
    })),
  };
}

function notFound(id: string): ApiProblem {
  return new ApiProblem('not_found', `no webhook delivery ${JSON.stringify(id)}`);
}

@Controller('v1/webhook-deliveries')
@UseGuards(AdminGuard)
export class WebhookDeliveriesController {
  private readonly wired: WiredApi;
  constructor(@Inject(WIRED) wired: WiredApi) {
    this.wired = wired;
  }

  /** `?status=dead_lettered` is the dead-letter list (FR-WHK-05). */
  @Get()
  async list(@Req() req: IncomingMessage, @Res() res: ServerResponse): Promise<void> {
    const { tenantId } = principalOf(req);
    const page = pageOf(req);
    if (page.after !== null && !UUID.test(page.after)) {
      throw new ApiProblem('invalid_request', 'cursor is not one this API returned');
    }
    const query = new URL(req.url ?? '/', 'http://localhost').searchParams;
    const statusText = query.get('status');
    const status = STATUSES.find((s) => s === statusText) ?? null;
    if (statusText !== null && status === null) {
      throw new ApiProblem('invalid_request', `status must be one of ${STATUSES.join(', ')}`);
    }
    const endpointId = query.get('endpoint');
    if (endpointId !== null && !UUID.test(endpointId)) {
      throw new ApiProblem('invalid_request', 'endpoint must be a webhook endpoint id');
    }
    const result = await this.wired.db.withTenantTx(tenantId, (tx) =>
      listDeliveries(tx, tenantId, { status, endpointId }, page),
    );
    const last = result.deliveries.at(-1);
    sendJson(res, {
      status: 200,
      body: JSON.stringify({
        data: result.deliveries.map(renderDelivery),
        next_cursor: result.hasMore && last !== undefined ? encodeCursor(last.id) : null,
      }),
    });
  }

  /**
   * FR-WHK-06, LLD 5 §B.6: back to pending and queued now; the attempt count is kept for the
   * log, so a dead-lettered delivery that fails again is dead-lettered again.
   */
  @Post(':id/redeliver')
  async redeliver(
    @Param('id') id: string,
    @Req() req: IncomingMessage,
    @Res() res: ServerResponse,
  ): Promise<void> {
    const { tenantId, actorType, actorId } = principalOf(req);
    const body = await readEmptyBody(req);
    const response = await runWrite(this.wired.db, req, tenantId, body, async (tx) => {
      const before = UUID.test(id)
        ? await getDelivery(tx, tenantId, id, { forUpdate: true })
        : null;
      if (before === null) throw notFound(id);
      const endpoint = await getEndpoint(tx, tenantId, before.endpointId);
      if (endpoint?.status !== 'enabled') {
        throw new ApiProblem(
          'endpoint_disabled',
          'the endpoint is disabled or deleted; enable it before redelivering',
        );
      }
      const now = new Date(this.wired.clock.nowMs());
      await setDeliveryState(tx, tenantId, before.id, { status: 'pending', nextAttemptAt: now });
      await enqueueDelivery(tx, tenantId, before.id, now);
      await recordAudit(tx, tenantId, {
        actorType,
        actorId,
        action: 'webhook_delivery.redelivered',
        targetType: 'webhook_delivery',
        targetId: before.id,
        before: { status: before.status, attempt_count: before.attemptCount },
        after: { status: 'pending' },
        requestId: requestIdOf(req),
      });
      const after = await getDelivery(tx, tenantId, before.id);
      if (after === null) throw notFound(id);
      return { status: 200, body: JSON.stringify(renderDelivery(after)) };
    });
    sendJson(res, response);
  }
}
