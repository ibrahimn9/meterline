import { createHash } from 'node:crypto';

import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { seedTenant } from './seed.ts';
import type { SeededTenant } from './seed.ts';
import { createTestDatabase, expectPgError } from './support.ts';
import type { TestDatabase } from './support.ts';

let t: TestDatabase;
let a: SeededTenant;
let b: SeededTenant;

beforeAll(async () => {
  t = await createTestDatabase();
  a = await seedTenant(t.admin, 'ACME');
  b = await seedTenant(t.admin, 'GLOBEX');
});
afterAll(async () => {
  await t.drop();
});

describe('tenant-scoped foreign keys (ADR-014)', () => {
  it('leaves no single-column foreign key between two tenant tables', async () => {
    const { rows } = await t.admin.query(
      `SELECT c.conrelid::regclass::text AS child, c.conname
       FROM pg_constraint c
       WHERE c.contype = 'f' AND c.connamespace = 'public'::regnamespace
         AND array_length(c.conkey, 1) = 1
         AND c.confrelid <> 'tenants'::regclass
         AND EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = c.conrelid AND attname = 'tenant_id')
         AND EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = c.confrelid AND attname = 'tenant_id')`,
    );
    expect(rows).toEqual([]);
  });

  it("refuses a row that points at another tenant's customer, even with the id known", async () => {
    // Before ADR-014 this succeeded: the FK check does not apply RLS. The row is 'terminated'
    // so the one_live_subscription index cannot refuse it first.
    await expectPgError(
      t.db.withTenantTx(a.tenantId, (tx) =>
        tx.query(
          `INSERT INTO subscriptions (tenant_id, customer_id, plan_version_id, status, started_at,
                                      anchor_day, current_period_start, current_period_end, terminated_at)
           VALUES ($1, $2, $3, 'terminated', now(), 1, now(), now() + interval '1 month', now())`,
          [a.tenantId, b.customerId, a.planVersionId],
        ),
      ),
      '23503',
      /foreign key/,
    );
  });

  it('still accepts references inside one tenant and NULL optional references', async () => {
    await t.db.withTenantTx(a.tenantId, (tx) =>
      tx.query(
        `INSERT INTO api_keys (tenant_id, name, scope, display_prefix, key_hash, created_by)
         VALUES ($1, 'no creator', 'admin', 'ml_admin_x', '\\x01', NULL)`,
        [a.tenantId],
      ),
    );
  });
});

describe('resolveApiKey (ADR-015)', () => {
  const hash = (key: string) => createHash('sha256').update(key).digest();

  it("finds any tenant's key by hash without a tenant set", async () => {
    // seedTenant stores sha256('key-<PREFIX>') for an ingest key.
    expect(await t.db.resolveApiKey(hash('key-ACME'))).toMatchObject({
      tenantId: a.tenantId,
      scope: 'ingest',
      revokedAt: null,
      expiresAt: null,
    });
    expect(await t.db.resolveApiKey(hash('key-GLOBEX'))).toMatchObject({ tenantId: b.tenantId });
    expect(await t.db.resolveApiKey(hash('no-such-key'))).toBeNull();
  });

  it('returns revoked keys so the caller can refuse them', async () => {
    await t.admin.query(`UPDATE api_keys SET revoked_at = now() WHERE key_hash = $1`, [
      hash('key-GLOBEX'),
    ]);
    const key = await t.db.resolveApiKey(hash('key-GLOBEX'));
    expect(key?.revokedAt).toBeInstanceOf(Date);
  });

  it('does not widen what meterline_app can read or become', async () => {
    const client = new pg.Client({ connectionString: t.appUrl });
    await client.connect();
    try {
      const { rows } = await client.query<{ n: number }>('SELECT count(*)::int AS n FROM api_keys');
      expect(rows).toEqual([{ n: 0 }]);
      await expectPgError(
        client.query('SET ROLE meterline_resolver'),
        '42501',
        /permission denied/,
      );
    } finally {
      await client.end();
    }
    const { rows: fn } = await t.admin.query(
      `SELECT pg_get_userbyid(proowner) AS owner, prosecdef AS security_definer,
              has_function_privilege('meterline_system', oid, 'EXECUTE') AS system_can_execute
       FROM pg_proc WHERE proname = 'resolve_api_key'`,
    );
    expect(fn).toEqual([
      { owner: 'meterline_resolver', security_definer: true, system_can_execute: false },
    ]);
  });
});
