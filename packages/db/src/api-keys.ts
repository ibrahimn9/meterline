/**
 * API keys as the dashboard manages them (FR-TEN-03/05, LLD 1 §3.1, LLD 6 §2). Only the SHA-256
 * of a key is stored (NFR-SEC-02); the full key exists once, in the response that created it.
 */
import type { Tx } from './tx.ts';

export type ApiKeyScopeName = 'ingest' | 'admin';

export interface ApiKeyRow {
  id: string;
  name: string;
  scope: ApiKeyScopeName;
  displayPrefix: string;
  keyHash: Buffer;
  expiresAt: Date | null;
  revokedAt: Date | null;
  lastUsedAt: Date | null;
  createdBy: string | null;
  createdAt: Date;
}

interface Raw {
  id: string;
  name: string;
  scope: ApiKeyScopeName;
  display_prefix: string;
  key_hash: Buffer;
  expires_at: Date | null;
  revoked_at: Date | null;
  last_used_at: Date | null;
  created_by: string | null;
  created_at: Date;
}

const COLUMNS = `id, name, scope, display_prefix, key_hash, expires_at, revoked_at, last_used_at,
  created_by, created_at`;

const row = (r: Raw): ApiKeyRow => ({
  id: r.id,
  name: r.name,
  scope: r.scope,
  displayPrefix: r.display_prefix,
  keyHash: r.key_hash,
  expiresAt: r.expires_at,
  revokedAt: r.revoked_at,
  lastUsedAt: r.last_used_at,
  createdBy: r.created_by,
  createdAt: r.created_at,
});

/** Newest first; a tenant has a handful of keys, so there is no paging. */
export async function listApiKeys(tx: Tx, tenantId: string): Promise<ApiKeyRow[]> {
  const { rows } = await tx.query<Raw>(
    `SELECT ${COLUMNS} FROM api_keys WHERE tenant_id = $1 ORDER BY created_at DESC, id DESC`,
    [tenantId],
  );
  return rows.map(row);
}

export async function getApiKey(
  tx: Tx,
  tenantId: string,
  id: string,
  options: { forUpdate?: boolean } = {},
): Promise<ApiKeyRow | null> {
  const { rows } = await tx.query<Raw>(
    `SELECT ${COLUMNS} FROM api_keys WHERE tenant_id = $1 AND id = $2
     ${options.forUpdate === true ? 'FOR UPDATE' : ''}`,
    [tenantId, id],
  );
  return rows[0] === undefined ? null : row(rows[0]);
}

export async function insertApiKey(
  tx: Tx,
  tenantId: string,
  key: {
    name: string;
    scope: ApiKeyScopeName;
    displayPrefix: string;
    keyHash: Uint8Array;
    createdBy: string | null;
  },
): Promise<ApiKeyRow> {
  const { rows } = await tx.query<Raw>(
    `INSERT INTO api_keys (tenant_id, name, scope, display_prefix, key_hash, created_by)
     VALUES ($1, $2, $3::api_key_scope, $4, $5, $6) RETURNING ${COLUMNS}`,
    [tenantId, key.name, key.scope, key.displayPrefix, Buffer.from(key.keyHash), key.createdBy],
  );
  const created = rows[0];
  if (created === undefined) throw new Error('api key insert returned no row');
  return row(created);
}

export async function revokeApiKey(tx: Tx, tenantId: string, id: string, at: Date): Promise<void> {
  await tx.query(
    'UPDATE api_keys SET revoked_at = $3 WHERE tenant_id = $1 AND id = $2 AND revoked_at IS NULL',
    [tenantId, id, at],
  );
}

/** FR-TEN-05: the old key keeps working until `expiresAt`, never longer than it already would. */
export async function expireApiKey(
  tx: Tx,
  tenantId: string,
  id: string,
  expiresAt: Date,
): Promise<void> {
  await tx.query(
    `UPDATE api_keys SET expires_at = least(coalesce(expires_at, $3), $3)
      WHERE tenant_id = $1 AND id = $2`,
    [tenantId, id, expiresAt],
  );
}

/** LLD 1 §3.1: `last_used_at` moves at most once a minute; the caller rate-limits the writes. */
export async function markApiKeyUsed(
  tx: Tx,
  tenantId: string,
  id: string,
  at: Date,
): Promise<void> {
  await tx.query(
    `UPDATE api_keys SET last_used_at = $3
      WHERE tenant_id = $1 AND id = $2 AND (last_used_at IS NULL OR last_used_at < $3)`,
    [tenantId, id, at],
  );
}
