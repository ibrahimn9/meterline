/**
 * Outgoing webhook endpoints (LLD 6 §2 "Webhooks, keys, tenant, audit", FR-WHK-01..03, ADR-008,
 * ADR-022). Secrets are generated here, shown once and stored sealed with APP_MASTER_KEY.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';

import {
  Controller,
  Delete,
  Get,
  Inject,
  Param,
  Patch,
  Post,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import {
  createWebhookEndpointSchema,
  pingEvent,
  updateWebhookEndpointSchema,
  webhookBody,
} from '@meterline/contracts';
import {
  deleteEndpoint,
  emitWebhook,
  expireEndpointSecrets,
  getEndpoint,
  insertEndpoint,
  insertEndpointSecret,
  listEndpoints,
  recordAudit,
  updateEndpoint,
} from '@meterline/db';
import type { EndpointRecord, Tx } from '@meterline/db';
import { endpointUrlProblem, generateSecret, secretContext } from '@meterline/webhooks';

import { parseBody, readEmptyBody, readJsonBody } from '../http/body.ts';
import { principalOf, requestIdOf } from '../http/context.ts';
import { AdminGuard, WIRED } from '../http/guard.ts';
import { ApiProblem } from '../http/problem.ts';
import { runWrite, sendJson } from '../http/write.ts';
import type { StoredBodyCodec } from '../http/write.ts';
import type { WiredApi } from '../wire.ts';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** ADR-008: the previous secret keeps signing this long after a rotation. */
export const ROTATION_OVERLAP_MS = 24 * 3_600_000;

export function renderEndpoint(e: EndpointRecord) {
  return {
    id: e.id,
    object: 'webhook_endpoint' as const,
    url: e.url,
    event_types: e.eventTypes,
    status: e.status,
    disabled_reason: e.disabledReason,
    created_at: e.createdAt.toISOString(),
  };
}

function notFound(id: string): ApiProblem {
  return new ApiProblem('not_found', `no webhook endpoint ${JSON.stringify(id)}`);
}

@Controller('v1/webhook-endpoints')
@UseGuards(AdminGuard)
export class WebhookEndpointsController {
  private readonly wired: WiredApi;
  constructor(@Inject(WIRED) wired: WiredApi) {
    this.wired = wired;
  }

  /** Replays of secret-bearing responses come from a sealed copy (LLD 6 §1). */
  private sealedReplay(tenantId: string): StoredBodyCodec {
    const context = `idempotent-response:${tenantId}`;
    return {
      seal: (body) => this.wired.secretBox.seal(body, context).toString('base64'),
      open: (stored) => this.wired.secretBox.open(Buffer.from(stored, 'base64'), context),
    };
  }

  private async checkUrl(url: string): Promise<void> {
    const problem = await endpointUrlProblem(url, this.wired.lookupHost);
    if (problem !== null) {
      throw new ApiProblem('invalid_request', `the endpoint URL ${problem}`, [
        { pointer: '/url', message: problem },
      ]);
    }
  }

  private async locked(tx: Tx, tenantId: string, id: string): Promise<EndpointRecord> {
    const endpoint = UUID.test(id)
      ? await getEndpoint(tx, tenantId, id, { forUpdate: true })
      : null;
    if (endpoint === null) throw notFound(id);
    return endpoint;
  }

  /** A fresh secret, sealed for this endpoint; returns it in clear for the one response. */
  private async addSecret(tx: Tx, tenantId: string, endpointId: string): Promise<string> {
    const secret = generateSecret();
    const sealed = this.wired.secretBox.seal(secret, secretContext(tenantId, endpointId));
    await insertEndpointSecret(tx, tenantId, endpointId, sealed);
    return secret;
  }

  /** Never the secret: the audit log is readable by every admin. */
  private audit(
    req: IncomingMessage,
    tx: Tx,
    action: string,
    targetId: string,
    before: EndpointRecord | null,
    after: EndpointRecord | null,
  ) {
    const { tenantId, actorType, actorId } = principalOf(req);
    return recordAudit(tx, tenantId, {
      actorType,
      actorId,
      action,
      targetType: 'webhook_endpoint',
      targetId,
      before: before === null ? null : renderEndpoint(before),
      after: after === null ? null : renderEndpoint(after),
      requestId: requestIdOf(req),
    });
  }

