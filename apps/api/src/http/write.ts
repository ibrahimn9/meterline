/**
 * Runs a writing request in one tenant transaction, with the Idempotency-Key handling of LLD 6 §1:
 * the request's writes, the key and the stored response commit together (LLD 1 §3.9).
 */
import { createHash } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';

import { claimIdempotencyKey, storeIdempotentResponse } from '@meterline/db';
import type { Db, Tx } from '@meterline/db';

import { ApiProblem } from './problem.ts';

export interface JsonResponse {
  status: number;
  /** Serialized JSON. */
  body: string;
}

const MAX_KEY_LENGTH = 255;
const PRINTABLE = /^[\x20-\x7e]+$/;

/** The same key on another endpoint, or with another body, is a different request. */
function requestHash(req: IncomingMessage, body: Buffer): Buffer {
  return createHash('sha256')
    .update(`${req.method ?? ''} ${(req.url ?? '').split('?')[0] ?? ''}\n`)
    .update(body)
    .digest();
}

/**
 * Turns a response body into what the idempotency table keeps, and back. Responses that show a
 * secret once (a webhook signing secret) are kept sealed, never in clear.
 */
export interface StoredBodyCodec {
  seal(body: string): string;
  open(stored: string): string;
}

export async function runWrite(
  db: Db,
  req: IncomingMessage,
  tenantId: string,
  body: Buffer,
  work: (tx: Tx) => Promise<JsonResponse>,
  codec?: StoredBodyCodec,
): Promise<JsonResponse & { replayed: boolean }> {
  const header = req.headers['idempotency-key'];
  if (header === undefined) {
    return { ...(await db.withTenantTx(tenantId, work)), replayed: false };
  }
  const key = Array.isArray(header) ? header[0] : header;
  if (key === undefined || key.length > MAX_KEY_LENGTH || !PRINTABLE.test(key)) {
    throw new ApiProblem(
      'invalid_request',
      `Idempotency-Key must be 1 to ${String(MAX_KEY_LENGTH)} printable ASCII characters`,
    );
  }
  return db.withTenantTx(tenantId, async (tx) => {
    const claim = await claimIdempotencyKey(tx, tenantId, key, requestHash(req, body));
    if (claim.kind === 'reused') throw new ApiProblem('idempotency_key_reused');
    if (claim.kind === 'replay') {
      const stored = claim.response;
      return {
        ...stored,
        body: codec === undefined ? stored.body : codec.open(stored.body),
        replayed: true,
      };
    }
    const response = await work(tx);
    await storeIdempotentResponse(tx, tenantId, key, {
      ...response,
      body: codec === undefined ? response.body : codec.seal(response.body),
    });
    return { ...response, replayed: false };
  });
}

export function sendJson(
  res: ServerResponse,
  response: JsonResponse & { replayed?: boolean },
): void {
  res.writeHead(response.status, {
    'Content-Type': 'application/json',
    ...(response.replayed === true ? { 'Idempotent-Replayed': 'true' } : {}),
  });
  res.end(response.body);
}
