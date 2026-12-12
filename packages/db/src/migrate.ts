import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';

import { Logger, runMigrations } from 'graphile-worker';
import pg from 'pg';

const MIGRATIONS_DIR = new URL('../migrations/', import.meta.url);
const BOOTSTRAP_SQL = new URL('./bootstrap.sql', import.meta.url);
// Arbitrary constant: serializes concurrent migration runs on one database.
const MIGRATION_LOCK = 7_310_001;

export interface MigrateOptions {
  /** A login that may `SET ROLE meterline_owner` (LLD 1 §5); in dev the bootstrap superuser. */
  migrateUrl: string;
  /** Passwords for the login roles; set on every run when given, so they follow the env. */
  appPassword?: string;
  systemPassword?: string;
  migrationsDir?: URL;
  onApplied?: (name: string) => void;
}

export interface MigrateResult {
  applied: string[];
  alreadyApplied: number;
}

export class MigrationChangedError extends Error {
  readonly migration: string;

  constructor(migration: string) {
    super(
      `migration ${migration} was edited after it was applied; add a new migration instead (LLD 1 §5)`,
    );
    this.name = 'MigrationChangedError';
    this.migration = migration;
  }
}

interface MigrationFile {
  name: string;
  sql: string;
  checksum: string;
}

async function readMigrations(dir: URL): Promise<MigrationFile[]> {
  const names = (await readdir(dir)).filter((name) => /^\d{4}_[a-z0-9_]+\.sql$/.test(name)).sort();
  return Promise.all(
    names.map(async (name) => {
      const sql = await readFile(new URL(name, dir), 'utf8');
      return { name, sql, checksum: createHash('sha256').update(sql).digest('hex') };
    }),
  );
}

async function inOwnerTransaction(client: pg.Client, work: () => Promise<void>): Promise<void> {
  await client.query('BEGIN');
  try {
    await client.query('SET LOCAL ROLE meterline_owner');
    await work();
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  }
}

/**
 * Applies pending SQL migrations in name order, each in its own transaction as
 * `meterline_owner`. Applied migrations are recorded with a checksum; an edited one stops the run.
 */
export async function migrate(options: MigrateOptions): Promise<MigrateResult> {
  const migrations = await readMigrations(options.migrationsDir ?? MIGRATIONS_DIR);
  const client = new pg.Client({ connectionString: options.migrateUrl });
  await client.connect();
  try {
    await client.query('SELECT pg_advisory_lock($1)', [MIGRATION_LOCK]);
    await bootstrap(client, options);

    await inOwnerTransaction(client, async () => {
      await client.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
        name       text PRIMARY KEY,
        checksum   text NOT NULL,
        applied_at timestamptz NOT NULL DEFAULT now())`);
    });
    const { rows } = await client.query<{ name: string; checksum: string }>(
      'SELECT name, checksum FROM schema_migrations',
    );
    const done = new Map(rows.map((row) => [row.name, row.checksum]));

    const applied: string[] = [];
    for (const migration of migrations) {
      const checksum = done.get(migration.name);
      if (checksum !== undefined) {
        if (checksum !== migration.checksum) throw new MigrationChangedError(migration.name);
        continue;
      }
      try {
        await inOwnerTransaction(client, async () => {
          await client.query(migration.sql);
          await client.query('INSERT INTO schema_migrations (name, checksum) VALUES ($1, $2)', [
            migration.name,
            migration.checksum,
          ]);
        });
      } catch (error) {
        throw new Error(`migration ${migration.name} failed`, { cause: error });
      }
      applied.push(migration.name);
      options.onApplied?.(migration.name);
    }
    await installJobQueue(options.migrateUrl);
    await inOwnerTransaction(client, async () => {
      await client.query(JOB_QUEUE_GRANTS);
    });
    return { applied, alreadyApplied: migrations.length - applied.length };
  } finally {
    await client.end();
  }
}

/**
 * The worker runs graphile-worker as meterline_system (tech spec §5), which only uses the job
 * tables; tenant transactions enqueue through enqueue_job() (migration 0013), never directly.
 * Re-granted on every run because graphile-worker's own migrations may add tables.
 */
const JOB_QUEUE_GRANTS = `
  GRANT USAGE ON SCHEMA graphile_worker TO meterline_system;
  GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA graphile_worker TO meterline_system;
  GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA graphile_worker TO meterline_system;
  GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA graphile_worker TO meterline_system;
  -- graphile-worker enables row-level security on its tables without policies, which hides every
  -- row from a role that does not own them. The worker role gets all rows (ADR-020).
  DO $$
  DECLARE r record;
  BEGIN
    FOR r IN
      SELECT c.oid::regclass AS tbl, c.relname
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'graphile_worker' AND c.relkind = 'r' AND c.relrowsecurity
    LOOP
      IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'graphile_worker'
                     AND tablename = r.relname AND policyname = 'meterline_worker') THEN
        EXECUTE format('CREATE POLICY meterline_worker ON %s TO meterline_system
                        USING (true) WITH CHECK (true)', r.tbl);
      END IF;
    END LOOP;
  END $$;
`;

/**
 * graphile-worker's schema (ADR-007), installed with its own migrations as meterline_owner, so
 * the job tables belong to the same role as everything else and the worker's start-up check
 * finds them current.
 */
async function installJobQueue(migrateUrl: string): Promise<void> {
  const pool = new pg.Pool({ connectionString: migrateUrl, max: 1 });
  // An idle connection's error must not crash the process; the next query reports it.
  pool.on('error', () => undefined);
  // Queued before any query of graphile-worker's on this connection.
  pool.on('connect', (connection) => {
    void connection.query('SET ROLE meterline_owner');
  });
  try {
    await runMigrations({ pgPool: pool, logger: new Logger(() => () => undefined) });
  } finally {
    await pool.end();
  }
}

/** Roles, login passwords and the privileges meterline_owner needs to create the schema. */
async function bootstrap(client: pg.Client, options: MigrateOptions): Promise<void> {
  await client.query(await readFile(BOOTSTRAP_SQL, 'utf8'));

  const passwords: [string, string | undefined][] = [
    ['meterline_app', options.appPassword],
    ['meterline_system', options.systemPassword],
  ];
  for (const [role, password] of passwords) {
    if (password !== undefined) {
      await client.query(`ALTER ROLE ${role} PASSWORD ${client.escapeLiteral(password)}`);
    }
  }

  const {
    rows: [me],
  } = await client.query<{ db: string; login: string; superuser: boolean }>(
    `SELECT current_database() AS db, current_user AS login,
            (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) AS superuser`,
  );
  if (!me) throw new Error('could not read the current database and user');
  if (!me.superuser) {
    await client.query(`GRANT meterline_owner TO ${client.escapeIdentifier(me.login)}`);
  }
  await client.query(
    `GRANT CREATE ON DATABASE ${client.escapeIdentifier(me.db)} TO meterline_owner`,
  );
  await client.query('GRANT CREATE, USAGE ON SCHEMA public TO meterline_owner');
  await client.query('GRANT USAGE ON SCHEMA public TO meterline_app, meterline_system');
  // PostgreSQL requires a function's new owner to hold CREATE on its schema (ADR-015).
  // meterline_resolver and meterline_jobs cannot log in and only meterline_owner, which already
  // has CREATE, can become them, so this widens nothing.
  await client.query('GRANT CREATE, USAGE ON SCHEMA public TO meterline_resolver, meterline_jobs');
}
