/**
 * Per-request state of the management API: the request id (NFR-DX-03), the authenticated key and
 * one access-log line per request. The line carries method, path, status, duration and tenant;
 * never bodies, query values or headers (CLAUDE.md §6).
 */
import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';

import type { Logger } from '@meterline/observability';
import type { AuthenticatedKey } from '@meterline/redis';

interface RequestContext {
  requestId: string;
  key: AuthenticatedKey | null;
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
    key: null,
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
        tenantId: context.key?.tenantId,
        keyId: context.key?.keyId,
        durationMs: Math.round((performance.now() - started) * 10) / 10,
      },
      'api request',
    );
  });
  return context;
}

/** The key the guard authenticated; only called from handlers behind the guard. */
export function keyOf(req: IncomingMessage): AuthenticatedKey {
  const key = contexts.get(req)?.key;
  if (!key) throw new Error('handler reached without an authenticated key');
  return key;
}

/** The request id the guard assigned (X-Request-Id), for audit entries. */
export function requestIdOf(req: IncomingMessage): string {
  const context = contexts.get(req);
  if (!context) throw new Error('handler reached without a request context');
  return context.requestId;
}
