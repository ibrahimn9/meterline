import { createHash, randomBytes } from 'node:crypto';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  adminUser,
  clearLoginFailures,
  createTenantWithAdmin,
  deleteSession,
  extendSession,
  insertSession,
  recordLoginFailure,
  tenantProfile,
  uuidv7,
} from '../src/index.ts';
import { createTestDatabase, expectPgError } from './support.ts';
import type { TestDatabase } from './support.ts';

let t: TestDatabase;

beforeAll(async () => {
  t = await createTestDatabase();
});
afterAll(async () => {
  await t.drop();
});

async function signup(name: string, prefix: string, email: string) {
  const tenantId = uuidv7(Date.now());
  const { userId } = await t.db.withTenantTx(tenantId, (tx) =>
    createTenantWithAdmin(tx, {
      tenantId,
      name,
      invoicePrefix: prefix,
      email,
      passwordHash: '$argon2id$test',
    }),
  );
  return { tenantId, userId };
}

describe('uuidv7 (RFC 9562)', () => {
  it('has the version and variant bits, and sorts by time', () => {
    const a = uuidv7(Date.parse('2026-12-12T00:00:00Z'));
    const b = uuidv7(Date.parse('2026-12-12T00:00:00.001Z'));
    expect(a).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(a < b).toBe(true);
    expect(Number.parseInt(a.replaceAll('-', '').slice(0, 12), 16)).toBe(
      Date.parse('2026-12-12T00:00:00Z'),
    );
  });
});

describe('signup and login lookup (FR-TEN-01/02, ADR-024)', () => {
  it('creates the tenant and its admin in the tenant transaction; login finds it by any case', async () => {
    const { tenantId, userId } = await signup('Acme Robotics', 'ACME', 'Karim@Acme.example');
    expect(await t.db.resolveLogin('karim@ACME.example')).toEqual({
      userId,
      tenantId,
      passwordHash: '$argon2id$test',
      lockedUntil: null,
    });
    expect(await t.db.resolveLogin('nobody@acme.example')).toBeNull();
    const profile = await t.db.withTenantTx(tenantId, (tx) => tenantProfile(tx, tenantId));
    expect(profile).toMatchObject({ name: 'Acme Robotics', invoicePrefix: 'ACME', graceHours: 24 });
    expect(await t.db.withTenantTx(tenantId, (tx) => adminUser(tx, tenantId, userId))).toEqual({
      id: userId,
      email: 'karim@acme.example',
    });
  });

  it('refuses a taken email or invoice prefix, and writes nothing', async () => {
    await signup('Globex', 'GLOBEX', 'ops@globex.example');
    await expectPgError(
      signup('Globex 2', 'GLOBEX2', 'OPS@globex.example'),
      '23505',
      /admin_users_email_key/,
    );
    await expectPgError(
      signup('Globex 3', 'GLOBEX', 'other@globex.example'),
      '23505',
      /invoice_prefix/,
    );
    const { rows } = await t.admin.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM tenants WHERE name LIKE 'Globex %'`,
    );
    expect(rows[0]?.n).toBe(0);
  });

  it('records failures and the lock, and clears them', async () => {
    const { tenantId, userId } = await signup('Initech', 'INITECH', 'bill@initech.example');
    const lockedUntil = new Date('2026-12-12T10:15:00Z');
    await t.db.withTenantTx(tenantId, (tx) =>
      recordLoginFailure(tx, tenantId, userId, { failures: 10, lockedUntil }),
    );
    expect((await t.db.resolveLogin('bill@initech.example'))?.lockedUntil).toEqual(lockedUntil);
    await t.db.withTenantTx(tenantId, (tx) => clearLoginFailures(tx, tenantId, userId));
    const { rows } = await t.admin.query<{ failed_logins: number; locked_until: Date | null }>(
      'SELECT failed_logins, locked_until FROM admin_users WHERE id = $1',
      [userId],
    );
    expect(rows[0]).toEqual({ failed_logins: 0, locked_until: null });
  });
});

describe('sessions (LLD 6 §1, ADR-024)', () => {
  it('are resolved by the hash of the token, extended forward only, and deleted', async () => {
    const { tenantId, userId } = await signup('Hooli', 'HOOLI', 'gavin@hooli.example');
    const id = createHash('sha256').update(randomBytes(32)).digest();
    const expiresAt = new Date('2026-12-12T10:30:00Z');
    await t.db.withTenantTx(tenantId, (tx) =>
      insertSession(tx, tenantId, { id, userId, csrfToken: 'csrf-1', expiresAt }),
    );
    expect(await t.db.resolveSession(id)).toMatchObject({
      tenantId,
      userId,
      csrfToken: 'csrf-1',
      expiresAt,
    });
    await t.db.withTenantTx(tenantId, (tx) =>
      extendSession(tx, tenantId, id, new Date('2026-12-12T10:00:00Z')),
    );
    expect((await t.db.resolveSession(id))?.expiresAt).toEqual(expiresAt);
    const later = new Date('2026-12-12T11:00:00Z');
    await t.db.withTenantTx(tenantId, (tx) => extendSession(tx, tenantId, id, later));
    expect((await t.db.resolveSession(id))?.expiresAt).toEqual(later);
    await t.db.withTenantTx(tenantId, (tx) => deleteSession(tx, tenantId, id));
    expect(await t.db.resolveSession(id)).toBeNull();
  });

  it("are invisible to another tenant's transaction", async () => {
    const a = await signup('Pied Piper', 'PIED', 'richard@pied.example');
    const b = await signup('Raviga', 'RAVIGA', 'laurie@raviga.example');
    const id = randomBytes(32);
    await t.db.withTenantTx(a.tenantId, (tx) =>
      insertSession(tx, a.tenantId, {
        id,
        userId: a.userId,
        csrfToken: 'x',
        expiresAt: new Date(Date.now() + 60_000),
      }),
    );
    await t.db.withTenantTx(b.tenantId, (tx) => deleteSession(tx, a.tenantId, id));
    expect(await t.db.resolveSession(id)).not.toBeNull();
    const seen = await t.db.withTenantTx(b.tenantId, (tx) =>
      tx.query('SELECT 1 FROM sessions WHERE id = $1', [id]),
    );
    expect(seen.rowCount).toBe(0);
  });
});
