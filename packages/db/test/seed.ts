import type pg from 'pg';

/** Ids of one row in every tenant-owned table, all belonging to one tenant. */
export interface SeededTenant {
  tenantId: string;
  prefix: string;
  customerId: string;
  subscriptionId: string;
  planVersionId: string;
  draftInvoiceId: string;
  finalizedInvoiceId: string;
}

async function one(admin: pg.Client, sql: string, values: unknown[] = []): Promise<string> {
  const { rows } = await admin.query<{ id: string }>(sql, values);
  const id = rows[0]?.id;
  if (id === undefined) throw new Error(`seed returned no id: ${sql}`);
  return id;
}

/**
 * Seeds a tenant with at least one row in every tenant-owned table, as superuser (RLS bypassed),
 * so isolation tests can check every table. `prefix` must be unique per database.
 */
export async function seedTenant(admin: pg.Client, prefix: string): Promise<SeededTenant> {
  const t = await one(
    admin,
    `INSERT INTO tenants (name, invoice_prefix) VALUES ($1, $1) RETURNING id`,
    [prefix],
  );
  const user = await one(
    admin,
    `INSERT INTO admin_users (tenant_id, email, password_hash) VALUES ($1, $2, 'x') RETURNING id`,
    [t, `${prefix.toLowerCase()}@example.com`],
  );
  await admin.query(
    `INSERT INTO sessions (id, tenant_id, user_id, csrf_token, expires_at)
     VALUES (sha256(convert_to($1, 'UTF8')), $2, $3, 'csrf', now() + interval '1 hour')`,
    [prefix, t, user],
  );
  await admin.query(
    `INSERT INTO api_keys (tenant_id, name, scope, display_prefix, key_hash)
     VALUES ($1, 'ingest', 'ingest', 'ml_ingest_x', sha256(convert_to($2, 'UTF8')))`,
    [t, `key-${prefix}`],
  );
  const customerId = await one(
    admin,
    `INSERT INTO customers (tenant_id, external_id, name) VALUES ($1, 'cust-1', 'Customer') RETURNING id`,
    [t],
  );
  const metric = await one(
    admin,
    `INSERT INTO metrics (tenant_id, code, name) VALUES ($1, 'tokens', 'Tokens') RETURNING id`,
    [t],
  );
  const metricVersion = await one(
    admin,
    `INSERT INTO metric_versions (tenant_id, metric_id, version, aggregation, property)
     VALUES ($1, $2, 1, 'sum', 'tokens') RETURNING id`,
    [t, metric],
  );
  const plan = await one(
    admin,
    `INSERT INTO plans (tenant_id, code, name) VALUES ($1, 'pro', 'Pro') RETURNING id`,
    [t],
  );
  const planVersionId = await one(
    admin,
    `INSERT INTO plan_versions (tenant_id, plan_id, version, base_fee) VALUES ($1, $2, 1, '10')
     RETURNING id`,
    [t, plan],
  );
  const charge = await one(
    admin,
    `INSERT INTO charges (tenant_id, plan_version_id, metric_version_id, model, config, position)
     VALUES ($1, $2, $3, 'per_unit', '{"unitPrice":"0.000002"}', 1) RETURNING id`,
    [t, planVersionId, metricVersion],
  );
  const subscriptionId = await one(
    admin,
    `INSERT INTO subscriptions (tenant_id, customer_id, plan_version_id, status, started_at, anchor_day,
                                current_period_start, current_period_end)
     VALUES ($1, $2, $3, 'active', '2026-11-01', 1, '2026-12-01', '2027-01-01') RETURNING id`,
    [t, customerId, planVersionId],
  );
  await admin.query(
    `INSERT INTO event_registry (tenant_id, txn_key, customer_id, event_ts)
     VALUES ($1, gen_random_uuid(), $2, now())`,
    [t, customerId],
  );
  const invoice = (number: string | null, start: string) =>
    one(
      admin,
      `INSERT INTO invoices (tenant_id, customer_id, subscription_id, number, period_start,
                             period_end, subtotal_cents, total_cents, plan_version_id)
       VALUES ($1, $2, $3, $4, $5::timestamptz, $5::timestamptz + interval '1 month',
               1000, 1000, $6) RETURNING id`,
      [t, customerId, subscriptionId, number, start, planVersionId],
    );
  const finalizedInvoiceId = await invoice(`${prefix}-2026-000001`, '2026-10-01');
  const line = await one(
    admin,
    `INSERT INTO invoice_lines (tenant_id, invoice_id, position, kind, description, charge_id,
                                quantity, amount_exact, amount_cents)
     VALUES ($1, $2, 1, 'usage', 'Tokens', $3, '1000', '10', 1000) RETURNING id`,
    [t, finalizedInvoiceId, charge],
  );
  await admin.query(
    // credited_cents counts the seeded credit note below (BR-55).
    `UPDATE invoices SET status = 'finalized', finalized_at = now(), credited_cents = 100
     WHERE id = $1`,
    [finalizedInvoiceId],
  );
  const draftInvoiceId = await invoice(null, '2026-11-01');
  await admin.query(
    `INSERT INTO usage_snapshots (tenant_id, subscription_id, period_start, charge_id, seq,
                                  billed_quantity, invoice_line_id)
     VALUES ($1, $2, '2026-10-01', $3, 1, '1000', $4)`,
    [t, subscriptionId, charge, line],
  );
  await admin.query(
    `INSERT INTO invoice_number_counters (tenant_id, scope, year, last_value)
     VALUES ($1, 'invoice', 2026, 1), ($1, 'credit_note', 2026, 1)`,
    [t],
  );
  await admin.query(
    `INSERT INTO credit_notes (tenant_id, invoice_id, number, amount_cents, reason)
     VALUES ($1, $2, $3, 100, 'goodwill')`,
    [t, finalizedInvoiceId, `${prefix}-CN-2026-000001`],
  );
  await admin.query(
    `INSERT INTO payment_attempts (tenant_id, invoice_id, attempt_no) VALUES ($1, $2, 1)`,
    [t, finalizedInvoiceId],
  );
  const endpoint = await one(
    admin,
    `INSERT INTO webhook_endpoints (tenant_id, url, event_types)
     VALUES ($1, 'https://example.com/hook', '{invoice.finalized}') RETURNING id`,
    [t],
  );
  await admin.query(
    `INSERT INTO webhook_endpoint_secrets (tenant_id, endpoint_id, secret_enc) VALUES ($1, $2, '\\x00')`,
    [t, endpoint],
  );
  const message = await one(
    admin,
    `INSERT INTO webhook_messages (tenant_id, type, payload) VALUES ($1, 'invoice.finalized', '{}')
     RETURNING id`,
    [t],
  );
  const delivery = await one(
    admin,
    `INSERT INTO webhook_deliveries (tenant_id, message_id, endpoint_id) VALUES ($1, $2, $3) RETURNING id`,
    [t, message, endpoint],
  );
  await admin.query(
    `INSERT INTO webhook_attempts (tenant_id, delivery_id, status_code) VALUES ($1, $2, 200)`,
    [t, delivery],
  );
  await admin.query(
    `INSERT INTO audit_log (tenant_id, actor_type, actor_id, action, target_type, target_id)
     VALUES ($1, 'system', 'seed', 'tenant.created', 'tenant', $2)`,
    [t, t],
  );
  await admin.query(
    `INSERT INTO idempotency_keys (tenant_id, key, request_hash) VALUES ($1, 'k1', '\\x00')`,
    [t],
  );
  const threshold = await one(
    admin,
    `INSERT INTO usage_thresholds (tenant_id, customer_id, metric_id, kind, value)
     VALUES ($1, $2, $3, 'absolute', 1000) RETURNING id`,
    [t, customerId, metric],
  );
  const topUp = await one(
    admin,
    `INSERT INTO wallet_transactions (tenant_id, customer_id, kind, reason)
     VALUES ($1, $2, 'top_up', 'seed') RETURNING id`,
    [t, customerId],
  );
  // Granted and already expired, so a seeded wallet holds nothing (estimates stay as they were).
  const lot = await one(
    admin,
    `INSERT INTO wallet_lots (tenant_id, customer_id, top_up_id, granted_cents, expires_at)
     VALUES ($1, $2, $3, 1000, '2026-01-01T00:00:00Z') RETURNING id`,
    [t, customerId, topUp],
  );
  const expiry = await one(
    admin,
    `INSERT INTO wallet_transactions (tenant_id, customer_id, kind)
     VALUES ($1, $2, 'expiry') RETURNING id`,
    [t, customerId],
  );
  await admin.query(
    `INSERT INTO wallet_entries (tenant_id, transaction_id, lot_id, account, amount_cents)
     VALUES ($1, $2, $3, 'grants', 1000), ($1, $2, $3, 'wallet', -1000),
            ($1, $4, $3, 'wallet', 1000), ($1, $4, $3, 'expired', -1000)`,
    [t, topUp, lot, expiry],
  );
  await admin.query(
    `INSERT INTO usage_threshold_notifications
       (tenant_id, threshold_id, subscription_id, period_start, trigger, quantity)
     VALUES ($1, $2, $3, '2026-11-01T00:00:00Z', 1000, 1200)`,
    [t, threshold, subscriptionId],
  );
  return {
    tenantId: t,
    prefix,
    customerId,
    subscriptionId,
    planVersionId,
    draftInvoiceId,
    finalizedInvoiceId,
  };
}

/** Every table with row-level security, read from the catalog (so new tables are covered). */
export async function tenantTables(admin: pg.Client): Promise<{ table: string; column: string }[]> {
  const { rows } = await admin.query<{ table: string; column: string }>(
    `SELECT c.relname AS table, CASE WHEN c.relname = 'tenants' THEN 'id' ELSE 'tenant_id' END AS column
     FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p') AND NOT c.relispartition
       AND (c.relname = 'tenants' OR EXISTS (
         SELECT 1 FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attname = 'tenant_id' AND NOT a.attisdropped))
     ORDER BY c.relname`,
  );
  return rows;
}
