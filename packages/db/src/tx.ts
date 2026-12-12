import pg from 'pg';

export type Row = pg.QueryResultRow;

/** The only way application code reaches PostgreSQL: a query inside an open transaction. */
export interface Tx {
  query<R extends Row = Row>(text: string, values?: readonly unknown[]): Promise<pg.QueryResult<R>>;
}

export interface Db {
  /**
   * Runs `work` in a transaction that sees only `tenantId`'s rows (ADR-009): the setting is
   * transaction-local, so a pooled connection never carries it into the next unit of work.
   */
  withTenantTx<T>(tenantId: string, work: (tx: Tx) => Promise<T>): Promise<T>;
  /** Runs `work` as meterline_system, with no tenant set (cross-tenant schedulers). */
  withSystemTx<T>(work: (tx: Tx) => Promise<T>): Promise<T>;
  /**
   * The sink's batch transaction (LLD 3 §3.1): one meterline_app transaction that starts with no
   * tenant set and switches tenant per group with {@link SinkTx.asTenant}, so a batch spanning
   * many tenants commits its registry rows and its watermark atomically.
   */
  withSinkTx<T>(work: (tx: SinkTx) => Promise<T>): Promise<T>;
  /**
   * Finds an API key by the SHA-256 of the full key, before any tenant is known (ADR-015).
   * Returns revoked and expired keys too: the caller decides, and can cache the answer.
   */
  resolveApiKey(keyHash: Uint8Array): Promise<ApiKeyRecord | null>;
  /**
   * LLD 5 §A.3: stores a verified Stripe event in the inbox and queues its processing, in one
   * transaction, before any tenant is known (ADR-023). False when the event was already stored.
   */
  recordStripeEvent(event: {
    id: string;
    type: string;
    objectId: string;
    payload: string;
  }): Promise<boolean>;
  /** ADR-024: the admin with this email (any case), before any tenant is known. */
  resolveLogin(email: string): Promise<LoginRecord | null>;
  /** ADR-024: the session whose cookie token hashes to `id`; expired ones too. */
  resolveSession(id: Uint8Array): Promise<SessionRecord | null>;
  /** Readiness (tech spec §5): rejects unless the app pool can run a query. Reads no data. */
  ping(): Promise<void>;
  end(): Promise<void>;
}

export interface SinkTx extends Tx {
  /**
   * Runs `work` with app.tenant_id = `tenantId` (RLS, ADR-009), then clears it again. Calls must not
   * overlap: the setting belongs to the whole transaction.
   */
  asTenant<T>(tenantId: string, work: (tx: Tx) => Promise<T>): Promise<T>;
}

export interface ApiKeyRecord {
  keyId: string;
  tenantId: string;
  scope: 'ingest' | 'admin';
  expiresAt: Date | null;
  revokedAt: Date | null;
}

/** ADR-024: what a login needs before the tenant is known. */
export interface LoginRecord {
  userId: string;
  tenantId: string;
  passwordHash: string;
  lockedUntil: Date | null;
}

export interface SessionRecord {
  tenantId: string;
  userId: string;
  csrfToken: string;
  expiresAt: Date;
  createdAt: Date;
}

