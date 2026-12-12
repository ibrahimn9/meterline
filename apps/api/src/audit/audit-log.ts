/**
 * The audit log, read side (LLD 6 §2, FR-AUD-02): append-only, readable by the tenant's admins
 * for their own tenant only. Entries are written by the changes they record (`recordAudit`).
 */
import type { IncomingMessage, ServerResponse } from 'node:http';

import { Controller, Get, Inject, Req, Res, UseGuards } from '@nestjs/common';
import { listAuditLog } from '@meterline/db';
import type { AuditRecord } from '@meterline/db';

import { principalOf } from '../http/context.ts';
import { AdminGuard, WIRED } from '../http/guard.ts';
import { encodeCursor, pageOf } from '../http/page.ts';
import { ApiProblem } from '../http/problem.ts';
import { sendJson } from '../http/write.ts';
import type { WiredApi } from '../wire.ts';

/** The bounds the OpenAPI parameters state; longer values cannot match any entry. */
const TARGET_TYPE_MAX = 64;
const TARGET_ID_MAX = 255;
/** 18 digits always fit a bigint, so a forged cursor cannot overflow the query. */
const SEQUENCE = /^[1-9][0-9]{0,17}$/;

export function renderAuditEntry(e: AuditRecord) {
  return {
    id: e.id,
    object: 'audit_entry' as const,
    actor: { type: e.actorType, id: e.actorId },
    action: e.action,
    target: { type: e.targetType, id: e.targetId },
    before: e.before,
    after: e.after,
    request_id: e.requestId,
    created_at: e.createdAt.toISOString(),
  };
}

function filterParam(query: URLSearchParams, name: string, max: number): string | null {
  const value = query.get(name);
  if (value === null) return null;
  if (value.length === 0 || value.length > max) {
    throw new ApiProblem('invalid_request', `${name} must be 1 to ${String(max)} characters`);
  }
  return value;
}

@Controller('v1/audit-log')
@UseGuards(AdminGuard)
export class AuditLogController {
  private readonly wired: WiredApi;
  constructor(@Inject(WIRED) wired: WiredApi) {
    this.wired = wired;
  }

  @Get()
  async list(@Req() req: IncomingMessage, @Res() res: ServerResponse): Promise<void> {
    const { tenantId } = principalOf(req);
    const page = pageOf(req);
    if (page.after !== null && !SEQUENCE.test(page.after)) {
      throw new ApiProblem('invalid_request', 'cursor is not one this API returned');
    }
    const query = new URL(req.url ?? '/', 'http://localhost').searchParams;
    const targetType = filterParam(query, 'target_type', TARGET_TYPE_MAX);
    const targetId = filterParam(query, 'target_id', TARGET_ID_MAX);
    const result = await this.wired.db.withTenantTx(tenantId, (tx) =>
      listAuditLog(tx, tenantId, { targetType, targetId }, page),
    );
    const last = result.entries.at(-1);
    sendJson(res, {
      status: 200,
      body: JSON.stringify({
        data: result.entries.map(renderAuditEntry),
        next_cursor: result.hasMore && last !== undefined ? encodeCursor(last.id) : null,
      }),
    });
  }
}
