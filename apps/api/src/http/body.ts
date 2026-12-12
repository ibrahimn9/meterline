/**
 * Request bodies of the management API (LLD 6 §1). Read raw with a size limit, then parsed and
 * checked against a zod schema; every problem comes back as a 400 with JSON pointers. Prices and
 * quantities are decimal strings in the contract, so a JSON number where a string is expected is
 * a validation error, never silently converted (ADR-004).
 */
import type { IncomingMessage } from 'node:http';

import type { z } from 'zod';

import { ApiProblem } from './problem.ts';

/** Generous for a plan with many tiered charges; management bodies are small. */
export const MAX_BODY_BYTES = 256 * 1024;

export interface RawBody {
  /** The bytes as received: hashed for Idempotency-Key, never logged. */
  bytes: Buffer;
  value: unknown;
}

export async function readJsonBody(req: IncomingMessage, max = MAX_BODY_BYTES): Promise<RawBody> {
  const bytes = await readRawBody(req, max);
  let value: unknown;
  try {
    value = JSON.parse(bytes.toString('utf8'));
  } catch {
    throw new ApiProblem('invalid_request', 'the body is not valid JSON');
  }
  return { bytes, value };
}

/** The bytes as received, for signatures computed over them (Stripe, LLD 5 §A.3). */
export async function readRawBody(req: IncomingMessage, max: number): Promise<Buffer> {
  const declared = Number(req.headers['content-length']);
  if (Number.isFinite(declared) && declared > max) throw tooLarge(max);
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > max) throw tooLarge(max);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

/**
 * For POSTs that take no input (archive, erase, …): an empty body or `{}`. The bytes still go
 * into the Idempotency-Key hash.
 */
export async function readEmptyBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > 64) throw new ApiProblem('invalid_request', 'this endpoint takes no body');
    chunks.push(chunk);
  }
  const bytes = Buffer.concat(chunks);
  const text = bytes.toString('utf8').trim();
  if (text !== '' && text.replaceAll(/\s/g, '') !== '{}') {
    throw new ApiProblem('invalid_request', 'this endpoint takes no body (or {})');
  }
  return bytes;
}

function tooLarge(max: number): ApiProblem {
  return new ApiProblem('payload_too_large', `the limit is ${String(max)} bytes`);
}

/** RFC 6901: '~' and '/' are escaped inside a segment. */
export function pointer(path: readonly PropertyKey[]): string {
  return path
    .map((segment) => `/${String(segment).replaceAll('~', '~0').replaceAll('/', '~1')}`)
    .join('');
}

/** Parses or throws a 400 listing every issue with its pointer. */
export function parseBody<S extends z.ZodType>(schema: S, value: unknown): z.output<S> {
  const result = schema.safeParse(value);
  if (result.success) return result.data;
  throw new ApiProblem(
    'invalid_request',
    'the body does not match the schema',
    result.error.issues.map((issue) => ({ pointer: pointer(issue.path), message: issue.message })),
  );
}
