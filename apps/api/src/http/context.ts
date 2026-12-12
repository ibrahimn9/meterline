/**
 * Per-request state of the management API: the request id (NFR-DX-03), who is calling (an admin
 * key or a dashboard user, ADR-024) and one access-log line per request. The line carries method, path, status, duration and tenant;
 * never bodies, query values or headers (CLAUDE.md §6).
 */
import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';

import type { Logger } from '@meterline/observability';

import type { SessionPrincipal } from '../auth/sessions.ts';

/** Who the guard let through; audits record the actor (FR-AUD-01). */
export interface Principal {
  tenantId: string;
  actorType: 'api_key' | 'user';
  /** The key id or the admin user id. */
  actorId: string;
  /** Set for dashboard sessions only. */
  session: SessionPrincipal | null;
}

interface RequestContext {
  requestId: string;
  principal: Principal | null;
}

const contexts = new WeakMap<IncomingMessage, RequestContext>();

/** The request's context, created on first use: sets X-Request-Id and logs when the response ends. */
export function contextOf(
  req: IncomingMessage,
  res: ServerResponse,
  logger: Logger,
): RequestContext {
  const existing = contexts.get(req);
  if (existing) return existing;
  const context: RequestContext = {
    requestId: `req_${randomUUID().replaceAll('-', '')}`,
    principal: null,
  };
  contexts.set(req, context);
  res.setHeader('X-Request-Id', context.requestId);
  const started = performance.now();
  res.once('finish', () => {
    logger.info(
      {
        requestId: context.requestId,
        method: req.method,
        path: (req.url ?? '').split('?')[0],
        status: res.statusCode,
        tenantId: context.principal?.tenantId,
        actorType: context.principal?.actorType,
        actorId: context.principal?.actorId,
        durationMs: Math.round((performance.now() - started) * 10) / 10,
      },
      'api request',
    );
  });
  return context;
}

/** Who the guard authenticated; only called from handlers behind a guard. */
export function principalOf(req: IncomingMessage): Principal {
  const principal = contexts.get(req)?.principal;
  if (!principal) throw new Error('handler reached without an authenticated principal');
  return principal;
}

/** The request id the guard assigned (X-Request-Id), for audit entries. */
export function requestIdOf(req: IncomingMessage): string {
  const context = contexts.get(req);
  if (!context) throw new Error('handler reached without a request context');
  return context.requestId;
}
