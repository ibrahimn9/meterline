import type { Tx } from './tx.ts';

/** What ingest needs to accept an event for a customer (LLD 3 §2.3, BR-12, BR-13). */
export interface CustomerAcceptance {
  customerId: string;
  status: 'active' | 'archived';
  /** tenants.grace_hours (BR-50). */
  graceHours: number;
  /** The live subscription (pending, active or terminating), if any; instants in epoch ms. */
  subscription: { startedAt: number; anchorDay: number; currentPeriodStart: number } | null;
}

/**
 * One round trip, inside `withTenantTx(tenantId, …)`. null when the tenant has no customer with
 * this external id (the caller rejects the event as unknown_customer).
 */
export async function loadCustomerAcceptance(
  tx: Tx,
  tenantId: string,
  externalId: string,
): Promise<CustomerAcceptance | null> {
  const { rows } = await tx.query<{
    customer_id: string;
    status: 'active' | 'archived';
    grace_hours: number;
    started_at: Date | null;
    anchor_day: number | null;
    current_period_start: Date | null;
  }>(
    `SELECT c.id AS customer_id, c.status, t.grace_hours,
            s.started_at, s.anchor_day, s.current_period_start
     FROM customers c
     JOIN tenants t ON t.id = c.tenant_id
     LEFT JOIN subscriptions s
       ON s.tenant_id = c.tenant_id AND s.customer_id = c.id
      AND s.status IN ('pending', 'active', 'terminating')
     WHERE c.tenant_id = $1 AND c.external_id = $2`,
    [tenantId, externalId],
  );
  const row = rows[0];
  if (!row) return null;
  const { started_at, anchor_day, current_period_start } = row;
  return {
    customerId: row.customer_id,
    status: row.status,
    graceHours: row.grace_hours,
    subscription:
      started_at && anchor_day !== null && current_period_start
        ? {
            startedAt: started_at.getTime(),
            anchorDay: anchor_day,
            currentPeriodStart: current_period_start.getTime(),
          }
        : null,
  };
}

/** tenants.ingest_rate_per_s and ingest_burst (open question Q7), inside withTenantTx. */
export async function loadTenantLimits(
  tx: Tx,
  tenantId: string,
): Promise<{ ratePerSecond: number; burst: number }> {
  const { rows } = await tx.query<{ ingest_rate_per_s: number; ingest_burst: number }>(
    'SELECT ingest_rate_per_s, ingest_burst FROM tenants WHERE id = $1',
    [tenantId],
  );
  const row = rows[0];
  if (!row) throw new Error('tenant not visible in this transaction');
  return { ratePerSecond: row.ingest_rate_per_s, burst: row.ingest_burst };
}

/** A customer in an API path: its id, or `ext:{external_id}` (LLD 6 §1). */
export type CustomerRef = { id: string } | { externalId: string };

export interface CustomerSummary {
  id: string;
  externalId: string;
  status: 'active' | 'archived';
}

/** Inside withTenantTx; null when the tenant has no such customer (the API answers 404). */
export async function findCustomer(
  tx: Tx,
  tenantId: string,
  ref: CustomerRef,
): Promise<CustomerSummary | null> {
  const byId = 'id' in ref;
  const { rows } = await tx.query<{
    id: string;
    external_id: string;
    status: 'active' | 'archived';
  }>(
    `SELECT id, external_id, status FROM customers
     WHERE tenant_id = $1 AND ${byId ? 'id = $2::uuid' : 'external_id = $2'}`,
    [tenantId, byId ? ref.id : ref.externalId],
  );
  const row = rows[0];
  return row ? { id: row.id, externalId: row.external_id, status: row.status } : null;
}

export interface BillingAddress {
  line1: string;
  line2?: string | undefined;
  city: string;
  postal_code?: string | undefined;
  state?: string | undefined;
  /** ISO 3166-1 alpha-2. */
  country: string;
}