export interface DbOptions {
  /** meterline_app login (DATABASE_URL). */
  appUrl: string;
  /** meterline_system login (DATABASE_SYSTEM_URL); only processes that need it pass it. */
  systemUrl?: string;
  maxConnections?: number;
  /** Errors of idle pooled connections (e.g. the server restarted). Without it they crash the process. */
  onIdleClientError?: (error: Error) => void;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class TransactionClosedError extends Error {
  constructor() {
    super('query on a transaction that has already ended; await all queries inside the callback');
    this.name = 'TransactionClosedError';
  }
}

async function inTransaction<T>(
  pool: pg.Pool,
  setup: (client: pg.PoolClient) => Promise<unknown>,
  work: (tx: Tx) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  let open = true;
  // A query issued after the callback returned would run on a connection already handed to
  // someone else, possibly inside another tenant's transaction. Refuse it.
  const tx: Tx = {
    query: (text, values) => {
      if (!open) return Promise.reject(new TransactionClosedError());
      return client.query(text, values as unknown[] | undefined);
    },
  };
  let discard: Error | undefined;
  try {
    await client.query('BEGIN');
    try {
      await setup(client);
      const result = await work(tx);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      try {
        await client.query('ROLLBACK');
      } catch (rollbackError) {
        discard = rollbackError instanceof Error ? rollbackError : new Error(String(rollbackError));
      }
      throw error;
    }
  } finally {
    open = false;
    // A connection whose rollback failed is in an unknown state: destroy it instead of reusing it.
    client.release(discard);
  }
}

export function createDb({
  appUrl,
  systemUrl,
  maxConnections = 10,
  onIdleClientError,
}: DbOptions): Db {
  const appPool = new pg.Pool({ connectionString: appUrl, max: maxConnections });
  const systemPool = systemUrl
    ? new pg.Pool({ connectionString: systemUrl, max: Math.min(maxConnections, 2) })
    : undefined;
  if (onIdleClientError) {
    appPool.on('error', onIdleClientError);
    systemPool?.on('error', onIdleClientError);
  }

  return {
    withTenantTx(tenantId, work) {
      if (!UUID.test(tenantId)) {
        return Promise.reject(new TypeError('withTenantTx needs a tenant id (uuid)'));
      }
      // set_config(..., true) is SET LOCAL with a bind parameter.
      return inTransaction(
        appPool,
        (client) => client.query("SELECT set_config('app.tenant_id', $1, true)", [tenantId]),
        work,
      );
    },
    withSinkTx(work) {
      return inTransaction(
        appPool,
        () => Promise.resolve(),
        (tx) => {
          let active = false;
          const setTenant = (value: string) =>
            tx.query("SELECT set_config('app.tenant_id', $1, true)", [value]);
          return work({
            query: (text, values) => tx.query(text, values),
            async asTenant(tenantId, tenantWork) {
              if (!UUID.test(tenantId)) throw new TypeError('asTenant needs a tenant id (uuid)');
              if (active) throw new Error('asTenant calls must not overlap');
              active = true;
              try {
                await setTenant(tenantId);
                const result = await tenantWork(tx);
                // '' reads as no tenant (NULLIF in the policies, ADR-012).
                await setTenant('');
                return result;
              } finally {
                active = false;
              }
            },
          });
        },
      );
    },
    withSystemTx(work) {
      if (!systemPool) {
        return Promise.reject(new Error('withSystemTx needs systemUrl (DATABASE_SYSTEM_URL)'));
      }
      return inTransaction(systemPool, () => Promise.resolve(), work);
    },
    async resolveApiKey(keyHash) {
      const { rows } = await appPool.query<{
        key_id: string;
        tenant_id: string;
        scope: 'ingest' | 'admin';
        expires_at: Date | null;
        revoked_at: Date | null;
      }>('SELECT * FROM resolve_api_key($1)', [Buffer.from(keyHash)]);
      const row = rows[0];
      return row
        ? {
            keyId: row.key_id,
            tenantId: row.tenant_id,
            scope: row.scope,
            expiresAt: row.expires_at,
            revokedAt: row.revoked_at,
          }
        : null;
    },
    async resolveLogin(email) {
      const { rows } = await appPool.query<{
        user_id: string;
        tenant_id: string;
        password_hash: string;
        locked_until: Date | null;
      }>('SELECT * FROM resolve_login($1)', [email]);
      const row = rows[0];
      return row
        ? {
            userId: row.user_id,
            tenantId: row.tenant_id,
            passwordHash: row.password_hash,
            lockedUntil: row.locked_until,
          }
        : null;
    },
    async resolveSession(id) {
      const { rows } = await appPool.query<{
        tenant_id: string;
        user_id: string;
        csrf_token: string;
        expires_at: Date;
        created_at: Date;
      }>('SELECT * FROM resolve_session($1)', [Buffer.from(id)]);
      const row = rows[0];
      return row
        ? {
            tenantId: row.tenant_id,
            userId: row.user_id,
            csrfToken: row.csrf_token,
            expiresAt: row.expires_at,
            createdAt: row.created_at,
          }
        : null;
    },
    async recordStripeEvent(event) {
      const { rows } = await appPool.query<{ recorded: boolean }>(
        'SELECT record_stripe_event($1, $2, $3, $4::jsonb) AS recorded',
        [event.id, event.type, event.objectId, event.payload],
      );
      return rows[0]?.recorded === true;
    },
    async ping() {
      await appPool.query('SELECT 1');
    },
    async end() {
      await Promise.all([appPool.end(), systemPool?.end()]);
    },
  };
}
