/**
 * Cursor pagination (LLD 6 §1): `?limit=50&cursor=…` → `{data: [...], next_cursor}`, at most
 * 200. The cursor is opaque to clients: base64url JSON of the last item's sort key.
 */
import type { IncomingMessage } from 'node:http';

import { PAGE_LIMITS } from '@meterline/contracts';

import { ApiProblem } from './problem.ts';

export interface PageRequest {
  limit: number;
  /** The sort key after which the page starts; null for the first page. */
  after: string | null;
}

export function encodeCursor(after: string): string {
  return Buffer.from(JSON.stringify({ after }), 'utf8').toString('base64url');
}

function decodeCursor(cursor: string): string {
  try {
    const value: unknown = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    if (typeof value === 'object' && value !== null && 'after' in value) {
      const { after } = value;
      if (typeof after === 'string') return after;
    }
  } catch {
    // Reported below as an invalid cursor.
  }
  throw new ApiProblem('invalid_request', 'cursor is not one this API returned');
}

export function pageOf(req: IncomingMessage): PageRequest {
  const query = new URL(req.url ?? '/', 'http://localhost').searchParams;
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
  const cursor = query.get('cursor');
  return { limit, after: cursor === null ? null : decodeCursor(cursor) };
}