export interface CustomerRecord {
  id: string;
  externalId: string;
  name: string | null;
  email: string | null;
  billingAddress: BillingAddress | null;
  status: 'active' | 'archived';
  stripeCustomerId: string | null;
  hasPaymentMethod: boolean;
  piiErasedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

interface CustomerRow {
  id: string;
  external_id: string;
  name: string | null;
  email: string | null;
  billing_address: BillingAddress | null;
  status: 'active' | 'archived';
  stripe_customer_id: string | null;
  default_payment_method: string | null;
  pii_erased_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

const CUSTOMER_COLUMNS = `id, external_id, name, email, billing_address, status, stripe_customer_id,
  default_payment_method, pii_erased_at, created_at, updated_at`;

function customer(row: CustomerRow): CustomerRecord {
  return {
    id: row.id,
    externalId: row.external_id,
    name: row.name,
    email: row.email,
    billingAddress: row.billing_address,
    status: row.status,
    stripeCustomerId: row.stripe_customer_id,
    hasPaymentMethod: row.default_payment_method !== null,
    piiErasedAt: row.pii_erased_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function oneCustomer(rows: CustomerRow[]): CustomerRecord {
  const row = rows[0];
  if (!row) throw new Error('customer vanished inside its own transaction');
  return customer(row);
}

export interface CustomerInput {
  externalId: string;
  name: string | null;
  email: string | null;
  billingAddress: BillingAddress | null;
}

function addressParam(address: BillingAddress | null): string | null {
  return address === null ? null : JSON.stringify(address);
}

/**
 * FR-CUS-01/02: creates the customer, or returns the existing one with this external id
 * unchanged (`created: false`). The no-op update makes the conflicting row come back in the
 * same statement, so two concurrent creates both get the one row.
 */
export async function upsertCustomer(
  tx: Tx,
  tenantId: string,
  input: CustomerInput,
): Promise<{ customer: CustomerRecord; created: boolean }> {
  const { rows } = await tx.query<CustomerRow & { created: boolean }>(
    `INSERT INTO customers (tenant_id, external_id, name, email, billing_address)
     VALUES ($1, $2, $3, $4, $5::jsonb)
     ON CONFLICT (tenant_id, external_id) DO UPDATE SET external_id = customers.external_id
     RETURNING ${CUSTOMER_COLUMNS}, (xmax = 0) AS created`,
    [tenantId, input.externalId, input.name, input.email, addressParam(input.billingAddress)],
  );
  const row = rows[0];
  if (!row) throw new Error('customer upsert returned no row');
  return { customer: customer(row), created: row.created };
}

export async function getCustomer(
  tx: Tx,
  tenantId: string,
  ref: CustomerRef,
  options: { forUpdate?: boolean } = {},
): Promise<CustomerRecord | null> {
  const byId = 'id' in ref;
  const { rows } = await tx.query<CustomerRow>(
    `SELECT ${CUSTOMER_COLUMNS} FROM customers
     WHERE tenant_id = $1 AND ${byId ? 'id = $2::uuid' : 'external_id = $2'}
     ${options.forUpdate === true ? 'FOR UPDATE' : ''}`,
    [tenantId, byId ? ref.id : ref.externalId],
  );
  const row = rows[0];
  return row ? customer(row) : null;
}

/** LIKE wildcards in a search term match themselves. */
function likeLiteral(text: string): string {
  return text.replaceAll('\\', '\\\\').replaceAll('%', '\\%').replaceAll('_', '\\_');
}

/**
 * FR-CUS-03: newest first (ids are UUIDv7), after `after` (an id, exclusive). `q` matches the
 * external id by prefix and name or email by substring, case-insensitively (trigram indexes).
 */
export async function listCustomers(
  tx: Tx,
  tenantId: string,
  filter: { q: string | null; status: 'active' | 'archived' | null },
  page: { after: string | null; limit: number },
): Promise<{ customers: CustomerRecord[]; hasMore: boolean }> {
  const { rows } = await tx.query<CustomerRow>(
    `SELECT ${CUSTOMER_COLUMNS} FROM customers
     WHERE tenant_id = $1
       AND ($2::uuid IS NULL OR id < $2::uuid)
       AND ($3::text IS NULL OR external_id ILIKE $3 || '%' OR name ILIKE '%' || $3 || '%'
            OR email ILIKE '%' || $3 || '%')
       AND ($4::customer_status IS NULL OR status = $4::customer_status)
     ORDER BY id DESC LIMIT $5`,
    [
      tenantId,
      page.after,
      filter.q === null ? null : likeLiteral(filter.q),
      filter.status,
      page.limit + 1,
    ],
  );
  return {
    customers: rows.slice(0, page.limit).map(customer),
    hasMore: rows.length > page.limit,
  };
}

/** FR-CUS-03: only the fields given change; null clears a field. */
export async function updateCustomer(
  tx: Tx,
  tenantId: string,
  id: string,
  changes: Partial<Omit<CustomerInput, 'externalId'>>,
): Promise<CustomerRecord> {
  const { rows } = await tx.query<CustomerRow>(
    `UPDATE customers
     SET name = CASE WHEN $3 THEN $4 ELSE name END,
         email = CASE WHEN $5 THEN $6 ELSE email END,
         billing_address = CASE WHEN $7 THEN $8::jsonb ELSE billing_address END,
         updated_at = now()
     WHERE tenant_id = $1 AND id = $2 RETURNING ${CUSTOMER_COLUMNS}`,
    [
      tenantId,
      id,
      changes.name !== undefined,
      changes.name ?? null,
      changes.email !== undefined,
      changes.email ?? null,
      changes.billingAddress !== undefined,
      addressParam(changes.billingAddress ?? null),
    ],
  );
  return oneCustomer(rows);
}

/** What stops an archive (FR-CUS-05): a live subscription or an invoice still to be paid. */
export async function archiveBlockers(
  tx: Tx,
  tenantId: string,
  customerId: string,
): Promise<{ liveSubscription: boolean; unpaidInvoices: number }> {
  const { rows } = await tx.query<{ live: boolean; unpaid: number }>(
    `SELECT EXISTS (SELECT 1 FROM subscriptions WHERE tenant_id = $1 AND customer_id = $2
                     AND status IN ('pending', 'active', 'terminating')) AS live,
            (SELECT count(*)::int FROM invoices WHERE tenant_id = $1 AND customer_id = $2
              AND status IN ('finalized', 'payment_failed')) AS unpaid`,
    [tenantId, customerId],
  );
  const row = rows[0];
  return { liveSubscription: row?.live ?? false, unpaidInvoices: row?.unpaid ?? 0 };
}

export async function setCustomerStatus(
  tx: Tx,
  tenantId: string,
  id: string,
  status: 'active' | 'archived',
): Promise<CustomerRecord> {
  const { rows } = await tx.query<CustomerRow>(
    `UPDATE customers SET status = $3, updated_at = now()
     WHERE tenant_id = $1 AND id = $2 RETURNING ${CUSTOMER_COLUMNS}`,
    [tenantId, id, status],
  );
  return oneCustomer(rows);
}

/**
 * FR-CUS-06, NFR-PRIV-02: name, email and address are cleared and the external id (which a
 * tenant may have built from personal data) is replaced by `erased:{id}`. Invoices keep the
 * customer id, so they stay intact; events sent under the old external id are rejected as
 * unknown_customer from now on.
 */
export async function eraseCustomer(tx: Tx, tenantId: string, id: string): Promise<CustomerRecord> {
  const { rows } = await tx.query<CustomerRow>(
    `UPDATE customers
     SET name = NULL, email = NULL, billing_address = NULL, external_id = 'erased:' || id::text,
         pii_erased_at = now(), updated_at = now()
     WHERE tenant_id = $1 AND id = $2 RETURNING ${CUSTOMER_COLUMNS}`,
    [tenantId, id],
  );
  return oneCustomer(rows);
}
