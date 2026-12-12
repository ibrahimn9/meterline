/**
 * Dashboard accounts and sessions (LLD 1 §3.1, LLD 6 §1, ADR-024). Signup writes the tenant and
 * its first admin in the new tenant's own transaction: the tenant id is made here, so forced RLS
 * holds from the first row. Lookups by email or cookie, before a tenant is known, are Db methods
 * (resolveLogin, resolveSession).
 */
import { randomBytes } from 'node:crypto';

import type { Tx } from './tx.ts';

/** RFC 9562 UUIDv7: 48-bit Unix ms, version 7, 74 random bits; ids sort by creation (LLD 6 §1). */
export function uuidv7(nowMs: number): string {
  const bytes = randomBytes(16);
  let ms = BigInt(nowMs);
  for (let i = 5; i >= 0; i -= 1) {
    bytes[i] = Number(ms & 0xffn);
    ms >>= 8n;
  }
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x70;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export interface NewTenant {
  tenantId: string;
  name: string;
  invoicePrefix: string;
  email: string;
  passwordHash: string;
}

/** FR-TEN-01. A taken email or prefix raises 23505 (unique_violation) for the caller to map. */
export async function createTenantWithAdmin(tx: Tx, input: NewTenant): Promise<{ userId: string }> {
  await tx.query('INSERT INTO tenants (id, name, invoice_prefix) VALUES ($1, $2, $3)', [
    input.tenantId,
    input.name,
    input.invoicePrefix,
  ]);
  const { rows } = await tx.query<{ id: string }>(
    `INSERT INTO admin_users (tenant_id, email, password_hash) VALUES ($1, lower($2), $3)
     RETURNING id`,
    [input.tenantId, input.email, input.passwordHash],
  );
  const id = rows[0]?.id;
  if (id === undefined) throw new Error('admin user insert returned no row');
  return { userId: id };
}

export async function insertSession(
  tx: Tx,
  tenantId: string,
  session: { id: Uint8Array; userId: string; csrfToken: string; expiresAt: Date },
): Promise<void> {
  await tx.query(
    `INSERT INTO sessions (id, tenant_id, user_id, csrf_token, expires_at)
     VALUES ($1, $2, $3, $4, $5)`,
    [Buffer.from(session.id), tenantId, session.userId, session.csrfToken, session.expiresAt],
  );
}

/** Idle timeout: activity moves the expiry forward, never past the absolute limit. */
export async function extendSession(
  tx: Tx,
  tenantId: string,
  id: Uint8Array,
  expiresAt: Date,
): Promise<void> {
  await tx.query(
    `UPDATE sessions SET expires_at = greatest(expires_at, $3)
      WHERE tenant_id = $1 AND id = $2`,
    [tenantId, Buffer.from(id), expiresAt],
  );
}

export async function deleteSession(tx: Tx, tenantId: string, id: Uint8Array): Promise<void> {
  await tx.query('DELETE FROM sessions WHERE tenant_id = $1 AND id = $2', [
    tenantId,
    Buffer.from(id),
  ]);
}

/** NFR-SEC-08: the failures counted in the current window, and the lock when it is reached. */
export async function recordLoginFailure(
  tx: Tx,
  tenantId: string,
  userId: string,
  state: { failures: number; lockedUntil: Date | null },
): Promise<void> {
  await tx.query(
    `UPDATE admin_users SET failed_logins = least($3, 32767), locked_until = $4
      WHERE tenant_id = $1 AND id = $2`,
    [tenantId, userId, state.failures, state.lockedUntil],
  );
}

export async function clearLoginFailures(tx: Tx, tenantId: string, userId: string): Promise<void> {
  await tx.query(
    `UPDATE admin_users SET failed_logins = 0, locked_until = NULL
      WHERE tenant_id = $1 AND id = $2 AND (failed_logins <> 0 OR locked_until IS NOT NULL)`,
    [tenantId, userId],
  );
}

export interface AdminUser {
  id: string;
  email: string;
}

export async function adminUser(tx: Tx, tenantId: string, id: string): Promise<AdminUser | null> {
  const { rows } = await tx.query<{ id: string; email: string }>(
    'SELECT id, email FROM admin_users WHERE tenant_id = $1 AND id = $2',
    [tenantId, id],
  );
  return rows[0] ?? null;
}

export interface TenantProfile {
  id: string;
  name: string;
  invoicePrefix: string;
  graceHours: number;
  createdAt: Date;
}

export async function tenantProfile(tx: Tx, tenantId: string): Promise<TenantProfile | null> {
  const { rows } = await tx.query<{
    id: string;
    name: string;
    invoice_prefix: string;
    grace_hours: number;
    created_at: Date;
  }>('SELECT id, name, invoice_prefix, grace_hours, created_at FROM tenants WHERE id = $1', [
    tenantId,
  ]);
  const row = rows[0];
  return row === undefined
    ? null
    : {
        id: row.id,
        name: row.name,
        invoicePrefix: row.invoice_prefix,
        graceHours: row.grace_hours,
        createdAt: row.created_at,
      };
}
