import { randomUUID } from 'node:crypto';

import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { TransactionClosedError } from '../src/index.ts';
import type { Tx } from '../src/index.ts';
import { seedTenant, tenantTables } from './seed.ts';
import type { SeededTenant } from './seed.ts';
import { createTestDatabase, expectPgError } from './support.ts';
import type { TestDatabase } from './support.ts';

let t: TestDatabase;
let a: SeededTenant;
let b: SeededTenant;
let tables: { table: string; column: string }[];

beforeAll(async () => {
  t = await createTestDatabase({ maxConnections: 1 });
  a = await seedTenant(t.admin, 'ACME');
  b = await seedTenant(t.admin, 'GLOBEX');
  tables = await tenantTables(t.admin);
});
afterAll(async () => {
  await t.drop();
});

const EXTRA_POLICIES = new Map([
  ['api_keys', 'api_key_resolver to meterline_resolver'],
  ['admin_users', 'login_resolver to meterline_resolver'],
  ['sessions', 'session_resolver to meterline_resolver'],
  ['tenants', 'meterline_jobs to meterline_jobs'],
  ['subscriptions', 'meterline_jobs to meterline_jobs'],
  ['invoices', 'meterline_jobs to meterline_jobs'],
  ['idempotency_keys', 'meterline_jobs to meterline_jobs'],
  ['webhook_endpoints', 'meterline_jobs to meterline_jobs'],
  ['webhook_deliveries', 'meterline_jobs to meterline_jobs'],
  ['webhook_attempts', 'meterline_jobs to meterline_jobs'],
  ['usage_thresholds', 'meterline_jobs to meterline_jobs'],
  ['usage_threshold_notifications', 'meterline_jobs to meterline_jobs'],
  ['wallet_lots', 'meterline_jobs to meterline_jobs'],
  ['wallet_entries', 'meterline_jobs to meterline_jobs'],
]);

async function countAs(tx: Tx, table: string): Promise<number> {
  const { rows } = await tx.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table}`);
  return rows[0]?.n ?? -1;
}

describe('row-level security catalog (ADR-009)', () => {
  it('covers every tenant-owned table with an enabled, forced tenant_isolation policy', async () => {
    expect(tables.length).toBe(30);
    const { rows } = await t.admin.query<{
      table: string;
      enabled: boolean;
      forced: boolean;
      policies: string[];
    }>(
      `SELECT c.relname AS table, c.relrowsecurity AS enabled, c.relforcerowsecurity AS forced,
              array(SELECT polname || ' to ' || array_to_string(array(
                        SELECT CASE WHEN r = 0 THEN 'public' ELSE pg_get_userbyid(r)::text END
                        FROM unnest(polroles) AS r), ',')
                    FROM pg_policy WHERE polrelid = c.oid ORDER BY polname) AS policies
       FROM pg_class c WHERE c.relname = ANY($1)`,
      [tables.map((x) => x.table)],
    );
    for (const row of rows) {
      expect(row, row.table).toEqual({
        table: row.table,
        enabled: true,
        forced: true,
        // The only extra policies belong to the NOLOGIN function owners: api_keys, admin_users and
        // sessions readable by the resolver (ADR-015, ADR-024), and the tables the cron functions
        // scan (ADR-020, migration 0014).
        policies: EXTRA_POLICIES.has(row.table)
          ? [EXTRA_POLICIES.get(row.table), 'tenant_isolation to public']
          : ['tenant_isolation to public'],
      });
    }
  });

  it('keeps meterline_app away from table ownership, BYPASSRLS and registry partitions', async () => {
    const { rows: roles } = await t.admin.query(
      `SELECT rolname, rolsuper, rolbypassrls, rolcanlogin FROM pg_roles
       WHERE rolname LIKE 'meterline_%' ORDER BY rolname`,
    );
    expect(roles).toEqual([
      { rolname: 'meterline_app', rolsuper: false, rolbypassrls: false, rolcanlogin: true },
      { rolname: 'meterline_jobs', rolsuper: false, rolbypassrls: false, rolcanlogin: false },
      { rolname: 'meterline_owner', rolsuper: false, rolbypassrls: false, rolcanlogin: false },
      { rolname: 'meterline_resolver', rolsuper: false, rolbypassrls: false, rolcanlogin: false },
      { rolname: 'meterline_system', rolsuper: false, rolbypassrls: false, rolcanlogin: true },
    ]);
    const { rows: owners } = await t.admin.query<{ owner: string }>(
      `SELECT DISTINCT pg_get_userbyid(relowner) AS owner FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p')`,
    );
    expect(owners).toEqual([{ owner: 'meterline_owner' }]);
    const { rows: partitionGrants } = await t.admin.query(
      `SELECT table_name FROM information_schema.role_table_grants
       WHERE grantee = 'meterline_app' AND table_name LIKE 'event_registry_p%'`,
    );
    expect(partitionGrants).toEqual([]);
  });
});