  @Post()
  async create(@Req() req: IncomingMessage, @Res() res: ServerResponse): Promise<void> {
    const { tenantId } = principalOf(req);
    const body = await readJsonBody(req);
    const input = parseBody(createWebhookEndpointSchema, body.value);
    await this.checkUrl(input.url);
    const response = await runWrite(
      this.wired.db,
      req,
      tenantId,
      body.bytes,
      async (tx) => {
        const endpoint = await insertEndpoint(tx, tenantId, input);
        const secret = await this.addSecret(tx, tenantId, endpoint.id);
        await this.audit(req, tx, 'webhook_endpoint.created', endpoint.id, null, endpoint);
        return { status: 201, body: JSON.stringify({ ...renderEndpoint(endpoint), secret }) };
      },
      this.sealedReplay(tenantId),
    );
    sendJson(res, response);
  }

  @Get()
  async list(@Req() req: IncomingMessage, @Res() res: ServerResponse): Promise<void> {
    const { tenantId } = principalOf(req);
    const endpoints = await this.wired.db.withTenantTx(tenantId, (tx) =>
      listEndpoints(tx, tenantId),
    );
    sendJson(res, {
      status: 200,
      body: JSON.stringify({ data: endpoints.map(renderEndpoint), next_cursor: null }),
    });
  }

  @Patch(':id')
  async update(
    @Param('id') id: string,
    @Req() req: IncomingMessage,
    @Res() res: ServerResponse,
  ): Promise<void> {
    const { tenantId } = principalOf(req);
    const body = await readJsonBody(req);
    const change = parseBody(updateWebhookEndpointSchema, body.value);
    if (change.url !== undefined) await this.checkUrl(change.url);
    const response = await runWrite(this.wired.db, req, tenantId, body.bytes, async (tx) => {
      const before = await this.locked(tx, tenantId, id);
      const after = await updateEndpoint(tx, tenantId, before.id, change);
      await this.audit(req, tx, 'webhook_endpoint.updated', before.id, before, after);
      return { status: 200, body: JSON.stringify(renderEndpoint(after)) };
    });
    sendJson(res, response);
  }

  @Delete(':id')
  async remove(
    @Param('id') id: string,
    @Req() req: IncomingMessage,
    @Res() res: ServerResponse,
  ): Promise<void> {
    const { tenantId } = principalOf(req);
    const response = await this.wired.db.withTenantTx(tenantId, async (tx) => {
      const before = await this.locked(tx, tenantId, id);
      await deleteEndpoint(tx, tenantId, before.id);
      await this.audit(req, tx, 'webhook_endpoint.deleted', before.id, before, null);
      return {
        status: 200,
        body: JSON.stringify({ id: before.id, object: 'webhook_endpoint', deleted: true }),
      };
    });
    sendJson(res, response);
  }

  /** ADR-008: both secrets sign every delivery until the old one expires. */
  @Post(':id/rotate-secret')
  async rotate(
    @Param('id') id: string,
    @Req() req: IncomingMessage,
    @Res() res: ServerResponse,
  ): Promise<void> {
    const { tenantId } = principalOf(req);
    const body = await readEmptyBody(req);
    const response = await runWrite(
      this.wired.db,
      req,
      tenantId,
      body,
      async (tx) => {
        const endpoint = await this.locked(tx, tenantId, id);
        const expiresAt = new Date(this.wired.clock.nowMs() + ROTATION_OVERLAP_MS);
        await expireEndpointSecrets(tx, tenantId, endpoint.id, expiresAt);
        const secret = await this.addSecret(tx, tenantId, endpoint.id);
        await this.audit(
          req,
          tx,
          'webhook_endpoint.secret_rotated',
          endpoint.id,
          endpoint,
          endpoint,
        );
        return {
          status: 200,
          body: JSON.stringify({
            id: endpoint.id,
            object: 'webhook_endpoint',
            secret,
            previous_secret_expires_at: expiresAt.toISOString(),
          }),
        };
      },
      this.sealedReplay(tenantId),
    );
    sendJson(res, response);
  }

  @Post(':id/test')
  async test(
    @Param('id') id: string,
    @Req() req: IncomingMessage,
    @Res() res: ServerResponse,
  ): Promise<void> {
    const { tenantId } = principalOf(req);
    const body = await readEmptyBody(req);
    const response = await runWrite(this.wired.db, req, tenantId, body, async (tx) => {
      const endpoint = await this.locked(tx, tenantId, id);
      if (endpoint.status === 'disabled') {
        throw new ApiProblem(
          'endpoint_disabled',
          `the endpoint is disabled (${endpoint.disabledReason ?? 'no reason recorded'}); enable it first`,
        );
      }
      const event = pingEvent(new Date(this.wired.clock.nowMs()), endpoint.id);
      const emitted = await emitWebhook(tx, tenantId, event.type, webhookBody(event), {
        endpointId: endpoint.id,
      });
      return {
        status: 200,
        body: JSON.stringify({
          message_id: emitted.messageId,
          type: 'ping',
          delivery_id: emitted.deliveryIds[0],
        }),
      };
    });
    sendJson(res, response);
  }
}
