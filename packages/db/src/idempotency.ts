import type { Tx } from './tx.ts';

/** LLD 6 §1: keys are kept 24 h (Stripe's window); an older row no longer counts. */
export const IDEMPOTENCY_WINDOW_HOURS = 24;

export interface StoredResponse {
  status: number;
  /**
   * The JSON text sent the first time. Kept in the jsonb column as one JSON string, so a replay
   * sends the same bytes: jsonb itself would reorder keys and respace the text.
   */
  body: string;
}

export type IdempotencyClaim =
  /** First use: run the request in this transaction, then {@link storeIdempotentResponse}. */
  | { kind: 'new' }
  /** Same key and same request: send the stored response again. */
  | { kind: 'replay'; response: StoredResponse }
  /** Same key, different request: 422 idempotency_key_reused. */
  | { kind: 'reused' };

/**
 * Claims an Idempotency-Key inside the request's own tenant transaction (LLD 1 §3.9, LLD 6 §1).
 *
 * The request's writes, the key row and the stored response commit together, so a response is
 * replayed only for work that really committed. A concurrent request with the same key blocks on
 * the uncommitted key row until the first one ends: it then replays the stored response, or, if
 * the first one rolled back, claims the key itself.
 */
export async function claimIdempotencyKey(
  tx: Tx,
  tenantId: string,
  key: string,
  requestHash: Uint8Array,
): Promise<IdempotencyClaim> {
  await tx.query(
    `DELETE FROM idempotency_keys
     WHERE tenant_id = $1 AND key = $2 AND created_at < now() - make_interval(hours => $3)`,
    [tenantId, key, IDEMPOTENCY_WINDOW_HOURS],
  );
  const inserted = await tx.query(
    `INSERT INTO idempotency_keys (tenant_id, key, request_hash) VALUES ($1, $2, $3)
     ON CONFLICT (tenant_id, key) DO NOTHING
     RETURNING 1`,
    [tenantId, key, Buffer.from(requestHash)],
  );
  if (inserted.rowCount === 1) return { kind: 'new' };

  const { rows } = await tx.query<{
    same: boolean;
    response_status: number | null;
    response_body: string | null;
  }>(
    `SELECT request_hash = $3 AS same, response_status, response_body #>> '{}' AS response_body
     FROM idempotency_keys WHERE tenant_id = $1 AND key = $2`,
    [tenantId, key, Buffer.from(requestHash)],
  );
  const row = rows[0];
  if (row === undefined) throw new Error('idempotency key vanished between insert and select');
  if (!row.same) return { kind: 'reused' };
  if (row.response_status === null || row.response_body === null) {
    // Every claim stores its response before committing, so a committed row always has one.
    throw new Error('idempotency key committed without a response');
  }
  return { kind: 'replay', response: { status: row.response_status, body: row.response_body } };
}

/** Records the response of a {@link claimIdempotencyKey} 'new' claim, in the same transaction. */
export async function storeIdempotentResponse(
  tx: Tx,
  tenantId: string,
  key: string,
  response: StoredResponse,
): Promise<void> {
  await tx.query(
    `UPDATE idempotency_keys SET response_status = $3, response_body = to_jsonb($4::text)
     WHERE tenant_id = $1 AND key = $2`,
    [tenantId, key, response.status, response.body],
  );
}