describe('withTenantTx isolation (NFR-SEC-04, FR-TEN-07)', () => {
  it('shows tenant A only its own rows in every tenant table', async () => {
    for (const { table, column } of tables) {
      const { rows } = await t.admin.query<{ mine: number; all: number }>(
        `SELECT count(*) FILTER (WHERE ${column} = $1)::int AS mine, count(*)::int AS all FROM ${table}`,
        [a.tenantId],
      );
      const expected = rows[0];
      expect(expected?.mine, `${table} seeded for A`).toBeGreaterThan(0);
      expect(expected?.all, `${table} seeded for B`).toBeGreaterThan(expected?.mine ?? 0);
      const visible = await t.db.withTenantTx(a.tenantId, (tx) =>
        tx.query<{ n: number; foreign: number }>(
          `SELECT count(*)::int AS n, count(*) FILTER (WHERE ${column} <> $1)::int AS foreign FROM ${table}`,
          [a.tenantId],
        ),
      );
      expect(visible.rows[0], table).toEqual({ n: expected?.mine, foreign: 0 });
    }
  });

  it("returns nothing for tenant B's ids when tenant A asks for them", async () => {
    const found = await t.db.withTenantTx(a.tenantId, async (tx) => {
      const customer = await tx.query('SELECT id FROM customers WHERE id = $1', [b.customerId]);
      const invoice = await tx.query('SELECT id FROM invoices WHERE id = $1', [
        b.finalizedInvoiceId,
      ]);
      const tenant = await tx.query('SELECT id FROM tenants WHERE id = $1', [b.tenantId]);
      return customer.rows.length + invoice.rows.length + tenant.rows.length;
    });
    expect(found).toBe(0);
  });

  it("cannot write rows into tenant B or change B's rows", async () => {
    await expectPgError(
      t.db.withTenantTx(a.tenantId, (tx) =>
        tx.query(`INSERT INTO customers (tenant_id, external_id) VALUES ($1, 'sneaky')`, [
          b.tenantId,
        ]),
      ),
      '42501',
      /row-level security/,
    );

    const updated = await t.db.withTenantTx(a.tenantId, (tx) =>
      tx.query(`UPDATE customers SET name = 'hijacked' WHERE id = $1`, [b.customerId]),
    );
    expect(updated.rowCount).toBe(0);

    await expect(
      t.db.withTenantTx(a.tenantId, (tx) =>
        tx.query(`UPDATE customers SET tenant_id = $2 WHERE id = $1`, [a.customerId, b.tenantId]),
      ),
    ).rejects.toMatchObject({ code: '42501' });
  });

  it('does not carry the tenant into the next transaction on the same pooled connection', async () => {
    // maxConnections: 1, so both transactions use one connection.
    await t.db.withTenantTx(a.tenantId, (tx) => countAs(tx, 'customers'));
    const seen = await t.db.withTenantTx(b.tenantId, (tx) =>
      tx.query<{ tenant_id: string }>('SELECT DISTINCT tenant_id FROM customers'),
    );
    expect(seen.rows).toEqual([{ tenant_id: b.tenantId }]);
  });

  it('sees no rows for a tenant that does not exist', async () => {
    const counts = await t.db.withTenantTx(randomUUID(), async (tx) => {
      const result: number[] = [];
      for (const { table } of tables) result.push(await countAs(tx, table));
      return result;
    });
    expect(counts.every((n) => n === 0)).toBe(true);
  });

  it('rejects a tenant id that is not a uuid, before touching the database', async () => {
    await expect(t.db.withTenantTx("x' OR true --", () => Promise.resolve(1))).rejects.toThrow(
      TypeError,
    );
    await expect(t.db.withTenantTx('', () => Promise.resolve(1))).rejects.toThrow(TypeError);
  });

  it('rolls back everything when the callback throws', async () => {
    await expect(
      t.db.withTenantTx(a.tenantId, async (tx) => {
        await tx.query(
          `INSERT INTO customers (tenant_id, external_id) VALUES ($1, 'rolled-back')`,
          [a.tenantId],
        );
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    const { rows } = await t.admin.query(
      `SELECT 1 FROM customers WHERE external_id = 'rolled-back'`,
    );
    expect(rows).toEqual([]);
  });

  it('refuses queries on a transaction that has ended', async () => {
    let leaked: Tx | undefined;
    await t.db.withTenantTx(a.tenantId, (tx) => {
      leaked = tx;
      return Promise.resolve();
    });
    await expect(leaked?.query('SELECT 1')).rejects.toThrow(TransactionClosedError);
  });
});

describe('no tenant set', () => {
  async function appClient(): Promise<pg.Client> {
    const client = new pg.Client({ connectionString: t.appUrl });
    await client.connect();
    return client;
  }

  it('returns 0 rows on a fresh connection', async () => {
    const client = await appClient();
    try {
      for (const { table } of tables) {
        const { rows } = await client.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM ${table}`,
        );
        expect(rows[0]?.n, table).toBe(0);
      }
    } finally {
      await client.end();
    }
  });

  it('returns 0 rows on a connection that ran a tenant transaction before', async () => {
    const client = await appClient();
    try {
      await client.query('BEGIN');
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [a.tenantId]);
      await client.query('COMMIT');
      // After the transaction the setting is reset, but PostgreSQL keeps the placeholder variable,
      // so current_setting('app.tenant_id', true) is now '' instead of NULL.
      for (const { table } of tables) {
        const { rows } = await client.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM ${table}`,
        );
        expect(rows[0]?.n, table).toBe(0);
      }
    } finally {
      await client.end();
    }
  });

  it('gives meterline_system no direct access to tenant tables', async () => {
    await expect(
      t.db.withSystemTx((tx) => tx.query('SELECT count(*) FROM customers')),
    ).rejects.toMatchObject({
      code: '42501',
    });
  });
});
