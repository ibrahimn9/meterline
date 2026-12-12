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
