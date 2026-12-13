/**
 * HTTP edge of POST /v1/events and /v1/events/batch (LLD 3 §1). Authenticates before reading the
 * body, reads it raw (Nest's body parser is off) so number text survives, and never logs the body
 * or the key (CLAUDE.md §6).
 */
import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';

import { ingestProblem } from '@meterline/contracts';
import type { IngestErrorCode } from '@meterline/contracts';
import type { Clock } from '@meterline/domain';
import type { Logger } from '@meterline/observability';
import type { KeyAuthenticator } from '@meterline/redis';

import type { Ingest } from './ingest.ts';
import type { IngestMetrics } from './metrics.ts';

export interface IngestHttpDeps {
  authenticator: KeyAuthenticator;
  ingest: Ingest;
  clock: Clock;
  maxBodyBytes: number;
  logger: Logger;
  metrics: IngestMetrics;
}

/** Retry-After for failures of a dependency (PostgreSQL, Redpanda), as for the log (LLD 3 §1). */
const UNAVAILABLE_RETRY_AFTER_SECONDS = 2;

export function createIngestHttp(deps: IngestHttpDeps) {
  return {
    async handle(
      req: IncomingMessage,
      res: ServerResponse,
      mode: 'single' | 'batch',
    ): Promise<void> {
      const requestId = `req_${randomUUID().replaceAll('-', '')}`;
      const started = performance.now();
      const line: Record<string, unknown> = { requestId, mode };
      res.setHeader('X-Request-Id', requestId);

      const fail = (code: IngestErrorCode, detail?: string, retryAfterSeconds?: number): void => {
        const problem = ingestProblem(code, requestId, detail);
        line.status = problem.status;
        line.code = code;
        res.writeHead(problem.status, {
          'Content-Type': 'application/problem+json',
          ...(retryAfterSeconds === undefined ? {} : { 'Retry-After': String(retryAfterSeconds) }),
          // A refused oversized body is not read to the end; the connection cannot be reused.
          ...(code === 'payload_too_large' ? { Connection: 'close' } : {}),
        });
        res.end(JSON.stringify(problem));
      };

      try {
        const auth = await deps.authenticator.authenticate(req.headers.authorization);
        if (!auth.ok) {
          fail(auth.code);
          return;
        }
        line.tenantId = auth.key.tenantId;
        line.keyId = auth.key.keyId;

        const body = await readBody(req, deps.maxBodyBytes);
        if (body === 'too_large') {
          fail('payload_too_large', `the limit is ${String(deps.maxBodyBytes)} bytes`);
          return;
        }
        const outcome = await deps.ingest.ingest(
          auth.key,
          body.toString('utf8'),
          mode,
          deps.clock.nowMs(),
        );
        if (outcome.status !== 202) {
          fail(outcome.code, outcome.detail, outcome.retryAfterSeconds);
          return;
        }
        line.status = 202;
        line.accepted = outcome.body.accepted;
        line.rejected = outcome.body.rejected.length;

        res.writeHead(202, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(outcome.body));
        // After the response: a metric never changes what the client is told.
        deps.metrics.events(
          auth.key.tenantId,
          outcome.body.accepted,
          outcome.body.rejected.map((r) => r.reason),
        );
      } catch (error) {
        // Nothing reached the log: the client may retry the whole request (ADR-011).
        deps.logger.error({ err: error, requestId }, 'ingest request failed');
        if (!res.headersSent)
          fail('service_unavailable', undefined, UNAVAILABLE_RETRY_AFTER_SECONDS);
      } finally {
        const seconds = (performance.now() - started) / 1000;
        line.durationMs = Math.round(seconds * 10_000) / 10;
        deps.metrics.request(mode, res.statusCode, seconds);
        deps.logger.info(line, 'ingest request');
      }
    },
  };
}

export type IngestHttp = ReturnType<typeof createIngestHttp>;

/** The body, or 'too_large' as soon as it passes `max` bytes (by Content-Length or as read). */
export function readBody(req: IncomingMessage, max: number): Promise<Buffer | 'too_large'> {
  const declared = Number(req.headers['content-length']);
  if (Number.isFinite(declared) && declared > max) return Promise.resolve('too_large');
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const cleanup = (): void => {
      req.off('data', onData);
      req.off('end', onEnd);
      req.off('error', onError);
    };
    const onData = (chunk: Buffer): void => {
      size += chunk.length;
      if (size > max) {
        cleanup();
        req.pause();
        resolve('too_large');
        return;
      }
      chunks.push(chunk);
    };
    const onEnd = (): void => {
      cleanup();
      resolve(Buffer.concat(chunks));
    };
    const onError = (error: Error): void => {
      cleanup();
      reject(error);
    };
    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
  });
}
